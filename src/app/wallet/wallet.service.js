/**
 * App Wallet Service
 * 
 * Rewired to use the global main database (mainPrisma).
 */

const ApiError = require("../../utils/ApiError");
const mainPrisma = require("../../config/prisma");
const { getAppImageURL } = require("../../config");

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

/**
 * Net points redeemed today for a wallet:
 * sums negative redemption transactions (excluding earned-point reversals)
 * minus any refunded redeemed points from cancelled/refunded orders today.
 */
const getRedeemedToday = async (walletId) => {
  if (!walletId) return 0;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [redeemAgg, refundAgg] = await Promise.all([
    mainPrisma.walletTransaction.aggregate({
      _sum: { points: true },
      where: {
        walletId,
        points: { lt: 0 },
        createdAt: { gte: startOfDay },
        NOT: { description: { startsWith: "Reversed Earned Points" } },
      },
    }),
    mainPrisma.walletTransaction.aggregate({
      _sum: { points: true },
      where: {
        walletId,
        points: { gt: 0 },
        createdAt: { gte: startOfDay },
        description: { startsWith: "Refunded Redeemed Points" },
      },
    }),
  ]);

  const grossRedeemed = Math.abs(redeemAgg._sum.points || 0);
  const refundedRedeemed = Math.abs(refundAgg._sum.points || 0);
  return Math.max(0, grossRedeemed - refundedRedeemed);
};

/**
 * Award points to a user (e.g. after order completion).
 */
const earnPoints = async (db, customerId, points, description, tenantId, opts = {}) => {
  let tenantTiers = DEFAULT_LOYALTY_TIERS;
  let targetTenantId = tenantId;

  if (tenantId) {
    const tenant = await resolveTenant(tenantId);
    if (tenant) {
      targetTenantId = tenant.id;
      if (Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
        tenantTiers = tenant.loyaltyTiers;
      }
      if (!tenant.subLoyalty || !tenant.loyaltyEnabled || tenant.loyaltyAddPoints === false) {
        console.log(`[LOYALTY] Earning points blocked: Loyalty program or Add Points toggle disabled for tenant ${tenant.name}`);
        points = 0;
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

  // ─── HISTORICAL ELIGIBILITY CHECK AT ORDER PLACEMENT TIME ────────
  const { isOrderEligibleForLoyalty } = require("../../shared/loyalty/loyaltyEligibility");
  let canAwardPoints = opts.pointsEligible !== undefined ? Boolean(opts.pointsEligible) : true;
  let canAwardStamps = opts.stampsEligible !== undefined ? Boolean(opts.stampsEligible) : true;

  const orderRef = {
    id: opts.orderId,
    orderNumber: opts.orderNumber,
    createdAt: opts.orderCreatedAt || opts.createdAt || null,
    notes: opts.notes || null,
    loyaltyEarnRate: opts.loyaltyEarnRate,
  };

  const tenantObj = targetTenantId ? await mainPrisma.tenant.findUnique({ where: { id: targetTenantId } }) : null;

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
    // Stay capped at requiredStamps so card shows completed (e.g. 3/3) and never overflows to 4/3
    finalStamps = Math.min(requiredStamps, (wallet.stamps || 0) + earnedStampsCount);
  }

  let finalPointsToEarn = canAwardPoints ? points : 0;
  if (finalPointsToEarn > 0) {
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
      const { calculatePointsForOrder } = require("../../shared/loyalty/loyaltyEligibility");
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
    const { pushStampPassUpdate, pushPointsPassUpdate } = require("../../services/appleWallet.service");
    if (earnedStampsCount > 0) {
      pushStampPassUpdate(customerId, targetTenantId).catch(() => {});
    }
    if (points > 0) {
      pushPointsPassUpdate(customerId, targetTenantId).catch(() => {});
    }
  }

  return updatedWallet;
};

/**
 * Redeem points from a user's wallet.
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
      if (!tenant.subLoyalty || !tenant.loyaltyEnabled || tenant.loyaltyRedeemPoints === false) {
        throw new ApiError(400, "Loyalty points redemption is currently disabled or not subscribed for this brand.");
      }
    }
  }

  const customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!customer) throw new ApiError(404, "Customer not found");

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customerId, tenantId: targetTenantId || null },
  });
  if (!wallet) throw new ApiError(404, "Wallet not found for this brand");
  if (wallet.points < points) throw new ApiError(400, `Insufficient points for this brand. Order requires ${points} pts, but available balance is ${wallet.points} pts.`);

  const customerTier = getCustomerTierDetails(customer, wallet, tenantTiers);

  if (customerTier.dailyCapType === "blocked" || customerTier.dailyCap === 0) {
    throw new ApiError(400, `Point redemption is blocked for ${customerTier.name} tier.`);
  }

  if (customerTier.dailyCapType === "capped" && Number(customerTier.dailyCap) > 0) {
    const redeemedToday = await getRedeemedToday(wallet.id);
    const dailyCap = Number(customerTier.dailyCap);
    const remainingRedeemCap = Math.max(0, dailyCap - redeemedToday);

    if (remainingRedeemCap <= 0) {
      throw new ApiError(400, `Daily redemption cap of ${dailyCap} pts reached for ${customerTier.name} tier.`);
    }

    if (points > remainingRedeemCap) {
      throw new ApiError(400, `Cannot redeem ${points} pts. Your remaining daily redemption cap for ${customerTier.name} tier is ${remainingRedeemCap} pts.`);
    }
  }

  if (opts.orderId || opts.orderNumber) {
    const existingRedeemTx = await mainPrisma.walletTransaction.findFirst({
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
      return wallet;
    }
  }

  const [updatedWallet] = await mainPrisma.$transaction([
    mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: { points: { decrement: points } },
    }),
    mainPrisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points: -points,
        description: description || "Points redeemed",
        tenantId: targetTenantId || null,
        orderId: opts.orderId || null,
        orderNumber: opts.orderNumber || null,
      },
    }),
  ]);

  if (points > 0 && targetTenantId) {
    const { pushPointsPassUpdate } = require("../../services/appleWallet.service");
    pushPointsPassUpdate(customerId, targetTenantId).catch(() => {});
  }

  return updatedWallet;
};

/**
 * Reverse points for a refunded order.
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

// Helper to normalise phone numbers (defaulting to Saudi international +966)
const normalisePhone = (raw) => {
  if (!raw) return "";
  let phone = String(raw).replace(/[\s\-().]/g, "");
  if (phone.startsWith("+")) return phone;
  if (phone.startsWith("00")) return "+" + phone.slice(2);
  if (phone.startsWith("0")) phone = phone.slice(1);
  if (phone.startsWith("966")) return "+" + phone;
  return "+966" + phone;
};

// Auto-revert gifts older than 3 days (72 hours) back to sender's wallet
const processExpiredGifts = async () => {
  try {
    const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
    const expiryThreshold = new Date(Date.now() - THREE_DAYS_MS);

    const expiredGifts = await mainPrisma.gift.findMany({
      where: {
        claimed: false,
        createdAt: { lt: expiryThreshold }
      },
      include: {
        sender: { include: { wallets: true } },
        recipient: true
      }
    });

    for (const gift of expiredGifts) {
      const senderWallet = (gift.sender?.wallets && gift.sender.wallets[0]) || gift.sender?.wallet;
      if (gift.sender && senderWallet) {
        let recipientDisplay = gift.recipient?.name || gift.recipient?.phone || "recipient";
        let isCard = false;
        let cardTheme = "";
        if (gift.message && gift.message.startsWith("{")) {
          try {
            const parsed = JSON.parse(gift.message);
            if (parsed.isGiftCard) {
              isCard = true;
              cardTheme = parsed.theme || "Gift Card";
              if (parsed.recipientName) recipientDisplay = parsed.recipientName;
            }
          } catch (e) {}
        }

        const desc = isCard
          ? `Refund: Unclaimed Gift Card (${cardTheme}) to ${recipientDisplay} expired after 3 days`
          : `Refund: Unclaimed gift to ${recipientDisplay} expired after 3 days`;

        await mainPrisma.$transaction([
          mainPrisma.gift.update({
            where: { id: gift.id },
            data: {
              claimed: true,
              message: gift.message ? gift.message + " [EXPIRED_REVERTED]" : "[EXPIRED_REVERTED]"
            }
          }),
          mainPrisma.wallet.update({
            where: { id: senderWallet.id },
            data: { points: { increment: gift.points } }
          }),
          mainPrisma.walletTransaction.create({
            data: {
              walletId: senderWallet.id,
              points: gift.points,
              description: desc
            }
          })
        ]);
      }
    }
  } catch (err) {
    console.error("Error processing expired gifts:", err);
  }
};

// ─── verifyUser ──────────────────────────────────────────────────────────────
const verifyUser = async (currentUserId, rawPhone) => {
  if (!rawPhone || !rawPhone.trim()) {
    throw new ApiError(400, "Mobile number is required");
  }

  const phone = normalisePhone(rawPhone);

  const targetUser = await mainPrisma.appUser.findFirst({
    where: { phone, isDelete: false },
    select: { id: true, name: true, phone: true }
  });

  if (!targetUser) {
    throw new ApiError(404, "User does not exist");
  }

  if (targetUser.id === currentUserId) {
    throw new ApiError(400, "Cannot send points or gift cards to yourself");
  }

  return {
    id: targetUser.id,
    name: targetUser.name || targetUser.phone,
    phone: targetUser.phone
  };
};

// ─── Private helpers ──────────────────────────────────────────────────────────

const _formatTx = (tx) => {
  const desc = (tx.description || "").toLowerCase();
  let type = tx.points >= 0 ? "earn" : "redeem";
  if (desc.includes("refund") || desc.includes("reverse")) {
    type = "refunded";
  } else if (desc.includes("gift sent") || desc.includes("transferred to") || desc.includes("transfer out")) {
    type = "transferred";
  } else if (desc.includes("claimed gift") || desc.includes("transferred from") || desc.includes("received gift")) {
    type = "received";
  }
  return {
    id: tx.id,
    points: tx.points,
    type,
    description: tx.description,
    createdAt: tx.createdAt,
  };
};

const _formatGiftDate = (date) => {
  try {
    const d = new Date(date);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[d.getMonth()]} ${d.getDate()}`;
  } catch {
    return '';
  }
};

// ─── getWallet ────────────────────────────────────────────────────────────────

const getWallet = async (db, userId, tenantId = null) => {
  await processExpiredGifts();

  // Fetch all brand wallets for this customer
  const allWallets = await mainPrisma.wallet.findMany({
    where: { appUserId: userId },
    include: {
      tenant: {
        select: {
          id: true,
          name: true,
          slug: true,
          logoUrl: true,
          loyaltyEnabled: true,
          loyaltyTiers: true,
          stampPrograms: true,
        },
      },
    },
  });

  const globalPoints = allWallets.reduce((sum, w) => sum + (w.points || 0), 0);
  const globalLifetime = allWallets.reduce((sum, w) => sum + (w.lifetimeEarn || 0), 0);

  const brandWallets = allWallets
    .filter(w => Boolean(w.tenantId))
    .map(w => {
      const stampProg = Array.isArray(w.tenant?.stampPrograms) && w.tenant.stampPrograms.length > 0 ? w.tenant.stampPrograms[0] : null;
      return {
        walletId: w.id,
        tenantId: w.tenantId,
        brandName: w.tenant?.name || "Brand Wallet",
        brandSlug: w.tenant?.slug || null,
        logoUrl: w.tenant?.logoUrl || null,
        points: w.points || 0,
        lifetimeEarn: w.lifetimeEarn || 0,
        stamps: w.stamps || 0,
        tier: w.tier || "bronze",
        stampProgram: stampProg,
        stampProgress: stampProg ? {
          currentStamps: w.stamps || 0,
          requiredStamps: Number(stampProg.requiredStamps || 6),
          remainingForReward: Math.max(0, Number(stampProg.requiredStamps || 6) - (w.stamps || 0)),
          rewardTextEn: stampProg.rewardTextEn || "Free Stamp Reward",
          rewardTextAr: stampProg.rewardTextAr || null,
          cardBgColor: stampProg.cardBgColor || "#7F1D1D",
          cardTextColor: stampProg.cardTextColor || "#FFFFFF",
          enabled: stampProg.enabled !== false,
        } : null,
      };
    });

  let targetWallet = null;
  if (tenantId) {
    targetWallet = allWallets.find(w => w.tenantId === tenantId || w.tenant?.slug === tenantId);
    if (!targetWallet) {
      const tenant = await mainPrisma.tenant.findFirst({
        where: { OR: [{ id: tenantId }, { slug: tenantId }] }
      });
      targetWallet = {
        id: null,
        points: 0,
        lifetimeEarn: 0,
        tenantId: tenant ? tenant.id : tenantId,
        tenant: tenant ? { id: tenant.id, name: tenant.name, slug: tenant.slug, logoUrl: tenant.logoUrl } : null,
      };
    }
  }

  // Transactions query: filter by specific wallet if tenantId provided, else across all user's wallets
  let transactions = [];
  if (tenantId) {
    if (targetWallet && targetWallet.id) {
      transactions = await mainPrisma.walletTransaction.findMany({
        where: { walletId: targetWallet.id },
        orderBy: { createdAt: "desc" },
        take: 30,
      });
    }
  } else {
    const walletIds = allWallets.map(w => w.id);
    if (walletIds.length > 0) {
      transactions = await mainPrisma.walletTransaction.findMany({
        where: { walletId: { in: walletIds } },
        orderBy: { createdAt: "desc" },
        take: 30,
      });
    }
  }

  // Calculate global completed orders count & spend across all brands for tier evaluation
  const completedOrdersCount = await mainPrisma.order.count({
    where: {
      appUserId: userId,
      status: "COMPLETED",
    }
  });

  const ordersSum = await mainPrisma.order.aggregate({
    where: {
      appUserId: userId,
      status: "COMPLETED",
    },
    _sum: { total: true }
  });

  const activePoints = tenantId ? (targetWallet ? targetWallet.points : 0) : globalPoints;
  const activeLifetime = tenantId ? (targetWallet ? targetWallet.lifetimeEarn : 0) : globalLifetime;

  const lifetimeSpend = Math.max(
    Number(ordersSum._sum.total || 0),
    Number(globalLifetime || 0),
    Number(globalPoints || 0)
  );

  // Global tiers are platform-standard DEFAULT_LOYALTY_TIERS
  const configuredTiers = DEFAULT_LOYALTY_TIERS;

  const activeTiers = configuredTiers
    .filter(t => t.status === "active" || t.status === undefined)
    .sort((a, b) => Number(a.level || 0) - Number(b.level || 0));

  const customerForTier = {
    id: userId,
    completedOrdersCount,
    lifetimeSpend,
  };

  const currentTier = getCustomerTierDetails(customerForTier, { points: globalPoints, lifetimeEarn: globalLifetime }, activeTiers);

  // Determine Next Tier
  const currentLevel = Number(currentTier.level || 1);
  const nextTier = activeTiers.find(t => Number(t.level || 0) > currentLevel) || null;

  // Compute remainingDailyCap for today
  let remainingDailyCap = null;
  if (currentTier.dailyCapType === "blocked" || Number(currentTier.dailyCap) === 0) {
    remainingDailyCap = 0;
  } else if (currentTier.dailyCapType === "capped" && Number(currentTier.dailyCap) > 0) {
    const redeemedToday = targetWallet?.id ? await getRedeemedToday(targetWallet.id) : 0;
    const dailyCap = Number(currentTier.dailyCap);
    remainingDailyCap = Math.max(0, dailyCap - redeemedToday);
  } else if (currentTier.dailyCapType === "unlimited") {
    remainingDailyCap = null;
  }

  const tierWithCap = {
    ...currentTier,
    remainingDailyCap,
  };

  const targetStampProg = targetWallet?.tenant?.stampPrograms?.[0] || null;
  const targetStampProgress = targetStampProg ? {
    currentStamps: targetWallet?.stamps || 0,
    requiredStamps: Number(targetStampProg.requiredStamps || 6),
    remainingForReward: Math.max(0, Number(targetStampProg.requiredStamps || 6) - (targetWallet?.stamps || 0)),
    rewardTextEn: targetStampProg.rewardTextEn || "Free Stamp Reward",
    rewardTextAr: targetStampProg.rewardTextAr || null,
    cardBgColor: targetStampProg.cardBgColor || "#7F1D1D",
    cardTextColor: targetStampProg.cardTextColor || "#FFFFFF",
    enabled: targetStampProg.enabled !== false,
  } : null;

  return {
    id: targetWallet ? targetWallet.id : (allWallets[0]?.id || null),
    points: activePoints,
    lifetimeEarn: activeLifetime,
    stamps: targetWallet ? (targetWallet.stamps || 0) : 0,
    stampProgram: targetStampProg,
    stampProgress: targetStampProgress,
    globalPoints,
    globalLifetime,
    completedOrdersCount,
    lifetimeSpend,
    tierDetails: tierWithCap,
    tier: tierWithCap,
    nextTier,
    tiers: activeTiers,
    brandWallets,
    recentTransactions: transactions.map(_formatTx),
  };
};

// ─── getAllWallets ─────────────────────────────────────────────────────────────

const getAllWallets = async (db, userId) => {
  await processExpiredGifts();
  const allWallets = await mainPrisma.wallet.findMany({
    where: { appUserId: userId, tenantId: { not: null } },
    include: {
      tenant: {
        select: {
          id: true,
          name: true,
          slug: true,
          logoUrl: true,
          stampPrograms: true,
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  });

  const globalPoints = allWallets.reduce((sum, w) => sum + (w.points || 0), 0);

  // ── Fetch active (unused, non-expired) coupons for this user across all tenants ──
  const activeCoupons = await mainPrisma.earnedCoupon.findMany({
    where: {
      appUserId: userId,
      isUsed: false,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
  });

  // ── Fetch redeemed coupons so clients can hide cards after all stamps are collected & claimed ──
  const redeemedCoupons = await mainPrisma.earnedCoupon.findMany({
    where: {
      appUserId: userId,
      isUsed: true,
    },
    select: { tenantId: true },
  });
  const redeemedTenantIds = new Set(redeemedCoupons.map((c) => c.tenantId));

  // ── Fetch the AppUser so we can embed phone in the stamp QR payload ──
  const appUser = await mainPrisma.appUser.findUnique({
    where: { id: userId },
    select: { id: true, phone: true, name: true },
  });

  const walletsData = allWallets.map(w => {
    const stampProg = Array.isArray(w.tenant?.stampPrograms) && w.tenant.stampPrograms.length > 0 ? w.tenant.stampPrograms[0] : null;
    const requiredStamps = Number(stampProg?.requiredStamps || 6);
    const currentStamps = w.stamps || 0;
    const isComplete = stampProg ? (currentStamps >= requiredStamps) : false;

    // Find the most-recent active coupon for this brand wallet
    const coupon = activeCoupons.find(c => c.tenantId === w.tenantId) || null;

    // Build the customer STAMP QR payload — scanned by POS/cashier to award stamps
    const stampQrPayload = JSON.stringify({
      customerId: appUser?.id || userId,
      phone: appUser?.phone || null,
      tenantId: w.tenantId,
      type: "STAMP",
    });

    return {
      walletId: w.id,
      tenantId: w.tenantId,
      brandName: w.tenant?.name || "Brand Wallet",
      brandSlug: w.tenant?.slug || null,
      logoUrl: w.tenant?.logoUrl || null,
      points: w.points || 0,
      lifetimeEarn: w.lifetimeEarn || 0,
      stamps: currentStamps,
      tier: w.tier || "bronze",
      stampProgram: stampProg,
      stampProgress: stampProg ? {
        currentStamps,
        requiredStamps,
        remainingForReward: Math.max(0, requiredStamps - currentStamps),
        isComplete,
        rewardTextEn: stampProg.rewardTextEn || "Free Stamp Reward",
        rewardTextAr: stampProg.rewardTextAr || null,
        cardBgColor: stampProg.cardBgColor || "#7F1D1D",
        cardTextColor: stampProg.cardTextColor || "#FFFFFF",
        enabled: stampProg.enabled !== false,
      } : null,
      stampQrPayload,  // QR the customer shows to the cashier to earn stamps
      stampRewardClaimed: Boolean(!coupon && currentStamps === 0 && redeemedTenantIds.has(w.tenantId)),
      activeCoupon: coupon ? {
        id: coupon.id,
        code: coupon.code,
        status: coupon.status,
        prizeLabel: coupon.prizeLabel,
        prizeImageUrl: coupon.prizeImageUrl || null,
        menuItemId: coupon.menuItemId || null,
        expiresAt: coupon.expiresAt,
        // QR payload for cashier to validate coupon at redemption
        qrPayload: JSON.stringify({
          code: coupon.code,
          tenantId: w.tenantId,
          customerId: userId,
          menuItemId: coupon.menuItemId || null,
          type: "COUPON",
        }),
      } : null,
    };
  });

  return {
    globalPoints,
    wallets: walletsData,
  };
};

// ─── getTransactions ──────────────────────────────────────────────────────────

const getTransactions = async (db, userId, { page = 1, limit = 30, tenantId = null } = {}) => {
  const skip = (page - 1) * limit;

  let walletIds = [];
  if (tenantId) {
    const wallet = await mainPrisma.wallet.findFirst({ where: { appUserId: userId, tenantId } });
    if (wallet) walletIds = [wallet.id];
  } else {
    const wallets = await mainPrisma.wallet.findMany({ where: { appUserId: userId }, select: { id: true } });
    walletIds = wallets.map(w => w.id);
  }

  if (walletIds.length === 0) {
    return {
      points: 0,
      lifetimeEarn: 0,
      transactions: [],
      pagination: { total: 0, page, limit, totalPages: 0, hasNextPage: false },
    };
  }

  const [transactions, total] = await mainPrisma.$transaction([
    mainPrisma.walletTransaction.findMany({
      where: { walletId: { in: walletIds } },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    mainPrisma.walletTransaction.count({ where: { walletId: { in: walletIds } } }),
  ]);

  return {
    transactions: transactions.map(_formatTx),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasNextPage: skip + limit < total,
    },
  };
};

// ─── transferPoints ────────────────────────────────────────────────────────────

const transferPoints = async (db, tenantId, senderId, { recipientPhone, points, message } = {}) => {
  if (!points || points <= 0 || isNaN(points)) {
    throw new ApiError(400, "Points must be a positive integer");
  }

  const sender = await mainPrisma.appUser.findUnique({
    where: { id: senderId },
    include: { wallets: true },
  });

  const senderWallet = (sender?.wallets && sender.wallets[0]) || sender?.wallet;

  if (!sender || !senderWallet) {
    throw new ApiError(404, "Sender wallet not found");
  }

  if (senderWallet.points < points) {
    throw new ApiError(400, "Insufficient points in wallet");
  }

  const normalisedPhone = normalisePhone(recipientPhone);

  const recipient = await mainPrisma.appUser.findUnique({
    where: { phone: normalisedPhone },
    include: { wallets: true },
  });

  const recipientWallet = (recipient?.wallets && recipient.wallets[0]) || recipient?.wallet;

  if (!recipient) {
    throw new ApiError(404, `Recipient user not found with phone ${normalisedPhone}`);
  }

  if (recipient.id === sender.id) {
    throw new ApiError(400, "Cannot transfer points to yourself");
  }

  if (!recipientWallet) {
    throw new ApiError(404, "Recipient wallet not found");
  }

  // Deduct from sender and create a pending Gift record in mainPrisma
  await mainPrisma.$transaction([
    mainPrisma.wallet.update({
      where: { id: senderWallet.id },
      data: { points: { decrement: points } },
    }),
    mainPrisma.walletTransaction.create({
      data: {
        walletId: senderWallet.id,
        points: -points,
        description: message ? `Gift sent to ${recipient.name || normalisedPhone}: ${message}` : `Gift sent to ${recipient.name || normalisedPhone}`,
        tenantId: tenantId || null,
      },
    }),
    mainPrisma.gift.create({
      data: {
        senderId: sender.id,
        recipientId: recipient.id,
        points,
        message,
        claimed: false
      }
    })
  ]);

  return getWallet(db, senderId);
};

// ─── sendGiftCard ─────────────────────────────────────────────────────────────

const sendGiftCard = async (db, tenantId, senderId, { recipientPhone, points, theme, senderName, recipientName, message } = {}) => {
  if (!points || points <= 0 || isNaN(points)) {
    throw new ApiError(400, "Points must be a positive integer");
  }

  const sender = await mainPrisma.appUser.findUnique({
    where: { id: senderId },
    include: { wallets: true },
  });

  const senderWallet = (sender?.wallets && sender.wallets[0]) || sender?.wallet;

  if (!sender || !senderWallet) {
    throw new ApiError(404, "Sender wallet not found");
  }

  if (senderWallet.points < points) {
    throw new ApiError(400, "Insufficient points in wallet");
  }

  const normalisedPhone = normalisePhone(recipientPhone);

  const recipient = await mainPrisma.appUser.findUnique({
    where: { phone: normalisedPhone },
    include: { wallets: true },
  });

  const recipientWallet = (recipient?.wallets && recipient.wallets[0]) || recipient?.wallet;

  if (!recipient) {
    throw new ApiError(404, `Recipient user not found with phone ${normalisedPhone}`);
  }

  if (recipient.id === sender.id) {
    throw new ApiError(400, "Cannot send a gift card to yourself");
  }

  if (!recipientWallet) {
    throw new ApiError(404, "Recipient wallet not found");
  }

  // Construct a gift card message that contains the gift card metadata
  const giftCardPayload = {
    isGiftCard: true,
    theme,
    senderName: senderName || sender.name || sender.phone,
    recipientName: recipientName || recipient.name || normalisedPhone,
    message: message || ""
  };

  const dbMessage = JSON.stringify(giftCardPayload);

  await mainPrisma.$transaction([
    mainPrisma.wallet.update({
      where: { id: senderWallet.id },
      data: { points: { decrement: points } },
    }),
    mainPrisma.walletTransaction.create({
      data: {
        walletId: senderWallet.id,
        points: -points,
        description: `Gift Card (${theme}) sent to ${recipientName || recipient.name || normalisedPhone}`,
        tenantId: tenantId || null,
      },
    }),
    mainPrisma.gift.create({
      data: {
        senderId: sender.id,
        recipientId: recipient.id,
        points,
        message: dbMessage,
        claimed: false
      }
    })
  ]);

  return getWallet(db, senderId);
};

// ─── getGifts ──────────────────────────────────────────────────────────────────

const getGifts = async (db, userId) => {
  await processExpiredGifts();
  const gifts = await mainPrisma.gift.findMany({
    where: { recipientId: userId },
    include: {
      sender: {
        select: {
          name: true,
          phone: true,
        }
      }
    },
    orderBy: { createdAt: "desc" },
  });

  const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

  return gifts.map(g => {
    let displayMessage = g.message || "";
    let senderName = g.sender.name || g.sender.phone;
    let theme = null;

    if (g.message && g.message.startsWith("{")) {
      try {
        const parsed = JSON.parse(g.message);
        if (parsed.isGiftCard) {
          displayMessage = parsed.message || "";
          senderName = parsed.senderName || senderName;
          theme = parsed.theme || null;
        }
      } catch (e) {
        // Fallback to raw message if parsing fails
      }
    }

    const expiresAtDate = new Date(new Date(g.createdAt).getTime() + THREE_DAYS_MS);

    return {
      id: g.id,
      name: senderName,
      date: _formatGiftDate(g.createdAt),
      createdAt: g.createdAt,
      expiresAt: expiresAtDate.toISOString(),
      message: displayMessage,
      points: g.points,
      claimed: g.claimed,
      isExpired: g.message ? g.message.includes("[EXPIRED_REVERTED]") : false,
      theme,
    };
  });
};

// ─── claimGift ─────────────────────────────────────────────────────────────────

const claimGift = async (db, tenantId, userId, giftId) => {
  await processExpiredGifts();
  const gift = await mainPrisma.gift.findUnique({
    where: { id: giftId },
    include: {
      sender: true,
      recipient: {
        include: { wallets: true }
      }
    }
  });

  if (!gift) throw new ApiError(404, "Gift not found");
  if (gift.recipientId !== userId) throw new ApiError(403, "You are not authorized to claim this gift");
  if (gift.claimed) throw new ApiError(400, "Gift has already been claimed");

  const recipientWallet = (gift.recipient?.wallets && gift.recipient.wallets[0]) || gift.recipient?.wallet;
  if (!recipientWallet) throw new ApiError(404, "Recipient wallet not found");

  await mainPrisma.$transaction([
    mainPrisma.gift.update({
      where: { id: giftId },
      data: { claimed: true },
    }),
    mainPrisma.wallet.update({
      where: { id: recipientWallet.id },
      data: {
        points: { increment: gift.points },
        lifetimeEarn: { increment: gift.points },
      },
    }),
    mainPrisma.walletTransaction.create({
      data: {
        walletId: recipientWallet.id,
        points: gift.points,
        description: (() => {
          if (gift.message && gift.message.startsWith("{")) {
            try {
              const parsed = JSON.parse(gift.message);
              if (parsed.isGiftCard) {
                return `Claimed Gift Card (${parsed.theme || 'Special'}) from ${parsed.senderName || gift.sender.name || gift.sender.phone}${parsed.message ? ': ' + parsed.message : ''}`;
              }
            } catch (e) {}
          }
          return gift.message ? `Claimed gift from ${gift.sender.name || gift.sender.phone}: ${gift.message}` : `Claimed gift from ${gift.sender.name || gift.sender.phone}`;
        })(),
        tenantId: tenantId || null,
      },
    }),
  ]);

  const effectiveTenantId = tenantId || recipientWallet.tenantId;
  if (effectiveTenantId) {
    const { pushPointsPassUpdate } = require("../../services/appleWallet.service");
    pushPointsPassUpdate(userId, effectiveTenantId).catch(() => {});
  }

  return getWallet(db, userId);
};

// ─── claimAllGifts ─────────────────────────────────────────────────────────────

const claimAllGifts = async (db, tenantId, userId) => {
  const unclaimedGifts = await mainPrisma.gift.findMany({
    where: { recipientId: userId, claimed: false },
    include: { sender: true }
  });

  if (unclaimedGifts.length === 0) {
    return getWallet(db, userId);
  }

  const user = await mainPrisma.appUser.findUnique({
    where: { id: userId },
    include: { wallets: true },
  });

  const userWallet = (user?.wallets && user.wallets[0]) || user?.wallet;

  if (!user || !userWallet) throw new ApiError(404, "Wallet not found");

  const totalPoints = unclaimedGifts.reduce((sum, gift) => sum + gift.points, 0);

  const operations = [
    mainPrisma.gift.updateMany({
      where: {
        id: { in: unclaimedGifts.map(g => g.id) }
      },
      data: { claimed: true }
    }),
    mainPrisma.wallet.update({
      where: { id: userWallet.id },
      data: {
        points: { increment: totalPoints },
        lifetimeEarn: { increment: totalPoints },
      }
    }),
    ...unclaimedGifts.map(gift => mainPrisma.walletTransaction.create({
      data: {
        walletId: userWallet.id,
        points: gift.points,
        description: (() => {
          if (gift.message && gift.message.startsWith("{")) {
            try {
              const parsed = JSON.parse(gift.message);
              if (parsed.isGiftCard) {
                return `Claimed Gift Card (${parsed.theme || 'Special'}) from ${parsed.senderName || gift.sender.name || gift.sender.phone}${parsed.message ? ': ' + parsed.message : ''}`;
              }
            } catch (e) {}
          }
          return gift.message ? `Claimed gift from ${gift.sender.name || gift.sender.phone}: ${gift.message}` : `Claimed gift from ${gift.sender.name || gift.sender.phone}`;
        })(),
        tenantId: tenantId || null,
      }
    }))
  ];

  await mainPrisma.$transaction(operations);

  return getWallet(db, userId);
};

// ─── getLeaderboard ────────────────────────────────────────────────────────────
const getLeaderboard = async (db, sortBy = 'points') => {
  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  let rankedUsers = [];

  if (sortBy === 'orders') {
    // 1. Group completed orders in this month by user
    const orderGroups = await mainPrisma.order.groupBy({
      by: ['appUserId'],
      where: {
        appUserId: { not: null },
        createdAt: { gte: startOfMonth },
        status: 'COMPLETED',
      },
      _count: {
        id: true,
      },
      orderBy: {
        _count: {
          id: 'desc',
        },
      },
      take: 10,
    });

    const activeUserIds = orderGroups.map(g => g.appUserId);

    // 2. Fetch user information
    const users = await mainPrisma.appUser.findMany({
      where: { id: { in: activeUserIds } },
      include: { wallets: true },
    });

    rankedUsers = orderGroups.map(g => {
      const user = users.find(u => u.id === g.appUserId);
      const userWallet = (user?.wallets && user.wallets[0]) || user?.wallet;
      return {
        id: g.appUserId,
        name: user?.name || user?.phone || "Loyal Customer",
        points: userWallet?.points || 0, // Fallback to overall points
        orders: g._count.id, // Monthly orders count
        avatar: user?.avatarUrl || null,
      };
    });
  } else {
    // sortBy === 'points'
    // 1. Group earned transactions in this month by wallet
    const transactionGroups = await mainPrisma.walletTransaction.groupBy({
      by: ['walletId'],
      where: {
        points: { gt: 0 },
        createdAt: { gte: startOfMonth },
      },
      _sum: {
        points: true,
      },
      orderBy: {
        _sum: {
          points: 'desc',
        },
      },
      take: 10,
    });

    const walletIds = transactionGroups.map(g => g.walletId);

    // 2. Fetch wallets and users
    const wallets = await mainPrisma.wallet.findMany({
      where: { id: { in: walletIds } },
      include: {
        appUser: {
          include: {
            _count: {
              select: { orders: { where: { status: 'COMPLETED', createdAt: { gte: startOfMonth } } } }
            }
          }
        }
      },
    });

    rankedUsers = transactionGroups.map(g => {
      const wallet = wallets.find(w => w.id === g.walletId);
      const user = wallet?.appUser;
      return {
        id: user?.id || null,
        name: user?.name || user?.phone || "Loyal Customer",
        points: g._sum.points || 0, // Monthly points earned
        orders: user?._count?.orders || 0, // Monthly orders count
        avatar: user?.avatarUrl || null,
      };
    }).filter(item => item.id !== null);
  }

  // ── Fallback overall ranking if there is not enough monthly data ──
  if (rankedUsers.length < 10) {
    const existingIds = rankedUsers.map(u => u.id).filter(Boolean);
    const remainingCount = 10 - rankedUsers.length;

    let fallbackRanked = [];

    if (sortBy === 'orders') {
      const fallbackUsers = await mainPrisma.appUser.findMany({
        where: {
          id: { notIn: existingIds },
        },
        take: remainingCount,
        include: {
          wallets: true,
          _count: {
            select: {
              orders: { where: { status: 'COMPLETED' } },
            }
          }
        },
        orderBy: {
          orders: {
            _count: "desc"
          }
        },
      });

      const fallbackUserWallets = fallbackUsers.map(u => (u.wallets && u.wallets[0])?.id).filter(Boolean);
      const fallbackMonthlyPoints = await mainPrisma.walletTransaction.groupBy({
        by: ['walletId'],
        where: {
          walletId: { in: fallbackUserWallets },
          points: { gt: 0 },
          createdAt: { gte: startOfMonth },
        },
        _sum: {
          points: true,
        }
      });

      fallbackRanked = fallbackUsers.map(user => {
        const userWallet = (user.wallets && user.wallets[0]) || user.wallet;
        const mPoints = fallbackMonthlyPoints.find(p => p.walletId === userWallet?.id)?._sum?.points || 0;
        const points = mPoints > 0 ? mPoints : (userWallet?.points || 0);
        const orders = user._count?.orders || 0;

        return {
          id: user.id,
          name: user.name || user.phone || "Loyal Customer",
          points,
          orders,
          avatar: user.avatarUrl || null,
        };
      });
    } else {
      // sortBy === 'points'
      const fallbackWallets = await mainPrisma.wallet.findMany({
        where: {
          appUserId: { notIn: existingIds },
        },
        take: remainingCount,
        orderBy: {
          points: "desc",
        },
        include: {
          appUser: {
            include: {
              _count: {
                select: {
                  orders: { where: { status: 'COMPLETED' } },
                }
              }
            }
          }
        }
      });

      fallbackRanked = fallbackWallets.map(w => {
        const user = w.appUser;
        return {
          id: user?.id || null,
          name: user?.name || user?.phone || "Loyal Customer",
          points: w.points || 0,
          orders: user?._count?.orders || 0,
          avatar: user?.avatarUrl || null,
        };
      }).filter(item => item.id !== null);
    }

    rankedUsers = [...rankedUsers, ...fallbackRanked];
  }

  // Map rank indices and fallback avatars
  return rankedUsers.map((user, index) => ({
    rank: index + 1,
    id: user.id,
    name: user.name,
    points: user.points,
    orders: user.orders,
    avatar: user.avatar || null,
  }));
};

// ─── getCoupons ───────────────────────────────────────────────────────────────
const getCoupons = async (db, userId, tenantId) => {
  const where = { appUserId: userId };
  if (tenantId) {
    where.tenantId = tenantId;
  }

  const coupons = await mainPrisma.earnedCoupon.findMany({
    where,
    include: {
      tenant: {
        select: {
          id: true,
          name: true,
          slug: true,
          logoUrl: true,
        },
      },
    },
    orderBy: { winDate: "desc" },
  });

  return coupons.map(c => {
    const couponQrPayload = JSON.stringify({
      code: c.code,
      tenantId: c.tenantId,
      customerId: c.appUserId,
      menuItemId: c.menuItemId || null,
      type: "COUPON",
    });

    const isExpired = c.expiresAt ? new Date(c.expiresAt) < new Date() : false;
    const isUsed = Boolean(c.isUsed);
    let resolvedStatus = c.status || (isUsed ? "USED" : (isExpired ? "EXPIRED" : "ACTIVE"));
    if (isUsed) {
      resolvedStatus = "USED";
    } else if (isExpired && resolvedStatus !== "PROCESSING") {
      resolvedStatus = "EXPIRED";
    }

    return {
      id: c.id,
      code: c.code,
      couponCode: c.code,
      tenantId: c.tenantId || null,
      brandName: c.tenant?.name || null,
      brandLogo: c.tenant?.logoUrl || null,
      item: {
        id: c.menuItemId || null,
        label: c.prizeLabel,
        imageUrl: c.prizeImageUrl || c.tenant?.logoUrl || null,
      },
      prizeLabel: c.prizeLabel,
      prizeImageUrl: c.prizeImageUrl || null,
      menuItemId: c.menuItemId || null,
      winDate: c.winDate || c.createdAt,
      expiryDate: c.expiresAt,
      expiresAt: c.expiresAt,
      isUsed,
      status: resolvedStatus,
      orderId: c.orderId || null,
      orderNumber: c.orderNumber || null,
      type: "STAMP",
      isStampCoupon: true,
      qrPayload: couponQrPayload,
    };
  });
};

// ─── addCoupon ────────────────────────────────────────────────────────────────
const addCoupon = async (db, userId, { prizeLabel, prizeImageUrl, code, expiresAt, tenantId } = {}) => {
  const generatedCode = code || Array.from({ length: 8 }, () => Math.floor(Math.random() * 10)).join('');
  const expiry = expiresAt ? new Date(expiresAt) : new Date(Date.now() + 24 * 60 * 60 * 1000);

  const coupon = await mainPrisma.earnedCoupon.create({
    data: {
      code: generatedCode,
      prizeLabel,
      prizeImageUrl: prizeImageUrl || null,
      tenantId: tenantId || null,
      expiresAt: expiry,
      appUserId: userId,
    },
  });

  return coupon;
};

const lookupWalletByPhone = async (db, tenantId, phone) => {
  if (!phone) throw new ApiError(400, "Phone number is required");
  const cleanedPhone = normalisePhone(phone);

  const tenant = tenantId ? await resolveTenant(tenantId) : null;
  const targetTenantId = tenant?.id || tenantId;
  const redeemRate = Number(tenant?.loyaltyRedeemRate || 100.0);
  const loyaltyEnabled = tenant ? (Boolean(tenant.subLoyalty) && tenant.loyaltyEnabled !== false) : true;

  const appUser = await mainPrisma.appUser.findUnique({ where: { phone: cleanedPhone } });
  if (!appUser) {
    return {
      exists: false,
      points: 0,
      redeemRate,
      equivalentSar: 0,
      loyaltyEnabled,
      tier: {
        name: "Starter",
        level: 1,
        icon: "⭐",
        dailyCap: 0,
        dailyCapType: "blocked",
        redeemedToday: 0,
        remainingDailyCap: 0,
      },
    };
  }

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: appUser.id, tenantId: targetTenantId || null },
  });

  if (!wallet) {
    wallet = { points: 0, lifetimeEarn: 0 };
  }

  const configuredTiers = tenant?.loyaltyTiers || [];
  const customerTier = getCustomerTierDetails(appUser, wallet, configuredTiers);

  // Keep wallet.tier in DB synchronized with evaluated tier
  if (wallet.id && customerTier.name && wallet.tier !== customerTier.name.toLowerCase()) {
    mainPrisma.wallet.update({
      where: { id: wallet.id },
      data: { tier: customerTier.name.toLowerCase() }
    }).catch(e => console.error("Auto-sync wallet tier failed:", e.message));
  }

  const redeemedToday = wallet.id ? await getRedeemedToday(wallet.id) : 0;

  const dailyCap = Number(customerTier.dailyCap || 0);
  const remainingDailyCap = customerTier.dailyCapType === "unlimited"
    ? 999999
    : customerTier.dailyCapType === "blocked"
    ? 0
    : Math.max(0, dailyCap - redeemedToday);

  return {
    exists: true,
    appUserId: appUser.id,
    customerName: appUser.name,
    phone: appUser.phone,
    cars: Array.isArray(appUser.cars) ? appUser.cars : [],
    addresses: Array.isArray(appUser.addresses)
      ? appUser.addresses.map((addr) => ({
          ...addr,
          doorstepImages: addr.doorstepImages && Array.isArray(addr.doorstepImages)
            ? addr.doorstepImages.map((img) => getAppImageURL(img))
            : [],
        }))
      : [],
    points: wallet.points || 0,
    redeemRate,
    equivalentSar: Number(((wallet.points || 0) / redeemRate).toFixed(2)),
    loyaltyEnabled,
    tier: {
      name: customerTier.name,
      level: customerTier.level,
      icon: customerTier.icon,
      dailyCap: customerTier.dailyCap,
      dailyCapType: customerTier.dailyCapType,
      redeemedToday,
      remainingDailyCap,
    },
  };
};

/**
 * Fetch configured loyalty tiers dynamically for a tenant or globally.
 */
const getLoyaltyTiers = async (tenantId) => {
  let tiers = DEFAULT_LOYALTY_TIERS;

  if (tenantId && tenantId !== "default" && tenantId !== "all") {
    const tenant = await resolveTenant(tenantId);
    if (tenant && Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
      tiers = tenant.loyaltyTiers;
    }
  } else {
    const sampleTenant = await mainPrisma.tenant.findFirst({
      where: { NOT: { loyaltyTiers: { equals: [] } } },
      select: { loyaltyTiers: true },
    });
    if (sampleTenant && Array.isArray(sampleTenant.loyaltyTiers) && sampleTenant.loyaltyTiers.length > 0) {
      tiers = sampleTenant.loyaltyTiers;
    }
  }

  return tiers
    .filter((t) => t.status === "active" || t.status === undefined)
    .sort((a, b) => Number(a.level || 0) - Number(b.level || 0));
};

module.exports = {
  DEFAULT_LOYALTY_TIERS,
  getCustomerTierDetails,
  getLoyaltyTiers,
  getWallet,
  getAllWallets,
  getTransactions,
  transferPoints,
  sendGiftCard,
  verifyUser,
  getLeaderboard,
  getGifts,
  claimGift,
  claimAllGifts,
  getCoupons,
  addCoupon,
  lookupWalletByPhone,
  earnPoints,
  redeemPoints,
  reverseOrderPoints,
};
