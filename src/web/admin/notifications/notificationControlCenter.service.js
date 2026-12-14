const mainPrisma = require("../../../config/prisma");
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

module.exports = {
  listTypes,
  toggleType,
  updateTypeConfig,
  getSettings,
  updateSettings,
  getLogs,
};
