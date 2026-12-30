/**
 * App Menu Service
 *
 * getMenu        — all categories with their available items (sorted)
 * getItem        — single item detail
 * getBranches    — all active branches with open status
 */

const ApiError = require("../../utils/ApiError");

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

const isItemAvailableForOrderType = (item, customOrderTypeId) => {
  if (!customOrderTypeId) return true;
  let otIds = [];
  if (Array.isArray(item.customOrderTypeIds)) {
    otIds = item.customOrderTypeIds;
  } else if (typeof item.customOrderTypeIds === "string") {
    try {
      const parsed = JSON.parse(item.customOrderTypeIds);
      if (Array.isArray(parsed)) otIds = parsed;
    } catch (e) {}
  }
  if (otIds.length > 0) {
    return otIds.includes(customOrderTypeId);
  }
  return true;
};

// ─── getMenu ──────────────────────────────────────────────────────────────────

const getMenu = async (db, branchId = null, customOrderTypeId = null) => {
  let branchOrderTypeAllowed = true;
  if (branchId && customOrderTypeId) {
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      include: { customOrderTypes: true },
    });
    if (branch) {
      const matched = (branch.customOrderTypes || []).find((ot) => ot.id === customOrderTypeId);
      if (!matched || !matched.isActive) {
        branchOrderTypeAllowed = false;
      }
    }
  }

  const categories = await db.menuCategory.findMany({
    orderBy: { order: "asc" },
    select: {
      id: true,
      name: true,
      nameAr: true,
      imageUrl: true,
      iconUrl: true,
      order: true,
      items: {
        where: { isAvailable: true },
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          nameAr: true,
          description: true,
          descriptionAr: true,
          price: true,
          wasPrice: true,
          fromPrice: true,
          minutes: true,
          includes: true,
          imageUrl: true,
          isAvailable: true,
          categoryId: true,
          createdAt: true,
          updatedAt: true,
          isChefPick: true,
          rating: true,
          modifiers: true,
          prepTime: true,
          branchId: true,
          branchIds: true,
          customOrderTypeIds: true,
          specialists: {
            include: {
              schedules: true
            }
          }
        }
      },
    },
  });
  let unavailableMap = new Map();
  if (branchId) {
    try {
      const rows = await db.$queryRawUnsafe('SELECT "id", "unavailableBranchIds" FROM "MenuItem"');
      for (const r of rows) {
        let arr = [];
        if (Array.isArray(r.unavailableBranchIds)) arr = r.unavailableBranchIds;
        else if (typeof r.unavailableBranchIds === "string") {
          try { const p = JSON.parse(r.unavailableBranchIds); if (Array.isArray(p)) arr = p; } catch {}
        }
        unavailableMap.set(r.id, arr);
      }
    } catch (_) {}
  }

  return categories.map((cat) => ({
    ...cat,
    items: branchOrderTypeAllowed
      ? (cat.items || [])
          .filter((item) => {
            if (!isItemAvailableAtBranch(item, branchId) || !isItemAvailableForOrderType(item, customOrderTypeId)) return false;
            if (branchId && (unavailableMap.get(item.id) || []).includes(branchId)) return false;
            return true;
          })
          .map((item) => ({
            ...item,
            nameAr: item.nameAr || null,
            descriptionAr: item.descriptionAr || null,
          }))
      : [],
  }));
};

// ─── getItem ──────────────────────────────────────────────────────────────────

const getItem = async (db, itemId) => {
  const item = await db.menuItem.findUnique({
    where: { id: itemId },
    include: { category: true },
  });
  if (!item) throw new ApiError(404, "Menu item not found");
  return item;
};

module.exports = { getMenu, getItem };
