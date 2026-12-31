const ApiError = require("../../../utils/ApiError");
const mainPrisma = require("../../../config/prisma");

const isItemAvailableAtBranch = (item, bId) => {
  if (!bId) return true;
  let bIds = [];
  if (Array.isArray(item.branchIds)) {
    bIds = item.branchIds;
  } else if (typeof item.branchIds === "string") {
    try {
      const parsed = JSON.parse(item.branchIds);
      if (Array.isArray(parsed)) bIds = parsed;
    } catch (e) {}
  }
  if (bIds.length > 0) {
    return bIds.includes(bId);
  }
  if (item.branchId) {
    return item.branchId === bId;
  }
  return true;
};

const enrichMenuItemsOrderTypes = async (db, items) => {
  if (!Array.isArray(items) || items.length === 0) return items;
  if (items[0].customOrderTypeIds !== undefined && items[0].unavailableBranchIds !== undefined) return items;
  try {
    const rows = await db.$queryRawUnsafe('SELECT "id", "customOrderTypeIds", "unavailableBranchIds" FROM "MenuItem"');
    const map = new Map(rows.map((r) => [r.id, r]));
    return items.map((it) => {
      const row = map.get(it.id);
      return {
        ...it,
        customOrderTypeIds: it.customOrderTypeIds !== undefined ? it.customOrderTypeIds : (row?.customOrderTypeIds ?? []),
        unavailableBranchIds: it.unavailableBranchIds !== undefined ? it.unavailableBranchIds : (row?.unavailableBranchIds ?? []),
      };
    });
  } catch (e) {
    return items;
  }
};

const getCategories = async (db, branchId = null) => {
  const categories = await db.menuCategory.findMany({
    orderBy: { order: "asc" },
    include: { items: true }
  });
  const allItems = categories.flatMap((c) => c.items || []);
  const enriched = await enrichMenuItemsOrderTypes(db, allItems);
  const enrichedMap = new Map(enriched.map((it) => [it.id, it]));

  return categories.map((cat) => {
    const catItems = (cat.items || []).map((it) => {
      const itemObj = enrichedMap.get(it.id) || it;
      if (!branchId) return itemObj;
      const unavailableIds = normalizeIdArray(itemObj.unavailableBranchIds);
      return {
        ...itemObj,
        isAvailable: Boolean(itemObj.isAvailable) && !unavailableIds.includes(branchId),
      };
    });
    return {
      ...cat,
      items: branchId ? catItems.filter((item) => isItemAvailableAtBranch(item, branchId)) : catItems,
    };
  });
};

const getItems = async (db, startDate, endDate, branchId = null) => {
  const where = {};
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }
  const rawItems = await db.menuItem.findMany({ where, include: { category: true, specialists: true } });
  const items = await enrichMenuItemsOrderTypes(db, rawItems);
  if (!branchId) return items;
  return items
    .filter((item) => isItemAvailableAtBranch(item, branchId))
    .map((item) => {
      const unavailableIds = normalizeIdArray(item.unavailableBranchIds);
      return {
        ...item,
        isAvailable: Boolean(item.isAvailable) && !unavailableIds.includes(branchId),
      };
    });
};

const createCategory = async (db, data) => db.menuCategory.create({ data });

const syncGlobalSpinItem = async (tenantId, item) => {
  if (!tenantId || !item) return;
  if (item.spinEnabled) {
    await mainPrisma.globalSpinItem.upsert({
      where: {
        tenantId_menuItemId: {
          tenantId,
          menuItemId: item.id
        }
      },
      create: {
        tenantId,
        menuItemId: item.id,
        name: item.name,
        description: item.description,
        price: item.price,
        imageUrl: item.imageUrl,
        spinDailyLimit: item.spinDailyLimit || 0,
        spinTotalLimit: item.spinTotalLimit || 0,
        isActive: item.isAvailable
      },
      update: {
        name: item.name,
        description: item.description,
        price: item.price,
        imageUrl: item.imageUrl,
        spinDailyLimit: item.spinDailyLimit || 0,
        spinTotalLimit: item.spinTotalLimit || 0,
        isActive: item.isAvailable
      }
    });
  } else {
    await mainPrisma.globalSpinItem.deleteMany({
      where: {
        tenantId,
        menuItemId: item.id
      }
    });
  }
};

const normalizeIdArray = (val) => {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch (e) {}
  }
  return [];
};

const createItem = async (db, data, tenantId) => {
  const { specialistIds, customOrderTypeIds, branchId: targetBranchId, ...rest } = data;
  // Branch-scoped availability toggle (from Branch Manager) — disable/enable only inside targetBranchId
  if (
    targetBranchId &&
    rest.isAvailable !== undefined &&
    rest.name === undefined &&
    rest.price === undefined &&
    rest.branchIds === undefined
  ) {
    let rawUnavailable = item.unavailableBranchIds;
    if (rawUnavailable === undefined) {
      try {
        const rows = await db.$queryRawUnsafe('SELECT "unavailableBranchIds" FROM "MenuItem" WHERE "id" = $1', id);
        rawUnavailable = rows?.[0]?.unavailableBranchIds ?? [];
      } catch (_) {}
    }
    const currentUnavailable = normalizeIdArray(rawUnavailable);
    const nextUnavailable = rest.isAvailable
      ? currentUnavailable.filter((b) => b !== targetBranchId)
      : Array.from(new Set([...currentUnavailable, targetBranchId]));
    await db.$executeRawUnsafe(
      'UPDATE "MenuItem" SET "unavailableBranchIds" = $1::jsonb WHERE "id" = $2',
      JSON.stringify(nextUnavailable),
      id
    );
    const updatedBranchScoped = await db.menuItem.findUnique({ where: { id }, include: { specialists: true } });
    return {
      ...updatedBranchScoped,
      unavailableBranchIds: nextUnavailable,
      isAvailable: Boolean(updatedBranchScoped.isAvailable) && !nextUnavailable.includes(targetBranchId),
    };
  }
  if (rest.nameAr === "" || (typeof rest.nameAr === "string" && !rest.nameAr.trim())) {
    rest.nameAr = null;
  }
  if (rest.descriptionAr === "" || (typeof rest.descriptionAr === "string" && !rest.descriptionAr.trim())) {
    rest.descriptionAr = null;
  }
  const specialistsConnect = specialistIds ? specialistIds.map(id => ({ id })) : [];
  const normalizedOtIds = customOrderTypeIds !== undefined ? normalizeIdArray(customOrderTypeIds) : [];
  
  const item = await db.menuItem.create({ 
    data: {
      ...rest,
      specialists: {
        connect: specialistsConnect
      }
    },
    include: {
      specialists: true
    }
  });
  await db.$executeRawUnsafe(
    'UPDATE "MenuItem" SET "customOrderTypeIds" = $1::jsonb WHERE "id" = $2',
    JSON.stringify(normalizedOtIds),
    item.id
  ).catch(() => null);
  item.customOrderTypeIds = normalizedOtIds;
  await syncGlobalSpinItem(tenantId, item);
  return item;
};

const updateItem = async (db, id, data, tenantId) => {
  const item = await db.menuItem.findUnique({ where: { id } });
  if (!item) throw new ApiError(404, "Menu item not found");
  
  if (data.prepTime !== undefined && Number(data.prepTime) !== Number(item.prepTime || 15)) {
    const activeScheduledOrder = await db.order.findFirst({
      where: {
        status: { notIn: ["COMPLETED", "CANCELLED", "REFUNDED"] },
        selectedSlot: { not: null },
        items: {
          some: {
            menuItemId: id
          }
        }
      }
    });
    if (activeScheduledOrder) {
      throw new ApiError(400, "Cancel the existing order before saving.");
    }
  }

  const { specialistIds, customOrderTypeIds, branchId: targetBranchId, ...rest } = data;
  // Branch-scoped availability toggle (from Branch Manager) — disable/enable only inside targetBranchId
  if (
    targetBranchId &&
    rest.isAvailable !== undefined &&
    rest.name === undefined &&
    rest.price === undefined &&
    rest.branchIds === undefined
  ) {
    let rawUnavailable = item.unavailableBranchIds;
    if (rawUnavailable === undefined) {
      try {
        const rows = await db.$queryRawUnsafe('SELECT "unavailableBranchIds" FROM "MenuItem" WHERE "id" = $1', id);
        rawUnavailable = rows?.[0]?.unavailableBranchIds ?? [];
      } catch (_) {}
    }
    const currentUnavailable = normalizeIdArray(rawUnavailable);
    const nextUnavailable = rest.isAvailable
      ? currentUnavailable.filter((b) => b !== targetBranchId)
      : Array.from(new Set([...currentUnavailable, targetBranchId]));
    await db.$executeRawUnsafe(
      'UPDATE "MenuItem" SET "unavailableBranchIds" = $1::jsonb WHERE "id" = $2',
      JSON.stringify(nextUnavailable),
      id
    );
    const updatedBranchScoped = await db.menuItem.findUnique({ where: { id }, include: { specialists: true } });
    return {
      ...updatedBranchScoped,
      unavailableBranchIds: nextUnavailable,
      isAvailable: Boolean(updatedBranchScoped.isAvailable) && !nextUnavailable.includes(targetBranchId),
    };
  }
  if (rest.nameAr === "" || (typeof rest.nameAr === "string" && !rest.nameAr.trim())) {
    rest.nameAr = null;
  }
  if (rest.descriptionAr === "" || (typeof rest.descriptionAr === "string" && !rest.descriptionAr.trim())) {
    rest.descriptionAr = null;
  }
  const updatePayload = { ...rest };
  if (specialistIds !== undefined) {
    updatePayload.specialists = {
      set: specialistIds.map(id => ({ id }))
    };
  }

  const updated = await db.menuItem.update({ 
    where: { id }, 
    data: updatePayload,
    include: {
      specialists: true
    }
  });
  if (customOrderTypeIds !== undefined) {
    const normalizedOtIds = normalizeIdArray(customOrderTypeIds);
    await db.$executeRawUnsafe(
      'UPDATE "MenuItem" SET "customOrderTypeIds" = $1::jsonb WHERE "id" = $2',
      JSON.stringify(normalizedOtIds),
      id
    ).catch(() => null);
    updated.customOrderTypeIds = normalizedOtIds;
  } else {
    const [enriched] = await enrichMenuItemsOrderTypes(db, [updated]);
    if (enriched) updated.customOrderTypeIds = enriched.customOrderTypeIds;
  }
  await syncGlobalSpinItem(tenantId, updated);
  return updated;
};

const toggleAvailability = async (db, id, tenantId) => {
  const item = await db.menuItem.findUnique({ where: { id } });
  if (!item) throw new ApiError(404, "Menu item not found");
  const updated = await db.menuItem.update({ where: { id }, data: { isAvailable: !item.isAvailable } });
  if (updated.spinEnabled) {
    await mainPrisma.globalSpinItem.updateMany({
      where: { tenantId, menuItemId: id },
      data: { isActive: updated.isAvailable }
    });
  }
  return updated;
};

const removeItem = async (db, id, tenantId) => {
  const item = await db.menuItem.findUnique({ where: { id } });
  if (!item) throw new ApiError(404, "Menu item not found");
  await mainPrisma.globalSpinItem.deleteMany({
    where: {
      tenantId,
      menuItemId: id
    }
  });
  return db.menuItem.delete({ where: { id } });
};

const updateCategory = async (db, id, data) => {
  const cat = await db.menuCategory.findUnique({ where: { id } });
  if (!cat) throw new ApiError(404, "Category not found");
  return db.menuCategory.update({ where: { id }, data });
};

const removeCategory = async (db, id, tenantId) => {
  const cat = await db.menuCategory.findUnique({ where: { id }, include: { items: true } });
  if (!cat) throw new ApiError(404, "Category not found");
  
  if (cat.items && cat.items.length > 0) {
    const itemIds = cat.items.map((i) => i.id);
    await mainPrisma.globalSpinItem.deleteMany({
      where: {
        tenantId,
        menuItemId: { in: itemIds }
      }
    });
    await db.menuItem.deleteMany({
      where: { categoryId: id }
    });
  }

  return db.menuCategory.delete({ where: { id } });
};

module.exports = { 
  getCategories, 
  getItems, 
  isItemAvailableAtBranch,
  createCategory, 
  updateCategory,
  removeCategory,
  createItem, 
  updateItem, 
  toggleAvailability, 
  removeItem 
};
