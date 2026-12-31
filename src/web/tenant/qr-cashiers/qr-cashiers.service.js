const ApiError = require("../../../utils/ApiError");
const { enableOrderTypeForAllMenuItems } = require("../../../utils/menuOrderTypeHelper");

const getAll = async (db, branchId) => {
  const where = {};
  if (branchId) {
    where.branchId = branchId;
  }

  const list = await db.qrCashier.findMany({
    where,
    include: {
      branch: true
    },
    orderBy: {
      createdAt: "desc"
    }
  });
  let statusMap = new Map();
  try {
    const rows = await db.$queryRawUnsafe('SELECT "id", "status" FROM "QrCashier"');
    statusMap = new Map(rows.map((r) => [r.id, r.status || "free"]));
  } catch (_) {}
  return list.map((c) => ({ ...c, status: c.status || statusMap.get(c.id) || "free" }));
};

const create = async (db, data) => {
  const branch = await db.branch.findUnique({ where: { id: data.branchId } });
  if (!branch) throw new ApiError(404, "Branch not found");
  if (branch.qrEnabled === false) {
    throw new ApiError(400, "QR Cashier feature is deactivated for this branch via Super Admin Billing.");
  }

  // Auto generate unique qrCode string if not provided
  const qrCode = data.qrCode || `cashier_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const desiredStatus = ["free", "busy", "closed"].includes(String(data.status || "").toLowerCase())
    ? String(data.status).toLowerCase()
    : "free";

  const created = await db.qrCashier.create({
    data: {
      name: data.name,
      isActive: data.isActive !== undefined ? data.isActive : true,
      qrCode,
      branchId: data.branchId
    },
    include: {
      branch: true
    }
  });
  try {
    await db.$executeRawUnsafe('UPDATE "QrCashier" SET "status" = $1 WHERE "id" = $2', desiredStatus, created.id);
  } catch (_) {}
  created.status = desiredStatus;

  await enableOrderTypeForAllMenuItems(db, /take[\s_-]*away/i, /pickup|pick[\s_-]*up/i);

  return created;
};

const update = async (db, id, data) => {
  const qrCashier = await db.qrCashier.findUnique({ where: { id } });
  if (!qrCashier) throw new ApiError(404, "QR Cashier not found");

  const { status: nextStatusRaw, ...rest } = data;
  let nextStatus = undefined;
  if (nextStatusRaw !== undefined) {
    const norm = String(nextStatusRaw).toLowerCase();
    if (!["free", "busy", "closed"].includes(norm)) {
      throw new ApiError(400, "Invalid QR Cashier status");
    }
    nextStatus = norm;
  }

  const updated = Object.keys(rest).length > 0
    ? await db.qrCashier.update({
        where: { id },
        data: rest,
        include: { branch: true },
      })
    : await db.qrCashier.findUnique({ where: { id }, include: { branch: true } });

  if (nextStatus !== undefined) {
    try {
      await db.$executeRawUnsafe('UPDATE "QrCashier" SET "status" = $1 WHERE "id" = $2', nextStatus, id);
    } catch (_) {}
    updated.status = nextStatus;
  }
  return updated;
};

const remove = async (db, id) => {
  const qrCashier = await db.qrCashier.findUnique({ where: { id } });
  if (!qrCashier) throw new ApiError(404, "QR Cashier not found");
  return db.qrCashier.delete({ where: { id } });
};

module.exports = {
  getAll,
  create,
  update,
  remove,
};
