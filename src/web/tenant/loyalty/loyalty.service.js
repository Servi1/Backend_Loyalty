const ApiError = require("../../../utils/ApiError");
const mainPrisma = require("../../../config/prisma");

const DEFAULT_LOYALTY_TIERS = [
  {
    id: "starter",
    name: "Starter",
    level: 1,
    icon: "⭐",
    minOrders: 0,
    minPurchaseValue: 0,
    dailyCap: 0,
    dailyCapType: "blocked",
    status: "active"
  },
  {
    id: "bronze",
    name: "Bronze",
    level: 2,
    icon: "🥉",
    minOrders: 10,
    minPurchaseValue: 100,
    dailyCap: 100,
    dailyCapType: "capped",
    status: "active"
  },
  {
    id: "silver",
    name: "Silver",
    level: 3,
    icon: "🥈",
    minOrders: 30,
    minPurchaseValue: 450,
    dailyCap: 300,
    dailyCapType: "capped",
    status: "active"
  },
  {
    id: "gold",
    name: "Gold",
    level: 4,
    icon: "🥇",
    minOrders: 40,
    minPurchaseValue: 600,
    dailyCap: 500,
    dailyCapType: "capped",
    status: "active"
  },
  {
    id: "platinum",
    name: "Platinum",
    level: 5,
    icon: "💎",
    minOrders: 50,
    minPurchaseValue: 1000,
    dailyCap: null,
    dailyCapType: "unlimited",
    status: "active"
  }
];

const normalizePhone = (rawPhone) => {
  if (!rawPhone) return "";
  let digits = rawPhone.toString().trim().replace(/[\s\-\(\)]/g, "");
  if (digits.startsWith("00966")) {
    digits = "+966" + digits.substring(5);
  }
  if (digits.startsWith("+966")) {
    let rest = digits.substring(4);
    if (rest.startsWith("0")) rest = rest.substring(1);
    return "+966" + rest;
  }
  if (digits.startsWith("966")) {
    let rest = digits.substring(3);
    if (rest.startsWith("0")) rest = rest.substring(1);
    return "+966" + rest;
  }
  if (digits.startsWith("0")) {
    digits = digits.substring(1);
  }
  if (/^5\d{8}$/.test(digits)) {
    return "+966" + digits;
  }
  if (!digits.startsWith("+") && digits.length >= 9) {
    return "+966" + digits;
  }
  return digits.startsWith("+") ? digits : `+${digits}`;
};

const getPhoneDigitsKey = (rawPhone) => {
  if (!rawPhone) return "";
  const norm = normalizePhone(rawPhone);
  const digits = norm.replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : digits;
};

const getCustomerTierDetails = (customer, wallet, configuredTiers) => {
  const tiers = Array.isArray(configuredTiers) && configuredTiers.length > 0
    ? configuredTiers
    : DEFAULT_LOYALTY_TIERS;

  const ordersCount = Number(customer?.completedOrdersCount || customer?.ratingCount || 0);
  const walletPoints = wallet ? Number(wallet.points || 0) : 0;
  const walletEarned = wallet ? Number(wallet.lifetimeEarn || 0) : 0;
  const lifetimeSpend = Number(customer?.lifetimeSpend || Math.max(walletEarned, walletPoints) || 0);

  const sortedTiers = [...tiers].sort((a, b) => Number(b.level || 0) - Number(a.level || 0));

  for (const tier of sortedTiers) {
    if (tier.status === "active" || tier.status === undefined) {
      const minOrders = Number(tier.minOrders || 0);
      const minSpend = Number(tier.minPurchaseValue || 0);

      const satisfiesOrders = minOrders === 0 || ordersCount >= minOrders;
      const satisfiesSpend = minSpend === 0 || lifetimeSpend >= minSpend;

      if (satisfiesOrders && satisfiesSpend) {
        return tier;
      }
    }
  }

  return sortedTiers[sortedTiers.length - 1] || DEFAULT_LOYALTY_TIERS[0];
};

const resolveTenant = async (tenantId) => {
  if (!tenantId) return null;
  return mainPrisma.tenant.findFirst({
    where: { OR: [{ id: tenantId }, { slug: tenantId }] }
  });
};

const getWallet = async (db, customerId, tenantId = null) => {
  const customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!customer) throw new ApiError(404, "Customer not found");

  let targetTenantId = tenantId;
  if (tenantId) {
    const tenant = await resolveTenant(tenantId);
    if (tenant) targetTenantId = tenant.id;
  }

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customerId, tenantId: targetTenantId || null },
    include: { transactions: { orderBy: { createdAt: "desc" }, take: 20 } },
  });

  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: { appUserId: customerId, tenantId: targetTenantId || null, points: 0, lifetimeEarn: 0 },
      include: { transactions: { orderBy: { createdAt: "desc" }, take: 20 } },
    });
  }

  return wallet;
};

/**
 * Award points to a user (e.g. after order completion).
 * @param {object} opts - Optional { orderId, orderNumber, source } to link transaction
 */
const earnPoints = async (db, customerId, points, description, tenantId, opts = {}) => {
  let tenantTiers = DEFAULT_LOYALTY_TIERS;
  let targetTenantId = tenantId;
  let tenantObj = null;

  if (tenantId) {
    const tenant = await resolveTenant(tenantId);
    if (tenant) {
      tenantObj = tenant;
      targetTenantId = tenant.id;
      if (Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
        tenantTiers = tenant.loyaltyTiers;
      }
      // Loyalty active and add points toggle affects all channels
      if (!tenant.subLoyalty || !tenant.loyaltyEnabled || tenant.loyaltyAddPoints === false) {
        console.log(`[LOYALTY] Earning points disabled for tenant ${tenant.name}`);
      }
    }
  }

  const customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!customer) throw new ApiError(404, "Customer not found");

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customerId, tenantId: targetTenantId || null },
  });
  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: { appUserId: customerId, tenantId: targetTenantId || null, points: 0, lifetimeEarn: 0 },
    });
  }

  // Prevent duplicate points earning for the exact same order
  if (opts.orderId || opts.orderNumber) {
    const existingTx = await mainPrisma.walletTransaction.findFirst({
      where: {
        walletId: wallet.id,
        points: { gt: 0 },
        OR: [
          opts.orderId ? { orderId: opts.orderId } : undefined,
          opts.orderNumber ? { orderNumber: opts.orderNumber } : undefined,
          opts.orderNumber ? { description: { contains: opts.orderNumber } } : undefined,
        ].filter(Boolean),
      },
    });

    if (existingTx) {
      console.log(`[LOYALTY] Earning points skipped: Points already awarded for order ${opts.orderNumber || opts.orderId}`);
      return wallet;
    }
  }

  // ─── RESOLVE TENANT OBJECT IF NOT YET RESOLVED ─────────────────
  if (!tenantObj && targetTenantId) {
    tenantObj = await mainPrisma.tenant.findUnique({ where: { id: targetTenantId } });
  }

  // ─── HISTORICAL ELIGIBILITY CHECK AT ORDER PLACEMENT TIME ────────
  const { isOrderEligibleForLoyalty } = require("../../../shared/loyalty/loyaltyEligibility");
  let canAwardPoints = opts.pointsEligible !== undefined ? Boolean(opts.pointsEligible) : true;
  let canAwardStamps = opts.stampsEligible !== undefined ? Boolean(opts.stampsEligible) : true;

  const orderRef = {
    id: opts.orderId,
    orderNumber: opts.orderNumber,
    createdAt: opts.orderCreatedAt || opts.createdAt || null,
    notes: opts.notes || null,
    loyaltyEarnRate: opts.loyaltyEarnRate,
  };

  if (opts.orderId || opts.orderNumber || opts.orderCreatedAt) {
    if (opts.pointsEligible === undefined) {
      canAwardPoints = await isOrderEligibleForLoyalty(orderRef, targetTenantId, "POINTS", tenantObj);
    }
    if (opts.stampsEligible === undefined) {
      canAwardStamps = await isOrderEligibleForLoyalty(orderRef, targetTenantId, "STAMPS", tenantObj);
    }
  }

  if (!canAwardPoints && points > 0) {
    console.log(`[LOYALTY] Points program was NOT active when order was placed. Zeroing out points.`);
    points = 0;
  }

  // ─── STAMP CARD CALCULATION (Independent of Points) ─────────────
  let earnedStampsCount = Number(opts.earnedStamps || 0);
  if (!canAwardStamps) {
    if (earnedStampsCount > 0) {
      console.log(`[LOYALTY] Stamp program was NOT active when order was placed. Zeroing out stamps.`);
    }
    earnedStampsCount = 0;
  }
  const isStampSubscribed = Boolean(tenantObj?.subStamps);
  const stampProg = (isStampSubscribed && Array.isArray(tenantObj?.stampPrograms) && tenantObj.stampPrograms.length > 0)
    ? tenantObj.stampPrograms[0]
    : null;

  const isFreeReward =
    opts.paymentMethod === "free_reward" ||
    opts.paymentMethod === "coupon" ||
    Boolean(opts.isFreeRewardOrder) ||
    (opts.notes &&
      (opts.notes.includes("Free Stamp Reward") ||
        opts.notes.includes("Stamp Reward Coupon") ||
        opts.notes.includes("[STAMPS_ELIGIBLE:false]")));

  if (!isFreeReward && canAwardStamps && earnedStampsCount === 0 && stampProg && stampProg.enabled !== false && Array.isArray(opts.items || opts.orderItems)) {
    const eligibleIds = Array.isArray(stampProg.eligibleItemIds) ? stampProg.eligibleItemIds.map(String).filter(Boolean) : [];
    const orderItems = opts.items || opts.orderItems;
    for (const item of orderItems) {
      // Do not award stamps for free reward items (price 0)
      if (Number(item.price || 0) === 0) continue;
      const itemId = String(item.menuItemId || item.itemId || item.id || "");
      if (eligibleIds.length === 0 || (itemId && eligibleIds.includes(itemId))) {
        earnedStampsCount += Number(item.qty || item.quantity || 1);
      }
    }
  }

  // Check if customer already has an active, unredeemed reward coupon
  let hasActiveUnclaimedCoupon = false;
  if (stampProg && stampProg.enabled !== false && wallet.appUserId) {
    const existingActive = await mainPrisma.earnedCoupon.findFirst({
      where: {
        appUserId: wallet.appUserId,
        tenantId: targetTenantId,
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
    });
    if (existingActive) {
      hasActiveUnclaimedCoupon = true;
    }
  }

  let finalStamps = wallet.stamps || 0;
  if (!canAwardStamps) {
    earnedStampsCount = 0;
  } else if (hasActiveUnclaimedCoupon) {
    // If an unclaimed reward coupon exists, card stays capped at requiredStamps and cannot earn new stamps until redeemed
    const requiredStamps = Number(stampProg?.requiredStamps || 6);
    finalStamps = requiredStamps;
    earnedStampsCount = 0;
  } else if (earnedStampsCount > 0 && stampProg && stampProg.enabled !== false) {
    const requiredStamps = Number(stampProg.requiredStamps || 6);
    // Stay capped at requiredStamps so completed card stays intact and never overflows to 4/3
    finalStamps = Math.min(requiredStamps, finalStamps + earnedStampsCount);
  }

  // ─── POINTS CALCULATION (Must be subscribed & enabled) ─────────
  const isPointsSubscribed = Boolean(tenantObj?.subLoyalty);
  const isPointsEnabled = isPointsSubscribed && Boolean(tenantObj?.loyaltyEnabled) && tenantObj?.loyaltyAddPoints !== false;

  let finalPointsToEarn = points;
  if (!isPointsEnabled) {
    finalPointsToEarn = 0;
  } else if (finalPointsToEarn > 0) {
    // Check eligible items for loyalty points:
    // If no menu item is added, no one can earn any points
    const eligibleIds = Array.isArray(tenantObj?.loyaltyEligibleItemIds)
      ? tenantObj.loyaltyEligibleItemIds.map(String).filter(Boolean)
      : [];
    const eligibleNames = Array.isArray(tenantObj?.loyaltyEligibleItemNames)
      ? tenantObj.loyaltyEligibleItemNames.map((n) => String(n).toLowerCase().trim()).filter(Boolean)
      : [];

    if (eligibleIds.length === 0 && eligibleNames.length === 0) {
      console.log(`[LOYALTY] Points blocked: No eligible items configured for tenant ${tenantObj?.name || targetTenantId}`);
      finalPointsToEarn = 0;
    } else if (Array.isArray(opts.items || opts.orderItems)) {
      const { calculatePointsForOrder } = require("../../../shared/loyalty/loyaltyEligibility");
      const ptsCalc = calculatePointsForOrder(opts.items || opts.orderItems, opts.total, tenantObj?.loyaltyEarnRate, tenantObj);
      if (!ptsCalc.isEligible || ptsCalc.pointsToEarn <= 0) {
        console.log(`[LOYALTY] Order does not contain any eligible items for points. Zeroing points.`);
        finalPointsToEarn = 0;
      }
    }
  }

  if (finalPointsToEarn <= 0 && earnedStampsCount <= 0) return wallet;

  let txDesc = description || (earnedStampsCount > 0 ? `Points & +${earnedStampsCount} Stamp(s) earned` : "Points earned");
  if (finalPointsToEarn <= 0 && earnedStampsCount > 0) {
    txDesc = `Earned +${earnedStampsCount} Stamp${earnedStampsCount > 1 ? "s" : ""} on Order #${opts.orderNumber || ""}`.trim();
  } else if (earnedStampsCount > 0 && description && !description.toLowerCase().includes("stamp")) {
    txDesc = `${description} (+${earnedStampsCount} Stamp${earnedStampsCount > 1 ? "s" : ""})`;
  }

  const [updatedWallet] = await mainPrisma.$transaction([
    mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: {
        points: { increment: Math.max(0, finalPointsToEarn) },
        lifetimeEarn: { increment: Math.max(0, finalPointsToEarn) },
        stamps: finalStamps,
      },
    }),
    mainPrisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points: finalPointsToEarn,
        description: txDesc,
        tenantId: targetTenantId || null,
        orderId: opts.orderId || null,
        orderNumber: opts.orderNumber || null,
      },
    }),
  ]);

  if (targetTenantId) {
    const { pushStampPassUpdate, pushPointsPassUpdate } = require("../../../services/appleWallet.service");
    if (earnedStampsCount > 0) {
      pushStampPassUpdate(customerId, targetTenantId).catch(() => {});
    }
    if (points > 0) {
      pushPointsPassUpdate(customerId, targetTenantId).catch(() => {});
    }

    const notificationHooks = require("../../../services/notificationHooks.service");
    notificationHooks.onLoyaltyUpdated({
      customerId,
      tenantId: targetTenantId,
      pointsDelta: Math.max(0, finalPointsToEarn),
      stampsDelta: Math.max(0, earnedStampsCount),
      newBalance: updatedWallet.points,
      stampCount: updatedWallet.stamps,
      maxStamps: Number(tenantObj?.stampsCount || 0),
      suppressEarnPush: Boolean(opts.orderId),
    }).catch(() => {});
  }

  return updatedWallet;
};

/**
 * Redeem points from a user's wallet.
 * @param {object} opts - Optional { orderId, orderNumber, source } to link transaction
 */
const redeemPoints = async (db, customerId, points, description, tenantId, opts = {}) => {
  let tenantTiers = DEFAULT_LOYALTY_TIERS;
  let targetTenantId = tenantId;

  if (tenantId) {
    const tenant = await resolveTenant(tenantId);
    if (tenant) {
      targetTenantId = tenant.id;
      if (Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
        tenantTiers = tenant.loyaltyTiers;
      }
      // Main active and redeem points toggle affects all channels
      if (!tenant.subLoyalty || !tenant.loyaltyEnabled || tenant.loyaltyRedeemPoints === false) {
        throw new ApiError(400, "Loyalty points redemption is currently disabled or not subscribed for this brand.");
      }
    }
  }

  const customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!customer) throw new ApiError(404, "Customer not found");

  const wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customerId, tenantId: targetTenantId || null },
  });
  if (!wallet) throw new ApiError(404, "Wallet not found for this brand");

  const customerTier = getCustomerTierDetails(customer, wallet, tenantTiers);

  if (customerTier.dailyCapType === "blocked" || customerTier.dailyCap === 0) {
    throw new ApiError(400, `Point redemption is blocked for ${customerTier.name} tier.`);
  }

  const txResult = await mainPrisma.$transaction(async (tx) => {
    // Lock wallet row to prevent concurrent point overspending & daily cap race conditions
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${wallet.id} FOR UPDATE`;

    const lockedWallet = await tx.wallet.findUnique({ where: { id: wallet.id } });
    if (!lockedWallet) throw new ApiError(404, "Wallet not found for this brand");
    if (lockedWallet.points < points) {
      throw new ApiError(400, `Insufficient points for this brand. Order requires ${points} pts, but available balance is ${lockedWallet.points} pts.`);
    }

    // Enforce Tier Daily Redemption Cap inside the locked transaction
    if (customerTier.dailyCapType === "capped" && Number(customerTier.dailyCap) > 0) {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);

      const todayRedeemTxs = await tx.walletTransaction.aggregate({
        _sum: { points: true },
        where: {
          walletId: wallet.id,
          points: { lt: 0 },
          createdAt: { gte: startOfDay },
        },
      });

      const redeemedToday = Math.abs(todayRedeemTxs._sum.points || 0);
      const dailyCap = Number(customerTier.dailyCap);
      const remainingRedeemCap = Math.max(0, dailyCap - redeemedToday);

      if (remainingRedeemCap <= 0) {
        throw new ApiError(400, `Daily redemption cap of ${dailyCap} pts reached for ${customerTier.name} tier.`);
      }

      if (points > remainingRedeemCap) {
        throw new ApiError(400, `Cannot redeem ${points} pts. Your remaining daily redemption cap for ${customerTier.name} tier is ${remainingRedeemCap} pts.`);
      }
    }

    // Prevent duplicate points redemption for the exact same order
    if (opts.orderId || opts.orderNumber) {
      const existingRedeemTx = await tx.walletTransaction.findFirst({
        where: {
          walletId: wallet.id,
          points: { lt: 0 },
          OR: [
            opts.orderId ? { orderId: opts.orderId } : undefined,
            opts.orderNumber ? { orderNumber: opts.orderNumber } : undefined,
            opts.orderNumber ? { description: { contains: opts.orderNumber } } : undefined,
          ].filter(Boolean),
        },
      });

      if (existingRedeemTx) {
        console.log(`[LOYALTY] Points redemption skipped: Points already redeemed for order ${opts.orderNumber || opts.orderId}`);
        return { skipped: true, wallet: lockedWallet };
      }
    }

    const updateResult = await tx.wallet.updateMany({
      where: {
        id: wallet.id,
        points: { gte: points },
      },
      data: {
        points: { decrement: points },
      },
    });

    if (updateResult.count === 0) {
      throw new ApiError(400, `Insufficient points for this brand. Order requires ${points} pts, but available balance is insufficient.`);
    }

    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points: -points,
        description: description || "Points redeemed",
        tenantId: targetTenantId || null,
        orderId: opts.orderId || null,
        orderNumber: opts.orderNumber || null,
      },
    });

    const updated = await tx.wallet.findUnique({ where: { id: wallet.id } });
    return { skipped: false, wallet: updated };
  });

  if (txResult.skipped) {
    return txResult.wallet;
  }

  const updatedWallet = txResult.wallet;

  if (points > 0 && targetTenantId) {
    const { pushPointsPassUpdate } = require("../../../services/appleWallet.service");
    pushPointsPassUpdate(customerId, targetTenantId).catch(() => {});
  }

  return updatedWallet;
};

const searchCustomers = async (db, search, tenantId = null) => {
  const query = search ? search.trim() : "";
  if (!query) return [];
  const cleanDigits = query.replace(/\D/g, "");

  const searchConditions = [
    { name: { contains: query, mode: "insensitive" } },
    { phone: { contains: query, mode: "insensitive" } },
    { email: { contains: query, mode: "insensitive" } },
  ];
  if (cleanDigits) {
    searchConditions.push({ phone: { contains: cleanDigits, mode: "insensitive" } });
  }

  // Search globally in AppUser registry with tenant-filtered wallets
  const customers = await mainPrisma.appUser.findMany({
    where: { OR: searchConditions },
    include: { wallets: tenantId ? { where: { tenantId } } : true },
    take: 15,
  });

  return customers.map(c => {
    const wallet = tenantId ? c.wallets.find(w => w.tenantId === tenantId) : c.wallets[0];
    const tier = getCustomerTierDetails(c, wallet, DEFAULT_LOYALTY_TIERS);
    return {
      id: c.id,
      name: c.name || "Unnamed",
      phone: c.phone,
      email: c.email,
      points: wallet?.points || 0,
      tier: tier.name,
      tierLevel: tier.level,
      tierIcon: tier.icon,
    };
  });
};

const getCustomerByPhone = async (db, phone, tenantId = null) => {
  if (!phone) return null;
  const normalized = normalizePhone(phone);
  const customer = await mainPrisma.appUser.findUnique({
    where: { phone: normalized },
    include: { wallets: tenantId ? { where: { tenantId } } : true },
  });
  if (!customer) return null;
  const wallet = tenantId ? customer.wallets.find(w => w.tenantId === tenantId) : customer.wallets[0];
  const tier = getCustomerTierDetails(customer, wallet, DEFAULT_LOYALTY_TIERS);
  return {
    id: customer.id,
    name: customer.name || "Unnamed",
    phone: customer.phone,
    email: customer.email,
    points: wallet?.points || 0,
    tier: tier.name,
    tierLevel: tier.level,
    tierIcon: tier.icon,
  };
};

const getAllCustomersForReport = async (db, tenantId = null) => {
  let configuredTiers = DEFAULT_LOYALTY_TIERS;
  if (tenantId) {
    const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
    if (tenant && Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
      configuredTiers = tenant.loyaltyTiers;
    }
  }

  const [customers, allAggregatedOrders, allMainOrders, allTenantOrders] = await Promise.all([
    mainPrisma.appUser.findMany({
      include: { wallets: tenantId ? { where: { tenantId } } : true },
      orderBy: { createdAt: "desc" },
    }),
    mainPrisma.aggregatedOrder.findMany({
      where: { status: "COMPLETED", ...(tenantId && { tenantId }) },
      select: { customerPhone: true, total: true, branchName: true },
      orderBy: { createdAt: "desc" }
    }),
    mainPrisma.order.findMany({
      where: { status: "COMPLETED", ...(tenantId && { tenantId }) },
      select: { appUserId: true, total: true },
      orderBy: { createdAt: "desc" }
    }),
    (db && db.order) ? db.order.findMany({
      where: { status: "COMPLETED" },
      select: { customerId: true, customerPhone: true, userId: true, total: true, branch: { select: { name: true } } },
      orderBy: { createdAt: "desc" }
    }).catch(() => []) : Promise.resolve([])
  ]);

  const statsByUserId = {};
  const branchByUserId = {};
  const statsByPhoneKey = {};
  const branchByPhoneKey = {};

  for (const ord of allTenantOrders) {
    const custId = ord.customerId || ord.userId;
    if (custId) {
      if (!statsByUserId[custId]) statsByUserId[custId] = { count: 0, spend: 0 };
      statsByUserId[custId].count += 1;
      statsByUserId[custId].spend += Number(ord.total || 0);
      if (ord.branch?.name && !branchByUserId[custId]) {
        branchByUserId[custId] = ord.branch.name;
      }
    }
    if (ord.customerPhone) {
      const key = getPhoneDigitsKey(ord.customerPhone);
      if (key) {
        if (!statsByPhoneKey[key]) statsByPhoneKey[key] = { count: 0, spend: 0 };
        statsByPhoneKey[key].count += 1;
        statsByPhoneKey[key].spend += Number(ord.total || 0);
        if (ord.branch?.name && !branchByPhoneKey[key]) {
          branchByPhoneKey[key] = ord.branch.name;
        }
      }
    }
  }

  for (const ord of allMainOrders) {
    if (ord.appUserId) {
      if (!statsByUserId[ord.appUserId]) statsByUserId[ord.appUserId] = { count: 0, spend: 0 };
      statsByUserId[ord.appUserId].count += 1;
      statsByUserId[ord.appUserId].spend += Number(ord.total || 0);
    }
  }

  for (const ord of allAggregatedOrders) {
    if (ord.customerPhone) {
      const key = getPhoneDigitsKey(ord.customerPhone);
      if (key) {
        if (!statsByPhoneKey[key]) statsByPhoneKey[key] = { count: 0, spend: 0 };
        statsByPhoneKey[key].count += 1;
        statsByPhoneKey[key].spend += Number(ord.total || 0);
        if (ord.branchName && !branchByPhoneKey[key]) {
          branchByPhoneKey[key] = ord.branchName;
        }
      }
    }
  }

  return customers.map(c => {
    const wallet = tenantId ? c.wallets.find(w => w.tenantId === tenantId) : c.wallets[0];

    const userIdStats = statsByUserId[c.id] || { count: 0, spend: 0 };
    const phoneKey = getPhoneDigitsKey(c.phone);
    const phoneStats = phoneKey ? (statsByPhoneKey[phoneKey] || { count: 0, spend: 0 }) : { count: 0, spend: 0 };

    const completedOrdersCount = Math.max(userIdStats.count, phoneStats.count);
    const lifetimeSpendFromOrders = Math.max(userIdStats.spend, phoneStats.spend);
    const walletEarned = wallet ? Number(wallet.lifetimeEarn || 0) : 0;
    const walletPoints = wallet ? Number(wallet.points || 0) : 0;
    const lifetimeSpend = Math.max(lifetimeSpendFromOrders, walletEarned, walletPoints);
    const hasPurchased = Boolean(completedOrdersCount > 0 || lifetimeSpendFromOrders > 0 || walletEarned > 0);

    const userWithStats = {
      ...c,
      completedOrdersCount,
      lifetimeSpend,
      hasPurchased
    };

    const tier = getCustomerTierDetails(userWithStats, wallet, configuredTiers);
    const branchName = branchByUserId[c.id] || (phoneKey ? branchByPhoneKey[phoneKey] : null) || "Main Branch";

    return {
      id: c.id,
      name: c.name || "Unnamed",
      phone: c.phone,
      email: c.email,
      branch: branchName,
      branchName: branchName,
      points: wallet?.points || 0,
      lifetimeEarn: wallet?.lifetimeEarn || 0,
      completedOrdersCount,
      lifetimeSpend,
      hasPurchased,
      joinedAt: c.createdAt,
      tier: tier.name,
      tierLevel: tier.level,
      tierIcon: tier.icon,
    };
  });
};

const getAllTransactionsForReport = async (db, tenantId) => {
  const transactions = await mainPrisma.walletTransaction.findMany({
    where: { tenantId },
    include: {
      wallet: {
        include: {
          appUser: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return transactions.map((t) => ({
    id: t.id,
    customerName: t.wallet.appUser?.name || "Unnamed",
    customerPhone: t.wallet.appUser?.phone || "",
    points: t.points,
    description: t.description ? t.description.replace(/\[STAMP_ADJUST:[^\]]+\]\s*/, "") : t.description,
    createdAt: t.createdAt,
  }));
};

const createCustomer = async (db, { name, phone, email, points = 0 }, tenantId) => {
  if (!phone) throw new ApiError(400, "Phone number is required");
  const normalizedPhone = normalizePhone(phone);

  let customer = await mainPrisma.appUser.findUnique({ where: { phone: normalizedPhone } });
  if (customer) {
    throw new ApiError(400, "Customer with this phone already exists");
  } else {
    // Create new global user
    customer = await mainPrisma.appUser.create({
      data: { name, phone: normalizedPhone, email },
    });
  }

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customer.id, tenantId: tenantId || null },
  });
  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: {
        appUserId: customer.id,
        tenantId: tenantId || null,
        points: points,
        lifetimeEarn: points,
      },
    });
  } else if (points > 0) {
    wallet = await mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: {
        points: { increment: points },
        lifetimeEarn: { increment: points },
      },
    });
  }

  if (points > 0) {
    await mainPrisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points,
        description: "Starting balance (Staff enrolled)",
        tenantId,
      },
    });
  }
  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    points: wallet.points,
    joinedAt: customer.createdAt,
  };
};

const getTiers = async (tenantId) => {
  let tiers = DEFAULT_LOYALTY_TIERS;
  if (tenantId) {
    const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
    if (tenant && Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
      tiers = tenant.loyaltyTiers;
    }
  } else {
    const sampleTenant = await mainPrisma.tenant.findFirst({
      where: { NOT: { loyaltyTiers: { equals: [] } } }
    });
    if (sampleTenant && Array.isArray(sampleTenant.loyaltyTiers) && sampleTenant.loyaltyTiers.length > 0) {
      tiers = sampleTenant.loyaltyTiers;
    }
  }

  const allUsers = await mainPrisma.appUser.findMany({
    include: {
      wallets: tenantId ? { where: { tenantId } } : true
    }
  });

  const [allAggregatedOrders, allMainOrders] = await Promise.all([
    mainPrisma.aggregatedOrder.findMany({
      where: {
        status: "COMPLETED",
        ...(tenantId && { tenantId })
      },
      select: { orderId: true, customerPhone: true, customerName: true, total: true }
    }),
    mainPrisma.order.findMany({
      where: {
        status: "COMPLETED",
        ...(tenantId && { tenantId })
      },
      select: { id: true, appUserId: true, total: true }
    })
  ]);

  const statsByUserId = {};
  for (const ord of allMainOrders) {
    if (ord.appUserId) {
      if (!statsByUserId[ord.appUserId]) statsByUserId[ord.appUserId] = { count: 0, spend: 0 };
      statsByUserId[ord.appUserId].count += 1;
      statsByUserId[ord.appUserId].spend += Number(ord.total || 0);
    }
  }

  const statsByPhoneKey = {};
  for (const ord of allAggregatedOrders) {
    if (ord.customerPhone) {
      const key = getPhoneDigitsKey(ord.customerPhone);
      if (key) {
        if (!statsByPhoneKey[key]) statsByPhoneKey[key] = { count: 0, spend: 0 };
        statsByPhoneKey[key].count += 1;
        statsByPhoneKey[key].spend += Number(ord.total || 0);
      }
    }
  }

  const memberCounts = {};
  const memberDetails = {};
  for (const user of allUsers) {
    const userWallet = (tenantId && Array.isArray(user.wallets))
      ? user.wallets.find((w) => w.tenantId === tenantId) || user.wallets[0] || null
      : (Array.isArray(user.wallets) ? user.wallets[0] : null);

    const userIdStats = statsByUserId[user.id] || { count: 0, spend: 0 };
    const phoneKey = getPhoneDigitsKey(user.phone);
    const phoneStats = phoneKey ? (statsByPhoneKey[phoneKey] || { count: 0, spend: 0 }) : { count: 0, spend: 0 };

    const completedOrdersCount = Math.max(userIdStats.count, phoneStats.count);
    const lifetimeSpendFromOrders = Math.max(userIdStats.spend, phoneStats.spend);
    const walletEarned = userWallet ? Number(userWallet.lifetimeEarn || 0) : 0;
    const walletPoints = userWallet ? Number(userWallet.points || 0) : 0;
    const lifetimeSpend = Math.max(lifetimeSpendFromOrders, walletEarned, walletPoints);

    const userWithStats = {
      ...user,
      completedOrdersCount,
      lifetimeSpend
    };

    const t = getCustomerTierDetails(userWithStats, userWallet, tiers);
    memberCounts[t.id] = (memberCounts[t.id] || 0) + 1;
    if (!memberDetails[t.id]) memberDetails[t.id] = [];
    memberDetails[t.id].push({
      id: user.id,
      name: user.name || "Walk-in Customer",
      phone: user.phone || "N/A",
      email: user.email || "N/A",
      points: userWallet?.points || 0,
      lifetimeEarn: userWallet?.lifetimeEarn || 0,
      completedOrdersCount,
      lifetimeSpend,
      createdAt: user.createdAt
    });
  }

  return tiers.map((tier) => ({
    ...tier,
    membersCount: memberCounts[tier.id] || 0,
    members: memberDetails[tier.id] || []
  }));
};

const updateTiers = async (tenantId, tiers, opts = {}, user = null) => {
  if (!Array.isArray(tiers)) throw new ApiError(400, "Tiers must be an array");

  const cleanedTiers = tiers.map(({ membersCount, ...tier }) => tier);

  let targetTenant = null;
  if (tenantId && tenantId !== "all") {
    targetTenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  }

  if (opts.applyToAll || !tenantId || tenantId === "all") {
    await mainPrisma.tenant.updateMany({
      data: { loyaltyTiers: cleanedTiers }
    });
  } else {
    await mainPrisma.tenant.update({
      where: { id: tenantId },
      data: { loyaltyTiers: cleanedTiers }
    });
  }

  // Record Loyalty Audit Log for tiers
  try {
    const tierSummaries = cleanedTiers.map(t => `${t.name}: min spend ${t.minSpend || 0}, mult ${t.multiplier || 1}x`).join("; ");
    await mainPrisma.loyaltyAuditLog.create({
      data: {
        tenantId: targetTenant ? targetTenant.id : null,
        tenantName: targetTenant ? targetTenant.name : (opts.applyToAll ? "All Brands (Global)" : null),
        userId: user?.id || null,
        userName: user?.name || user?.email?.split('@')[0] || "System Admin",
        userEmail: user?.email || null,
        userRole: user?.roleName || user?.role || "ADMIN",
        programType: "TIERS",
        action: "UPDATE_TIERS",
        summary: `Updated ${cleanedTiers.length} loyalty tier(s): ${tierSummaries}`,
        summaryAr: `تحديث ${cleanedTiers.length} مستويات ولاء`,
        details: cleanedTiers.map(t => ({
          field: t.name,
          label: `Tier: ${t.name}`,
          labelAr: `مستوى: ${t.name}`,
          oldValue: "Configured",
          newValue: `Min Spend: ${t.minSpend || 0}, Multiplier: ${t.multiplier || 1}x`
        }))
      }
    });
  } catch (err) {
    console.error("Failed to log tier update audit:", err.message);
  }

  return getTiers(tenantId && tenantId !== "all" ? tenantId : null);
};

/**
 * Reverse points for a refunded order:
 * 1. If points were earned on this order, deduct them from user's wallet.
 * 2. If points were redeemed for this order, refund them back to user's wallet.
 */
const reverseOrderPoints = async (db, customerId, orderNumber, pointsRedeemed, tenantId, orderId) => {
  if (!customerId) return;
  const customer = await mainPrisma.appUser.findUnique({
    where: { id: customerId },
    include: { wallets: true }
  });
  if (!customer) return;

  const wallet = await getWallet(db, customerId, tenantId);
  if (!wallet) return;

  // 1. Reverse Earned Points
  const earnTx = await mainPrisma.walletTransaction.findFirst({
    where: {
      walletId: wallet.id,
      points: { gt: 0 },
      OR: [
        { orderNumber: orderNumber },
        { orderId: orderId || "non-existent-id" },
        { description: `Earned on Order #${orderNumber}` },
        { description: `Points earned for Order #${orderNumber}` },
        { description: { contains: orderNumber } },
      ],
    }
  });

  if (earnTx && earnTx.points > 0) {
    const reverseEarnDesc = `Reversed Earned Points (Refund Order #${orderNumber})`;
    const existingRevEarn = await mainPrisma.walletTransaction.findFirst({
      where: {
        walletId: wallet.id,
        OR: [
          { description: reverseEarnDesc },
          { AND: [{ orderNumber: orderNumber }, { points: { lt: 0 } }] }
        ]
      }
    });
    if (!existingRevEarn) {
      const pointsToDeduct = earnTx.points;
      await mainPrisma.$transaction([
        mainPrisma.wallet.update({
          where: { id: wallet.id },
          data: { points: { decrement: pointsToDeduct }, lifetimeEarn: { decrement: pointsToDeduct } }
        }),
        mainPrisma.walletTransaction.create({
          data: {
            walletId: wallet.id,
            points: -pointsToDeduct,
            description: reverseEarnDesc,
            tenantId,
            orderId: orderId || null,
            orderNumber: orderNumber || null
          }
        })
      ]);
    }
  }

  // 2. Reverse Redeemed Points (Refund redeemed points back to customer)
  const redeemedQty = pointsRedeemed && Number(pointsRedeemed) > 0 ? Number(pointsRedeemed) : 0;
  if (redeemedQty > 0) {
    const reverseRedeemDesc = `Refunded Redeemed Points (Refund Order #${orderNumber})`;
    const existingRevRedeem = await mainPrisma.walletTransaction.findFirst({
      where: {
        walletId: wallet.id,
        OR: [
          { description: reverseRedeemDesc },
          { AND: [{ orderNumber: orderNumber }, { points: { gt: 0 } }, { description: { contains: "Refunded" } }] }
        ]
      }
    });
    if (!existingRevRedeem) {
      await mainPrisma.$transaction([
        mainPrisma.wallet.update({
          where: { id: wallet.id },
          data: { points: { increment: redeemedQty } }
        }),
        mainPrisma.walletTransaction.create({
          data: {
            walletId: wallet.id,
            points: redeemedQty,
            description: reverseRedeemDesc,
            tenantId,
            orderId: orderId || null,
            orderNumber: orderNumber || null
          }
        })
      ]);
    }
  }
};

const lookupCustomerByPhone = async (db, tenantId, rawPhone) => {
  if (!rawPhone) throw new ApiError(400, "Phone number is required");
  const cleaned = rawPhone.replace(/\D/g, "");
  const normalized = normalizePhone(rawPhone);

  const phoneCandidates = [normalized, cleaned];
  if (cleaned.startsWith("966")) {
    phoneCandidates.push(cleaned.slice(3));
    phoneCandidates.push("0" + cleaned.slice(3));
  } else if (cleaned.startsWith("05")) {
    phoneCandidates.push("+966" + cleaned.slice(1));
    phoneCandidates.push("966" + cleaned.slice(1));
    phoneCandidates.push(cleaned.slice(1));
  } else if (cleaned.startsWith("5")) {
    phoneCandidates.push("+966" + cleaned);
    phoneCandidates.push("966" + cleaned);
    phoneCandidates.push("0" + cleaned);
  }

  const tenant = tenantId ? await mainPrisma.tenant.findFirst({
    where: { OR: [{ id: tenantId }, { slug: tenantId }] }
  }) : null;
  const resolvedTenantId = tenant ? tenant.id : tenantId;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(rawPhone).trim());
  const orConditions = [
    ...phoneCandidates.map(p => ({ phone: p })),
    ...(cleaned.length >= 7 ? [{ phone: { contains: cleaned } }] : [])
  ];
  if (isUuid) {
    orConditions.push({ id: String(rawPhone).trim() });
  }

  const customer = await mainPrisma.appUser.findFirst({
    where: {
      OR: orConditions,
    },
    include: {
      wallets: resolvedTenantId ? { where: { tenantId: resolvedTenantId } } : true,
    },
  });

  if (!customer) {
    return { exists: false, phone: rawPhone };
  }

  const configuredTiers = tenant?.loyaltyTiers || DEFAULT_LOYALTY_TIERS;
  const wallet = resolvedTenantId ? customer.wallets.find(w => w.tenantId === resolvedTenantId) : customer.wallets[0];
  const tier = getCustomerTierDetails(customer, wallet, configuredTiers);

  // Check stamp program
  const stampProg = Array.isArray(tenant?.stampPrograms) ? tenant.stampPrograms[0] : null;
  const requiredStamps = Number(stampProg?.requiredStamps || 10);
  const stampRewardTitle = stampProg?.rewardTitle || stampProg?.name || "Free Reward";

  // Live-sync stamps from completed orders just like the web customer stamp card does
  let stamps = wallet?.stamps || 0;
  if (tenant && stampProg) {
    try {
      const { syncCustomerStamps } = require("../../../app/stamp/stamp.service");
      const syncResult = await syncCustomerStamps(customer, tenant, stampProg);
      if (syncResult && typeof syncResult.stamps === "number") {
        stamps = syncResult.stamps;
      }
    } catch (syncErr) {
      console.error("[LOYALTY] syncCustomerStamps error in lookupCustomerByPhone:", syncErr.message);
    }
  }

  const hasEarnedCoupons = resolvedTenantId ? await mainPrisma.earnedCoupon.count({
    where: { appUserId: customer.id, tenantId: resolvedTenantId }
  }) : 0;

  const points = wallet?.points || 0;
  const lifetimeEarn = wallet?.lifetimeEarn || 0;

  const isPointsProgramEnabled = Boolean(
    tenant && tenant.subLoyalty && tenant.loyaltyEnabled && tenant.loyaltyAddPoints !== false
  );
  const isStampsProgramEnabled = Boolean(
    tenant && tenant.subStamps && stampProg && stampProg.enabled !== false
  );

  // Has points if current points > 0, has earned points in the past, or points program is enabled
  const hasPoints = points > 0 || lifetimeEarn > 0 || isPointsProgramEnabled;
  // Has stamps if current stamps > 0, has earned coupons in the past, or stamps program is enabled (even at 0 stamps)
  const hasStamps = stamps > 0 || hasEarnedCoupons > 0 || isStampsProgramEnabled || (wallet && wallet.stamps !== undefined);

  return {
    exists: true,
    customerId: customer.id,
    name: customer.name || "Valued Customer",
    phone: customer.phone,
    email: customer.email,
    points,
    lifetimeEarn,
    hasPoints,
    stamps,
    hasStamps,
    requiredStamps,
    stampRewardTitle,
    isPointsProgramEnabled,
    isStampsProgramEnabled,
    tier: tier.name,
    tierIcon: tier.icon,
    tierLevel: tier.level,
  };
};

const adjustCustomerLoyalty = async (db, tenantId, data, currentUser) => {
  const { customerId, phone, actionType = "points", mode = "add", amount = 0, note = "" } = data;
  let customer = null;
  if (customerId) {
    customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  } else if (phone) {
    const normalized = normalizePhone(phone);
    customer = await mainPrisma.appUser.findFirst({
      where: {
        OR: [
          { phone: normalized },
          { phone: phone.replace(/\D/g, "") },
        ],
      },
    });
  }

  if (!customer) throw new ApiError(404, "Customer not found");
  if (!tenantId) throw new ApiError(400, "Tenant ID is required");

  let resolvedTenantId = tenantId;
  const tenantObj = await mainPrisma.tenant.findFirst({
    where: { OR: [{ id: tenantId }, { slug: tenantId }] }
  });
  if (tenantObj) resolvedTenantId = tenantObj.id;

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customer.id, tenantId: resolvedTenantId },
  });
  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: {
        appUserId: customer.id,
        tenantId: resolvedTenantId,
        points: 0,
        lifetimeEarn: 0,
        tier: "bronze",
        stamps: 0,
      },
    });
  }

  const staffName = currentUser?.name || "Brand Staff";
  const numAmount = Number(amount) || 0;

  if (actionType === "points") {
    if (mode === "add") {
      const isPointsEnabled = Boolean(
        tenantObj && tenantObj.subLoyalty && tenantObj.loyaltyEnabled && tenantObj.loyaltyAddPoints !== false
      );
      if (!isPointsEnabled) {
        throw new ApiError(
          400,
          "Loyalty points program is currently disabled in the brand settings. Adding points is not allowed."
        );
      }
    }

    let delta = 0;
    let newTotal = wallet.points;
    if (mode === "set") {
      newTotal = Math.max(0, numAmount);
      delta = newTotal - wallet.points;
    } else if (mode === "deduct") {
      delta = -Math.abs(numAmount);
      newTotal = wallet.points + delta;
    } else {
      delta = Math.abs(numAmount);
      newTotal = wallet.points + delta;
    }

    if (newTotal < 0) {
      throw new ApiError(400, `Insufficient points balance. Customer currently has ${wallet.points} points.`);
    }

    const updateData = { points: newTotal };
    if (delta > 0) {
      updateData.lifetimeEarn = { increment: delta };
    }

    wallet = await mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: updateData,
    });

    if (delta !== 0) {
      await mainPrisma.walletTransaction.create({
        data: {
          walletId: wallet.id,
          points: delta,
          description: note?.trim() || `Points adjusted by ${staffName}`,
          tenantId: resolvedTenantId,
        },
      });
      if (resolvedTenantId) {
        const { pushPointsPassUpdate } = require("../../../services/appleWallet.service");
        pushPointsPassUpdate(customer.id, resolvedTenantId).catch(() => {});
      }
    }
  } else if (actionType === "stamps") {
    const stampProg = Array.isArray(tenantObj?.stampPrograms) ? tenantObj.stampPrograms[0] : null;
    const requiredStamps = Number(stampProg?.requiredStamps || 6);

    if (mode === "set") {
      throw new ApiError(400, "Direct set mode is not supported for stamps. Please use add (+) or deduct (-).");
    }

    if (mode !== "add" && mode !== "deduct") {
      throw new ApiError(400, `Invalid stamps mode "${mode}". Only "add" and "deduct" are supported.`);
    }

    const currentStamps = wallet.stamps || 0;
    const num = Math.abs(numAmount);

    if (num <= 0) {
      throw new ApiError(400, "Stamp adjustment amount must be greater than 0.");
    }

    if (mode === "add") {
      const isStampsEnabled = Boolean(
        tenantObj && tenantObj.subStamps && stampProg && stampProg.enabled !== false
      );
      if (!isStampsEnabled) {
        throw new ApiError(
          400,
          "Digital stamps program is currently disabled in the brand settings. Adding stamps is not allowed."
        );
      }

      if (currentStamps >= requiredStamps) {
        throw new ApiError(
          400,
          `Card is already complete (${currentStamps}/${requiredStamps} stamps). Customer cannot exceed the brand program limit of ${requiredStamps} stamps.`
        );
      }

      if (currentStamps + num > requiredStamps) {
        throw new ApiError(
          400,
          `Cannot add ${num} stamp(s). Adding would exceed the brand program limit of ${requiredStamps} stamps (Customer currently has ${currentStamps}/${requiredStamps}).`
        );
      }
    }

    if (mode === "deduct") {
      if (currentStamps <= 0) {
        throw new ApiError(400, `Cannot deduct stamps. Customer currently has 0 stamps.`);
      }

      if (currentStamps - num < 0) {
        throw new ApiError(
          400,
          `Cannot deduct ${num} stamp(s). Customer only has ${currentStamps} stamp(s).`
        );
      }
    }

    const delta = mode === "add" ? num : -num;
    const newTotal = currentStamps + delta;

    wallet = await mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: { stamps: newTotal },
    });

    // Record note in walletTransaction with points: 0 so it appears in the audit history
    if (delta !== 0 || note) {
      const stampSign = delta > 0 ? `+${delta}` : `${delta}`;
      const userNote = note?.trim();
      const displayDesc = userNote
        ? `${userNote} (${stampSign} stamps by ${staffName})`
        : `Stamps adjusted (${stampSign} stamps) by ${staffName}`;
      await mainPrisma.walletTransaction.create({
        data: {
          walletId: wallet.id,
          points: 0,
          description: `[STAMP_ADJUST:mode=${mode}:delta=${delta}:total=${newTotal}] ${displayDesc}`,
          tenantId: resolvedTenantId,
        },
      });
    }

    if (resolvedTenantId) {
      const { pushStampPassUpdate } = require("../../../services/appleWallet.service");
      pushStampPassUpdate(customer.id, resolvedTenantId).catch(() => {});
    }
  }

  // Return fresh summary
  return lookupCustomerByPhone(db, tenantId, customer.phone);
};

module.exports = {
  DEFAULT_LOYALTY_TIERS,
  getCustomerTierDetails,
  getWallet,
  earnPoints,
  redeemPoints,
  reverseOrderPoints,
  searchCustomers,
  getAllCustomersForReport,
  getAllTransactionsForReport,
  createCustomer,
  getTiers,
  updateTiers,
  lookupCustomerByPhone,
  adjustCustomerLoyalty,
};
