const mainPrisma = require("../config/prisma");
const engine = require("./notificationEngine.service");

function safeOrderVars(order) {
  const branchEn = order?.branch?.name || "";
  const branchAr = order?.branch?.nameAr || branchEn;
  const orderNumber = order?.orderNumber || "";
  const dateStr = order?.selectedSlotDate || "";
  const timeStr = order?.selectedSlot || "";
  const tableName = order?.table?.label || "";
  const firstItem = Array.isArray(order?.items) && order.items[0]?.menuItem?.name ? order.items[0].menuItem.name : "";
  return {
    varsEn: {
      branch: branchEn,
      order_number: orderNumber,
      total: order?.total ?? "",
      date: dateStr,
      time: timeStr,
      service: firstItem || "your service",
      staff: order?.staffName || "",
      table: tableName,
    },
    varsAr: {
      branch: branchAr,
      order_number: orderNumber,
      total: order?.total ?? "",
      date: dateStr,
      time: timeStr,
      service: firstItem || "خدمتك",
      staff: order?.staffName || "",
      table: tableName,
    },
  };
}

function isBookingOrder(order) {
  const t = String(order?.type || "").toUpperCase();
  return Boolean(order?.selectedSlot || order?.selectedSlotDate || t === "BOOKING" || t === "APPOINTMENT");
}

function parseSlotStartDate(order) {
  if (!order?.selectedSlotDate) return null;
  const timePart = order.selectedSlot && /^\d{1,2}:\d{2}/.test(order.selectedSlot) ? order.selectedSlot.slice(0, 5) : "09:00";
  const dt = new Date(`${order.selectedSlotDate}T${timePart}:00+03:00`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

async function onOrderPlaced(order, { tenantId, branchId } = {}) {
  try {
    const customerId = order?.customerId || order?.appUserId;
    if (!customerId) return;
    const bId = branchId || order.branchId || null;
    const { varsEn, varsAr } = safeOrderVars(order);
    const booking = isBookingOrder(order);

    await engine.sendImmediateNotification({
      customerId,
      typeCode: booking ? "2.1" : "1.1",
      brandId: tenantId || order.tenantId || null,
      branchId: bId,
      entityType: booking ? "booking" : "order",
      entityId: order.id,
      varsEn,
      varsAr,
      extraData: { orderId: order.id, orderNumber: order.orderNumber },
    });

    const slotStart = parseSlotStartDate(order);
    if (booking && slotStart) {
      await engine.scheduleNotification({
        customerId,
        typeCode: "2.2",
        brandId: tenantId || order.tenantId || null,
        branchId: bId,
        entityType: "booking",
        entityId: order.id,
        eventTime: slotStart,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
      await engine.scheduleNotification({
        customerId,
        typeCode: "2.3",
        brandId: tenantId || order.tenantId || null,
        branchId: bId,
        entityType: "booking",
        entityId: order.id,
        eventTime: slotStart,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    } else if (String(order?.type || "").toUpperCase() === "SCHEDULED" && slotStart) {
      await engine.scheduleNotification({
        customerId,
        typeCode: "1.11",
        brandId: tenantId || order.tenantId || null,
        branchId: bId,
        entityType: "order",
        entityId: order.id,
        eventTime: slotStart,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onOrderPlaced error:", err.message);
  }
}

async function onOrderStatusChanged(order, { previousStatus, nextStatus, tenantId, branchId, loyaltySummaryEn = "", loyaltySummaryAr = "" } = {}) {
  try {
    const customerId = order?.customerId || order?.appUserId;
    if (!customerId) return;
    const prev = String(previousStatus || "").toUpperCase();
    const next = String(nextStatus || order?.status || "").toUpperCase();
    if (!next || prev === next) return;

    const bId = branchId || order.branchId || null;
    const tId = tenantId || order.tenantId || null;
    const { varsEn, varsAr } = safeOrderVars(order);
    const orderType = String(order?.type || "").toUpperCase();
    const booking = isBookingOrder(order);

    let typeCode = null;
    if (next === "ACCEPTED") {
      typeCode = booking ? "2.1" : "1.2";
    } else if (next === "REJECTED") {
      typeCode = "1.3";
    } else if (next === "PREPARING") {
      if (orderType === "DINE_IN") typeCode = "1.8";
      // Schedule 1.4 delayed check using configured offset (+ branch prepExtraTime if set)
      const prepExtra = Number(order?.branch?.prepExtraTime || 0);
      await engine.scheduleNotification({
        customerId,
        typeCode: "1.4",
        brandId: tId,
        branchId: bId,
        entityType: "order",
        entityId: order.id,
        sendAt: prepExtra > 0 ? new Date(Date.now() + (prepExtra + 5) * 60 * 1000) : null,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    } else if (next === "SERVING") {
      if (orderType === "DINE_IN") typeCode = "1.9";
    } else if (next === "READY") {
      if (orderType === "CAR_PICKUP" || orderType === "DRIVE_THRU") {
        typeCode = "1.6";
      } else {
        typeCode = "1.5";
      }
      // Schedule 1.12 not picked up using configured offset
      await engine.scheduleNotification({
        customerId,
        typeCode: "1.12",
        brandId: tId,
        branchId: bId,
        entityType: "order",
        entityId: order.id,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    } else if (next === "COMPLETED") {
      typeCode = "1.13";
      await engine.cancelScheduledNotifications({
        customerId,
        typeCodes: ["1.4", "1.11", "1.12"],
        entityId: order.id,
      });
      // Schedule 9.1 Rate your visit using configured offset
      await engine.scheduleNotification({
        customerId,
        typeCode: "9.1",
        brandId: tId,
        branchId: bId,
        entityType: "order",
        entityId: order.id,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    } else if (next === "CANCELLED") {
      typeCode = booking ? "2.5" : "1.14";
      await engine.cancelScheduledNotifications({
        customerId,
        typeCodes: ["1.4", "1.11", "1.12", "2.2", "2.3", "9.1"],
        entityId: order.id,
      });
    } else if (next === "NO_SHOW") {
      typeCode = "2.8";
    } else if (next === "REFUNDED") {
      typeCode = "3.2";
    }

    if (typeCode) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode,
        brandId: tId,
        branchId: bId,
        entityType: booking ? "booking" : "order",
        entityId: order.id,
        varsEn: { ...varsEn, loyalty_summary: loyaltySummaryEn, amount: order?.total ?? "" },
        varsAr: { ...varsAr, loyalty_summary: loyaltySummaryAr, amount: order?.total ?? "" },
        extraData: { orderId: order.id, orderNumber: order.orderNumber },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onOrderStatusChanged error:", err.message);
  }
}

async function onBookingUpdatedByBrand(order, { tenantId, branchId } = {}) {
  try {
    const customerId = order?.customerId || order?.appUserId;
    if (!customerId) return;
    const { varsEn, varsAr } = safeOrderVars(order);
    const tId = tenantId || order.tenantId || null;
    const bId = branchId || order.branchId || null;

    await engine.sendImmediateNotification({
      customerId,
      typeCode: "2.4",
      brandId: tId,
      branchId: bId,
      entityType: "booking",
      entityId: order.id,
      varsEn,
      varsAr,
      extraData: { orderId: order.id },
    });

    const slotStart = parseSlotStartDate(order);
    if (slotStart) {
      await engine.scheduleNotification({
        customerId,
        typeCode: "2.2",
        brandId: tId,
        branchId: bId,
        entityType: "booking",
        entityId: order.id,
        eventTime: slotStart,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
      await engine.scheduleNotification({
        customerId,
        typeCode: "2.3",
        brandId: tId,
        branchId: bId,
        entityType: "booking",
        entityId: order.id,
        eventTime: slotStart,
        payloadJson: { varsEn, varsAr, extraData: { orderId: order.id } },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onBookingUpdatedByBrand error:", err.message);
  }
}

async function onPagerReady({ customerId, tenantId, branchId, orderId, orderNumber, pagerNumber }) {
  try {
    if (!customerId) return;
    await engine.sendImmediateNotification({
      customerId,
      typeCode: "1.10",
      brandId: tenantId || null,
      branchId: branchId || null,
      entityType: "order",
      entityId: orderId || null,
      varsEn: { order_number: orderNumber || "", pager_number: pagerNumber || "" },
      varsAr: { order_number: orderNumber || "", pager_number: pagerNumber || "" },
      extraData: { orderId: orderId || "", pagerNumber: pagerNumber || "" },
    });
  } catch (err) {
    console.error("[NotificationHooks] onPagerReady error:", err.message);
  }
}

async function onRefundIssued(order, { tenantId, branchId, amount } = {}) {
  try {
    const customerId = order?.customerId || order?.appUserId;
    if (!customerId) return;
    const refundAmt = amount ?? order?.refund ?? order?.paidNow ?? order?.total ?? 0;
    if (Number(refundAmt) <= 0) return;
    await engine.sendImmediateNotification({
      customerId,
      typeCode: "3.2",
      brandId: tenantId || order.tenantId || null,
      branchId: branchId || order.branchId || null,
      entityType: "order",
      entityId: order.id,
      varsEn: { order_number: order.orderNumber || "", amount: refundAmt },
      varsAr: { order_number: order.orderNumber || "", amount: refundAmt },
      extraData: { orderId: order.id },
    });
  } catch (err) {
    console.error("[NotificationHooks] onRefundIssued error:", err.message);
  }
}

async function onReviewReplied(order, { tenantId, reply } = {}) {
  try {
    const customerId = order?.customerId || order?.appUserId;
    if (!customerId || !reply) return;
    await engine.sendImmediateNotification({
      customerId,
      typeCode: "9.2",
      brandId: tenantId || order.tenantId || null,
      branchId: order.branchId || null,
      entityType: "order",
      entityId: order.id,
      varsEn: { reply },
      varsAr: { reply },
      extraData: { orderId: order.id },
    });
  } catch (err) {
    console.error("[NotificationHooks] onReviewReplied error:", err.message);
  }
}

async function onSupportReplied(ticket, { messageText } = {}) {
  try {
    const customerId = ticket?.appUserId;
    if (!customerId || !messageText) return;
    await engine.sendImmediateNotification({
      customerId,
      typeCode: "9.3",
      entityType: "support",
      entityId: ticket.id,
      varsEn: { ticket_number: ticket.ticketNumber || "", message: messageText.slice(0, 120) },
      varsAr: { ticket_number: ticket.ticketNumber || "", message: messageText.slice(0, 120) },
      extraData: { ticketId: ticket.id },
    });
  } catch (err) {
    console.error("[NotificationHooks] onSupportReplied error:", err.message);
  }
}

async function onBranchOpenToggled(branch, { tenantId, previousIsOpen, nextIsOpen } = {}) {
  try {
    if (!tenantId || previousIsOpen === nextIsOpen || typeof nextIsOpen !== "boolean") return;
    const typeCode = nextIsOpen ? "11.2" : "11.1";
    const favs = await mainPrisma.favorite.findMany({
      where: { tenantId },
      select: { appUserId: true },
      take: 500,
    });
    if (!favs.length) return;
    for (const f of favs) {
      await engine.sendImmediateNotification({
        customerId: f.appUserId,
        typeCode,
        brandId: tenantId,
        branchId: branch.id,
        entityType: "branch",
        entityId: branch.id,
        varsEn: { branch: branch.name || "" },
        varsAr: { branch: branch.nameAr || branch.name || "" },
        extraData: { branchId: branch.id },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onBranchOpenToggled error:", err.message);
  }
}

async function onLoyaltyUpdated({
  customerId,
  tenantId,
  branchId = null,
  pointsDelta = 0,
  stampsDelta = 0,
  newBalance = 0,
  stampCount = 0,
  maxStamps = 0,
  rewardUnlocked = null,
  rewardRedeemed = null,
  pointsReturned = 0,
  orderNumber = "",
  newTier = null,
  suppressEarnPush = false,
} = {}) {
  try {
    if (!customerId) return;
    if (!suppressEarnPush && pointsDelta > 0) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.1",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { points: pointsDelta, balance: newBalance },
        varsAr: { points: pointsDelta, balance: newBalance },
      });
    }
    if (!suppressEarnPush && stampsDelta > 0) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.2",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { stamps: stampsDelta, stamp_count: stampCount, max_stamps: maxStamps },
        varsAr: { stamps: stampsDelta, stamp_count: stampCount, max_stamps: maxStamps },
      });
    }
    if (maxStamps > 1 && stampCount === maxStamps - 1 && stampsDelta > 0) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.3",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { stamp_count: stampCount, max_stamps: maxStamps },
        varsAr: { stamp_count: stampCount, max_stamps: maxStamps },
      });
    }
    if (maxStamps > 0 && stampCount >= maxStamps && stampsDelta > 0) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.4",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
      });
    }
    if (rewardUnlocked) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.5",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { reward_name: rewardUnlocked },
        varsAr: { reward_name: rewardUnlocked },
      });
    }
    if (rewardRedeemed) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.10",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { reward_name: rewardRedeemed },
        varsAr: { reward_name: rewardRedeemed },
      });
    }
    if (newTier) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.11",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { tier: newTier },
        varsAr: { tier: newTier },
      });
    }
    if (pointsReturned > 0) {
      await engine.sendImmediateNotification({
        customerId,
        typeCode: "5.14",
        brandId: tenantId,
        branchId,
        entityType: "loyalty",
        entityId: tenantId,
        varsEn: { points: pointsReturned, order_number: orderNumber },
        varsAr: { points: pointsReturned, order_number: orderNumber },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onLoyaltyUpdated error:", err.message);
  }
}

async function onCustomerSignIn(user, { isNewUser = false } = {}) {
  try {
    if (!user?.id || isNewUser) return;
    await engine.sendImmediateNotification({
      customerId: user.id,
      typeCode: "10.1",
      entityType: "account",
      entityId: user.id,
    });
  } catch (err) {
    console.error("[NotificationHooks] onCustomerSignIn error:", err.message);
  }
}

async function onCustomerContactChanged(userId) {
  try {
    if (!userId) return;
    await engine.sendImmediateNotification({
      customerId: userId,
      typeCode: "10.2",
      entityType: "account",
      entityId: userId,
    });
  } catch (err) {
    console.error("[NotificationHooks] onCustomerContactChanged error:", err.message);
  }
}

async function wasSentRecently(customerId, typeCode, sinceDate) {
  const existing = await mainPrisma.notificationLog.findFirst({
    where: {
      customerId,
      typeCode,
      result: { in: ["sent", "delivered"] },
      createdAt: { gte: sinceDate },
    },
    select: { id: true },
  });
  return Boolean(existing);
}

async function runDailyLifecycleNotifications() {
  try {
    const now = new Date();
    const riyadhStr = now.toLocaleString("en-US", { timeZone: "Asia/Riyadh" });
    const riyadhNow = new Date(riyadhStr);
    const curMonth = riyadhNow.getMonth();
    const curDate = riyadhNow.getDate();
    const curYear = riyadhNow.getFullYear();
    const curHour = riyadhNow.getHours();

    const users = await mainPrisma.appUser.findMany({
      where: { isDelete: false, fcmToken: { not: null } },
      select: {
        id: true,
        name: true,
        dob: true,
        createdAt: true,
        orders: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { createdAt: true },
        },
      },
      take: 1000,
    });

    const startOfYear = new Date(curYear, 0, 1);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
    const epochZero = new Date(0);

    for (const u of users) {
      const ageDays = Math.floor((now.getTime() - new Date(u.createdAt).getTime()) / (24 * 60 * 60 * 1000));

      // 4.6 Birthday missing (7+ days after sign-up)
      if (!u.dob && ageDays >= 7 && ageDays <= 14) {
        if (!(await wasSentRecently(u.id, "4.6", epochZero))) {
          await engine.sendImmediateNotification({ customerId: u.id, typeCode: "4.6", entityType: "unfinished", entityId: u.id });
        }
      }

      // 8.3 Birthday (10 AM+ Riyadh time on user's birthday)
      if (u.dob && curHour >= 10) {
        const d = new Date(u.dob);
        if (d.getMonth() === curMonth && d.getDate() === curDate) {
          if (!(await wasSentRecently(u.id, "8.3", startOfYear))) {
            await engine.sendImmediateNotification({ customerId: u.id, typeCode: "8.3", entityType: "offers", entityId: u.id });
          }
        }
      }

      // 8.4 SERVI anniversary
      const created = new Date(u.createdAt);
      const years = curYear - created.getFullYear();
      if (years >= 1 && created.getMonth() === curMonth && created.getDate() === curDate && curHour >= 10) {
        if (!(await wasSentRecently(u.id, "8.4", startOfYear))) {
          await engine.sendImmediateNotification({
            customerId: u.id,
            typeCode: "8.4",
            entityType: "offers",
            entityId: u.id,
            varsEn: { years },
            varsAr: { years },
          });
        }
      }

      // 8.5 / 8.6 Inactive 14 days / 30 days
      const lastActivity = u.orders[0]?.createdAt ? new Date(u.orders[0].createdAt) : created;
      const inactiveDays = Math.floor((now.getTime() - lastActivity.getTime()) / (24 * 60 * 60 * 1000));
      if (inactiveDays >= 30) {
        if (!(await wasSentRecently(u.id, "8.6", sixtyDaysAgo))) {
          await engine.sendImmediateNotification({ customerId: u.id, typeCode: "8.6", entityType: "offers", entityId: u.id });
        }
      } else if (inactiveDays >= 14) {
        if (!(await wasSentRecently(u.id, "8.5", thirtyDaysAgo))) {
          await engine.sendImmediateNotification({ customerId: u.id, typeCode: "8.5", entityType: "offers", entityId: u.id });
        }
      }

      // 4.3 Reward order not placed (unused active coupon >= 1h old, no recent order)
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const unusedCoupon = await mainPrisma.earnedCoupon.findFirst({
        where: { appUserId: u.id, status: "ACTIVE", createdAt: { lte: oneHourAgo } },
        orderBy: { createdAt: "desc" },
        select: { tenantId: true, title: true, createdAt: true },
      }).catch(() => null);
      if (unusedCoupon && (!u.orders[0]?.createdAt || new Date(u.orders[0].createdAt) < new Date(unusedCoupon.createdAt))) {
        if (!(await wasSentRecently(u.id, "4.3", sevenDaysAgo))) {
          await engine.sendImmediateNotification({
            customerId: u.id,
            typeCode: "4.3",
            brandId: unusedCoupon.tenantId,
            entityType: "unfinished",
            entityId: u.id,
            varsEn: { reward_name: unusedCoupon.title || "reward" },
            varsAr: { reward_name: unusedCoupon.title || "مكافأتك" },
          });
        }
      }

      // 8.7 Lapsed regular (3+ orders at a brand, none in last 21 days) & 8.8 Usual-time reorder
      const recentOrders = await mainPrisma.order.findMany({
        where: { appUserId: u.id, status: "COMPLETED" },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: { tenantId: true, createdAt: true },
      }).catch(() => []);
      if (recentOrders.length >= 3) {
        const byBrand = new Map();
        for (const o of recentOrders) {
          if (!o.tenantId) continue;
          if (!byBrand.has(o.tenantId)) byBrand.set(o.tenantId, []);
          byBrand.get(o.tenantId).push(new Date(o.createdAt));
        }
        const twentyOneDaysAgo = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000);
        for (const [bId, dates] of byBrand.entries()) {
          if (dates.length < 3) continue;
          if (dates[0] <= twentyOneDaysAgo) {
            if (!(await wasSentRecently(u.id, "8.7", thirtyDaysAgo))) {
              await engine.sendImmediateNotification({ customerId: u.id, typeCode: "8.7", brandId: bId, entityType: "offers", entityId: bId });
            }
          } else if (dates[0].toDateString() !== now.toDateString()) {
            const targetHour = (curHour + 1) % 24;
            const sameHourCount = dates.filter((d) => {
              const h = Number(d.toLocaleTimeString("en-GB", { timeZone: "Asia/Riyadh", hour: "2-digit", hour12: false }));
              return h === targetHour;
            }).length;
            if (sameHourCount >= 2 && !(await wasSentRecently(u.id, "8.8", sevenDaysAgo))) {
              await engine.sendImmediateNotification({ customerId: u.id, typeCode: "8.8", brandId: bId, entityType: "offers", entityId: bId });
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("[NotificationHooks] runDailyLifecycleNotifications error:", err.message);
  }
}

async function onAccountDeletionRequested(userId) {
  try {
    if (!userId) return;
    await engine.sendImmediateNotification({
      customerId: userId,
      typeCode: "10.3",
      entityType: "account",
      entityId: userId,
    });
  } catch (err) {
    console.error("[NotificationHooks] onAccountDeletionRequested error:", err.message);
  }
}

async function onNewBrandLaunched(tenant) {
  try {
    if (!tenant?.id) return;
    const users = await mainPrisma.appUser.findMany({
      where: { isDelete: false, fcmToken: { not: null }, notifNearby: true },
      select: { id: true },
      take: 1000,
    });
    for (const u of users) {
      await engine.sendImmediateNotification({
        customerId: u.id,
        typeCode: "7.6",
        brandId: tenant.id,
        entityType: "nearby",
        entityId: tenant.id,
        varsEn: { city: tenant.city || "your area" },
        varsAr: { city: tenant.city || "منطقتك" },
      });
    }
  } catch (err) {
    console.error("[NotificationHooks] onNewBrandLaunched error:", err.message);
  }
}

module.exports = {
  onOrderPlaced,
  onOrderStatusChanged,
  onBookingUpdatedByBrand,
  onPagerReady,
  onRefundIssued,
  onReviewReplied,
  onSupportReplied,
  onBranchOpenToggled,
  onLoyaltyUpdated,
  onCustomerSignIn,
  onCustomerContactChanged,
  onAccountDeletionRequested,
  onNewBrandLaunched,
  runDailyLifecycleNotifications,
};
