const normalisePhone = (raw) => {
  if (!raw) return "";
  let digits = raw.toString().trim().replace(/\D/g, "");
  while (digits.length > 9) {
    if (digits.startsWith("966")) {
      digits = digits.substring(3);
    } else if (digits.startsWith("0")) {
      digits = digits.substring(1);
    } else {
      break;
    }
  }
  if (digits.startsWith("0")) {
    digits = digits.substring(1);
  }
  if (digits.length === 9) {
    return "+966" + digits;
  }
  return raw.startsWith("+") ? raw : `+${digits}`;
};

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

/**
 * Fetch all categories and available menu items.
 */
const getCatalog = async (db, branchId = null) => {
  const categories = await db.menuCategory.findMany({
    orderBy: { order: "asc" },
    include: {
      items: {
        where: { isAvailable: true },
        orderBy: { name: "asc" }
      }
    }
  });
  if (!branchId) return categories;

  return categories.map((cat) => ({
    ...cat,
    items: (cat.items || []).filter((item) => isItemAvailableAtBranch(item, branchId))
  }));
};

/**
 * Fetch active service tables for a branch.
 */
const getTables = async (db, branchId) => {
  return await db.table.findMany({
    where: { branchId, isActive: true },
    orderBy: { label: "asc" }
  });
};

/**
 * Fetch orders for a branch, optionally filtered by status.
 */
const getOrders = async (db, branchId, status) => {
  const where = { branchId };
  if (status) {
    where.status = status.toUpperCase();
  }
  const orders = await db.order.findMany({
    where,
    include: {
      items: {
        include: { menuItem: true }
      },
      table: true,
      user: true,
      customOrderType: true
    },
    orderBy: { createdAt: "desc" }
  });

  // Enrich with customer user details from main database
  const customerIds = [...new Set(orders.map(o => o.customerId).filter(Boolean))];
  if (customerIds.length > 0) {
    try {
      const mainPrisma = require("../config/prisma");
      const appUsers = await mainPrisma.appUser.findMany({
        where: { id: { in: customerIds } }
      });
      orders.forEach(o => {
        o.customer = appUsers.find(u => u.id === o.customerId) || null;
      });
    } catch (err) {
      console.error("[POS SERVICE] Failed to enrich orders with customer profiles:", err.message);
    }
  }

  return orders;
};

/**
 * Create a new order with multiple items.
 */
const createOrder = async (db, branchId, userId, orderData, tenantId) => {
  const { type, total, items, tableId, notes, paymentMethod } = orderData;
  
  if (!items || items.length === 0) {
    throw new ApiError(400, "Order must contain at least one item.");
  }

  // Generate unique order number
  let orderNumber = "";
  let isUnique = false;
  let attempts = 0;
  const isOffline = !!orderData.isOffline;
  while (!isUnique && attempts < 10) {
    const suffix = Math.floor(100000 + Math.random() * 900000);
    orderNumber = `ORD-${suffix}${isOffline ? '-OFF' : ''}`;
    const existing = await db.order.findUnique({ where: { orderNumber } });
    if (!existing) isUnique = true;
    attempts++;
  }

  // Lookup or auto-create customer by phone if customerId is missing
  let resolvedCustomerId = orderData.customerId || null;
  const normalizedPhone = orderData.customerPhone ? normalisePhone(orderData.customerPhone) : null;
  if (!resolvedCustomerId && normalizedPhone) {
    try {
      const mainPrisma = require("../config/prisma");
      let appUser = await mainPrisma.appUser.findUnique({ where: { phone: normalizedPhone } });
      if (!appUser) {
        appUser = await mainPrisma.appUser.create({
          data: {
            phone: normalizedPhone,
            name: orderData.customerName || "POS Customer"
          }
        });
      }
      resolvedCustomerId = appUser.id;
    } catch (err) {
      console.error("[POS CREATE ORDER] Customer lookup error:", err.message);
    }
  }

  // Lookup fee percentage and loyalty earn rate for POS channel
  let feeRate = 0.0;
  let loyaltyEarnRate = 0.0;
  let tenant = null;
  if (tenantId) {
    try {
      const mainPrisma = require("../config/prisma");
      tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
      if (tenant) {
        if (tenant.feePos !== undefined && tenant.feePos !== null) {
          feeRate = Number(tenant.feePos);
        }
        const { calculatePointsForOrder } = require("../shared/loyalty/loyaltyEligibility");
        const isPointsConfigActive = Boolean(tenant.subLoyalty && tenant.loyaltyEnabled && tenant.loyaltyAddPoints !== false);
        let isPointsActive = false;
        if (isPointsConfigActive) {
          const tenantEarnRate = Number(tenant.loyaltyEarnRate !== undefined && tenant.loyaltyEarnRate !== null ? tenant.loyaltyEarnRate : 1.0);
          const ptsCalc = calculatePointsForOrder(items, total, tenantEarnRate, tenant);
          if (ptsCalc.isEligible && ptsCalc.pointsToEarn > 0) {
            isPointsActive = true;
            loyaltyEarnRate = tenantEarnRate;
          } else {
            loyaltyEarnRate = 0.0;
          }
        } else {
          loyaltyEarnRate = 0.0;
        }

        const stampProg = Array.isArray(tenant.stampPrograms) ? tenant.stampPrograms[0] : null;
        const isStampsActive = Boolean(tenant.subStamps && stampProg && stampProg.enabled !== false);
        const stampsSnapshotTag = isStampsActive ? "[STAMPS_ELIGIBLE:true]" : "[STAMPS_ELIGIBLE:false]";
        const pointsSnapshotTag = isPointsActive ? "[POINTS_ELIGIBLE:true]" : "[POINTS_ELIGIBLE:false]";
        notes = [notes, stampsSnapshotTag, pointsSnapshotTag].filter(Boolean).join(" ");
      }
    } catch (e) {
      console.error("[POS ORDER] Failed to lookup fee or loyalty rate:", e.message);
    }
  }

  const itemsTotal = items.reduce((sum, i) => sum + (Number(i.price || 0) * Number(i.quantity || 1)), 0);
  const finalTotal = (total !== undefined && total !== null && Number(total) > 0) ? Number(total) : itemsTotal;

  // Validate if userId exists in tenantDb user table (since SuperAdmins or BrandAdmins from main DB might not be in tenantDb.user)
  let validUserId = null;
  if (userId) {
    const staffUser = await db.user.findUnique({ where: { id: userId } });
    if (staffUser) {
      validUserId = userId;
    }
  }

  const order = await db.order.create({
    data: {
      orderNumber,
      status: orderData.status || "ACCEPTED",
      type: type || "DINE_IN",
      total: finalTotal,
      feeRate,
      loyaltyEarnRate,
      notes,
      branchId,
      userId: validUserId || undefined,
      tableId,
      customOrderTypeId: orderData.customOrderTypeId || undefined,
      customerId: resolvedCustomerId || undefined,
      paymentMethod: paymentMethod || "cash",
      // optional mobile number from POS client
      customerPhone: normalizedPhone || undefined,
      items: {
        create: items.map(item => ({
          quantity: Number(item.quantity) || 1,
          price: Number(item.price) || 0,
          notes: item.notes,
          menuItemId: item.menuItemId || item.itemId || item.id,
          selectedModifiers: item.selectedModifiers ? JSON.stringify(item.selectedModifiers) : "[]"
        }))
      }
    },
    include: {
      items: {
        include: { menuItem: true }
      },
      table: true,
      customOrderType: true
    }
  });

  if (tenantId) {
    await syncToAggregatedOrder(db, tenantId, order).catch(console.error);
  }

  // Award loyalty points immediately at order creation if completed (except if paid by points or free reward)
  if (order.customerId && order.status === "COMPLETED" && orderData.paymentMethod !== "points" && orderData.paymentMethod !== "free_reward") {
    try {
      const mainPrisma = require("../config/prisma");
      const { isOrderEligibleForLoyalty } = require("../shared/loyalty/loyaltyEligibility");
      const pointsEligible = await isOrderEligibleForLoyalty(order, tenantId, "POINTS", tenant);
      const stampsEligible = await isOrderEligibleForLoyalty(order, tenantId, "STAMPS", tenant);

      if (!pointsEligible && !stampsEligible) {
        console.log(`[POS LOYALTY] Points/Stamps was NOT enabled at order creation time (${order.createdAt}). Skipping points for order #${order.orderNumber}`);
      } else {
        let pointsToEarn = 0;
        if (pointsEligible) {
          let earnRate = 0.0;
          if (order.loyaltyEarnRate !== undefined && order.loyaltyEarnRate !== null) {
            earnRate = Number(order.loyaltyEarnRate);
          } else {
            earnRate = Number(tenant?.loyaltyEarnRate !== undefined && tenant?.loyaltyEarnRate !== null ? tenant.loyaltyEarnRate : 1.0);
          }
          const { calculatePointsForOrder } = require("../shared/loyalty/loyaltyEligibility");
          const ptsCalc = calculatePointsForOrder(order.items || orderData.items, order.total, earnRate, tenant);
          pointsToEarn = ptsCalc.pointsToEarn;
        }

        const loyaltyService = require("../web/tenant/loyalty/loyalty.service");
        await loyaltyService.earnPoints(
          db,
          order.customerId,
          pointsToEarn,
          `Earned on Order #${order.orderNumber}`,
          tenantId,
          {
            source: "pos",
            orderId: order.id,
            orderNumber: order.orderNumber,
            orderCreatedAt: order.createdAt,
            pointsEligible,
            stampsEligible,
            notes: order.notes,
            items: order.items || orderData.items
          }
        );
      }
    } catch (err) {
      console.error("Failed to auto-award points on immediate POS order completion:", err.message);
    }
  }

  return order;
};

/**
 * Update the status of an existing order.
 */
// Local helper to sync orders to super admin database (aggregated orders)
const syncToAggregatedOrder = async (db, tenantId, order) => {
  if (!tenantId) return;
  try {
    const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
    const resolvedFeeRate = (order.feeRate !== undefined && order.feeRate !== null && !isNaN(Number(order.feeRate)))
      ? Number(order.feeRate)
      : Number(tenant?.feePos || 0.0);

    let customerName = "Customer Walk-in";
    let customerPhone = order.customerPhone || null;

    if (order.notes) {
      const match = order.notes.match(/Customer:\s*([^|]+)/i);
      if (match && match[1].trim()) customerName = match[1].trim();
    }

    if (customerName === "Customer Walk-in" && order.customerId) {
      const customer = await mainPrisma.appUser.findUnique({ where: { id: order.customerId } });
      if (customer) {
        customerName = customer.name || customer.phone || "Customer Walk-in";
        if (!customerPhone) customerPhone = customer.phone || null;
      }
    }

    if (customerName === "Customer Walk-in" && order.customerPhone) {
      customerName = order.customerPhone;
    }

    let branch = order.branch;
    if (!branch && order.branchId) {
      branch = await db.branch.findUnique({ where: { id: order.branchId } });
    }

    await mainPrisma.aggregatedOrder.upsert({
      where: { id: `${tenantId}_${order.id}` },
      create: {
        id: `${tenantId}_${order.id}`,
        tenantId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        type: order.type,
        total: order.total,
        notes: order.notes,
        customerName,
        customerPhone: order.customerPhone || null,
        branchName: branch?.name || "Register Terminal",
        feeRate: resolvedFeeRate,
        loyaltyEarnRate: order.loyaltyEarnRate ?? 0.0,
        source: order.source || "pos",
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
      update: {
        status: order.status,
        total: order.total,
        notes: order.notes,
        customerName,
        customerPhone: order.customerPhone || null,
        branchName: branch?.name || "Register Terminal",
        feeRate: resolvedFeeRate,
        loyaltyEarnRate: order.loyaltyEarnRate ?? 0.0,
        source: order.source || "pos",
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        updatedAt: order.updatedAt,
      }
    });
  } catch (err) {
    console.error("Failed to sync order to super admin database:", err.message);
  }
};

const updateOrderStatus = async (db, orderId, status, tenantId, paymentMethod) => {
  const validStatuses = ["HALTED", "PENDING", "ACCEPTED", "PREPARING", "READY", "COMPLETED", "CANCELLED"];
  const upperStatus = status.toUpperCase();
  if (!validStatuses.includes(upperStatus)) {
    throw new ApiError(400, `Invalid status value: ${status}`);
  }

  const order = await db.order.findUnique({ where: { id: orderId } });
  if (!order) {
    throw new ApiError(404, "Order not found");
  }

  const currentStatus = (order.status || "").toUpperCase();
  if (currentStatus === upperStatus) {
    return order;
  }

  // Terminal states cannot be changed
  if (["CANCELLED", "REJECTED", "REFUNDED"].includes(currentStatus)) {
    throw new ApiError(400, `Cannot update status. Order is already in terminal state '${currentStatus}'.`);
  }
  if (currentStatus === "COMPLETED" && upperStatus !== "REFUNDED") {
    throw new ApiError(400, "A completed order cannot be updated except for refund.");
  }

  // Enforce transition rules
  if (upperStatus === "ACCEPTED") {
    if (order.status !== "PENDING" && order.status !== "HALTED") {
      throw new ApiError(400, "Only PENDING or HALTED orders can be updated to ACCEPTED");
    }
  }

  const updateData = { status: upperStatus };
  if (paymentMethod) {
    updateData.paymentMethod = paymentMethod;
  }

  const updated = await db.order.update({
    where: { id: orderId },
    data: updateData,
    include: {
      items: {
        include: { menuItem: true }
      },
      table: true,
      branch: true,
      customOrderType: true
    }
  });

  // Sync status update to main database
  try {
    const mainPrisma = require("../config/prisma");
    const mainOrderExists = await mainPrisma.order.findUnique({ where: { id: orderId } });
    if (mainOrderExists) {
      const mainUpdate = {
        status: upperStatus,
        updatedAt: updated.updatedAt,
      };
      if (paymentMethod) {
        mainUpdate.paymentMethod = paymentMethod;
      }
      await mainPrisma.order.update({
        where: { id: orderId },
        data: mainUpdate
      });
    }
  } catch (err) {
    console.error("[POS ORDER] Failed to update main database order status:", err.message);
  }

  // Handle coupon lifecycle on order acceptance (PROCESSING -> USED)
  if (upperStatus === "ACCEPTED") {
    try {
      const { handleOrderAcceptedCoupon } = require("../shared/loyalty/orderCouponLifecycle");
      await handleOrderAcceptedCoupon(updated, tenantId);
    } catch (couponErr) {
      console.error("[POS ORDER] Failed to handle accepted coupon:", couponErr.message);
    }
  }

  // If moving from HALTED to ACCEPTED, handle loyalty points award immediately (as it was skipped during createOrder)
  if (upperStatus === "ACCEPTED" && order.status === "HALTED" && updated.customerId && paymentMethod !== "points" && updated.paymentMethod !== "points") {
    try {
      const mainPrisma = require("../config/prisma");
      const customer = await mainPrisma.appUser.findUnique({
        where: { id: updated.customerId },
        include: { wallets: true }
      });
      if (customer) {
        const loyaltyService = require("../web/tenant/loyalty/loyalty.service");
        const wallet = await loyaltyService.getWallet(db, updated.customerId, tenantId);
        const description = `Earned on Order #${updated.orderNumber}`;
        const tx = await mainPrisma.walletTransaction.findFirst({
          where: {
            walletId: wallet.id,
            description,
          }
        });
        if (!tx) {
          const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
          const isPointsSubscribed = Boolean(tenant?.subLoyalty);
          const isPointsEnabled = isPointsSubscribed && Boolean(tenant?.loyaltyEnabled) && tenant?.loyaltyAddPoints !== false;
          const isStampsSubscribed = Boolean(tenant?.subStamps);

          if (!tenant || (!isPointsEnabled && !isStampsSubscribed)) {
            console.log(`[POS LOYALTY] Loyalty/Stamps disabled or not subscribed. Skipping points for order #${updated.orderNumber}`);
          } else {
            let pointsToEarn = 0;
            if (isPointsEnabled) {
              let earnRate = 0.0;
              if (updated.loyaltyEarnRate !== undefined && updated.loyaltyEarnRate !== null) {
                earnRate = Number(updated.loyaltyEarnRate);
              } else {
                earnRate = Number(tenant.loyaltyEarnRate !== undefined && tenant.loyaltyEarnRate !== null ? tenant.loyaltyEarnRate : 1.0);
              }
              const { calculatePointsForOrder } = require("../shared/loyalty/loyaltyEligibility");
              const ptsCalc = calculatePointsForOrder(updated.items, updated.total, earnRate, tenant);
              pointsToEarn = ptsCalc.pointsToEarn;
            }

            await loyaltyService.earnPoints(
              db,
              updated.customerId,
              pointsToEarn,
              description,
              tenantId,
              { source: "pos", orderId: updated.id, orderNumber: updated.orderNumber, items: updated.items }
            );
          }
        }
      }
    } catch (err) {
      console.error("[POS ORDER] Failed to award points on halted order accept:", err.message);
    }
  }

  // Trigger ZATCA Phase 2 E-Invoicing reporting if order is completed
  if (upperStatus === "COMPLETED") {
    try {
      const { reportInvoiceToZatcaSandbox } = require("../web/tenant/zatca/zatca.service");
      reportInvoiceToZatcaSandbox(tenantDb, updated.id).catch((err) =>
        console.error("[POS ZATCA SYNC] Background reporting error:", err.message)
      );
    } catch (zErr) {
      console.error("[POS ZATCA SYNC] Failed to trigger ZATCA reporting:", zErr.message);
    }
  }

  // If completed and customer exists, handle loyalty points auto-award (except points or free reward)
  if (upperStatus === "COMPLETED" && updated.customerId) {
    if (!(updated.notes && (updated.notes.includes("Points Payment") || updated.notes.toLowerCase().includes("free reward")) || updated.paymentMethod === "points" || updated.paymentMethod === "free_reward")) {
      try {
        const mainPrisma = require("../config/prisma");
        const customer = await mainPrisma.appUser.findUnique({
          where: { id: updated.customerId },
          include: { wallets: true }
        });
        if (customer) {
          const loyaltyService = require("../web/tenant/loyalty/loyalty.service");
          const wallet = await loyaltyService.getWallet(db, updated.customerId, tenantId);
          const description = `Earned on Order #${updated.orderNumber}`;
          const tx = await mainPrisma.walletTransaction.findFirst({
            where: {
              walletId: wallet.id,
              OR: [
                { orderNumber: updated.orderNumber },
                { orderId: updated.id },
                { description }
              ]
            }
          });

          if (!tx) {
            const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
            const { isOrderEligibleForLoyalty } = require("../shared/loyalty/loyaltyEligibility");

            const pointsEligible = await isOrderEligibleForLoyalty(updated, tenantId, "POINTS", tenant);
            const stampsEligible = await isOrderEligibleForLoyalty(updated, tenantId, "STAMPS", tenant);

            if (!pointsEligible && !stampsEligible) {
              console.log(`[POS LOYALTY] Points/Stamps was NOT enabled at order creation time (${updated.createdAt}). Skipping award for order #${updated.orderNumber}`);
            } else {
              let earnRate = 0.0;
              if (pointsEligible) {
                if (updated.loyaltyEarnRate !== undefined && updated.loyaltyEarnRate !== null) {
                  earnRate = Number(updated.loyaltyEarnRate);
                } else {
                  earnRate = Number(tenant?.loyaltyEarnRate !== undefined && tenant?.loyaltyEarnRate !== null ? tenant.loyaltyEarnRate : 1.0);
                }
              }

              const pointsToEarn = earnRate > 0 ? Math.floor(updated.total * earnRate) : 0;
              await loyaltyService.earnPoints(
                db,
                updated.customerId,
                pointsToEarn,
                description,
                tenantId,
                {
                  source: "pos",
                  orderId: updated.id,
                  orderNumber: updated.orderNumber,
                  orderCreatedAt: updated.createdAt,
                  pointsEligible,
                  stampsEligible,
                  notes: updated.notes,
                  items: updated.items
                }
              );
            }
          }
        }
      } catch (err) {
        console.error("Failed to auto-award points on order completion:", err.message);
      }
    }
  }

  // Reverse points if POS order is cancelled or refunded
  if ((upperStatus === "CANCELLED" || upperStatus === "REFUNDED") && updated.customerId) {
    try {
      const loyaltyService = require("../web/tenant/loyalty/loyalty.service");
      await loyaltyService.reverseOrderPoints(db, updated.customerId, updated.orderNumber, updated.pointsRedeemed, tenantId, updated.id);
    } catch (err) {
      console.error("[POS ORDER] Failed to reverse points on cancel/refund:", err.message);
    }
  }

  // Handle coupon lifecycle on order cancellation (PROCESSING -> ACTIVE)
  if (upperStatus === "CANCELLED" || upperStatus === "REFUNDED" || upperStatus === "REJECTED") {
    try {
      const { handleOrderCancelledCoupon } = require("../shared/loyalty/orderCouponLifecycle");
      await handleOrderCancelledCoupon(updated, tenantId);
    } catch (couponErr) {
      console.error("[POS ORDER] Failed to restore cancelled coupon:", couponErr.message);
    }
  }

  // Sync to super admin aggregated orders synchronously
  await syncToAggregatedOrder(db, tenantId, updated).catch(console.error);

  const notificationHooks = require("../services/notificationHooks.service");
  notificationHooks.onOrderStatusChanged(updated, {
    previousStatus: currentStatus,
    nextStatus: upperStatus,
    tenantId,
  }).catch(() => {});

  // Send iOS Live Activity APNs update if a token is registered for this order
  try {
    const apnsLiveActivity = require("../services/apnsLiveActivity.service");
    apnsLiveActivity.sendOrderUpdate(updated).catch((err) =>
      console.warn("[POS ORDER] Live Activity push failed:", err.message)
    );
  } catch (laErr) {
    console.warn("[POS ORDER] Live Activity service unavailable:", laErr.message);
  }

  return updated;
};

const getEODReport = async (db, branchId, dateStr) => {
  if (!dateStr) {
    throw new ApiError(400, "Date parameter is required.");
  }
  // Setup date range (Local server time)
  const startOfDay = new Date(`${dateStr}T00:00:00`);
  const endOfDay = new Date(`${dateStr}T23:59:59.999`);

  // Setup previous day date range (Local server time)
  const prevDateObj = new Date(startOfDay.getTime() - 24 * 60 * 60 * 1000);
  const prevYear = prevDateObj.getFullYear();
  const prevMonth = String(prevDateObj.getMonth() + 1).padStart(2, '0');
  const prevDay = String(prevDateObj.getDate()).padStart(2, '0');
  const prevDateStr = `${prevYear}-${prevMonth}-${prevDay}`;
  const startOfPrevDay = new Date(`${prevDateStr}T00:00:00`);
  const endOfPrevDay = new Date(`${prevDateStr}T23:59:59.999`);

  // Fetch branch details
  const branch = await db.branch.findUnique({
    where: { id: branchId }
  });

  // Fetch active/completed orders for this branch and date range
  const orders = await db.order.findMany({
    where: {
      branchId,
      createdAt: {
        gte: startOfDay,
        lte: endOfDay
      },
      status: {
        in: ["ACCEPTED", "PREPARING", "READY", "COMPLETED"]
      }
    },
    include: {
      items: {
        include: { menuItem: true }
      }
    }
  });

  // Fetch orders for previous day to calculate growth
  const prevOrders = await db.order.findMany({
    where: {
      branchId,
      createdAt: {
        gte: startOfPrevDay,
        lte: endOfPrevDay
      },
      status: {
        in: ["ACCEPTED", "PREPARING", "READY", "COMPLETED"]
      }
    }
  });

  const prevSales = prevOrders.reduce((sum, o) => sum + o.total, 0);

  // Calculate stats
  let totalSales = 0;
  let totalOrders = orders.length;
  let paymentsMap = {
    cash: 0,
    card: 0,
    mobile: 0
  };
  let itemsMap = {};

  orders.forEach(order => {
    totalSales += order.total;

    // Group payment methods
    const method = (order.paymentMethod || "cash").toLowerCase();
    if (method === "cash") {
      paymentsMap.cash += order.total;
    } else if (method === "card") {
      paymentsMap.card += order.total;
    } else {
      paymentsMap.mobile += order.total; // apple_pay, google_pay, points, split etc.
    }

    // Group items
    order.items.forEach(item => {
      const mItem = item.menuItem;
      if (mItem) {
        if (!itemsMap[mItem.id]) {
          itemsMap[mItem.id] = {
            itemKey: mItem.id,
            name: mItem.name,
            quantity: 0,
            revenue: 0
          };
        }
        itemsMap[mItem.id].quantity += item.quantity;
        itemsMap[mItem.id].revenue += item.price * item.quantity;
      }
    });
  });

  const avgOrder = totalOrders > 0 ? Number((totalSales / totalOrders).toFixed(2)) : 0;
  
  // Calculate sales growth vs yesterday
  let salesGrowth = 0;
  if (prevSales === 0) {
    salesGrowth = totalSales > 0 ? 100.0 : 0.0;
  } else {
    salesGrowth = Number((((totalSales - prevSales) / prevSales) * 100).toFixed(1));
  }

  // Format payments array
  const payments = [
    { methodKey: "cash", amount: Number(paymentsMap.cash.toFixed(2)) },
    { methodKey: "card", amount: Number(paymentsMap.card.toFixed(2)) },
    { methodKey: "mobile", amount: Number(paymentsMap.mobile.toFixed(2)) }
  ];

  // Format top items array (sorted by quantity desc)
  const topItems = Object.values(itemsMap)
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 5)
    .map(item => ({
      itemKey: item.name.toLowerCase().replace(/[^a-z0-9]/g, ""),
      name: item.name,
      quantity: item.quantity,
      revenue: Number(item.revenue.toFixed(2))
    }));

  return {
    branchName: branch?.name || "Unknown Branch",
    date: dateStr,
    totalSales: Number(totalSales.toFixed(2)),
    totalOrders,
    avgOrder,
    payments,
    topItems,
    salesGrowth
  };
};

const generateEODReportPDF = async (report, user, stream) => {
  const PDFDocument = require("pdfkit");
  const doc = new PDFDocument({ margin: 50 });

  // Pipe the document to the stream (response)
  doc.pipe(stream);

  // Colors Palette
  const primaryColor = "#4f46e5"; // Indigo
  const tealColor = "#0f766e";    // Teal
  const darkColor = "#0f172a";    // Dark slate
  const grayMuted = "#475569";    // Muted slate
  const borderLight = "#e2e8f0";  // Light border
  const bgLight = "#f8fafc";      // Slate 50
  
  // Header Banner
  doc.rect(50, 45, 512, 65).fill(primaryColor);
  
  // Title & Header details in White
  doc.fillColor("#ffffff").fontSize(18).font("Helvetica-Bold").text("END OF DAY SALES REPORT", 65, 58);
  doc.fontSize(9).font("Helvetica").fillColor("#c7d2fe").text(`Branch: ${report.branchName}  |  Date: ${report.date}  |  Currency: USD`, 65, 82);

  // Divider spacing
  doc.y = 135;

  // Summary Metrics Section (Grid Layout)
  const startY = doc.y;
  const cardWidth = 158;
  const cardHeight = 75;

  // Card 1: Revenue
  doc.roundedRect(50, startY, cardWidth, cardHeight, 8).fill(bgLight).strokeColor(borderLight).lineWidth(1).stroke();
  doc.fillColor(grayMuted).fontSize(8).font("Helvetica").text("TOTAL SALES", 65, startY + 12);
  doc.fillColor(tealColor).fontSize(16).font("Helvetica-Bold").text(`$${report.totalSales.toFixed(2)}`, 65, startY + 26);
  
  // Growth pill
  const growthVal = report.salesGrowth || 0;
  const isPositive = growthVal >= 0;
  const pillColor = isPositive ? "#dcfce7" : "#fee2e2";
  const pillTextColor = isPositive ? "#15803d" : "#b91c1c";
  const growthSign = isPositive ? "+" : "";

  doc.roundedRect(65, startY + 48, 55, 15, 4).fill(pillColor);
  doc.fillColor(pillTextColor).fontSize(7.5).font("Helvetica-Bold").text(`${growthSign}${growthVal.toFixed(1)}%`, 72, startY + 52);

  // Card 2: Transactions
  doc.roundedRect(227, startY, cardWidth, cardHeight, 8).fill(bgLight).strokeColor(borderLight).lineWidth(1).stroke();
  doc.fillColor(grayMuted).fontSize(8).font("Helvetica").text("TOTAL TRANSACTIONS", 242, startY + 12);
  doc.fillColor(darkColor).fontSize(16).font("Helvetica-Bold").text(`${report.totalOrders}`, 242, startY + 26);
  doc.fillColor(grayMuted).fontSize(8).font("Helvetica").text("Orders Placed", 242, startY + 50);

  // Card 3: Avg Transaction
  doc.roundedRect(404, startY, cardWidth, cardHeight, 8).fill(bgLight).strokeColor(borderLight).lineWidth(1).stroke();
  doc.fillColor(grayMuted).fontSize(8).font("Helvetica").text("AVERAGE TRANSACTION", 419, startY + 12);
  doc.fillColor(darkColor).fontSize(16).font("Helvetica-Bold").text(`$${report.avgOrder.toFixed(2)}`, 419, startY + 26);
  doc.fillColor(grayMuted).fontSize(8).font("Helvetica").text("Per Ticket Value", 419, startY + 50);

  doc.y = startY + 95;

  // Payments Breakdown Section (Styled Rows)
  doc.fillColor(darkColor).fontSize(12).font("Helvetica-Bold").text("Payment Breakdown", 50, doc.y);
  doc.moveDown(0.6);

  const availablePayments = (report.payments || []).filter(p => p.amount > 0);

  if (availablePayments.length === 0) {
    doc.fillColor(grayMuted).fontSize(9).font("Helvetica-Oblique").text("No payments processed on this day.");
    doc.moveDown(1.5);
  } else {
    availablePayments.forEach(payment => {
      const percentage = report.totalSales > 0 ? ((payment.amount / report.totalSales) * 100).toFixed(1) : "0.0";
      const y = doc.y;

      // Draw light card row background
      doc.roundedRect(50, y, 512, 28, 4).fill(bgLight).strokeColor(borderLight).lineWidth(0.5).stroke();
      
      // Print values on top of the card
      doc.fillColor(darkColor).fontSize(9.5).font("Helvetica-Bold").text(payment.methodKey.toUpperCase(), 65, y + 9);
      doc.fillColor(grayMuted).font("Helvetica").text(`$${payment.amount.toFixed(2)}`, 200, y + 9);
      doc.fillColor(primaryColor).font("Helvetica-Bold").text(`${percentage}% of sales`, 390, y + 9, { align: "right", width: 160 });

      doc.y = y + 34; // spacing below row
    });
    doc.moveDown(0.8);
  }

  // Top Selling Items Section (Table format)
  doc.fillColor(darkColor).fontSize(12).font("Helvetica-Bold").text("Top Selling Products", 50, doc.y);
  doc.moveDown(0.6);

  if (!report.topItems || report.topItems.length === 0) {
    doc.fillColor(grayMuted).fontSize(9).font("Helvetica-Oblique").text("No menu items sold on this day.");
  } else {
    const tableTop = doc.y;
    
    // Header background
    doc.rect(50, tableTop, 512, 20).fill("#f1f5f9");
    
    doc.fontSize(8.5).font("Helvetica-Bold").fillColor(grayMuted);
    doc.text("Product Name", 65, tableTop + 6);
    doc.text("Qty Sold", 320, tableTop + 6, { width: 80, align: "right" });
    doc.text("Revenue", 445, tableTop + 6, { width: 100, align: "right" });

    doc.y = tableTop + 20;

    report.topItems.forEach((item, index) => {
      const currentY = doc.y;
      
      // Zebra striping
      if (index % 2 === 1) {
        doc.rect(50, currentY, 512, 22).fill("#f8fafc");
      }
      
      doc.fontSize(9).font("Helvetica").fillColor(darkColor);
      doc.text(item.name, 65, currentY + 6);
      doc.text(`${item.quantity} pcs`, 320, currentY + 6, { width: 80, align: "right" });
      doc.text(`$${item.revenue.toFixed(2)}`, 445, currentY + 6, { width: 100, align: "right" });
      
      // Bottom divider border
      doc.strokeColor(borderLight).lineWidth(0.5).moveTo(50, currentY + 22).lineTo(562, currentY + 22).stroke();
      doc.y = currentY + 22;
    });
  }

  // Footer Section
  doc.y = Math.max(doc.y + 40, 680);
  doc.strokeColor(borderLight).lineWidth(1).moveTo(50, doc.y).lineTo(562, doc.y).stroke();
  doc.moveDown(0.6);
  doc.fontSize(8).fillColor(grayMuted).text(`Printed by Cashier: ${user.name || user.phone}  |  Generated at: ${new Date().toLocaleString()}`, { align: "center" });

  // Finalize document
  doc.end();
};

const getCurrentCashDrawerSession = async (db, branchId) => {
  const session = await db.cashDrawerSession.findFirst({
    where: {
      branchId,
      status: "OPEN",
    },
    include: {
      openedBy: true,
      closedBy: true,
    }
  });

  if (session) {
    // Fetch live cash orders processed during this shift
    const cashOrders = await db.order.findMany({
      where: {
        branchId,
        createdAt: {
          gte: session.openedAt
        },
        paymentMethod: "cash",
        status: { in: ["ACCEPTED", "PREPARING", "READY", "COMPLETED"] }
      },
      orderBy: { createdAt: "desc" }
    });

    const expectedSales = cashOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);
    const expectedEndingBalance = Number(session.openingBalance) + expectedSales;

    const transactions = cashOrders.map(o => ({
      id: o.id,
      type: "in",
      description: `#${o.orderNumber}`,
      amount: Number(o.total || 0),
      time: new Date(o.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    }));

    return {
      ...session,
      expectedSales,
      expectedEndingBalance,
      transactions
    };
  }

  return null;
};

const openCashDrawerSession = async (db, branchId, userId, openingBalance) => {
  const active = await db.cashDrawerSession.findFirst({
    where: { branchId, status: "OPEN" }
  });
  if (active) {
    throw new ApiError(400, "A cash drawer session is already open for this branch.");
  }

  return await db.cashDrawerSession.create({
    data: {
      branchId,
      openedById: userId,
      openingBalance: Number(openingBalance) || 0,
      status: "OPEN"
    }
  });
};

const closeCashDrawerSession = async (db, sessionId, userId, actualEndingBalance, cashCounts) => {
  const session = await db.cashDrawerSession.findUnique({
    where: { id: sessionId }
  });
  if (!session) {
    throw new ApiError(404, "Cash drawer session not found.");
  }
  if (session.status === "CLOSED") {
    throw new ApiError(400, "This cash drawer session is already closed.");
  }

  // Find all cash orders processed during this shift
  const cashOrders = await db.order.findMany({
    where: {
      branchId: session.branchId,
      createdAt: {
        gte: session.openedAt
      },
      paymentMethod: "cash",
      status: { in: ["ACCEPTED", "PREPARING", "READY", "COMPLETED"] }
    },
    orderBy: { createdAt: "desc" }
  });

  const expectedSales = cashOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);
  const expectedEnding = Number(session.openingBalance) + expectedSales;
  const actualEnding = Number(actualEndingBalance) || 0;
  const discrepancy = actualEnding - expectedEnding;

  // Compile transaction logs
  const transactions = cashOrders.map(o => ({
    id: o.id,
    type: "in",
    description: `#${o.orderNumber}`,
    amount: Number(o.total || 0),
    time: new Date(o.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }));

  return await db.cashDrawerSession.update({
    where: { id: sessionId },
    data: {
      closedById: userId,
      closedAt: new Date(),
      actualEndingBalance: actualEnding,
      expectedEndingBalance: expectedEnding,
      expectedSales: expectedSales,
      discrepancy: discrepancy,
      status: "CLOSED",
      cashCounts: cashCounts || {},
      transactions: transactions
    }
  });
};

const getCashDrawerSessions = async (db, branchId) => {
  return await db.cashDrawerSession.findMany({
    where: { branchId },
    orderBy: { createdAt: "desc" },
    include: {
      openedBy: true,
      closedBy: true
    }
  });
};

module.exports = {
  getCatalog,
  getTables,
  getOrders,
  createOrder,
  updateOrderStatus,
  getEODReport,
  generateEODReportPDF,
  getCurrentCashDrawerSession,
  openCashDrawerSession,
  closeCashDrawerSession,
  getCashDrawerSessions
};
