const ApiError = require("../../../utils/ApiError");

const getAll = async (db) => {
  const branches = await db.branch.findMany({
    include: {
      locationGroup: true,
      customPaymentTypes: true,
      customOrderTypes: true,
      _count: { select: { tables: true, orders: true, staff: true, posDevices: true, kdsDevices: true } }
    }
  });
  try {
    const extraRows = await db.$queryRawUnsafe('SELECT "id", "prepExtraTime", "autoAcceptOrders", "autoAcceptAppOrders", "autoAcceptQrTable", "autoAcceptQrCashier" FROM "Branch"');
    const extraMap = new Map(extraRows.map(r => [r.id, r]));
    branches.forEach(b => {
      const row = extraMap.get(b.id);
      b.prepExtraTime = Number(row?.prepExtraTime) || 0;
      b.autoAcceptOrders = Boolean(row?.autoAcceptOrders ?? b.autoAcceptOrders);
      b.autoAcceptAppOrders = Boolean(row?.autoAcceptAppOrders ?? b.autoAcceptAppOrders);
      b.autoAcceptQrTable = Boolean(row?.autoAcceptQrTable ?? b.autoAcceptQrTable);
      b.autoAcceptQrCashier = Boolean(row?.autoAcceptQrCashier ?? b.autoAcceptQrCashier);
    });
  } catch (e) {
    branches.forEach(b => {
      b.prepExtraTime = Number(b.prepExtraTime) || 0;
      b.autoAcceptOrders = Boolean(b.autoAcceptOrders);
      b.autoAcceptAppOrders = Boolean(b.autoAcceptAppOrders);
      b.autoAcceptQrTable = Boolean(b.autoAcceptQrTable);
      b.autoAcceptQrCashier = Boolean(b.autoAcceptQrCashier);
    });
  }
  return branches;
};

const getById = async (db, id) => {
  const branch = await db.branch.findUnique({
    where: { id },
    include: {
      tables: true,
      staff: true,
      posDevices: true,
      kdsDevices: true,
      qrCashiers: true,
      locationGroup: true,
      customPaymentTypes: true,
      customOrderTypes: true
    }
  });
  if (!branch) throw new ApiError(404, "Branch not found");
  try {
    const [extraRow] = await db.$queryRawUnsafe('SELECT "prepExtraTime", "autoAcceptOrders", "autoAcceptAppOrders", "autoAcceptQrTable", "autoAcceptQrCashier" FROM "Branch" WHERE "id" = $1', id);
    if (extraRow && extraRow.prepExtraTime !== undefined) {
      branch.prepExtraTime = Number(extraRow.prepExtraTime) || 0;
    } else {
      branch.prepExtraTime = Number(branch.prepExtraTime) || 0;
    }
    branch.autoAcceptOrders = Boolean(extraRow?.autoAcceptOrders ?? branch.autoAcceptOrders);
    branch.autoAcceptAppOrders = Boolean(extraRow?.autoAcceptAppOrders ?? branch.autoAcceptAppOrders);
    branch.autoAcceptQrTable = Boolean(extraRow?.autoAcceptQrTable ?? branch.autoAcceptQrTable);
    branch.autoAcceptQrCashier = Boolean(extraRow?.autoAcceptQrCashier ?? branch.autoAcceptQrCashier);
  } catch (e) {
    branch.prepExtraTime = Number(branch.prepExtraTime) || 0;
    branch.autoAcceptOrders = Boolean(branch.autoAcceptOrders);
    branch.autoAcceptAppOrders = Boolean(branch.autoAcceptAppOrders);
    branch.autoAcceptQrTable = Boolean(branch.autoAcceptQrTable);
    branch.autoAcceptQrCashier = Boolean(branch.autoAcceptQrCashier);
  }
  return branch;
};

const create = async (db, data) => {
  const { customPaymentTypeIds, customOrderTypeIds, prepExtraTime, ...rest } = data;
  const insertData = { ...rest };

  if (!insertData.locationGroupId || insertData.locationGroupId === "none") {
    throw new ApiError(400, "Location Group is required");
  }
  if (!Array.isArray(customOrderTypeIds) || customOrderTypeIds.length === 0) {
    throw new ApiError(400, "At least one Order Type must be selected");
  }
  if (!Array.isArray(customPaymentTypeIds) || customPaymentTypeIds.length === 0) {
    throw new ApiError(400, "At least one Payment Method must be selected");
  }

  if (!insertData.imageUrl) {
    const existingBranchWithImage = await db.branch.findFirst({
      where: { imageUrl: { not: null } },
      select: { imageUrl: true }
    });
    if (existingBranchWithImage?.imageUrl) {
      insertData.imageUrl = existingBranchWithImage.imageUrl;
    }
  }
  
  const initSub = (field, subField) => {
    if (insertData[field] === true) {
      insertData[subField] = new Date();
    } else if (insertData[field] === false) {
      insertData[subField] = null;
    }
  };

  initSub("tablesEnabled", "tablesSubscribedAt");
  initSub("posEnabled", "posSubscribedAt");
  initSub("qrEnabled", "qrSubscribedAt");
  initSub("kdsEnabled", "kdsSubscribedAt");
  initSub("cdsEnabled", "cdsSubscribedAt");
  initSub("pagerEnabled", "pagerSubscribedAt");
  initSub("appServiEnabled", "appServiSubscribedAt");

  const relations = {};
  if (Array.isArray(customPaymentTypeIds)) {
    relations.customPaymentTypes = {
      connect: customPaymentTypeIds.map(id => ({ id }))
    };
  }
  if (Array.isArray(customOrderTypeIds)) {
    relations.customOrderTypes = {
      connect: customOrderTypeIds.map(id => ({ id }))
    };
  }

  const created = await db.branch.create({
    data: {
      ...insertData,
      ...relations
    },
    include: {
      locationGroup: true,
      customPaymentTypes: true,
      customOrderTypes: true
    }
  });

  if (prepExtraTime !== undefined) {
    const extraVal = Number(prepExtraTime) || 0;
    await db.$executeRawUnsafe('UPDATE "Branch" SET "prepExtraTime" = $1 WHERE "id" = $2', extraVal, created.id).catch(() => null);
    created.prepExtraTime = extraVal;
  }

  return created;
};

const update = async (db, id, data) => {
  const current = await getById(db, id);
  const {
    customPaymentTypeIds,
    customOrderTypeIds,
    prepExtraTime,
    autoAcceptOrders,
    autoAcceptAppOrders,
    autoAcceptQrTable,
    autoAcceptQrCashier,
    locationGroupId,
    ...rest
  } = data;
  const updatedData = { ...rest };

  if (data.name !== undefined) {
    if (!locationGroupId || locationGroupId === "none") {
      throw new ApiError(400, "Location Group is required");
    }
  }
  if (customOrderTypeIds !== undefined && (!Array.isArray(customOrderTypeIds) || customOrderTypeIds.length === 0)) {
    throw new ApiError(400, "At least one Order Type must be selected");
  }
  if (customPaymentTypeIds !== undefined && (!Array.isArray(customPaymentTypeIds) || customPaymentTypeIds.length === 0)) {
    throw new ApiError(400, "At least one Payment Method must be selected");
  }

  const checkToggle = (field, subField) => {
    if (data[field] !== undefined && data[field] !== current[field]) {
      if (data[field] === true) {
        updatedData[subField] = new Date();
      } else {
        updatedData[subField] = null;
      }
    }
  };

  checkToggle("tablesEnabled", "tablesSubscribedAt");
  checkToggle("posEnabled", "posSubscribedAt");
  checkToggle("qrEnabled", "qrSubscribedAt");
  checkToggle("kdsEnabled", "kdsSubscribedAt");
  checkToggle("cdsEnabled", "cdsSubscribedAt");
  checkToggle("pagerEnabled", "pagerSubscribedAt");
  checkToggle("appServiEnabled", "appServiSubscribedAt");

  const relations = {};
  if (locationGroupId !== undefined) {
    relations.locationGroup =
      locationGroupId && locationGroupId !== "none"
        ? { connect: { id: locationGroupId } }
        : { disconnect: true };
  }
  if (customPaymentTypeIds !== undefined) {
    relations.customPaymentTypes = {
      set: Array.isArray(customPaymentTypeIds) ? customPaymentTypeIds.map(id => ({ id })) : []
    };
  }
  if (customOrderTypeIds !== undefined) {
    relations.customOrderTypes = {
      set: Array.isArray(customOrderTypeIds) ? customOrderTypeIds.map(id => ({ id })) : []
    };
  }

  const updated = await db.branch.update({
    where: { id },
    data: {
      ...updatedData,
      ...relations
    },
    include: {
      tables: true,
      staff: true,
      locationGroup: true,
      customPaymentTypes: true,
      customOrderTypes: true
    }
  });

  if (typeof updatedData.isOpen === "boolean" && current.isOpen !== updated.isOpen) {
    const notificationHooks = require("../../../services/notificationHooks.service");
    notificationHooks.onBranchOpenToggled(updated, {
      tenantId: current.tenantId || db.tenantId || null,
      previousIsOpen: current.isOpen,
      nextIsOpen: updated.isOpen,
    }).catch(() => {});
  }

  if (prepExtraTime !== undefined) {
    const extraVal = Number(prepExtraTime) || 0;
    await db.$executeRawUnsafe('UPDATE "Branch" SET "prepExtraTime" = $1 WHERE "id" = $2', extraVal, id).catch(() => null);
    updated.prepExtraTime = extraVal;
  } else {
    updated.prepExtraTime = current.prepExtraTime || 0;
  }

  if (autoAcceptOrders !== undefined) {
    const autoAcceptVal = Boolean(autoAcceptOrders);
    await db.$executeRawUnsafe('UPDATE "Branch" SET "autoAcceptOrders" = $1 WHERE "id" = $2', autoAcceptVal, id).catch(() => null);
    updated.autoAcceptOrders = autoAcceptVal;
  } else {
    updated.autoAcceptOrders = Boolean(current.autoAcceptOrders);
  }

  const updateBoolField = async (fieldName, val) => {
    if (val !== undefined) {
      const boolVal = Boolean(val);
      await db.$executeRawUnsafe(`UPDATE "Branch" SET "${fieldName}" = $1 WHERE "id" = $2`, boolVal, id).catch(() => null);
      updated[fieldName] = boolVal;
    } else {
      updated[fieldName] = Boolean(current[fieldName]);
    }
  };

  await updateBoolField("autoAcceptAppOrders", autoAcceptAppOrders);
  await updateBoolField("autoAcceptQrTable", autoAcceptQrTable);
  await updateBoolField("autoAcceptQrCashier", autoAcceptQrCashier);

  return updated;
};

const remove = async (db, id) => {
  await getById(db, id);
  return db.branch.delete({ where: { id } });
};

const bulkUpdate = async (db, ids, data) => {
  return db.branch.updateMany({ where: { id: { in: ids } }, data });
};

module.exports = { getAll, getById, create, update, remove, bulkUpdate };
