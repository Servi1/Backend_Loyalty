const mainPrisma = require("../config/prisma");
const firebaseConfig = require("../config/firebase");
const { ensureNotificationDefaultsSeeded } = require("./notificationSeed.service");

function interpolate(text, vars = {}) {
  if (!text) return "";
  return String(text).replace(/\{(\w+)\}/g, (_, key) => {
    const val = vars[key];
    return val !== undefined && val !== null ? String(val) : "";
  });
}

function computeOffsetMs(value, unit) {
  const n = Math.max(0, Number(value || 0));
  if (unit === "hours") return n * 60 * 60 * 1000;
  if (unit === "days") return n * 24 * 60 * 60 * 1000;
  return n * 60 * 1000;
}

function isInQuietHours(quietFrom, quietTo, now = new Date()) {
  if (!quietFrom || !quietTo) return false;
  const riyadhTime = now.toLocaleTimeString("en-GB", {
    timeZone: "Asia/Riyadh",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
  const [curH, curM] = riyadhTime.split(":").map(Number);
  const [fromH, fromM] = quietFrom.split(":").map(Number);
  const [toH, toM] = quietTo.split(":").map(Number);
  const cur = curH * 60 + curM;
  const from = fromH * 60 + fromM;
  const to = toH * 60 + toM;

  if (from === to) return false;
  if (from < to) return cur >= from && cur < to;
  return cur >= from || cur < to;
}

function nextQuietEnd(quietTo, now = new Date()) {
  const [toH, toM] = String(quietTo || "09:00").split(":").map(Number);
  const next = new Date(now.getTime());
  // Approximate next occurrence in UTC+3 (Asia/Riyadh)
  const riyadhNow = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Riyadh" }));
  const targetRiyadh = new Date(riyadhNow.getTime());
  targetRiyadh.setHours(toH || 9, toM || 0, 0, 0);
  if (targetRiyadh <= riyadhNow) {
    targetRiyadh.setDate(targetRiyadh.getDate() + 1);
  }
  const diffMs = targetRiyadh.getTime() - riyadhNow.getTime();
  return new Date(next.getTime() + diffMs);
}

function isUserOptedIn(user, settingCategory) {
  if (!user) return false;
  if (settingCategory === "orders") return user.notifOrders !== false;
  if (settingCategory === "account") return user.notifAccount !== false;
  if (settingCategory === "rewards") return user.notifRewards !== false;
  if (settingCategory === "offers") return Boolean(user.notifOffers);
  if (settingCategory === "nearby") return Boolean(user.notifNearby);
  return true;
}

async function resolveEffectiveConfig(type, brandId, branchId) {
  const [brandOv, branchOv] = await Promise.all([
    brandId
      ? mainPrisma.brandNotificationOverride.findUnique({
          where: { tenantId_typeCode: { tenantId: brandId, typeCode: type.code } },
        })
      : null,
    brandId && branchId
      ? mainPrisma.branchNotificationOverride.findUnique({
          where: { tenantId_branchId_typeCode: { tenantId: brandId, branchId, typeCode: type.code } },
        })
      : null,
  ]);

  const pick = (branchVal, brandVal, globalVal) =>
    branchVal !== null && branchVal !== undefined
      ? branchVal
      : brandVal !== null && brandVal !== undefined
      ? brandVal
      : globalVal;

  return {
    enabled: pick(branchOv?.enabled, brandOv?.enabled, type.enabled && type.status === "live"),
    offsetValue: pick(branchOv?.offsetValue, brandOv?.offsetValue, type.rule?.offsetValue ?? 10),
    offsetUnit: pick(branchOv?.offsetUnit, brandOv?.offsetUnit, type.rule?.offsetUnit ?? "minutes"),
    titleEn: pick(branchOv?.titleEn, brandOv?.titleEn, type.template?.titleEn || ""),
    bodyEn: pick(branchOv?.bodyEn, brandOv?.bodyEn, type.template?.bodyEn || ""),
    titleAr: pick(branchOv?.titleAr, brandOv?.titleAr, type.template?.titleAr || ""),
    bodyAr: pick(branchOv?.bodyAr, brandOv?.bodyAr, type.template?.bodyAr || ""),
  };
}

async function scheduleCartReminder(customerId, brandId, itemName, branchId = null) {
  if (!customerId) return null;
  await ensureNotificationDefaultsSeeded();

  const type = await mainPrisma.notificationType.findUnique({
    where: { code: "4.1" },
    include: { rule: true, template: true },
  });

  if (!type) return null;
  const eff = await resolveEffectiveConfig(type, brandId, branchId);
  if (!eff.enabled) return null;

  const delayMs = computeOffsetMs(eff.offsetValue, eff.offsetUnit);
  const sendAt = new Date(Date.now() + delayMs);

  // Reset any existing pending 4.1 / 4.2 for this customer
  await mainPrisma.scheduledNotificationSend.updateMany({
    where: {
      customerId,
      typeCode: { in: ["4.1", "4.2"] },
      status: "pending",
    },
    data: { status: "cancelled" },
  });

  return mainPrisma.scheduledNotificationSend.create({
    data: {
      customerId,
      typeCode: "4.1",
      entityType: "cart",
      entityId: brandId || null,
      payloadJson: { brandId: brandId || null, branchId: branchId || null, item: itemName || "" },
      sendAt,
      status: "pending",
    },
  });
}

async function cancelCartReminders(customerId) {
  if (!customerId) return;
  await mainPrisma.scheduledNotificationSend.updateMany({
    where: {
      customerId,
      typeCode: { in: ["4.1", "4.2"] },
      status: "pending",
    },
    data: { status: "cancelled" },
  });
}

async function logAndSaveInbox({ customerId, typeCode, platform, language, titleEn, bodyEn, titleAr, bodyAr, opensScreen, entityId, result, failReason, saveToInbox, inboxDays }) {
  const isAr = language === "ar";
  await mainPrisma.notificationLog.create({
    data: {
      customerId: customerId || null,
      typeCode: typeCode || null,
      sourceType: "push",
      platform: platform || null,
      language: language || "en",
      title: isAr ? titleAr : titleEn,
      body: isAr ? bodyAr : bodyEn,
      result,
      failReason: failReason || null,
    },
  });

  if (saveToInbox && customerId && (result === "sent" || result === "delivered")) {
    const expiresAt = new Date(Date.now() + Math.max(1, Number(inboxDays || 30)) * 24 * 60 * 60 * 1000);
    await mainPrisma.inAppInbox.create({
      data: {
        customerId,
        typeCode: typeCode || null,
        titleEn: titleEn || "",
        bodyEn: bodyEn || "",
        titleAr: titleAr || "",
        bodyAr: bodyAr || "",
        opensScreen: opensScreen || null,
        entityId: entityId || null,
        expiresAt,
      },
    });
  }
}

async function processDueScheduledSends() {
  await ensureNotificationDefaultsSeeded();
  const now = new Date();

  const due = await mainPrisma.scheduledNotificationSend.findMany({
    where: { status: "pending", sendAt: { lte: now } },
    take: 100,
  });

  if (!due.length) return;

  const settings = await mainPrisma.notificationSettings.findUnique({ where: { id: "default" } });

  for (const job of due) {
    try {
      const type = await mainPrisma.notificationType.findUnique({
        where: { code: job.typeCode },
        include: { template: true, rule: true },
      });

      if (!type || !type.enabled || type.status !== "live" || !type.template) {
        await mainPrisma.scheduledNotificationSend.update({
          where: { id: job.id },
          data: { status: "skipped" },
        });
        continue;
      }

      const user = await mainPrisma.appUser.findUnique({
        where: { id: job.customerId },
      });

      if (!user || user.isDelete) {
        await mainPrisma.scheduledNotificationSend.update({
          where: { id: job.id },
          data: { status: "skipped" },
        });
        continue;
      }

      // Cart-specific guard: skip if cart is now empty
      if (job.typeCode === "4.1" || job.typeCode === "4.2") {
        const cartItems = await mainPrisma.cartItem.findMany({
          where: { appUserId: user.id },
          orderBy: { createdAt: "desc" },
        });
        if (!cartItems.length) {
          await mainPrisma.scheduledNotificationSend.update({
            where: { id: job.id },
            data: { status: "cancelled" },
          });
          continue;
        }
      }

      // Order/Booking/Review guards: cancel if order is no longer eligible
      if (["1.4", "1.11", "1.12", "2.2", "2.3", "9.1"].includes(job.typeCode) && job.entityId) {
        const mainOrd = await mainPrisma.order.findUnique({
          where: { id: job.entityId },
          select: { status: true, reviewed: true },
        }).catch(() => null);
        if (mainOrd) {
          const st = (mainOrd.status || "").toUpperCase();
          const shouldCancel =
            (job.typeCode === "9.1" && (mainOrd.reviewed || st !== "COMPLETED")) ||
            (["1.4", "1.11", "2.2", "2.3"].includes(job.typeCode) && ["COMPLETED", "CANCELLED", "REJECTED", "REFUNDED"].includes(st)) ||
            (job.typeCode === "1.12" && st !== "READY");
          if (shouldCancel) {
            await mainPrisma.scheduledNotificationSend.update({
              where: { id: job.id },
              data: { status: "cancelled" },
            });
            continue;
          }
        }
      }

      if (!isUserOptedIn(user, type.settingCategory)) {
        await mainPrisma.scheduledNotificationSend.update({
          where: { id: job.id },
          data: { status: "skipped" },
        });
        await logAndSaveInbox({
          customerId: user.id,
          typeCode: type.code,
          language: user.language,
          titleEn: type.template.titleEn,
          bodyEn: type.template.bodyEn,
          titleAr: type.template.titleAr,
          bodyAr: type.template.bodyAr,
          result: "skipped",
          failReason: "Customer opted out",
          saveToInbox: false,
        });
        continue;
      }

      const respectQuiet = type.rule?.respectQuietHours !== false;
      const ignoreQuietForCategory =
        settings?.ordersIgnoreQuiet && (type.settingCategory === "orders" || type.settingCategory === "account");

      if (respectQuiet && !ignoreQuietForCategory && settings && isInQuietHours(settings.quietFrom, settings.quietTo, now)) {
        const nextAt = nextQuietEnd(settings.quietTo, now);
        await mainPrisma.scheduledNotificationSend.update({
          where: { id: job.id },
          data: { sendAt: nextAt },
        });
        await logAndSaveInbox({
          customerId: user.id,
          typeCode: type.code,
          language: user.language,
          titleEn: type.template.titleEn,
          bodyEn: type.template.bodyEn,
          titleAr: type.template.titleAr,
          bodyAr: type.template.bodyAr,
          result: "held",
          failReason: "Quiet hours",
          saveToInbox: false,
        });
        continue;
      }

      const payload = job.payloadJson || {};
      const eff = await resolveEffectiveConfig(type, payload.brandId || job.entityId, payload.branchId || null);
      if (!eff.enabled) {
        await mainPrisma.scheduledNotificationSend.update({
          where: { id: job.id },
          data: { status: "skipped" },
        });
        continue;
      }

      let brandName = "SERVI";
      let brandNameAr = "سيرفي";
      if (payload.brandId || job.entityId) {
        const tenant = await mainPrisma.tenant.findUnique({
          where: { id: payload.brandId || job.entityId },
          select: { name: true, nameAr: true },
        });
        if (tenant) {
          brandName = tenant.name || brandName;
          brandNameAr = tenant.nameAr || tenant.name || brandNameAr;
        }
      }

      const varsEn = {
        brand: brandName,
        item: payload.item || "your order",
        customer_first_name: user.name || "",
        ...(payload.varsEn || {}),
      };
      const varsAr = {
        brand: brandNameAr,
        item: payload.item || "طلبك",
        customer_first_name: user.name || "",
        ...(payload.varsAr || {}),
      };

      const titleEn = interpolate(eff.titleEn, varsEn);
      const bodyEn = interpolate(eff.bodyEn, varsEn);
      const titleAr = interpolate(eff.titleAr, varsAr);
      const bodyAr = interpolate(eff.bodyAr, varsAr);

      const isAr = user.language === "ar";
      const title = isAr ? titleAr : titleEn;
      const body = isAr ? bodyAr : bodyEn;

      let result = "failed";
      let failReason = null;

      if (!user.fcmToken) {
        failReason = "No FCM token";
      } else if (!firebaseConfig.firebaseInitialized) {
        failReason = "Firebase not initialized";
      } else {
        try {
          await firebaseConfig.sendPushToUser(user.fcmToken, {
            title,
            body,
            data: {
              typeCode: type.code,
              opensScreen: type.template.opensScreen || type.opensScreen,
              brandId: String(payload.brandId || job.entityId || ""),
              branchId: String(payload.branchId || ""),
              entityId: String(job.entityId || ""),
              ...(payload.extraData || {}),
            },
          });
          result = "sent";
        } catch (err) {
          failReason = err.message || "FCM send error";
        }
      }

      await mainPrisma.scheduledNotificationSend.update({
        where: { id: job.id },
        data: { status: result === "sent" ? "sent" : "skipped" },
      });

      await logAndSaveInbox({
        customerId: user.id,
        typeCode: type.code,
        language: user.language,
        titleEn,
        bodyEn,
        titleAr,
        bodyAr,
        opensScreen: type.template.opensScreen || type.opensScreen,
        entityId: payload.brandId || job.entityId || null,
        result,
        failReason,
        saveToInbox: type.rule?.saveToInbox !== false,
        inboxDays: settings?.inboxDays || 30,
      });

      // Schedule follow-up reminder (e.g. 4.2 after 24h) if configured
      if (result === "sent" && Array.isArray(type.rule?.reminders) && type.rule.reminders.length > 0) {
        const rem = type.rule.reminders[0];
        if (rem && rem.templateCode) {
          const remMs = computeOffsetMs(rem.delayValue || 24, rem.delayUnit || "hours");
          await mainPrisma.scheduledNotificationSend.create({
            data: {
              customerId: user.id,
              typeCode: rem.templateCode,
              entityType: job.entityType,
              entityId: job.entityId,
              payloadJson: payload,
              sendAt: new Date(Date.now() + remMs),
              status: "pending",
            },
          });
        }
      }
    } catch (err) {
      console.error(`[NotificationEngine] Failed job ${job.id}:`, err.message);
    }
  }
}

async function getAppConfig() {
  await ensureNotificationDefaultsSeeded();

  const [settings, nearbyTypes, subscribedTenants, brandOverrides, branchOverrides] = await Promise.all([
    mainPrisma.notificationSettings.findUnique({ where: { id: "default" } }),
    mainPrisma.notificationType.findMany({
      where: { group: "nearby", enabled: true, status: "live" },
      include: { template: true },
    }),
    mainPrisma.tenant.findMany({
      where: { isActive: true, subCustomerNearStore: true },
      select: { id: true, slug: true, name: true, nameAr: true },
    }),
    mainPrisma.brandNotificationOverride.findMany({
      where: { typeCode: { in: ["7.1", "7.2", "7.3", "7.4", "7.5"] } },
    }),
    mainPrisma.branchNotificationOverride.findMany({
      where: { typeCode: { in: ["7.1", "7.2", "7.3", "7.4", "7.5"] } },
    }),
  ]);

  return {
    notifications: {
      nearby: {
        geofenceM: settings?.geofenceM ?? 300,
        dwellMin: settings?.dwellMin ?? 3,
        branchCooldownDays: settings?.branchCooldownDays ?? 7,
        openOnly: settings?.openOnly ?? true,
        subscribedTenantIds: subscribedTenants.map((t) => t.id),
        brandOverrides,
        branchOverrides,
        templates: nearbyTypes.reduce((acc, nt) => {
          if (nt.template) {
            acc[nt.code] = {
              key: nt.key,
              titleEn: nt.template.titleEn,
              bodyEn: nt.template.bodyEn,
              titleAr: nt.template.titleAr,
              bodyAr: nt.template.bodyAr,
              opensScreen: nt.template.opensScreen,
            };
          }
          return acc;
        }, {}),
      },
      quietHours: {
        from: settings?.quietFrom ?? "23:00",
        to: settings?.quietTo ?? "09:00",
      },
      defaults: settings?.defaultsJson || {
        orders: true,
        rewards: true,
        offers: false,
        nearby: false,
        account: true,
      },
      permissionMoment: settings?.permissionMoment ?? "after_first_order",
      inboxDays: settings?.inboxDays ?? 30,
    },
  };
}

async function sendImmediateNotification({
  customerId,
  typeCode,
  brandId = null,
  branchId = null,
  entityType = null,
  entityId = null,
  varsEn = {},
  varsAr = {},
  extraData = {},
}) {
  if (!customerId || !typeCode) return null;
  await ensureNotificationDefaultsSeeded();

  const type = await mainPrisma.notificationType.findUnique({
    where: { code: typeCode },
    include: { template: true, rule: true },
  });
  if (!type || !type.template) return null;

  const eff = await resolveEffectiveConfig(type, brandId, branchId);
  if (!eff.enabled) return null;

  const user = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!user || user.isDelete) return null;

  if (!isUserOptedIn(user, type.settingCategory)) {
    await logAndSaveInbox({
      customerId: user.id,
      typeCode: type.code,
      language: user.language,
      titleEn: type.template.titleEn,
      bodyEn: type.template.bodyEn,
      titleAr: type.template.titleAr,
      bodyAr: type.template.bodyAr,
      result: "skipped",
      failReason: "Customer opted out",
      saveToInbox: false,
    });
    return null;
  }

  const settings = await mainPrisma.notificationSettings.findUnique({ where: { id: "default" } });
  const now = new Date();
  const respectQuiet = type.rule?.respectQuietHours !== false;
  const ignoreQuietForCategory =
    settings?.ordersIgnoreQuiet && (type.settingCategory === "orders" || type.settingCategory === "account");

  if (respectQuiet && !ignoreQuietForCategory && settings && isInQuietHours(settings.quietFrom, settings.quietTo, now)) {
    const nextAt = nextQuietEnd(settings.quietTo, now);
    return mainPrisma.scheduledNotificationSend.create({
      data: {
        customerId: user.id,
        typeCode: type.code,
        entityType: entityType || type.group,
        entityId: entityId || brandId || null,
        payloadJson: { brandId, branchId, varsEn, varsAr, extraData },
        sendAt: nextAt,
        status: "pending",
      },
    });
  }

  let brandName = "SERVI";
  let brandNameAr = "سيرفي";
  if (brandId) {
    const tenant = await mainPrisma.tenant.findUnique({
      where: { id: brandId },
      select: { name: true, nameAr: true },
    });
    if (tenant) {
      brandName = tenant.name || brandName;
      brandNameAr = tenant.nameAr || tenant.name || brandNameAr;
    }
  }

  const mergedEn = { brand: brandName, customer_first_name: user.name || "", ...varsEn };
  const mergedAr = { brand: brandNameAr, customer_first_name: user.name || "", ...varsAr };

  const titleEn = interpolate(eff.titleEn, mergedEn);
  const bodyEn = interpolate(eff.bodyEn, mergedEn);
  const titleAr = interpolate(eff.titleAr, mergedAr);
  const bodyAr = interpolate(eff.bodyAr, mergedAr);

  const isAr = user.language === "ar";
  const title = isAr ? titleAr : titleEn;
  const body = isAr ? bodyAr : bodyEn;

  let result = "failed";
  let failReason = null;

  if (!user.fcmToken) {
    failReason = "No FCM token";
  } else if (!firebaseConfig.firebaseInitialized) {
    failReason = "Firebase not initialized";
  } else {
    try {
      await firebaseConfig.sendPushToUser(user.fcmToken, {
        title,
        body,
        data: {
          typeCode: type.code,
          opensScreen: type.template.opensScreen || type.opensScreen,
          brandId: String(brandId || ""),
          branchId: String(branchId || ""),
          entityId: String(entityId || ""),
          skipIfLiveActivity: type.rule?.skipIfLiveActivity ? "true" : "false",
          ...Object.fromEntries(Object.entries(extraData || {}).map(([k, v]) => [k, String(v ?? "")])),
        },
      });
      result = "sent";
    } catch (err) {
      failReason = err.message || "FCM send error";
    }
  }

  await logAndSaveInbox({
    customerId: user.id,
    typeCode: type.code,
    language: user.language,
    titleEn,
    bodyEn,
    titleAr,
    bodyAr,
    opensScreen: type.template.opensScreen || type.opensScreen,
    entityId: entityId || brandId || null,
    result,
    failReason,
    saveToInbox: type.rule?.saveToInbox !== false,
    inboxDays: settings?.inboxDays || 30,
  });

  return { result, failReason };
}

async function scheduleNotification({
  customerId,
  typeCode,
  brandId = null,
  branchId = null,
  entityType = null,
  entityId = null,
  sendAt = null,
  eventTime = null,
  payloadJson = {},
}) {
  if (!customerId || !typeCode) return null;
  await ensureNotificationDefaultsSeeded();

  const type = await mainPrisma.notificationType.findUnique({
    where: { code: typeCode },
    include: { rule: true, template: true },
  });
  if (!type) return null;

  const eff = await resolveEffectiveConfig(type, brandId, branchId);
  if (!eff.enabled) return null;

  let targetDate = sendAt ? new Date(sendAt) : null;
  if (!targetDate || Number.isNaN(targetDate.getTime())) {
    const offsetMs = computeOffsetMs(eff.offsetValue, eff.offsetUnit);
    if (type.rule?.timingMode === "before" && eventTime) {
      const ev = new Date(eventTime);
      if (!Number.isNaN(ev.getTime())) {
        targetDate = new Date(ev.getTime() - offsetMs);
      }
    }
    if (!targetDate) {
      targetDate = new Date(Date.now() + offsetMs);
    }
  }
  if (targetDate.getTime() <= Date.now()) return null;

  if (entityId) {
    await mainPrisma.scheduledNotificationSend.updateMany({
      where: { customerId, typeCode, entityId, status: "pending" },
      data: { status: "cancelled" },
    });
  }

  return mainPrisma.scheduledNotificationSend.create({
    data: {
      customerId,
      typeCode,
      entityType: entityType || type.group,
      entityId: entityId || brandId || null,
      payloadJson: { brandId, branchId, ...payloadJson },
      sendAt: targetDate,
      status: "pending",
    },
  });
}

async function cancelScheduledNotifications({ customerId = null, typeCodes = [], entityId = null }) {
  const where = { status: "pending" };
  if (customerId) where.customerId = customerId;
  if (Array.isArray(typeCodes) && typeCodes.length > 0) where.typeCode = { in: typeCodes };
  if (entityId) where.entityId = entityId;
  if (!customerId && !entityId) return;
  await mainPrisma.scheduledNotificationSend.updateMany({ where, data: { status: "cancelled" } });
}

module.exports = {
  scheduleCartReminder,
  cancelCartReminders,
  sendImmediateNotification,
  scheduleNotification,
  cancelScheduledNotifications,
  processDueScheduledSends,
  getAppConfig,
  logAndSaveInbox,
};
