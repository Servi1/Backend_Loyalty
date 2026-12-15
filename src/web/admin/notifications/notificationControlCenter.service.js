const mainPrisma = require("../../../config/prisma");
const { getTenantClient } = require("../../../config/tenantManager");
const { ensureNotificationDefaultsSeeded } = require("../../../services/notificationSeed.service");

async function listTypes() {
  await ensureNotificationDefaultsSeeded();
  return mainPrisma.notificationType.findMany({
    include: { template: true, rule: true },
    orderBy: { code: "asc" },
  });
}

async function toggleType(code, enabled) {
  await ensureNotificationDefaultsSeeded();
  return mainPrisma.notificationType.update({
    where: { code },
    data: {
      enabled: Boolean(enabled),
      status: enabled ? "live" : "off",
    },
    include: { template: true, rule: true },
  });
}

async function updateTypeConfig(code, payload, updatedBy) {
  await ensureNotificationDefaultsSeeded();
  const { template = {}, rule = {}, opensScreen, priority } = payload;

  if (opensScreen || priority) {
    await mainPrisma.notificationType.update({
      where: { code },
      data: {
        ...(opensScreen ? { opensScreen } : {}),
        ...(priority ? { priority } : {}),
      },
    });
  }

  if (Object.keys(template).length > 0) {
    await mainPrisma.notificationTemplate.update({
      where: { typeCode: code },
      data: {
        ...(template.titleEn !== undefined ? { titleEn: template.titleEn } : {}),
        ...(template.bodyEn !== undefined ? { bodyEn: template.bodyEn } : {}),
        ...(template.titleAr !== undefined ? { titleAr: template.titleAr } : {}),
        ...(template.bodyAr !== undefined ? { bodyAr: template.bodyAr } : {}),
        ...(template.opensScreen !== undefined ? { opensScreen: template.opensScreen } : {}),
        ...(template.priority !== undefined ? { priority: template.priority } : {}),
        updatedBy: updatedBy || "Super Admin",
      },
    });
  }

  if (Object.keys(rule).length > 0) {
    await mainPrisma.notificationRule.update({
      where: { typeCode: code },
      data: {
        ...(rule.timingMode !== undefined ? { timingMode: rule.timingMode } : {}),
        ...(rule.offsetValue !== undefined ? { offsetValue: Number(rule.offsetValue) } : {}),
        ...(rule.offsetUnit !== undefined ? { offsetUnit: rule.offsetUnit } : {}),
        ...(rule.respectQuietHours !== undefined ? { respectQuietHours: Boolean(rule.respectQuietHours) } : {}),
        ...(rule.saveToInbox !== undefined ? { saveToInbox: Boolean(rule.saveToInbox) } : {}),
        ...(rule.conditions !== undefined ? { conditions: rule.conditions } : {}),
      },
    });
  }

  return mainPrisma.notificationType.findUnique({
    where: { code },
    include: { template: true, rule: true },
  });
}

async function getSettings() {
  await ensureNotificationDefaultsSeeded();
  return mainPrisma.notificationSettings.findUnique({ where: { id: "default" } });
}

async function updateSettings(data) {
  await ensureNotificationDefaultsSeeded();
  const allowed = {};
  const strFields = ["quietFrom", "quietTo", "permissionMoment"];
  const intFields = ["prayerPauseMin", "geofenceM", "dwellMin", "branchCooldownDays", "campaignCooldownDays", "inboxDays"];
  const boolFields = ["prayerPauseOn", "ordersIgnoreQuiet", "openOnly"];

  for (const f of strFields) if (data[f] !== undefined) allowed[f] = String(data[f]);
  for (const f of intFields) if (data[f] !== undefined) allowed[f] = Number(data[f]);
  for (const f of boolFields) if (data[f] !== undefined) allowed[f] = Boolean(data[f]);
  if (data.defaultsJson !== undefined) allowed.defaultsJson = data.defaultsJson;

  return mainPrisma.notificationSettings.update({
    where: { id: "default" },
    data: allowed,
  });
}

async function getLogs({ typeCode, result, limit = 100 } = {}) {
  const where = {};
  if (typeCode) where.typeCode = typeCode;
  if (result) where.result = result;

  const [logs, grouped] = await Promise.all([
    mainPrisma.notificationLog.findMany({
      where,
      orderBy: { sentAt: "desc" },
      take: Math.min(200, Number(limit) || 100),
    }),
    mainPrisma.notificationLog.groupBy({
      by: ["result"],
      _count: { _all: true },
    }),
  ]);

  const stats = grouped.reduce((acc, g) => {
    acc[g.result] = g._count._all;
    return acc;
  }, {});

  return { logs, stats };
}

async function getTreeData() {
  await ensureNotificationDefaultsSeeded();

  const [types, settings, tenants, brandOverrides, branchOverrides] = await Promise.all([
    mainPrisma.notificationType.findMany({
      include: { template: true, rule: true },
      orderBy: { code: "asc" },
    }),
    mainPrisma.notificationSettings.findUnique({ where: { id: "default" } }),
    mainPrisma.tenant.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        nameAr: true,
        slug: true,
        dbUrl: true,
        subCustomerNearStore: true,
      },
      orderBy: { name: "asc" },
    }),
    mainPrisma.brandNotificationOverride.findMany(),
    mainPrisma.branchNotificationOverride.findMany(),
  ]);

  const brands = await Promise.all(
    tenants.map(async (t) => {
      let branches = [];
      if (t.dbUrl) {
        try {
          const tenantDb = getTenantClient(t.dbUrl);
          branches = await tenantDb.branch.findMany({
            select: { id: true, name: true, nameAr: true, isOpen: true },
            orderBy: { name: "asc" },
          });
        } catch {
          branches = [];
        }
      }
      return {
        id: t.id,
        name: t.name,
        nameAr: t.nameAr,
        slug: t.slug,
        subCustomerNearStore: Boolean(t.subCustomerNearStore),
        branches,
      };
    })
  );

  return { types, settings, brands, brandOverrides, branchOverrides };
}

function pickOverrideFields(data) {
  const out = {};
  if (data.enabled !== undefined) out.enabled = data.enabled === null ? null : Boolean(data.enabled);
  if (data.offsetValue !== undefined) out.offsetValue = data.offsetValue === null ? null : Number(data.offsetValue);
  if (data.offsetUnit !== undefined) out.offsetUnit = data.offsetUnit || null;
  if (data.titleEn !== undefined) out.titleEn = data.titleEn || null;
  if (data.bodyEn !== undefined) out.bodyEn = data.bodyEn || null;
  if (data.titleAr !== undefined) out.titleAr = data.titleAr || null;
  if (data.bodyAr !== undefined) out.bodyAr = data.bodyAr || null;
  if (data.geofenceM !== undefined) out.geofenceM = data.geofenceM === null ? null : Number(data.geofenceM);
  if (data.dwellMin !== undefined) out.dwellMin = data.dwellMin === null ? null : Number(data.dwellMin);
  if (data.branchCooldownDays !== undefined) out.branchCooldownDays = data.branchCooldownDays === null ? null : Number(data.branchCooldownDays);
  if (data.openOnly !== undefined) out.openOnly = data.openOnly === null ? null : Boolean(data.openOnly);
  return out;
}

async function upsertBrandOverride(payload, updatedBy) {
  const { tenantId, typeCode, ...rest } = payload;
  const fields = pickOverrideFields(rest);
  return mainPrisma.brandNotificationOverride.upsert({
    where: { tenantId_typeCode: { tenantId, typeCode } },
    update: { ...fields, updatedBy: updatedBy || "Super Admin" },
    create: { tenantId, typeCode, ...fields, updatedBy: updatedBy || "Super Admin" },
  });
}

async function deleteBrandOverride(tenantId, typeCode) {
  await mainPrisma.brandNotificationOverride.deleteMany({
    where: { tenantId, typeCode },
  });
  return { deleted: true };
}

async function upsertBranchOverride(payload, updatedBy) {
  const { tenantId, branchId, typeCode, ...rest } = payload;
  const fields = pickOverrideFields(rest);
  return mainPrisma.branchNotificationOverride.upsert({
    where: { tenantId_branchId_typeCode: { tenantId, branchId, typeCode } },
    update: { ...fields, updatedBy: updatedBy || "Super Admin" },
    create: { tenantId, branchId, typeCode, ...fields, updatedBy: updatedBy || "Super Admin" },
  });
}

async function deleteBranchOverride(tenantId, branchId, typeCode) {
  await mainPrisma.branchNotificationOverride.deleteMany({
    where: { tenantId, branchId, typeCode },
  });
  return { deleted: true };
}

module.exports = {
  listTypes,
  toggleType,
  updateTypeConfig,
  getSettings,
  updateSettings,
  getLogs,
  getTreeData,
  upsertBrandOverride,
  deleteBrandOverride,
  upsertBranchOverride,
  deleteBranchOverride,
};
