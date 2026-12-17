/**
 * App Orders Service
 *
 * placeOrder   — create an order from the app cart
 * getMyOrders  — paginated order history for current customer
 * getOrder     — single order detail
 */

const ApiError = require("../../utils/ApiError");
const crypto = require("crypto");
const mainPrisma = require("../../config/prisma");
const loyaltyService = require("../wallet/wallet.service");
const notificationEngine = require("../../services/notificationEngine.service");

// ─── Helpers ──────────────────────────────────────────────────────────────────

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

const resolveTenantFeeRate = (tenant, source) => {
  if (!tenant) return 0.0;
  const src = (source || "pos").toLowerCase();
  if (src === "app") return Number(tenant.feeAppServi !== undefined && tenant.feeAppServi !== null ? tenant.feeAppServi : 0.0);
  if (src === "app_brand") return Number(tenant.feeAppBrand !== undefined && tenant.feeAppBrand !== null ? tenant.feeAppBrand : 0.0);
  if (src === "pos") return Number(tenant.feePos !== undefined && tenant.feePos !== null ? tenant.feePos : 0.0);
  if (src === "qr_table") return Number(tenant.feeQrTable !== undefined && tenant.feeQrTable !== null ? tenant.feeQrTable : 0.0);
  if (src === "qr_cashier") return Number(tenant.feeQrCashier !== undefined && tenant.feeQrCashier !== null ? tenant.feeQrCashier : 0.0);
  if (src === "kds") return Number(tenant.feeKds !== undefined && tenant.feeKds !== null ? tenant.feeKds : 0.0);
  if (src === "cds") return Number(tenant.feeCds !== undefined && tenant.feeCds !== null ? tenant.feeCds : 0.0);
  return 0.0;
};

const generateOrderNumber = () => {
  const hex = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `SRV-${hex}`;
};

const syncToAggregatedOrder = async (db, tenantId, order) => {
  if (!tenantId) return;
  try {
    let user = order.user;
    if (!user && order.customerId) {
      user = await mainPrisma.appUser.findUnique({ where: { id: order.customerId } });
    }
    let branch = order.branch;
    if (!branch && order.branchId) {
      branch = await db.branch.findUnique({ where: { id: order.branchId } });
    }

    let cName = "Customer Walk-in";
    let cPhone = order.customerPhone || user?.phone || null;
    if (order.notes) {
      const match = order.notes.match(/Customer:\s*([^|]+)/i);
      if (match && match[1].trim()) cName = match[1].trim();
    }
    if (cName === "Customer Walk-in" && user) {
      cName = user.name || user.phone || "Customer Walk-in";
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
        customerName: cName,
        customerPhone: cPhone,
        branchName: branch?.name || "Unknown",
        feeRate: order.feeRate || 0.0,
        source: order.source || "app",
        paymentMethod: order.paymentMethod || "cash",
        pointsRedeemed: order.pointsRedeemed || null,
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        slotDetails: order.slotDetails || null,
        rating: order.rating || null,
        comment: order.comment || null,
        staffRating: order.staffRating || null,
        staffComment: order.staffComment || null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
      update: {
        status: order.status,
        total: order.total,
        notes: order.notes,
        customerName: cName,
        customerPhone: cPhone,
        feeRate: order.feeRate || 0.0,
        source: order.source || "app",
        paymentMethod: order.paymentMethod || "cash",
        pointsRedeemed: order.pointsRedeemed || null,
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        slotDetails: order.slotDetails || null,
        rating: order.rating || null,
        comment: order.comment || null,
        staffRating: order.staffRating || null,
        staffComment: order.staffComment || null,
        updatedAt: order.updatedAt,
      },
    });
  } catch (err) {
    console.error("[APP] Failed to sync order to super admin DB:", err.message);
  }
};

const isBranchOpenNow = (branch) => {
  if (!branch) return { isOpen: false, reason: "Branch location not found." };
  if (branch.isOpen === false) {
    return { isOpen: false, reason: "Branch is currently marked as closed." };
  }
  if (!branch.openingTime || !branch.closingTime) {
    return { isOpen: true };
  }

  const parseTimeToMinutes = (tStr) => {
    if (!tStr) return 0;
    const parts = tStr.trim().split(" ");
    let [h, m] = parts[0].split(":").map(Number);
    if (isNaN(h)) h = 0;
    if (isNaN(m)) m = 0;
    if (parts[1]) {
      const period = parts[1].toUpperCase();
      if (period === "PM" && h < 12) h += 12;
      if (period === "AM" && h === 12) h = 0;
    }
    return h * 60 + m;
  };

  const openMin = parseTimeToMinutes(branch.openingTime);
  const closeMin = parseTimeToMinutes(branch.closingTime);

  if (openMin === closeMin) return { isOpen: true };

  const now = new Date();
  const saudiTimeStr = now.toLocaleTimeString("en-US", { timeZone: branch.timezone || "Asia/Riyadh", hour12: false });
  const [hStr, mStr] = saudiTimeStr.split(":");
  const nowMin = parseInt(hStr, 10) * 60 + parseInt(mStr, 10);

  let open = false;
  if (openMin < closeMin) {
    open = nowMin >= openMin && nowMin < closeMin;
  } else {
    open = nowMin >= openMin || nowMin < closeMin;
  }

  if (!open) {
    return {
      isOpen: false,
      reason: `Branch is closed. Operating hours are ${branch.openingTime} to ${branch.closingTime}.`
    };
  }

  return { isOpen: true };
};

/**
 * Validates a tenant Coupon (db.coupon) against all eligibility rules and computes its discount amount.
 */
const validateAndComputeTenantCoupon = async ({
  db,
  tenantCoupon,
  cleanCode,
  branchId,
  subtotal,
  orderItems = [],
  menuItems = [],
  currentChannel = "servi_app",
  userId = null,
  tenantId = null,
}) => {
  const now = new Date();
  if (tenantCoupon.startDate && new Date(tenantCoupon.startDate) > now) {
    throw new ApiError(400, `Coupon code ${cleanCode} is not active yet.`);
  }
  if (tenantCoupon.endDate && new Date(tenantCoupon.endDate) < now) {
    throw new ApiError(400, `Coupon code ${cleanCode} has expired.`);
  }
  if (tenantCoupon.quantity > 0 && tenantCoupon.usedCount >= tenantCoupon.quantity) {
    throw new ApiError(400, `Coupon code ${cleanCode} usage limit reached.`);
  }
  if (tenantCoupon.maxCustomerCount && tenantCoupon.maxCustomerCount > 0 && (tenantCoupon.customerCount || 0) >= tenantCoupon.maxCustomerCount) {
    throw new ApiError(400, `Coupon code ${cleanCode} customer limit reached.`);
  }
  if (Array.isArray(tenantCoupon.locations) && tenantCoupon.locations.length > 0 && branchId) {
    if (!tenantCoupon.locations.map(String).includes(String(branchId))) {
      throw new ApiError(400, `Coupon code ${cleanCode} is not valid for this branch.`);
    }
  }
  if (Array.isArray(tenantCoupon.applicableFeatures) && tenantCoupon.applicableFeatures.length > 0) {
    if (!tenantCoupon.applicableFeatures.includes(currentChannel)) {
      throw new ApiError(400, `Coupon code ${cleanCode} is not applicable for this ordering channel.`);
    }
  }
  if (Array.isArray(tenantCoupon.specificCustomers) && tenantCoupon.specificCustomers.length > 0) {
    const appUser = userId
      ? await mainPrisma.appUser.findUnique({ where: { id: userId }, select: { phone: true } })
      : null;
    const norm = (p) => String(p || "").replace(/\D/g, "").slice(-9);
    const userPhoneNorm = norm(appUser?.phone);
    const allowed = tenantCoupon.specificCustomers.some((p) => {
      const targetNorm = norm(p);
      return targetNorm && userPhoneNorm && targetNorm === userPhoneNorm;
    });
    if (!allowed) {
      throw new ApiError(400, `Coupon code ${cleanCode} is not eligible for your account.`);
    }
  }
  if (tenantCoupon.targetTier && tenantCoupon.targetTier !== "all") {
    const wallet = userId && tenantId
      ? await mainPrisma.wallet.findFirst({ where: { appUserId: userId, tenantId }, select: { tier: true } })
      : null;
    if (!wallet || String(wallet.tier || "").toLowerCase() !== String(tenantCoupon.targetTier).toLowerCase()) {
      throw new ApiError(400, `Coupon code ${cleanCode} requires ${tenantCoupon.targetTier} tier.`);
    }
  }
  if (tenantCoupon.minOrderAmount && Number(tenantCoupon.minOrderAmount) > 0 && subtotal < Number(tenantCoupon.minOrderAmount)) {
    throw new ApiError(400, `Minimum order amount of ${Number(tenantCoupon.minOrderAmount).toFixed(2)} SAR required for ${cleanCode}.`);
  }

  let discountAmount = 0;
  if (tenantCoupon.type === "orders") {
    if (tenantCoupon.discountType === "percentage") {
      discountAmount = (subtotal * Number(tenantCoupon.discountValue || 0)) / 100;
      if (tenantCoupon.priceCap && Number(tenantCoupon.priceCap) > 0) {
        discountAmount = Math.min(discountAmount, Number(tenantCoupon.priceCap));
      }
    } else {
      discountAmount = Number(tenantCoupon.discountValue || 0);
    }
  } else if (tenantCoupon.type === "items" && Array.isArray(tenantCoupon.itemsList)) {
    for (const rule of tenantCoupon.itemsList) {
      const targetId = String(rule.itemId || "");
      const maxFreeQty = Number(rule.quantity || 1);
      if (!targetId || maxFreeQty <= 0) continue;
      let remaining = maxFreeQty;
      for (const oi of orderItems) {
        if (String(oi.menuItemId) === targetId && remaining > 0) {
          const qtyToDiscount = Math.min(Number(oi.quantity || 1), remaining);
          const unitPrice = Number(oi.price ?? menuItems.find((m) => String(m.id) === targetId)?.price ?? 0);
          discountAmount += unitPrice * qtyToDiscount;
          remaining -= qtyToDiscount;
        }
      }
    }
  }

  discountAmount = Math.min(subtotal, Math.max(0, Number(discountAmount.toFixed(2))));
  return { coupon: tenantCoupon, discountAmount };
};

const validateOrderCoupon = async (db, userId, body = {}, tenantId = null) => {
  const { code, branchId, items = [], tableId, qrCashierId } = body;
  if (!code || !String(code).trim()) {
    throw new ApiError(400, "Coupon code is required.");
  }
  const cleanCode = String(code).trim().toUpperCase();
  const tenantCoupon = await db.coupon.findFirst({
    where: { code: cleanCode, isActive: true },
  });
  if (!tenantCoupon) {
    throw new ApiError(400, "Invalid or inactive promo code.");
  }

  const menuItemIds = Array.isArray(items)
    ? items.map((i) => i.menuItemId || i.itemId || i.id).filter(Boolean)
    : [];
  const menuItems = menuItemIds.length > 0
    ? await db.menuItem.findMany({ where: { id: { in: menuItemIds } } })
    : [];

  let subtotal = 0;
  const normalizedItems = (Array.isArray(items) ? items : []).map((it) => {
    const targetId = it.menuItemId || it.itemId || it.id;
    const mi = menuItems.find((m) => m.id === targetId);
    let modPrice = 0;
    if (Array.isArray(it.selectedModifiers)) {
      it.selectedModifiers.forEach((mod) => {
        if (Array.isArray(mod.options)) {
          mod.options.forEach((opt) => {
            modPrice += Number(opt.priceModifier || 0);
          });
        }
      });
    }
    const unitPrice = Number(mi?.price ?? it.price ?? 0) + modPrice;
    const qty = Number(it.quantity ?? it.qty ?? 1);
    subtotal += unitPrice * qty;
    return { menuItemId: targetId, quantity: qty, price: unitPrice };
  });

  if (normalizedItems.length === 0 && body.subtotal !== undefined) {
    subtotal = Number(body.subtotal || 0);
  }

  const currentChannel = tableId ? "qr_table" : qrCashierId ? "qr_cashier" : "servi_app";
  const { discountAmount } = await validateAndComputeTenantCoupon({
    db,
    tenantCoupon,
    cleanCode,
    branchId,
    subtotal,
    orderItems: normalizedItems,
    menuItems,
    currentChannel,
    userId,
    tenantId,
  });

  return {
    code: tenantCoupon.code,
    title: tenantCoupon.title,
    titleAr: tenantCoupon.titleAr || null,
    type: tenantCoupon.type,
    discountType: tenantCoupon.discountType || null,
    discountValue: tenantCoupon.discountValue ?? null,
    priceCap: tenantCoupon.priceCap ?? null,
    minOrderAmount: tenantCoupon.minOrderAmount ?? 0,
    discountAmount,
  };
};

// ─── placeOrder ───────────────────────────────────────────────────────────────

const placeOrder = async (db, userId, body, tenantId, tenant) => {
  let { branchId, tableId, qrCashierId, cashierId, type = "DINE_IN", customOrderTypeId, items, notes, total, paymentMethod, payMode, source, staffId, earnRate, selectedSlot, selectedSlotDate, customerName, customerPhone, couponCode, coupon, rewardCouponCode } = body;

  if (!branchId) throw new ApiError(400, "branchId is required");
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "Order must contain at least one item");
  }

  // Validate coupon if provided or if paymentMethod is free_reward
  let validatedCoupon = null;
  let isFreeRewardOrder = paymentMethod === "free_reward";
  const rawCouponCode = couponCode || coupon || rewardCouponCode;

  if (rawCouponCode || isFreeRewardOrder) {
    if (rawCouponCode) {
      const cleanCode = String(rawCouponCode).trim().toUpperCase();

      // Check mainPrisma EarnedCoupon (Stamp / Loyalty reward coupons)
      validatedCoupon = await mainPrisma.earnedCoupon.findFirst({
        where: {
          OR: [
            { code: cleanCode },
            { id: String(rawCouponCode).trim() }
          ]
        }
      });

      if (validatedCoupon) {
        // Allow recent duplicate requests within 10 seconds to succeed gracefully
        const isRecentDuplicate = validatedCoupon.isUsed && validatedCoupon.usedAt && (Date.now() - new Date(validatedCoupon.usedAt).getTime() < 10000);
        if (validatedCoupon.status === "PROCESSING") {
          throw new ApiError(400, `Reward coupon code ${cleanCode} is currently being processed in an active order.`);
        }
        if ((validatedCoupon.isUsed || validatedCoupon.status === "USED") && !isRecentDuplicate) {
          throw new ApiError(400, `Reward coupon code ${cleanCode} has already been redeemed.`);
        }
        if (validatedCoupon.expiresAt && new Date(validatedCoupon.expiresAt) < new Date()) {
          throw new ApiError(400, `Reward coupon code ${cleanCode} has expired.`);
        }
        isFreeRewardOrder = true;
      } else {
        // Fallback check tenant database Coupon table
        try {
          const tenantCoupon = await db.coupon.findFirst({
            where: { code: cleanCode, isActive: true }
          });

          if (tenantCoupon) {
            const currentChannel = tableId ? "qr_table" : (qrCashierId ? "qr_cashier" : (body.posUnit ? "pos" : "servi_app"));
            await validateAndComputeTenantCoupon({
              db,
              tenantCoupon,
              cleanCode,
              branchId,
              subtotal: 0, // minOrderAmount & discountAmount are re-checked after orderItems are resolved
              currentChannel,
              userId,
              tenantId,
            }).catch((err) => {
              // Ignore minOrderAmount here before subtotal is computed; re-validated below
              if (!err.message?.includes("Minimum order amount")) {
                throw err;
              }
            });
            validatedCoupon = { ...tenantCoupon, isTenantCoupon: true };
            if (paymentMethod === "free_reward") {
              isFreeRewardOrder = true;
            }
          } else if (paymentMethod === "free_reward") {
            console.warn(`[APP ORDER] Reward coupon code ${cleanCode} not found in DB registry. Accepting free reward order.`);
            isFreeRewardOrder = true;
          } else {
            throw new ApiError(400, `Coupon code ${cleanCode} is invalid or inactive.`);
          }
        } catch (err) {
          if (err instanceof ApiError) throw err;
          if (paymentMethod === "free_reward") {
            isFreeRewardOrder = true;
          }
        }
      }
    } else if (isFreeRewardOrder && userId && tenantId) {
      const pendingStampCoupon = await mainPrisma.earnedCoupon.findFirst({
        where: {
          appUserId: userId,
          tenantId,
          isUsed: false,
          status: "PROCESSING",
          expiresAt: { gt: new Date() },
        },
      });
      if (pendingStampCoupon) {
        throw new ApiError(400, `Reward coupon code ${pendingStampCoupon.code} is currently being processed in an active order.`);
      }
    }
  }

  // Validate branch exists and is open according to operating hours
  const branch = await db.branch.findUnique({
    where: { id: branchId },
    include: { customOrderTypes: true },
  });
  if (!branch) throw new ApiError(404, "Branch not found");

  let branchAutoAcceptApp = Boolean(branch.autoAcceptAppOrders);
  let branchAutoAcceptQrTable = Boolean(branch.autoAcceptQrTable);
  let branchAutoAcceptQrCashier = Boolean(branch.autoAcceptQrCashier);
  if (
    branch.autoAcceptAppOrders === undefined ||
    branch.autoAcceptQrTable === undefined ||
    branch.autoAcceptQrCashier === undefined
  ) {
    try {
      const [row] = await db.$queryRawUnsafe(
        'SELECT "autoAcceptOrders", "autoAcceptAppOrders", "autoAcceptQrTable", "autoAcceptQrCashier" FROM "Branch" WHERE "id" = $1',
        branchId
      );
      if (row) {
        branchAutoAcceptApp = Boolean(row.autoAcceptAppOrders);
        branchAutoAcceptQrTable = Boolean(row.autoAcceptQrTable);
        branchAutoAcceptQrCashier = Boolean(row.autoAcceptQrCashier);
      }
    } catch (e) {}
  }

  // Validate customOrderTypeId against brand-level and branch-level enabled order types
  if (customOrderTypeId) {
    const orderType = await db.customOrderType.findUnique({ where: { id: customOrderTypeId } });
    if (!orderType) {
      throw new ApiError(404, "Selected order type not found.");
    }
    if (!orderType.isActive) {
      throw new ApiError(400, `Order type "${orderType.name}" is currently disabled for this brand.`);
    }
    const branchEnabled = (branch.customOrderTypes || []).some((ot) => ot.id === customOrderTypeId);
    if (!branchEnabled) {
      throw new ApiError(400, `Order type "${orderType.name}" is not enabled for this branch.`);
    }
  }
  
  const isScheduledOrder =
    (type && type.toUpperCase() === "SCHEDULED") ||
    Boolean(selectedSlot || selectedSlotDate) ||
    (Array.isArray(items) && items.some((it) => Boolean(it?.selectedSlot || it?.selectedSlotDate)));

  if (!isScheduledOrder) {
    const openCheck = isBranchOpenNow(branch);
    if (!openCheck.isOpen) {
      throw new ApiError(400, openCheck.reason);
    }
  }

  // Validate branch online ordering master switch
  if (branch.ordersEnabled === false) {
    throw new ApiError(403, "Online ordering is currently disabled for this branch.");
  }

  // Validate branch features are enabled for app ordering
  const isDineIn = (type && type.toUpperCase() === "DINE_IN") || !!tableId;
  const isQrCashier = !isDineIn && !!qrCashierId;
  const isNativeApp = !isDineIn && !isQrCashier && !body.posUnit;

  const shouldAutoAccept = isDineIn
    ? branchAutoAcceptQrTable
    : isQrCashier
      ? branchAutoAcceptQrCashier
      : isNativeApp
        ? branchAutoAcceptApp
        : false;

  // Resolve effective order type ID (explicit customOrderTypeId, or Dine-In custom order type for table/DINE_IN orders)
  let effectiveOrderTypeId = customOrderTypeId || null;
  if (isDineIn && !effectiveOrderTypeId) {
    const allOrderTypes = await db.customOrderType.findMany();
    const dineInOrderType = allOrderTypes.find((ot) => {
      const n = (ot.name || "").toLowerCase();
      return n.includes("dine") || n.includes("table");
    });
    if (dineInOrderType) {
      if (!dineInOrderType.isActive) {
        throw new ApiError(400, `Order type "${dineInOrderType.name}" is currently disabled for this brand.`);
      }
      const branchDineInEnabled = (branch.customOrderTypes || []).some((ot) => ot.id === dineInOrderType.id);
      if (!branchDineInEnabled) {
        throw new ApiError(400, `Order type "${dineInOrderType.name}" is not enabled for this branch.`);
      }
      effectiveOrderTypeId = dineInOrderType.id;
    }
  }

  // Verify tenant subscription active feature flags
  if (tenant) {
    if (isDineIn && tenant.subQrTable === false) {
      throw new ApiError(403, "QR Table Dining ordering is currently deactivated for this brand. Please contact restaurant staff.");
    }
    if (isQrCashier && tenant.subQrCashier === false) {
      throw new ApiError(403, "QR Cashier takeaway ordering is currently deactivated for this brand. Please contact restaurant staff.");
    }
    if (isNativeApp && (tenant.subAppServi === false || tenant.ordersEnabled === false)) {
      throw new ApiError(403, "Native app ordering is currently deactivated for this brand.");
    }
  }

  if (isDineIn && branch.tablesEnabled === false) {
    throw new ApiError(403, "Table ordering is currently disabled for this branch.");
  }
  if (isQrCashier && branch.qrEnabled === false) {
    throw new ApiError(403, "QR Cashier ordering is currently disabled for this branch.");
  }
  if (isNativeApp && branch.appServiEnabled === false) {
    throw new ApiError(403, "App ordering is currently disabled for this branch.");
  }
  if (tableId) {
    const table = await db.table.findUnique({ where: { id: tableId } });
    if (!table) throw new ApiError(404, "Table not found");
    if (!table.isActive) {
      throw new ApiError(403, "This table is currently inactive. Please contact restaurant staff.");
    }
    if (table.expiresAt && new Date(table.expiresAt) < new Date()) {
      throw new ApiError(403, "Table ordering subscription is expired. Please contact restaurant staff.");
    }
    const tableStatus = (table.status || "").toLowerCase();
    if (tableStatus === "busy" || tableStatus === "occupied" || tableStatus === "closed") {
      throw new ApiError(409, `Table ${table.label || ""} is already occupied. Please select another table.`);
    }

    // Prevent double booking: check if this table is already booked for this slot
    if (selectedSlot && selectedSlotDate) {
      const existingTableBooking = await db.order.findFirst({
        where: {
          branchId,
          tableId,
          selectedSlotDate,
          selectedSlot,
          status: { notIn: ["CANCELLED", "REFUNDED"] }
        }
      });
      if (existingTableBooking) {
        throw new ApiError(409, `This table is already booked for ${selectedSlotDate} at ${selectedSlot}. Please choose a different time slot.`);
      }
    }
  }

  // Prevent double booking for scheduled staff specialists (order-level and per-item)
  const staffSlotChecks = [];
  const seenStaffSlotKeys = new Set();
  const addStaffSlotCheck = (sId, sDate, sSlot) => {
    if (!sId || !sDate || !sSlot) return;
    const key = `${sId}__${sDate}__${sSlot}`;
    if (!seenStaffSlotKeys.has(key)) {
      seenStaffSlotKeys.add(key);
      staffSlotChecks.push({ staffId: sId, selectedSlotDate: sDate, selectedSlot: sSlot });
    }
  };
  addStaffSlotCheck(staffId, selectedSlotDate, selectedSlot);
  if (Array.isArray(items)) {
    const withinOrderKeys = new Set();
    for (const item of items) {
      if (item?.staffId && item?.selectedSlotDate && item?.selectedSlot) {
        const k = `${item.staffId}__${item.selectedSlotDate}__${item.selectedSlot}`;
        if (withinOrderKeys.has(k)) {
          throw new ApiError(409, `The selected specialist is already booked for ${item.selectedSlotDate} at ${item.selectedSlot}. Please choose a different time slot.`);
        }
        withinOrderKeys.add(k);
        addStaffSlotCheck(item.staffId, item.selectedSlotDate, item.selectedSlot);
      }
    }
  }

  for (const check of staffSlotChecks) {
    const existingStaffBooking = await db.order.findFirst({
      where: {
        staffId: check.staffId,
        selectedSlotDate: check.selectedSlotDate,
        selectedSlot: check.selectedSlot,
        status: { notIn: ["CANCELLED", "REFUNDED"] }
      }
    });
    if (existingStaffBooking) {
      throw new ApiError(409, `The selected specialist is already booked for ${check.selectedSlotDate} at ${check.selectedSlot}. Please choose a different time slot.`);
    }

    const existingItemBooking = await db.orderItem.findFirst({
      where: {
        staffId: check.staffId,
        selectedSlotDate: check.selectedSlotDate,
        selectedSlot: check.selectedSlot,
        order: {
          status: { notIn: ["CANCELLED", "REFUNDED"] }
        }
      }
    });
    if (existingItemBooking) {
      throw new ApiError(409, `The selected specialist is already booked for ${check.selectedSlotDate} at ${check.selectedSlot}. Please choose a different time slot.`);
    }
  }

  const activeQrCashierId = qrCashierId || cashierId;
  if (activeQrCashierId) {
    const qrStation = await db.qrCashier.findUnique({ where: { id: activeQrCashierId } });
    if (qrStation && !qrStation.isActive) {
      throw new ApiError(403, "This QR Cashier station is currently inactive. Please contact restaurant staff.");
    }
  }

  if (!isDineIn && branch.qrEnabled === false) {
    throw new ApiError(403, "Mobile ordering is currently disabled for this branch.");
  }

  // Validate and price items from the database (never trust client prices)
  let menuItemIds = items
    .map((i) => i.menuItemId || i.itemId || i.id)
    .filter(Boolean);

  if (menuItemIds.length === 0) {
    throw new ApiError(400, "Order must contain valid menu items");
  }

  let menuItems = await db.menuItem.findMany({
    where: { id: { in: menuItemIds }, isAvailable: true },
  });

  // If this is a free reward order and an item ID is synthetic (e.g. reward_... or missing in DB), resolve to a valid db menuItem
  if ((isFreeRewardOrder || validatedCoupon) && menuItems.length !== menuItemIds.length) {
    const existingIds = new Set(menuItems.map(m => m.id));

    let fallbackItem = null;
    if (validatedCoupon && validatedCoupon.menuItemId) {
      fallbackItem = await db.menuItem.findFirst({ where: { id: validatedCoupon.menuItemId, isAvailable: true } });
    }
    if (!fallbackItem && validatedCoupon?.prizeLabel) {
      const prizeName = String(validatedCoupon.prizeLabel).trim();
      fallbackItem = await db.menuItem.findFirst({
        where: {
          isAvailable: true,
          name: { contains: prizeName, mode: "insensitive" }
        }
      });
    }
    if (!fallbackItem && items && items[0] && items[0].name) {
      const itemName = String(items[0].name).trim();
      fallbackItem = await db.menuItem.findFirst({
        where: {
          isAvailable: true,
          name: { contains: itemName, mode: "insensitive" }
        }
      });
    }
    if (!fallbackItem) {
      fallbackItem = await db.menuItem.findFirst({ where: { isAvailable: true } });
    }
    if (!fallbackItem) {
      fallbackItem = await db.menuItem.findFirst();
    }

    if (fallbackItem) {
      items = items.map(i => {
        const currentId = i.menuItemId || i.itemId || i.id;
        if (!existingIds.has(currentId)) {
          return {
            ...i,
            menuItemId: fallbackItem.id,
            itemId: fallbackItem.id,
            id: fallbackItem.id,
          };
        }
        return i;
      });

      menuItemIds = items.map((i) => i.menuItemId || i.itemId || i.id).filter(Boolean);
      menuItems = await db.menuItem.findMany({
        where: { id: { in: menuItemIds } },
      });
    }
  }

  if (menuItems.length !== menuItemIds.length) {
    throw new ApiError(400, "One or more menu items are unavailable or not found");
  }

  // Verify menu items are available at the ordering branch and for the selected order type
  let itemOrderTypeMap = null;
  if (effectiveOrderTypeId && menuItems.some((m) => m.customOrderTypeIds === undefined)) {
    try {
      const rows = await db.$queryRawUnsafe(
        'SELECT "id", "customOrderTypeIds" FROM "MenuItem" WHERE "id" = ANY($1::text[])',
        menuItems.map((m) => m.id)
      );
      itemOrderTypeMap = new Map(rows.map((r) => [r.id, r.customOrderTypeIds]));
    } catch (e) {}
  }

  for (const item of menuItems) {
    let bIds = [];
    if (Array.isArray(item.branchIds)) {
      bIds = item.branchIds;
    } else if (typeof item.branchIds === "string") {
      try {
        const parsed = JSON.parse(item.branchIds);
        if (Array.isArray(parsed)) bIds = parsed;
      } catch (e) {}
    }
    if (bIds.length > 0 && !bIds.includes(branchId)) {
      throw new ApiError(400, `Item "${item.name}" is not available at this branch.`);
    }
    if (item.branchId && item.branchId !== branchId) {
      throw new ApiError(400, `Item "${item.name}" is not available at this branch.`);
    }

    if (effectiveOrderTypeId) {
      const rawOtIds =
        item.customOrderTypeIds !== undefined
          ? item.customOrderTypeIds
          : itemOrderTypeMap?.get(item.id);
      let otIds = [];
      if (Array.isArray(rawOtIds)) {
        otIds = rawOtIds;
      } else if (typeof rawOtIds === "string") {
        try {
          const parsed = JSON.parse(rawOtIds);
          if (Array.isArray(parsed)) otIds = parsed;
        } catch (e) {}
      }
      if (otIds.length > 0 && !otIds.includes(effectiveOrderTypeId)) {
        throw new ApiError(400, `Item "${item.name}" is not available for this order type.`);
      }
    }
  }

  let subtotal = 0;
  const orderItems = items
    .filter((item) => Boolean(item && (item.menuItemId || item.itemId || item.id)))
    .map((item) => {
      const targetId = item.menuItemId || item.itemId || item.id;
      const menuItem = menuItems.find((m) => m.id === targetId);
      if (!menuItem) return null;

      let modifiersPrice = 0;
      if (item.selectedModifiers && Array.isArray(item.selectedModifiers)) {
        item.selectedModifiers.forEach((mod) => {
          if (mod.options && Array.isArray(mod.options)) {
            mod.options.forEach((opt) => {
              modifiersPrice += Number(opt.priceModifier || 0);
            });
          }
        });
      }

      let itemPrice = menuItem.price + modifiersPrice;
      if (isFreeRewardOrder) {
        if (!validatedCoupon?.menuItemId || validatedCoupon.menuItemId === targetId || isFreeRewardOrder) {
          itemPrice = 0.00;
        }
      }

      const lineTotal = itemPrice * (item.quantity || 1);
      subtotal += lineTotal;

      return {
        menuItemId: targetId,
        quantity: item.quantity || 1,
        price: itemPrice,
        notes: item.notes || null,
        selectedModifiers: item.selectedModifiers || [],
        staffId: item.staffId || null,
        staffName: item.staffName || null,
        selectedSlot: item.selectedSlot || null,
        selectedSlotDate: item.selectedSlotDate || null,
      };
    })
    .filter(Boolean);

  if (orderItems.length === 0) {
    throw new ApiError(400, "Order must contain valid menu items");
  }

  // Check for promotional discounts:
  let appliedDiscountAmount = 0;
  let appliedDiscountNote = "";
  const discountId = body.discountId;
  const clientDiscountAmount = Number(body.discountAmount) || 0;
  
  if (discountId) {
    try {
      const discountRecord = await db.discount.findUnique({ where: { id: discountId } });
      if (discountRecord && discountRecord.isActive) {
        if (discountRecord.appliedOn === "orders") {
          if (discountRecord.type === "percentage") {
            appliedDiscountAmount = (subtotal * discountRecord.value) / 100;
            if (discountRecord.maxAmount) {
              appliedDiscountAmount = Math.min(appliedDiscountAmount, discountRecord.maxAmount);
            }
          } else {
            appliedDiscountAmount = Math.min(subtotal, discountRecord.value);
          }
        } else if (discountRecord.appliedOn === "items" && Array.isArray(discountRecord.itemsList)) {
          const discountItemIds = new Set(discountRecord.itemsList.map(i => i.itemId));
          let eligibleItemsTotal = 0;
          orderItems.forEach(oi => {
            if (discountItemIds.has(oi.menuItemId)) {
              eligibleItemsTotal += oi.price * oi.quantity;
            }
          });
          if (discountRecord.type === "percentage") {
            appliedDiscountAmount = (eligibleItemsTotal * discountRecord.value) / 100;
            if (discountRecord.maxAmount) {
              appliedDiscountAmount = Math.min(appliedDiscountAmount, discountRecord.maxAmount);
            }
          } else {
            appliedDiscountAmount = Math.min(eligibleItemsTotal, discountRecord.value);
          }
        }
        appliedDiscountNote = `Discount: ${discountRecord.nameEn} (-${appliedDiscountAmount.toFixed(2)} SAR)`;
      }
    } catch (e) {
      console.warn("[APP ORDER] Failed to verify discount:", e.message);
    }
  } else if (clientDiscountAmount > 0 && body.posUnit) {
    // Only verified, active POS terminal can pass manual discountAmount without a registered discount campaign
    let verifiedPos = null;
    try {
      verifiedPos = await db.posDevice.findFirst({
        where: {
          OR: [{ deviceKey: String(body.posUnit) }, { name: String(body.posUnit) }],
          isActive: true
        }
      });
      if (verifiedPos && verifiedPos.expiresAt && new Date(verifiedPos.expiresAt) < new Date()) {
        verifiedPos = null;
      }
    } catch (e) {
      verifiedPos = null;
    }

    if (verifiedPos) {
      appliedDiscountAmount = Math.min(subtotal, clientDiscountAmount);
      appliedDiscountNote = `Manual POS Discount: -${appliedDiscountAmount.toFixed(2)} SAR`;
    } else {
      console.warn(`[APP ORDER] Rejected manual discount: unverified posUnit '${body.posUnit}'`);
    }
  }

  if (validatedCoupon?.isTenantCoupon && !isFreeRewardOrder) {
    const currentChannel = tableId ? "qr_table" : (qrCashierId ? "qr_cashier" : (body.posUnit ? "pos" : "servi_app"));
    const { discountAmount: couponDiscount } = await validateAndComputeTenantCoupon({
      db,
      tenantCoupon: validatedCoupon,
      cleanCode: validatedCoupon.code,
      branchId,
      subtotal,
      orderItems,
      menuItems,
      currentChannel,
      userId,
      tenantId,
    });
    if (couponDiscount > 0) {
      appliedDiscountAmount = Math.min(subtotal, appliedDiscountAmount + couponDiscount);
      appliedDiscountNote = appliedDiscountNote
        ? `${appliedDiscountNote} | Coupon ${validatedCoupon.code} (-${couponDiscount.toFixed(2)} SAR)`
        : `Coupon ${validatedCoupon.code} (-${couponDiscount.toFixed(2)} SAR)`;
    }
  }

  const vatRate = tenant?.vatPercentage !== undefined ? Number(tenant.vatPercentage) : 15.0;
  const discountedSubtotal = Math.max(0, Number((subtotal - appliedDiscountAmount).toFixed(2)));
  const vatAmount = Number((discountedSubtotal * (vatRate / 100)).toFixed(2));
  const calculatedTotalWithVat = Number((discountedSubtotal + vatAmount).toFixed(2));

  // Protect against price tampering: enforce server-calculated total with +/- 0.05 rounding tolerance
  let finalOrderTotal = calculatedTotalWithVat;
  if (body.total !== undefined && body.total !== null && !isNaN(Number(body.total))) {
    const passedTotal = Number(Number(body.total).toFixed(2));
    if (Math.abs(passedTotal - calculatedTotalWithVat) <= 0.05) {
      finalOrderTotal = passedTotal;
    } else {
      console.warn(`[APP ORDER] Client total (${passedTotal}) differs from verified total (${calculatedTotalWithVat}). Enforcing server-calculated total.`);
      finalOrderTotal = calculatedTotalWithVat;
    }
  }

  // 1. Normalize and resolve Order Type (never store SCHEDULED as order type)
  let resolvedOrderType = "TAKEAWAY";
  const typeLower = String(type || "").toLowerCase().trim();
  if (typeLower === "dine_in" || typeLower === "dine in" || !!tableId) {
    resolvedOrderType = "DINE_IN";
  } else if (typeLower === "deliver_to_car" || typeLower === "deliver to car" || typeLower.includes("car") || typeLower.includes("curbside")) {
    resolvedOrderType = "DELIVER_TO_CAR";
  } else if (typeLower === "delivery" || typeLower.includes("delivery")) {
    resolvedOrderType = "DELIVERY";
  } else if (typeLower === "takeaway" || typeLower === "take away" || typeLower === "pickup") {
    resolvedOrderType = "TAKEAWAY";
  } else if (typeLower === "scheduled") {
    resolvedOrderType = "TAKEAWAY";
  }

  if (customOrderTypeId && resolvedOrderType !== "DELIVER_TO_CAR") {
    try {
      const customType = await db.customOrderType.findUnique({ where: { id: customOrderTypeId } });
      if (customType) {
        const ctName = customType.name.toLowerCase();
        if (ctName.includes("car") || ctName.includes("curbside")) {
          resolvedOrderType = "DELIVER_TO_CAR";
        } else if (ctName.includes("delivery")) {
          resolvedOrderType = "DELIVERY";
        } else if (ctName.includes("dine") || ctName.includes("table")) {
          resolvedOrderType = "DINE_IN";
        } else if (ctName.includes("take") || ctName.includes("pick")) {
          resolvedOrderType = "TAKEAWAY";
        }
      }
    } catch (_) {}
  }

  const orderNumber = generateOrderNumber();
  let finalNotes = notes || "";
  if (appliedDiscountNote && !finalNotes.toLowerCase().includes("discount")) {
    finalNotes = finalNotes ? `${finalNotes} | ${appliedDiscountNote}` : appliedDiscountNote;
  }
  if (customerName) {
    finalNotes = finalNotes ? `Customer: ${customerName} | ${finalNotes}` : `Customer: ${customerName}`;
  }
  if (validatedCoupon && validatedCoupon.code) {
    const couponTag = `[COUPON:${validatedCoupon.code}]`;
    if (!finalNotes.includes(couponTag)) {
      finalNotes = finalNotes ? `${finalNotes} ${couponTag}` : couponTag;
    }
  }

  // 2. Extract and format Car Details for Curbside / Deliver to Car
  const carData = body.carDetails || body.car || (body.carBrand || body.plateNumber || body.carNumber ? {
    brand: body.carBrand,
    model: body.carModel,
    color: body.carColor,
    plateNumber: body.plateNumber || body.carNumber,
  } : null);

  if (carData) {
    resolvedOrderType = "DELIVER_TO_CAR";
    const cBrand = carData.brand || carData.carBrand || "";
    const cModel = carData.model || carData.carModel || "";
    const cColor = carData.color || carData.carColor || "";
    const cPlate = carData.plateNumber || carData.carPlate || carData.carNumber || carData.number || "";
    const parts = [
      cBrand,
      cModel,
      cColor ? `(${cColor})` : null,
      cPlate ? `[Plate: ${cPlate}]` : null
    ].filter(Boolean).join(" ");

    const carTag = parts ? `🚗 Car: ${parts}` : "";
    if (carTag && !finalNotes.includes(carTag)) {
      finalNotes = finalNotes ? `${carTag} | ${finalNotes}` : carTag;
    }
  }

  // 3. Extract and format Address Details for Home Service / Delivery
  const addressData = body.address || body.addressDetails || body.deliveryAddress || (body.addressStreet || body.street || body.addressBuilding || body.building || body.googleMapsUrl || body.mapUrl ? {
    title: body.addressTitle || "Home",
    street: body.addressStreet || body.street,
    building: body.addressBuilding || body.building,
    apartment: body.addressApartment || body.addressUnit || body.apartment,
    floor: body.addressFloor || body.floor,
    city: body.addressCity || body.city || "Riyadh",
    notes: body.addressNotes || body.addressInstructions || body.instructions,
    mapUrl: body.googleMapsUrl || body.mapUrl || (body.address && (body.address.googleMapsUrl || body.address.mapUrl)),
  } : null);

  if (addressData && (addressData.street || addressData.building || addressData.mapUrl)) {
    const aTitle = addressData.title || "Home";
    const aStreet = addressData.street || "";
    const aBldg = addressData.building ? `Bldg ${addressData.building}` : "";
    const aFloor = addressData.floor ? `Floor ${addressData.floor}` : "";
    const aApt = addressData.apartment ? `Apt ${addressData.apartment}` : "";
    const aCity = addressData.city || "";
    const aNotes = addressData.notes || addressData.instructions || "";
    const aMapUrl = (addressData.mapUrl || addressData.googleMapsUrl || "").trim();

    const addrParts = [
      `[${aTitle}]`,
      aStreet,
      aBldg,
      aFloor,
      aApt,
      aCity
    ].filter(Boolean).join(", ");

    let addrTag = addrParts ? `🏠 Address: ${addrParts}` : "";
    if (aNotes) {
      addrTag = addrTag ? `${addrTag} (Notes: ${aNotes})` : `🏠 Notes: ${aNotes}`;
    }
    if (aMapUrl) {
      addrTag = addrTag ? `${addrTag} (Map: ${aMapUrl})` : `📍 Map: ${aMapUrl}`;
    }
    if (addrTag && !finalNotes.includes(addrTag)) {
      finalNotes = finalNotes ? `${addrTag} | ${finalNotes}` : addrTag;
    }
  }
  let pointsRedeemed = null;

  // Lookup or create customer account by phone number in central AppUser table
  let finalCustomerId = userId || null;
  if (customerPhone) {
    const cleanedPhone = normalisePhone(customerPhone);
    try {
      let appUser = await mainPrisma.appUser.findUnique({
        where: { phone: cleanedPhone }
      });
      if (!appUser) {
        appUser = await mainPrisma.appUser.create({
          data: {
            phone: cleanedPhone,
            name: customerName ? customerName.trim() : "Guest Customer"
          }
        });
      } else if (customerName && customerName.trim() && customerName.trim().toLowerCase() !== "test" && appUser.name !== customerName.trim()) {
        await mainPrisma.appUser.update({
          where: { id: appUser.id },
          data: { name: customerName.trim() }
        });
      }
      
      // If car details were supplied for curbside order, auto-save to user profile
      if (carData && (carData.plateNumber || carData.carPlate || carData.brand || carData.carBrand)) {
        try {
          const cPlate = (carData.plateNumber || carData.carPlate || carData.carNumber || carData.number || '').trim();
          const cBrand = (carData.brand || carData.carBrand || '').trim();
          const cColor = (carData.color || carData.carColor || '').trim();
          const cModel = (carData.model || carData.carModel || '').trim();

          const currentCars = Array.isArray(appUser.cars) ? [...appUser.cars] : [];
          const exists = currentCars.some(
            c => (cPlate && (c.plateNumber === cPlate || c.plate === cPlate || c.carPlate === cPlate || c.number === cPlate || c.carNumber === cPlate)) ||
                 (!cPlate && cBrand && (
                   c.brand === cBrand ||
                   c.model === cBrand ||
                   (c.brand && c.model && `${c.brand} ${c.model}` === cBrand) ||
                   c.name === cBrand ||
                   c.carBrand === cBrand
                 ))
          );

          if (!exists && (cPlate || cBrand)) {
            const newCar = {
              id: 'car_' + Date.now(),
              brand: cBrand,
              model: cModel,
              color: cColor,
              plateNumber: cPlate,
              isDefault: currentCars.length === 0,
            };
            currentCars.push(newCar);
            await mainPrisma.appUser.update({
              where: { id: appUser.id },
              data: { cars: currentCars }
            });
            appUser.cars = currentCars;
          }
        } catch (carErr) {
          console.error('[PUBLIC ORDER] Failed to auto-save car to appUser:', carErr.message);
        }
      }

      // If address details were supplied for home service order, auto-save to user profile
      if (addressData && (addressData.street || addressData.building)) {
        try {
          const aStreet = (addressData.street || "").trim();
          const aBldg = (addressData.building || "").trim();
          const aApt = (addressData.apartment || "").trim();
          const aFloor = (addressData.floor || "").trim();
          const aCity = (addressData.city || "Riyadh").trim();
          const aTitle = (addressData.title || "Home").trim();
          const aNotes = (addressData.notes || addressData.instructions || "").trim();

          const currentAddresses = Array.isArray(appUser.addresses) ? [...appUser.addresses] : [];
          const exists = currentAddresses.some(
            a => a.street && a.street.toLowerCase() === aStreet.toLowerCase() &&
                 (a.building || "").toLowerCase() === aBldg.toLowerCase()
          );

          const aMapUrl = (addressData.mapUrl || addressData.googleMapsUrl || "").trim();
          if (!exists && (aStreet || aBldg || aMapUrl)) {
            const newAddr = {
              id: 'addr_' + Date.now(),
              title: aTitle,
              street: aStreet,
              building: aBldg,
              apartment: aApt,
              floor: aFloor,
              city: aCity,
              notes: aNotes,
              mapUrl: aMapUrl || undefined,
              doorstepImages: [],
              isDefault: currentAddresses.length === 0,
            };
            currentAddresses.push(newAddr);
            await mainPrisma.appUser.update({
              where: { id: appUser.id },
              data: { addresses: currentAddresses }
            });
            appUser.addresses = currentAddresses;
          }
        } catch (addrErr) {
          console.error('[PUBLIC ORDER] Failed to auto-save address to appUser:', addrErr.message);
        }
      }

      finalCustomerId = appUser.id;
    } catch (err) {
      console.error("[PUBLIC ORDER] Failed to lookup/create appUser by phone:", err.message);
    }
  }

  if (paymentMethod === "points") {
    const targetUserId = finalCustomerId || userId;
    if (!targetUserId) {
      throw new ApiError(400, "Customer phone number is required to pay with loyalty points.");
    }
    const tenantObj = tenant || (await mainPrisma.tenant.findUnique({ where: { id: tenantId } }));
    if (!tenantObj?.subLoyalty || !tenantObj?.loyaltyEnabled || tenantObj?.loyaltyRedeemPoints === false) {
      throw new ApiError(400, "Loyalty points redemption is currently disabled for this brand.");
    }

    // Check item eligibility for points redemption
    let redeemEligibleIds = tenantObj?.loyaltyRedeemEligibleItemIds;
    if (redeemEligibleIds === undefined || redeemEligibleIds === null) {
      try {
        const rows = await mainPrisma.$queryRawUnsafe(
          'SELECT "loyaltyRedeemEligibleItemIds" FROM "Tenant" WHERE id = $1',
          tenantId
        );
        redeemEligibleIds = rows?.[0]?.loyaltyRedeemEligibleItemIds || null;
      } catch (_) {}
    }

    if (Array.isArray(redeemEligibleIds)) {
      const eligibleSet = new Set(redeemEligibleIds);
      for (const item of orderItems) {
        const itemId = item.menuItemId || item.id;
        if (!eligibleSet.has(itemId)) {
          const menuItem = menuItems.find((m) => m.id === itemId);
          const itemName = menuItem?.name || 'Selected item';
          throw new ApiError(400, `Item "${itemName}" cannot be purchased with loyalty points.`);
        }
      }
    }

    const redeemRate = Number(tenantObj?.loyaltyRedeemRate || 100.0);
    const pointsCost = Math.round(subtotal * redeemRate);
    const wallet = await loyaltyService.getWallet(db, targetUserId, tenantId);
    if (!wallet || wallet.points < pointsCost) {
      throw new ApiError(400, `Insufficient points balance. Order requires ${pointsCost} pts, but available balance is ${wallet?.points || 0} pts.`);
    }
    pointsRedeemed = pointsCost;
    // Redeem points — link transaction to this order so the wallet history shows the order number
    await loyaltyService.redeemPoints(
      db,
      targetUserId,
      pointsCost,
      `Redeemed ${pointsCost} pts for order #${orderNumber}`,
      tenantId,
      { orderId: null, orderNumber, source: "app" } // orderId filled after order creation below
    );
    finalNotes = finalNotes ? `${finalNotes} | Points Payment` : "Points Payment";
  }

  let orderStaffId = null;
  let staffName = null;
  if (staffId) {
    const staffExists = await db.user.findUnique({ where: { id: staffId } });
    if (staffExists) {
      orderStaffId = staffId;
      staffName = staffExists.name;
    } else {
      const mockNames = {
        chefAhmed: "Chef Ahmed",
        chefSarah: "Chef Sarah",
        chefJohn: "Chef John"
      };
      const mockName = mockNames[staffId] || staffId;
      staffName = mockName;
    }
  }

  const finalQrCashierId = qrCashierId || cashierId || null;
  const orderSource = source || (tableId ? "qr_table" : (finalQrCashierId ? "qr_cashier" : "app"));

  // Look up fee percentage and loyalty earn rate from main database using order channel source
  let feeRate = 0.0;
  let orderLoyaltyEarnRate = 0.0;
  if (tenantId) {
    try {
      const tenantObj = tenant || (await mainPrisma.tenant.findUnique({ where: { id: tenantId } }));
      if (tenantObj) {
        feeRate = resolveTenantFeeRate(tenantObj, orderSource);
        const { calculatePointsForOrder } = require("../../shared/loyalty/loyaltyEligibility");
        const isPointsConfigActive = Boolean(tenantObj.subLoyalty && tenantObj.loyaltyEnabled && tenantObj.loyaltyAddPoints !== false);
        let isPointsActive = false;
        if (isPointsConfigActive) {
          const tenantEarnRate = Number(tenantObj.loyaltyEarnRate !== undefined && tenantObj.loyaltyEarnRate !== null ? tenantObj.loyaltyEarnRate : 1.0);
          const ptsCalc = calculatePointsForOrder(orderItems, total, tenantEarnRate, tenantObj);
          if (ptsCalc.isEligible && ptsCalc.pointsToEarn > 0) {
            isPointsActive = true;
            orderLoyaltyEarnRate = tenantEarnRate;
          } else {
            orderLoyaltyEarnRate = 0.0;
          }
        } else {
          orderLoyaltyEarnRate = 0.0;
        }

        const stampProg = Array.isArray(tenantObj.stampPrograms) ? tenantObj.stampPrograms[0] : null;
        const isStampsActive = Boolean(tenantObj.subStamps && stampProg && stampProg.enabled !== false);
        const stampsSnapshotTag = isStampsActive ? "[STAMPS_ELIGIBLE:true]" : "[STAMPS_ELIGIBLE:false]";
        const pointsSnapshotTag = isPointsActive ? "[POINTS_ELIGIBLE:true]" : "[POINTS_ELIGIBLE:false]";
        finalNotes = [finalNotes, stampsSnapshotTag, pointsSnapshotTag].filter(Boolean).join(" ");
      }
    } catch (e) {
      console.error("Failed to query tenant fee settings:", e.message);
    }
  }

  const slotDetails = orderItems
    .filter(i => i.staffId && i.selectedSlot)
    .map(i => ({
      staffId: i.staffId,
      staffName: i.staffName,
      selectedSlot: i.selectedSlot,
      selectedSlotDate: i.selectedSlotDate,
      menuItemId: i.menuItemId,
      quantity: i.quantity,
    }));

  const order = await db.$transaction(async (tx) => {
    // Prevent double booking with transaction-level advisory locks
    if (tableId && selectedSlot && selectedSlotDate) {
      const tableLockKey = `slot_tbl_${branchId}_${tableId}_${selectedSlotDate}_${selectedSlot}`;
      try {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tableLockKey}))`;
      } catch (lockErr) {
        console.warn("[APP ORDER LOCK] Advisory lock skipped/unsupported:", lockErr.message);
      }
      const existingTableBooking = await tx.order.findFirst({
        where: {
          branchId,
          tableId,
          selectedSlotDate,
          selectedSlot,
          status: { notIn: ["CANCELLED", "REFUNDED"] }
        }
      });
      if (existingTableBooking) {
        throw new ApiError(409, `This table is already booked for ${selectedSlotDate} at ${selectedSlot}. Please choose a different time slot.`);
      }
    }

    for (const check of staffSlotChecks) {
      const staffLockKey = `slot_stf_${check.staffId}_${check.selectedSlotDate}_${check.selectedSlot}`;
      try {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${staffLockKey}))`;
      } catch (lockErr) {
        console.warn("[APP ORDER LOCK] Advisory lock skipped/unsupported:", lockErr.message);
      }
      const existingStaffBooking = await tx.order.findFirst({
        where: {
          staffId: check.staffId,
          selectedSlotDate: check.selectedSlotDate,
          selectedSlot: check.selectedSlot,
          status: { notIn: ["CANCELLED", "REFUNDED"] }
        }
      });
      if (existingStaffBooking) {
        throw new ApiError(409, `The selected specialist is already booked for ${check.selectedSlotDate} at ${check.selectedSlot}. Please choose a different time slot.`);
      }

      const existingItemBooking = await tx.orderItem.findFirst({
        where: {
          staffId: check.staffId,
          selectedSlotDate: check.selectedSlotDate,
          selectedSlot: check.selectedSlot,
          order: {
            status: { notIn: ["CANCELLED", "REFUNDED"] }
          }
        }
      });
      if (existingItemBooking) {
        throw new ApiError(409, `The selected specialist is already booked for ${check.selectedSlotDate} at ${check.selectedSlot}. Please choose a different time slot.`);
      }
    }

    // Booking payment mode & policy snapshot
    const isBookingOrder = resolvedOrderType === "SCHEDULED" || Boolean(selectedSlot) || Boolean(payMode);
    const bPolicy = tenant?.bookingPolicy && typeof tenant.bookingPolicy === "object" ? tenant.bookingPolicy : null;
    let resolvedPayMode = null;
    let resolvedPaidNow = null;
    let resolvedBalanceDue = null;
    let resolvedPolicyAcceptedAt = null;
    let resolvedPolicySnapshot = null;

    if (isBookingOrder && !isFreeRewardOrder && paymentMethod !== "points") {
      const requestedMode = payMode || "full";
      if (!["full", "deposit", "venue"].includes(requestedMode)) {
        throw new ApiError(400, "Invalid payMode");
      }
      if (requestedMode === "venue" && !bPolicy?.payAtVenue) {
        throw new ApiError(400, "Pay at the venue is not enabled for this brand");
      }
      if (requestedMode === "deposit" && (!bPolicy?.deposit || !bPolicy.deposit.value)) {
        throw new ApiError(400, "Deposit is not enabled for this brand");
      }
      resolvedPayMode = requestedMode;
      if (requestedMode === "venue") {
        resolvedPaidNow = 0;
      } else if (requestedMode === "deposit") {
        const dep = bPolicy.deposit.type === "percent"
          ? (finalOrderTotal * bPolicy.deposit.value) / 100
          : bPolicy.deposit.value;
        resolvedPaidNow = Math.round(Math.min(dep, finalOrderTotal) * 100) / 100;
      } else {
        resolvedPaidNow = finalOrderTotal;
      }
      resolvedBalanceDue = Math.round(Math.max(0, finalOrderTotal - resolvedPaidNow) * 100) / 100;
      if (bPolicy) {
        resolvedPolicyAcceptedAt = new Date();
        resolvedPolicySnapshot = bPolicy;
      }
    }

    const createdOrder = await tx.order.create({
      data: {
        orderNumber,
        status: shouldAutoAccept ? "ACCEPTED" : "PENDING",
        customerId: finalCustomerId,
        customerPhone: customerPhone ? normalisePhone(customerPhone) : null,
        branchId,
        tableId: tableId || null,
        qrCashierId: finalQrCashierId,
        userId: orderStaffId,
        staffId: staffId || null,
        staffName: staffName || null,
        selectedSlot: selectedSlot || null,
        selectedSlotDate: selectedSlotDate || null,
        slotDetails: slotDetails.length > 0 ? slotDetails : null,
        type: resolvedOrderType,
        notes: finalNotes || null,
        total: finalOrderTotal,
        feeRate,
        loyaltyEarnRate: orderLoyaltyEarnRate,
        source: orderSource,
        paymentMethod: paymentMethod || "cash",
        pointsRedeemed: pointsRedeemed,
        payMode: resolvedPayMode,
        paidNow: resolvedPaidNow,
        balanceDue: resolvedBalanceDue,
        policyAcceptedAt: resolvedPolicyAcceptedAt,
        policySnapshot: resolvedPolicySnapshot,
        customOrderTypeId: customOrderTypeId || null,
        items: {
          create: orderItems.map((oi) => ({
            menuItemId: oi.menuItemId,
            quantity: oi.quantity || 1,
            price: oi.price,
            notes: oi.notes || null,
            selectedModifiers: oi.selectedModifiers || [],
            staffId: oi.staffId || null,
            staffName: oi.staffName || null,
            selectedSlot: oi.selectedSlot || null,
            selectedSlotDate: oi.selectedSlotDate || null,
          })),
        },
      },
      include: {
        items: { include: { menuItem: true } },
        branch: true,
        table: true,
      },
    });

    // Change selected table status to busy for dine-in orders
    if (createdOrder.tableId) {
      try {
        await tx.table.update({
          where: { id: createdOrder.tableId },
          data: { status: "busy" }
        });
      } catch (tblErr) {
        console.error("[APP ORDER] Failed to update table status to busy:", tblErr.message);
      }
    }

    if (userId) {
      notificationEngine.cancelCartReminders(userId).catch(() => {});
    }

    return createdOrder;
  });

  // Mark redeemed coupon unusable and deduct stamps if coupon was supplied
  if (discountId) {
    try {
      await db.discount.update({
        where: { id: discountId },
        data: { customerCount: { increment: 1 } }
      });
    } catch (err) {}
  }

  if (validatedCoupon) {
    if (validatedCoupon.isTenantCoupon) {
      try {
        await db.coupon.update({
          where: { id: validatedCoupon.id },
          data: { usedCount: { increment: 1 } }
        });
      } catch (err) {
        console.error("[APP ORDER] Failed to increment tenant coupon usedCount:", err.message);
      }
    } else {
      try {
        const isOrderCompletedDirectly = order.status === "COMPLETED";
        if (isOrderCompletedDirectly) {
          await mainPrisma.earnedCoupon.update({
            where: { id: validatedCoupon.id },
            data: {
              status: "USED",
              isUsed: true,
              usedAt: new Date(),
              orderId: order.id,
              orderNumber: order.orderNumber,
            }
          });

          // Deduct stamps from customer wallet
          const appUserId = validatedCoupon.appUserId || finalCustomerId || userId;
          if (appUserId && tenantId) {
            const wallet = await mainPrisma.wallet.findFirst({
              where: { appUserId, tenantId }
            });
            if (wallet) {
              await mainPrisma.wallet.update({
                where: { id: wallet.id },
                data: { stamps: 0 }
              });
              await mainPrisma.walletTransaction.create({
                data: {
                  walletId: wallet.id,
                  points: 0,
                  description: `Redeemed Stamp Coupon ${validatedCoupon.code} for Free Order #${orderNumber}`,
                  tenantId
                }
              });
              const { pushStampPassUpdate } = require("../../services/appleWallet.service");
              pushStampPassUpdate(appUserId, tenantId).catch(() => {});
            }
          }
        } else {
          // When order is created, don't change coupon status to USED until accepted by the brand/branch.
          // Set status to PROCESSING and track orderId & orderNumber. Stamps remain intact.
          await mainPrisma.earnedCoupon.update({
            where: { id: validatedCoupon.id },
            data: {
              status: "PROCESSING",
              orderId: order.id,
              orderNumber: order.orderNumber,
              isUsed: false,
              usedAt: null,
            }
          });
          console.log(`[APP ORDER] Coupon ${validatedCoupon.code} set to PROCESSING for order #${order.orderNumber}`);
        }
      } catch (err) {
        console.error("[APP ORDER] Failed to update earned coupon status:", err.message);
      }
    }
  }

  const initialStatus = order.status;

  // Award points & stamps if order is COMPLETED upon creation (except if paid by points or free reward)
  if (order.status === "COMPLETED" && (userId || finalCustomerId) && paymentMethod !== "points" && paymentMethod !== "free_reward") {
    try {
      const { isOrderEligibleForLoyalty } = require("../../shared/loyalty/loyaltyEligibility");
      const pointsEligible = await isOrderEligibleForLoyalty(order, tenantId, "POINTS", tenant);
      const stampsEligible = await isOrderEligibleForLoyalty(order, tenantId, "STAMPS", tenant);

      if (pointsEligible || stampsEligible) {
        let effectiveEarnRate = 0.0;
        let pointsEarned = 0;
        if (pointsEligible) {
          if (order.loyaltyEarnRate !== undefined && order.loyaltyEarnRate !== null) {
            effectiveEarnRate = Number(order.loyaltyEarnRate);
          } else {
            effectiveEarnRate = Number(tenant?.loyaltyEarnRate !== undefined && tenant?.loyaltyEarnRate !== null ? tenant.loyaltyEarnRate : 1.0);
          }
          const { calculatePointsForOrder } = require("../../shared/loyalty/loyaltyEligibility");
          const ptsCalc = calculatePointsForOrder(order.items || orderItems, order.total, effectiveEarnRate, tenant);
          pointsEarned = ptsCalc.pointsToEarn;
        }

        await loyaltyService.earnPoints(
          db,
          finalCustomerId || userId,
          pointsEarned,
          `Earned on Order #${orderNumber}`,
          tenantId,
          {
            source: "app",
            orderId: order.id,
            orderNumber: orderNumber,
            orderCreatedAt: order.createdAt,
            pointsEligible,
            stampsEligible,
            notes: order.notes,
            items: order.items || orderItems
          }
        );
      } else {
        console.log(`[APP ORDER] Points/Stamps was NOT enabled at order creation time (${order.createdAt}). Skipping award for order #${orderNumber}`);
      }
    } catch (err) {
      console.error("[APP ORDER] Failed to award loyalty points/stamps:", err.message);
    }
  }

  // Now back-fill orderId on the wallet transaction we created above
  if (paymentMethod === "points" && userId) {
    try {
      await require("../../config/prisma").walletTransaction.updateMany({
        where: { orderNumber, walletId: { not: undefined } },
        data: { orderId: order.id },
      });
    } catch (err) {
      console.warn("[APP ORDER] Could not back-fill orderId on wallet transaction:", err.message);
    }
  }

  let user = null;
  if (userId) {
    try {
      user = await mainPrisma.appUser.findUnique({ where: { id: userId } });
    } catch (err) {
      console.error("[APP ORDER] Failed to lookup appUser for order:", err.message);
    }
  }
  order.user = user;

  // Create order in main database
  try {
    await mainPrisma.order.create({
      data: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        type: order.type,
        total: order.total,
        notes: order.notes,
        feeRate: order.feeRate,
        loyaltyEarnRate: order.loyaltyEarnRate,
        paymentMethod: paymentMethod || "cash",
        pointsRedeemed: pointsRedeemed,
        payMode: order.payMode || null,
        paidNow: order.paidNow ?? null,
        balanceDue: order.balanceDue ?? null,
        policyAcceptedAt: order.policyAcceptedAt || null,
        policySnapshot: order.policySnapshot || null,
        tenantId: tenantId,
        branchId: order.branchId,
        tableId: order.tableId,
        qrCashierId: order.qrCashierId,
        source: order.source,
        appUserId: userId,
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        slotDetails: order.slotDetails || null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      }
    });
  } catch (err) {
    console.error("[APP ORDER] Failed to create order in main database:", err.message);
  }

  // Sync to super admin aggregated orders synchronously
  await syncToAggregatedOrder(db, tenantId, order).catch(console.error);

  const notificationHooks = require("../../services/notificationHooks.service");
  notificationHooks.onOrderPlaced(order, { tenantId, branchId: order.branchId }).catch(() => {});

  return order;
};

// ─── enrichOrdersWithPointsEarned ───────────────────────────────────────────

const enrichOrdersWithPointsEarned = async (ordersList, tenantMap = {}) => {
  if (!Array.isArray(ordersList) || ordersList.length === 0) return [];

  const orderIds = ordersList.map((o) => o.id).filter(Boolean);
  const orderNumbers = ordersList.map((o) => o.orderNumber).filter(Boolean);

  let earnTxs = [];
  if (orderIds.length > 0 || orderNumbers.length > 0) {
    try {
      earnTxs = await mainPrisma.walletTransaction.findMany({
        where: {
          points: { gt: 0 },
          OR: [
            ...(orderIds.length > 0 ? [{ orderId: { in: orderIds } }] : []),
            ...(orderNumbers.length > 0 ? [{ orderNumber: { in: orderNumbers } }] : []),
          ],
        },
      });
    } catch (e) {
      console.error("[enrichOrdersWithPointsEarned] Failed to query wallet transactions:", e.message);
    }
  }

  return ordersList.map((o) => {
    const earnTx = earnTxs.find(
      (tx) =>
        (tx.orderId && tx.orderId === o.id) ||
        (tx.orderNumber && tx.orderNumber === o.orderNumber)
    );

    let pointsEarned = 0;
    const pm = (o.paymentMethod || "").toLowerCase();
    const isCouponReward =
      pm === "coupon" ||
      pm === "free_reward" ||
      (o.notes &&
        (o.notes.includes("Free Stamp Reward") ||
          o.notes.includes("Stamp Reward Coupon") ||
          o.notes.includes("[POINTS_ELIGIBLE:false]")));
    const isPointsPayment =
      pm === "points" ||
      (o.pointsRedeemed && o.pointsRedeemed > 0) ||
      (o.notes &&
        (o.notes.includes("Paid by Loyalty Points") ||
          o.notes.includes("Points Payment")));
    const isHaltedOrCancelled =
      o.status === "HALTED" || o.status === "CANCELLED";

    if (isCouponReward || isPointsPayment || isHaltedOrCancelled) {
      pointsEarned = 0;
    } else if (earnTx) {
      pointsEarned = Math.abs(earnTx.points);
    } else if (
      o.loyaltyEarnRate !== undefined &&
      o.loyaltyEarnRate !== null &&
      Number(o.loyaltyEarnRate) > 0
    ) {
      pointsEarned = Math.floor(Number(o.total || 0) * Number(o.loyaltyEarnRate));
    } else {
      const tenant = o.tenantId ? tenantMap[o.tenantId] : null;
      if (
        tenant &&
        tenant.subLoyalty &&
        tenant.loyaltyEnabled &&
        tenant.loyaltyAddPoints !== false
      ) {
        const rate = Number(
          tenant.loyaltyEarnRate !== undefined &&
            tenant.loyaltyEarnRate !== null
            ? tenant.loyaltyEarnRate
            : 1.0
        );
        pointsEarned = Math.floor(Number(o.total || 0) * rate);
      } else {
        pointsEarned = 0;
      }
    }

    return {
      ...o,
      pointsEarned,
    };
  });
};

// ─── getMyOrders ──────────────────────────────────────────────────────────────

const getMyOrders = async (db, userId, { page = 1, limit = 20, tenantId = null } = {}) => {
  const skip = (page - 1) * limit;

  // Fetch user details to get phone number for matching guest/POS orders
  let userPhone = null;
  if (userId) {
    try {
      const u = await mainPrisma.appUser.findUnique({ where: { id: userId } });
      if (u && u.phone) {
        userPhone = u.phone;
      }
    } catch (e) {
      console.error("[getMyOrders] Failed to fetch user phone:", e.message);
    }
  }

  // Resolve target tenantId if tenantId is passed as a slug
  let targetTenantId = tenantId;
  if (tenantId) {
    const tenantObj = await mainPrisma.tenant.findFirst({
      where: { OR: [{ id: tenantId }, { slug: tenantId }] }
    });
    if (tenantObj) {
      targetTenantId = tenantObj.id;
    }
  }

  const userMatchCondition = userPhone
    ? { OR: [{ customerId: userId }, { customerPhone: userPhone }] }
    : { customerId: userId };

  if (db && !tenantId) {
    const [orders, total] = await db.$transaction([
      db.order.findMany({
        where: userMatchCondition,
        include: {
          items: { include: { menuItem: { select: { id: true, name: true, nameAr: true, price: true, prepTime: true } } } },
          branch: { select: { id: true, name: true, nameAr: true, address: true, lat: true, lng: true } },
          customOrderType: { select: { id: true, name: true, nameAr: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      db.order.count({ where: userMatchCondition }),
    ]);

    const baseFormatted = orders.map((o) => ({
      ...o,
      branch: o.branch ? { ...o.branch, addressAr: o.branch.addressAr || null } : null,
      items: (o.items || []).map((it) => ({
        ...it,
        menuItem: it.menuItem ? { ...it.menuItem, nameAr: it.menuItem.nameAr || null } : null,
      })),
    }));

    const formattedOrders = await enrichOrdersWithPointsEarned(baseFormatted);

    return {
      orders: formattedOrders,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: skip + limit < total,
      },
    };
  }

  // Look up order IDs matching user phone from AggregatedOrder table if userPhone exists
  let phoneOrderIds = [];
  if (userPhone) {
    try {
      const matchedAgg = await mainPrisma.aggregatedOrder.findMany({
        where: { customerPhone: userPhone },
        select: { orderId: true },
      });
      phoneOrderIds = matchedAgg.map((a) => a.orderId).filter(Boolean);
    } catch (e) {
      console.error("[getMyOrders] Failed to query aggregated orders by phone:", e.message);
    }
  }

  // Query main database with optional brand filter
  const mainWhereCondition = {
    ...(userPhone && phoneOrderIds.length > 0
      ? { OR: [{ appUserId: userId }, { id: { in: phoneOrderIds } }] }
      : { appUserId: userId }),
    ...(targetTenantId ? { tenantId: targetTenantId } : {}),
  };

  const total = await mainPrisma.order.count({ where: mainWhereCondition });
  const mainOrders = await mainPrisma.order.findMany({
    where: mainWhereCondition,
    orderBy: { createdAt: "desc" },
    skip,
    take: limit,
  });

  const { getTenantClient } = require("../../config/tenantManager");
  const enrichedOrders = [];
  const tenantMap = {};

  for (const mainOrder of mainOrders) {
    try {
      let tenant = tenantMap[mainOrder.tenantId];
      if (!tenant) {
        tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
        if (tenant) tenantMap[mainOrder.tenantId] = tenant;
      }
      if (tenant) {
        const tenantDb = getTenantClient(tenant.dbUrl);
        const detailedOrder = await tenantDb.order.findUnique({
          where: { id: mainOrder.id },
          include: {
            items: { include: { menuItem: { select: { id: true, name: true, nameAr: true, price: true, prepTime: true } } } },
            branch: { select: { id: true, name: true, nameAr: true, address: true, lat: true, lng: true } },
            customOrderType: { select: { id: true, name: true, nameAr: true } },
          },
        });
        if (detailedOrder) {
          const { getAppImageURL } = require("../../config");
          enrichedOrders.push({
            ...detailedOrder,
            tenantId: tenant.id,
            tenantName: tenant.name,
            tenantSlug: tenant.slug,
            brandLogo: getAppImageURL(tenant.logoUrl) || "https://images.unsplash.com/photo-1513104890138-7c749659a591?w=100&h=100&fit=crop",
            tenantLogo: getAppImageURL(tenant.logoUrl),
            brandName: tenant.name,
            brandNameAr: tenant.nameAr || null,
          });
          continue;
        }
      }
    } catch (err) {
      console.error(`Failed to enrich order ${mainOrder.id} for user ${userId}:`, err.message);
    }

    // Fallback if tenant DB lookup fails
    enrichedOrders.push({
      ...mainOrder,
      items: [],
      branch: { id: mainOrder.branchId, name: "Unknown Branch", address: null, lat: null, lng: null }
    });
  }

  const finalEnrichedOrders = await enrichOrdersWithPointsEarned(enrichedOrders, tenantMap);

  return {
    orders: finalEnrichedOrders,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasNextPage: skip + limit < total,
    },
  };
};

// ─── getOrder ─────────────────────────────────────────────────────────────────

const getOrder = async (db, orderId, userId, tenantId = null, tenantObj = null) => {
  let detailedOrder = null;
  let tenant = tenantObj || null;

  // Fetch user details to get phone number for matching guest/POS orders
  let userPhone = null;
  if (userId) {
    try {
      const u = await mainPrisma.appUser.findUnique({ where: { id: userId } });
      if (u && u.phone) {
        userPhone = u.phone;
      }
    } catch (e) {
      console.error("[getOrder] Failed to fetch user phone:", e.message);
    }
  }

  if (db) {
    const userMatchCondition = userPhone
      ? { id: orderId, OR: [{ customerId: userId }, { customerPhone: userPhone }] }
      : { id: orderId, customerId: userId };

    detailedOrder = await db.order.findFirst({
      where: userMatchCondition,
      include: {
        items: { include: { menuItem: { select: { id: true, name: true, nameAr: true, price: true, prepTime: true } } } },
        branch: { select: { id: true, name: true, nameAr: true, address: true, lat: true, lng: true } },
        customOrderType: { select: { id: true, name: true, nameAr: true } },
        table: true,
      },
    });
    if (!detailedOrder) throw new ApiError(404, "Order not found");
  } else {
    // Look up order IDs matching user phone from AggregatedOrder table if userPhone exists
    let phoneOrderIds = [];
    if (userPhone) {
      try {
        const matchedAgg = await mainPrisma.aggregatedOrder.findMany({
          where: { customerPhone: userPhone, orderId },
          select: { orderId: true },
        });
        phoneOrderIds = matchedAgg.map((a) => a.orderId).filter(Boolean);
      } catch (e) {
        console.error("[getOrder] Failed to query aggregated orders by phone:", e.message);
      }
    }

    const mainWhereCondition = {
      id: orderId,
      ...(userPhone && phoneOrderIds.length > 0
        ? { OR: [{ appUserId: userId }, { id: { in: phoneOrderIds } }] }
        : { appUserId: userId }),
    };

    const mainOrder = await mainPrisma.order.findFirst({
      where: mainWhereCondition
    });
    if (!mainOrder) throw new ApiError(404, "Order not found");

    if (!tenant) {
      tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
    }
    if (!tenant) throw new ApiError(404, "Brand not found");

    const { getTenantClient } = require("../../config/tenantManager");
    const tenantDb = getTenantClient(tenant.dbUrl);
    detailedOrder = await tenantDb.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { menuItem: { select: { id: true, name: true, nameAr: true, price: true, prepTime: true } } } },
        branch: { select: { id: true, name: true, nameAr: true, address: true, lat: true, lng: true } },
        customOrderType: { select: { id: true, name: true, nameAr: true } },
        table: true,
      },
    });

    if (!detailedOrder) throw new ApiError(404, "Order not found in tenant database");
  }

  // Ensure tenant is resolved if db was provided
  if (!tenant) {
    try {
      const targetTId = tenantId || (detailedOrder && detailedOrder.tenantId);
      if (targetTId) {
        tenant = await mainPrisma.tenant.findFirst({
          where: { OR: [{ id: targetTId }, { slug: targetTId }] }
        });
      } else {
        const mo = await mainPrisma.order.findUnique({ where: { id: orderId }, select: { tenantId: true } });
        if (mo && mo.tenantId) {
          tenant = await mainPrisma.tenant.findUnique({ where: { id: mo.tenantId } });
        }
      }
    } catch (e) {
      console.warn("[getOrder] Failed to find tenant:", e.message);
    }
  }

  if (detailedOrder) {
    detailedOrder = {
      ...detailedOrder,
      branch: detailedOrder.branch ? { ...detailedOrder.branch, addressAr: detailedOrder.branch.addressAr || null } : null,
      items: (detailedOrder.items || []).map((it) => ({
        ...it,
        menuItem: it.menuItem ? { ...it.menuItem, nameAr: it.menuItem.nameAr || null } : null,
      })),
    };
  }

  const [enrichedOrder] = await enrichOrdersWithPointsEarned(
    [detailedOrder],
    tenant ? { [tenant.id]: tenant } : {}
  );
  const result = enrichedOrder || detailedOrder;
  if (tenant && result) {
    const { getAppImageURL } = require("../../config");
    return {
      ...result,
      tenantId: tenant.id,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandLogo: getAppImageURL(tenant.logoUrl) || "https://images.unsplash.com/photo-1513104890138-7c749659a591?w=100&h=100&fit=crop",
      tenantLogo: getAppImageURL(tenant.logoUrl),
      brandName: tenant.name,
      brandNameAr: tenant.nameAr || null,
    };
  }
  return result;
};

const payHaltedOrder = async (orderId, userId) => {
  // 1. Find the order in main database to verify ownership & fetch tenantId
  const mainOrder = await mainPrisma.order.findFirst({
    where: { id: orderId, appUserId: userId },
  });
  if (!mainOrder) throw new ApiError(404, "Order not found");

  if (mainOrder.status !== "HALTED") {
    throw new ApiError(400, `Cannot pay order with status '${mainOrder.status}'. Only HALTED orders can be paid.`);
  }

  // 2. Resolve tenant
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
  if (!tenant) throw new ApiError(404, "Brand not found");

  // 3. Resolve tenant DB client
  const { getTenantClient } = require("../../config/tenantManager");
  const tenantDb = getTenantClient(tenant.dbUrl);

  // 4. Update status in main registry
  await mainPrisma.order.update({
    where: { id: orderId },
    data: { status: "PENDING" },
  });

  // 5. Update status in tenant DB
  const updatedTenantOrder = await tenantDb.order.update({
    where: { id: orderId },
    data: { status: "PENDING" },
    include: {
      items: { include: { menuItem: true } },
      branch: true,
      table: true,
    },
  });

  // 6. Sync to aggregated order for Super Admin / POS view
  await syncToAggregatedOrder(tenantDb, mainOrder.tenantId, updatedTenantOrder);

  return updatedTenantOrder;
};

// ─── In-memory cooldown tracker (per orderId) ────────────────────────────────
// Maps orderId → timestamp (ms) of last notification sent.
const _arrivedCooldowns = new Map();
const ARRIVED_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

// ─── notifyArrived ────────────────────────────────────────────────────────────

/**
 * Emits a `customer:arrived` socket event to the branch room when a customer
 * taps "I'm Here" for a DELIVER_TO_CAR order. Enforces:
 *  - Ownership check (order belongs to calling user)
 *  - Order type must be DELIVER_TO_CAR
 *  - Status must be PREPARING or READY
 *  - 5-minute cooldown per order
 */
const notifyArrived = async (db, orderId, userId, io) => {
  // 1. Resolve order (tenant DB or main DB)
  let order = null;
  let branchId = null;

  if (db) {
    order = await db.order.findFirst({
      where: { id: orderId, customerId: userId },
      include: { branch: { select: { id: true, name: true } } },
    });
  } else {
    // Global path — look up via main DB then tenant DB
    const mainOrder = await mainPrisma.order.findFirst({
      where: { id: orderId, appUserId: userId },
    });
    if (mainOrder) {
      const tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
      if (tenant) {
        const { getTenantClient } = require("../../config/tenantManager");
        const tenantDb = getTenantClient(tenant.dbUrl);
        order = await tenantDb.order.findFirst({
          where: { id: orderId, customerId: userId },
          include: { branch: { select: { id: true, name: true } } },
        });
      }
    }
  }

  if (!order) throw new ApiError(403, "Order not found or access denied");

  // 2. Validate order type
  if (order.type !== "DELIVER_TO_CAR" && !order.customOrderType?.name?.toLowerCase().includes("car")) {
    throw new ApiError(400, "This notification is only available for car delivery orders");
  }

  // 3. Validate status — only allowed when PREPARING or READY
  const allowedStatuses = ["PREPARING", "READY"];
  if (!allowedStatuses.includes(order.status)) {
    throw new ApiError(400, "Cannot notify staff — order is not being prepared or ready yet");
  }

  // 4. Cooldown check
  const lastSent = _arrivedCooldowns.get(orderId);
  if (lastSent && Date.now() - lastSent < ARRIVED_COOLDOWN_MS) {
    const remainingMs = ARRIVED_COOLDOWN_MS - (Date.now() - lastSent);
    const remainingMin = Math.ceil(remainingMs / 60000);
    throw new ApiError(429, `You already notified the staff. Please wait ${remainingMin} minute(s) before notifying again.`);
  }

  // 5. Emit socket event to branch room
  branchId = order.branchId || order.branch?.id;
  if (io && branchId) {
    io.to(`branch:${branchId}`).emit("customer:arrived", {
      orderId: order.id,
      orderNumber: order.orderNumber,
      type: order.type,
      branchId,
      branchName: order.branch?.name || null,
      notifiedAt: new Date().toISOString(),
    });
  }

  // 6. Record cooldown
  _arrivedCooldowns.set(orderId, Date.now());

  // Clean up old entries to prevent memory leak (>30 min old)
  if (_arrivedCooldowns.size > 500) {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [key, ts] of _arrivedCooldowns.entries()) {
      if (ts < cutoff) _arrivedCooldowns.delete(key);
    }
  }

  return { notified: true, orderNumber: order.orderNumber };
};

const submitReview = async (db, orderId, userId, reviewData = {}) => {
  const { stars, text, photos } = reviewData;
  const rating = reviewData.rating !== undefined ? Number(reviewData.rating) : (stars !== undefined ? Number(stars) : undefined);
  const comment = reviewData.comment !== undefined ? reviewData.comment : text;
  const staffRating = reviewData.staffRating !== undefined ? Number(reviewData.staffRating) : rating;
  const staffComment = reviewData.staffComment !== undefined ? reviewData.staffComment : comment;

  // 1. Verify order exists and belongs to user in main DB
  const mainOrder = await mainPrisma.order.findFirst({
    where: { id: orderId, appUserId: userId },
  });
  if (!mainOrder) throw new ApiError(404, "Order not found");

  if (mainOrder.status !== "COMPLETED") {
    throw new ApiError(400, "Only completed orders can be reviewed");
  }
  if (mainOrder.reviewed) {
    throw new ApiError(400, "This booking has already been reviewed");
  }

  let tenant = null;
  if (mainOrder.tenantId) {
    tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
    if (tenant?.bookingPolicy && tenant.bookingPolicy.reviews === false) {
      throw new ApiError(400, "Reviews are disabled for this brand");
    }
  }

  // Build update object
  const updateData = {};
  if (rating !== undefined) {
    if (rating < 1 || rating > 5) throw new ApiError(400, "Rating must be between 1 and 5");
    updateData.rating = rating;
  }
  if (comment !== undefined) updateData.comment = String(comment).slice(0, 600);
  if (staffRating !== undefined) {
    if (staffRating < 1 || staffRating > 5) throw new ApiError(400, "Staff rating must be between 1 and 5");
    updateData.staffRating = staffRating;
  }
  if (staffComment !== undefined) updateData.staffComment = String(staffComment).slice(0, 600);
  if (Array.isArray(photos) && photos.length > 0) {
    updateData.reviewPhotos = photos.slice(0, 4);
  }

  if (Object.keys(updateData).length === 0) {
    throw new ApiError(400, "No review fields provided");
  }
  updateData.reviewed = true;

  // 2. Update rating and comment in main registry Order
  const updatedMainOrder = await mainPrisma.order.update({
    where: { id: orderId },
    data: updateData,
  });

  // 3. Update rating and comment in tenant DB Order
  let updatedTenantOrder = null;
  let activeDb = db;

  if (!activeDb && mainOrder.tenantId) {
    const tenant = await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } });
    if (tenant) {
      const { getTenantClient } = require("../../config/tenantManager");
      activeDb = getTenantClient(tenant.dbUrl);
    }
  }

  if (activeDb) {
    updatedTenantOrder = await activeDb.order.update({
      where: { id: orderId },
      data: updateData,
      include: {
        items: { include: { menuItem: true } },
        branch: true,
        table: true,
      },
    });

    // Aggregate Branch Rating
    if (rating !== undefined && updatedTenantOrder.branchId) {
      const branch = await activeDb.branch.findUnique({
        where: { id: updatedTenantOrder.branchId },
      });
      if (branch) {
        const oldRating = mainOrder.rating;
        let newRatingAvg = branch.rating || 0.0;
        let newCount = branch.ratingCount || 0;

        if (oldRating !== null && oldRating !== undefined) {
          if (newCount > 0) {
            newRatingAvg = (newRatingAvg * newCount - oldRating + rating) / newCount;
          } else {
            newRatingAvg = rating;
            newCount = 1;
          }
        } else {
          newCount += 1;
          newRatingAvg = (newRatingAvg * (newCount - 1) + rating) / newCount;
        }

        newRatingAvg = Math.round(newRatingAvg * 10) / 10;

        await activeDb.branch.update({
          where: { id: updatedTenantOrder.branchId },
          data: {
            rating: newRatingAvg,
            ratingCount: newCount,
          },
        });
      }
    }

    // Aggregate Staff Rating
    if (staffRating !== undefined && updatedTenantOrder.staffId) {
      const staffUser = await activeDb.user.findUnique({
        where: { id: updatedTenantOrder.staffId },
      });
      if (staffUser) {
        const oldStaffRating = mainOrder.staffRating;
        let newRatingAvg = staffUser.rating || 0.0;
        let newCount = staffUser.ratingCount || 0;

        if (oldStaffRating !== null && oldStaffRating !== undefined) {
          if (newCount > 0) {
            newRatingAvg = (newRatingAvg * newCount - oldStaffRating + staffRating) / newCount;
          } else {
            newRatingAvg = staffRating;
            newCount = 1;
          }
        } else {
          newCount += 1;
          newRatingAvg = (newRatingAvg * (newCount - 1) + staffRating) / newCount;
        }

        newRatingAvg = Math.round(newRatingAvg * 10) / 10;

        await activeDb.user.update({
          where: { id: updatedTenantOrder.staffId },
          data: {
            rating: newRatingAvg,
            ratingCount: newCount,
          },
        });
      }
    }

    // 4. Sync to aggregated order for Super Admin / POS view
    await syncToAggregatedOrder(activeDb, mainOrder.tenantId, updatedTenantOrder);
  }

  return updatedTenantOrder || updatedMainOrder;
};

const normalizeSlotTime24 = (t) => {
  const s = String(t || "").trim();
  const m12 = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(s);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const min = m12[2];
    const ap = m12[3].toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    return `${String(h).padStart(2, "0")}:${min}:00`;
  }
  const m24 = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m24) {
    return `${String(parseInt(m24[1], 10)).padStart(2, "0")}:${m24[2]}:${m24[3] || "00"}`;
  }
  return s;
};

const parseBookingStartMs = (order) => {
  if (!order) return null;
  const detail = Array.isArray(order.slotDetails)
    ? order.slotDetails.find((sd) => sd?.selectedSlotDate || sd?.selectedSlot)
    : null;
  const slotDate = order.selectedSlotDate || detail?.selectedSlotDate;
  const slotTime = order.selectedSlot || detail?.selectedSlot;

  if (slotDate && slotTime) {
    if (String(slotTime).includes("T")) {
      const dt = new Date(slotTime);
      if (!Number.isNaN(dt.getTime())) return dt.getTime();
    }
    const dt = new Date(`${String(slotDate).slice(0, 10)}T${normalizeSlotTime24(slotTime)}`);
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }
  if (slotTime && String(slotTime).includes("T")) {
    const dt = new Date(slotTime);
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }
  return order.createdAt ? new Date(order.createdAt).getTime() : null;
};

const rescheduleBooking = async (db, orderId, userId, { slot, slotDate } = {}, io = null) => {
  if (!slot) throw new ApiError(400, "slot is required");

  const mainOrder = await mainPrisma.order.findFirst({
    where: { id: orderId, appUserId: userId },
  });
  if (!mainOrder) throw new ApiError(404, "Order not found");
  if (["CANCELLED", "COMPLETED"].includes(mainOrder.status)) {
    throw new ApiError(400, "Cannot reschedule a completed or cancelled booking");
  }

  const tenant = mainOrder.tenantId
    ? await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } })
    : null;
  const policy = mainOrder.policySnapshot || tenant?.bookingPolicy || null;

  if (policy && policy.allowReschedule === false) {
    throw new ApiError(400, "Rescheduling in the app is disabled; please call the branch");
  }

  const startMs = parseBookingStartMs(mainOrder);
  const cutoffHours = policy?.rescheduleHours ?? policy?.freeCancelHours ?? 0;
  if (startMs && cutoffHours > 0) {
    const cutoffMs = startMs - cutoffHours * 3600000;
    if (Date.now() >= cutoffMs) {
      throw new ApiError(400, "Past reschedule cut-off time; please call the branch");
    }
  }

  // Parse slot (supports "YYYY-MM-DDTHH:mm:00" or "HH:mm" + slotDate) without UTC shift
  let nextSlot = String(slot).trim();
  let nextSlotDate = slotDate || mainOrder.selectedSlotDate;
  if (nextSlot.includes("T")) {
    const [datePart, timePart] = nextSlot.split("T");
    if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
      nextSlotDate = datePart;
    }
    if (timePart) {
      nextSlot = timePart.slice(0, 5);
    }
  }

  let activeDb = db;
  if (!activeDb && tenant?.dbUrl) {
    const { getTenantClient } = require("../../config/tenantManager");
    activeDb = getTenantClient(tenant.dbUrl);
  }

  // Verify the target slot is actually available in the backend (and release old slot upon update)
  if (activeDb && nextSlotDate && nextSlot) {
    const existingTenantOrder = await activeDb.order.findUnique({
      where: { id: orderId },
      include: { items: { include: { menuItem: true } } },
    });

    const staffIdsToCheck = new Set();
    if (existingTenantOrder?.staffId) staffIdsToCheck.add(existingTenantOrder.staffId);
    for (const it of existingTenantOrder?.items || []) {
      if (it.staffId) staffIdsToCheck.add(it.staffId);
    }

    if (staffIdsToCheck.size > 0) {
      const { getStaffSlots } = require("../branches/branches.service");
      const maxPrep = Math.max(
        15,
        ...(existingTenantOrder?.items || []).map((it) => it.menuItem?.prepTime || 15)
      );
      for (const sId of staffIdsToCheck) {
        const slots = await getStaffSlots(activeDb, sId, nextSlotDate, String(maxPrep), false);
        const match = slots.find((s) => s.time === nextSlot);
        if (!match || !match.available) {
          throw new ApiError(
            409,
            "The selected time slot is no longer available. Please choose a different time."
          );
        }
      }
    }
  }

  const nextSlotDetails = Array.isArray(mainOrder.slotDetails)
    ? mainOrder.slotDetails.map((sd) => ({
        ...sd,
        previousSlot: sd.selectedSlot,
        previousSlotDate: sd.selectedSlotDate,
        selectedSlot: nextSlot,
        selectedSlotDate: nextSlotDate,
      }))
    : undefined;

  const updatedMain = await mainPrisma.order.update({
    where: { id: orderId },
    data: {
      previousSlot: mainOrder.selectedSlot,
      previousSlotDate: mainOrder.selectedSlotDate,
      selectedSlot: nextSlot,
      selectedSlotDate: nextSlotDate,
      ...(nextSlotDetails !== undefined ? { slotDetails: nextSlotDetails } : {}),
    },
  });

  let updatedTenantOrder = null;
  if (activeDb) {
    updatedTenantOrder = await activeDb.order.update({
      where: { id: orderId },
      data: {
        previousSlot: mainOrder.selectedSlot,
        previousSlotDate: mainOrder.selectedSlotDate,
        selectedSlot: nextSlot,
        selectedSlotDate: nextSlotDate,
        ...(nextSlotDetails !== undefined ? { slotDetails: nextSlotDetails } : {}),
      },
      include: {
        items: { include: { menuItem: true } },
        branch: true,
        table: true,
      },
    });
    await activeDb.orderItem.updateMany({
      where: { orderId },
      data: {
        previousSlot: mainOrder.selectedSlot,
        previousSlotDate: mainOrder.selectedSlotDate,
        selectedSlot: nextSlot,
        selectedSlotDate: nextSlotDate,
      },
    });
    await syncToAggregatedOrder(activeDb, mainOrder.tenantId, updatedTenantOrder).catch(() => {});
  }

  if (io) {
    try {
      const { emitOrderUpdate } = require("../../socket/emitOrderUpdate");
      emitOrderUpdate(io, mainOrder.tenantId, updatedTenantOrder || updatedMain);
    } catch (_) {}
  }

  const notificationHooks = require("../../services/notificationHooks.service");
  const finalOrd = updatedTenantOrder || updatedMain;
  notificationHooks.onOrderStatusChanged(finalOrd, {
    previousStatus: mainOrder.status,
    nextStatus: "CANCELLED",
    tenantId: mainOrder.tenantId,
  }).catch(() => {});
  if (refund > 0) {
    notificationHooks.onRefundIssued(finalOrd, { tenantId: mainOrder.tenantId, amount: refund }).catch(() => {});
  }

  return finalOrd;
};

const cancelBooking = async (db, orderId, userId, io = null) => {
  const mainOrder = await mainPrisma.order.findFirst({
    where: { id: orderId, appUserId: userId },
  });
  if (!mainOrder) throw new ApiError(404, "Order not found");
  if (["CANCELLED", "COMPLETED"].includes(mainOrder.status)) {
    throw new ApiError(400, "Booking is already completed or cancelled");
  }

  const tenant = mainOrder.tenantId
    ? await mainPrisma.tenant.findUnique({ where: { id: mainOrder.tenantId } })
    : null;
  const policy = mainOrder.policySnapshot || tenant?.bookingPolicy || null;

  if (policy && policy.allowCancel === false) {
    throw new ApiError(400, "Cancelling in the app is disabled; please call the branch");
  }

  const startMs = parseBookingStartMs(mainOrder);
  const freeHours = policy?.freeCancelHours ?? 0;
  const cutoffMs = startMs ? startMs - freeHours * 3600000 : Date.now();
  const late = Date.now() > cutoffMs;
  const feePct = policy?.lateFeePct ?? 0;
  const fee = late ? Math.round(mainOrder.total * (feePct / 100) * 100) / 100 : 0;
  const paid = mainOrder.paidNow ?? (mainOrder.payMode === "venue" ? 0 : mainOrder.total);
  const refund = mainOrder.payMode === "venue" ? 0 : Math.max(0, Math.round((paid - fee) * 100) / 100);

  let activeDb = db;
  if (!activeDb && tenant?.dbUrl) {
    const { getTenantClient } = require("../../config/tenantManager");
    activeDb = getTenantClient(tenant.dbUrl);
  }

  const updatedMain = await mainPrisma.order.update({
    where: { id: orderId },
    data: { status: "CANCELLED", refund },
  });

  let updatedTenantOrder = null;
  if (activeDb) {
    updatedTenantOrder = await activeDb.order.update({
      where: { id: orderId },
      data: { status: "CANCELLED", refund },
      include: {
        items: { include: { menuItem: true } },
        branch: true,
        table: true,
      },
    });
    await syncToAggregatedOrder(activeDb, mainOrder.tenantId, updatedTenantOrder).catch(() => {});
  }

  if (io) {
    try {
      const { emitOrderUpdate } = require("../../socket/emitOrderUpdate");
      emitOrderUpdate(io, mainOrder.tenantId, updatedTenantOrder || updatedMain);
    } catch (_) {}
  }

  const notificationHooks = require("../../services/notificationHooks.service");
  const finalOrd = updatedTenantOrder || updatedMain;
  notificationHooks.onOrderStatusChanged(finalOrd, {
    previousStatus: mainOrder.status,
    nextStatus: "CANCELLED",
    tenantId: mainOrder.tenantId,
  }).catch(() => {});
  if (refund > 0) {
    notificationHooks.onRefundIssued(finalOrd, { tenantId: mainOrder.tenantId, amount: refund }).catch(() => {});
  }

  return finalOrd;
};

module.exports = {
  placeOrder,
  validateOrderCoupon,
  getMyOrders,
  getOrder,
  payHaltedOrder,
  notifyArrived,
  submitReview,
  rescheduleBooking,
  cancelBooking,
};
