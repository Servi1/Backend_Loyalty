/**
 * App Auth Service — Mobile OTP Authentication
 *
 * Handles:
 *  - sendOtp:   Creates/upserts an OTP record and sends SMS.
 *  - verifyOtp: Validates OTP, auto-creates user + wallet on first login.
 *  - getMe:     Returns the authenticated customer's full profile + wallet.
 */

const jwt = require("jsonwebtoken");
const config = require("../../config");
const ApiError = require("../../utils/ApiError");
const mainPrisma = require("../../config/prisma");
const { sendOtpSms } = require("../../services/oursms.service");
const { generateRandomOtp, isDevOtpBypass, isDevBypassEnabled, getDevOtpBypassCode } = require("../../utils/otp");

// ─── Helpers ─────────────────────────────────────────────────────────────────

const signToken = (userId) =>
  jwt.sign({ sub: userId, type: "customer" }, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn,
  });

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

// ─── sendOtp ─────────────────────────────────────────────────────────────────

const sendOtp = async (rawPhone) => {
  const phone = normalisePhone(rawPhone);

  // Invalidate any previous unused OTPs for this phone
  await mainPrisma.otp.updateMany({
    where: { phone, verified: false },
    data: { verified: true },
  });
  failedOtpAttempts.delete(phone);

  // Generate real numeric 4-digit code
  const code = generateRandomOtp(4);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  await mainPrisma.otp.create({ data: { phone, code, expiresAt } });

  // Dispatch real SMS via OurSMS gateway
  await sendOtpSms(rawPhone, code);

  const devBypassAllowed = isDevBypassEnabled();
  const bypassCode = devBypassAllowed ? getDevOtpBypassCode() : null;
  return {
    message: "OTP sent successfully",
    devBypass: devBypassAllowed,
    bypassCode,
  };
};

// Track failed OTP attempts per phone (10-min TTL, max 5 wrong tries)
const failedOtpAttempts = new Map();
const MAX_OTP_ATTEMPTS = 5;
const OTP_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

// ─── verifyOtp ───────────────────────────────────────────────────────────────

const verifyOtp = async (rawPhone, code, tenantId = null) => {
  const phone = normalisePhone(rawPhone);
  const inputCode = String(code).trim();
  const isBypass = isDevOtpBypass(inputCode);

  // Find the latest unverified, non-expired OTP
  const otp = await mainPrisma.otp.findFirst({
    where: {
      phone,
      code: inputCode,
      verified: false,
      expiresAt: { gte: new Date() },
    },
    orderBy: { createdAt: "desc" },
  });

  if (!otp && !isBypass) {
    const now = Date.now();
    const entry = failedOtpAttempts.get(phone);
    const nextCount = entry && entry.resetAt > now ? entry.count + 1 : 1;
    if (nextCount >= MAX_OTP_ATTEMPTS) {
      failedOtpAttempts.delete(phone);
      await mainPrisma.otp.updateMany({
        where: { phone, verified: false },
        data: { verified: true },
      }).catch(() => {});
      throw new ApiError(429, "Too many failed OTP attempts. Please request a new OTP.");
    }
    failedOtpAttempts.set(phone, { count: nextCount, resetAt: now + OTP_ATTEMPT_WINDOW_MS });
    throw new ApiError(400, "Invalid or expired OTP");
  }

  failedOtpAttempts.delete(phone);

  // Mark as consumed if found in DB
  if (otp) {
    await mainPrisma.otp.update({ where: { id: otp.id }, data: { verified: true } });
  }

  // ── Find or create user globally ──────────────────────────────────────────
  let user = await mainPrisma.appUser.findUnique({
    where: { phone },
    include: { wallets: { include: { transactions: { orderBy: { createdAt: "desc" }, take: 10 } } } },
  });
  if (user && user.isDelete) {
    throw new ApiError(400, "user already exists, please contact the admin.");
  }
  const isNewUser = !user || !user.name;

  if (!user) {
    user = await mainPrisma.appUser.create({
      data: {
        phone,
      },
    });

    // Create wallet globally
    const wallet = await mainPrisma.wallet.create({
      data: {
        appUserId: user.id,
        points: 0,
        lifetimeEarn: 0,
      },
      include: { transactions: true }
    });

    user = { ...user, wallets: [wallet] };
  }

  const token = signToken(user.id);
  
  // Optionally fetch brand-specific stats if tenantId is provided
  let stats = { ordersCount: 0, totalSpent: 0 };
  if (tenantId) {
    try {
      const tenant = await mainPrisma.tenant.findFirst({
        where: {
          OR: [
            { id: tenantId },
            { slug: tenantId }
          ]
        }
      });
      if (tenant) {
        const { getTenantClient } = require("../../config/tenantManager");
        const tenantDb = getTenantClient(tenant.dbUrl);
        stats = await _getUserStats(tenantDb, user.id);
      }
    } catch (err) {
      console.error("Failed to load tenant stats during verifyOtp:", err.message);
    }
  }

  const notificationHooks = require("../../services/notificationHooks.service");
  notificationHooks.onCustomerSignIn(user, { isNewUser }).catch(() => {});

  return {
    token,
    isNewUser,
    user: {
      ...(await _formatUser(user)),
      ...stats,
    },
  };
};

// ─── getMe ───────────────────────────────────────────────────────────────────

const getMe = async (db, userId) => {
  const user = await mainPrisma.appUser.findUnique({
    where: { id: userId },
    include: {
      wallets: {
        include: {
          transactions: {
            orderBy: { createdAt: "desc" },
            take: 10,
          },
        },
      },
    },
  });
  if (!user) throw new ApiError(404, "User not found");

  const stats = db ? await _getUserStats(db, userId) : { ordersCount: 0, totalSpent: 0 };

  return {
    ...(await _formatUser(user)),
    ...stats,
  };
};

// ─── Private helpers ─────────────────────────────────────────────────────────

const getFavoriteBrandsDetails = async (brandIds) => {
  if (!brandIds || !Array.isArray(brandIds) || brandIds.length === 0) {
    return [];
  }
  const tenants = await mainPrisma.tenant.findMany({
    where: {
      OR: [
        { id: { in: brandIds } },
        { slug: { in: brandIds } }
      ],
      isActive: true,
      ordersEnabled: true
    },
    select: {
      id: true,
      name: true,
      slug: true,
      logoUrl: true,
      bannerUrl: true,
      bannerUrl2: true,
      bannerUrl3: true,
      menuBannerUrl: true,
      primaryColor: true,
      accentColor: true,
    }
  });

  return tenants.map(t => ({
    id: t.id,
    name: t.name,
    logo: config.getAppImageURL(t.logoUrl) || 'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=100&h=100&fit=crop',
    hero: config.getAppImageURL(t.menuBannerUrl) || 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=400&h=400&fit=crop',
    bannerUrl: config.getAppImageURL(t.bannerUrl),
    bannerUrl2: config.getAppImageURL(t.bannerUrl2),
    bannerUrl3: config.getAppImageURL(t.bannerUrl3),
    slug: t.slug,
    isFavorite: true,
    cuisine: 'Restaurant',
  }));
};

const _getUserStats = async (db, userId) => {
  const ordersCount = await db.order.count({
    where: { customerId: userId },
  });

  const totalSpentResult = await db.order.aggregate({
    where: {
      customerId: userId,
      status: "COMPLETED",
    },
    _sum: {
      total: true,
    },
  });
  const totalSpent = totalSpentResult._sum.total || 0.0;

  return { ordersCount, totalSpent };
};

const _generateSecureOtp = (length = 6) => {
  let code = "";
  for (let i = 0; i < length; i++) {
    code += Math.floor(Math.random() * 10).toString();
  }
  return code;
};

const _formatUser = async (user) => {
  const favoriteBrandsDetails = await getFavoriteBrandsDetails(user.favoriteBrands || []);
  return {
    id: user.id,
    name: user.name,
    lastName: user.lastName,
    phone: user.phone,
    email: user.email,
    gender: user.gender,
    dob: user.dob,
    role: "CUSTOMER",
    avatarUrl: config.getAppImageURL(user.avatarUrl),
    cars: user.cars || [],
    addresses: (user.addresses || []).map((addr) => ({
      ...addr,
      doorstepImages: addr.doorstepImages && Array.isArray(addr.doorstepImages)
        ? addr.doorstepImages.map((img) => config.getAppImageURL(img))
        : [],
    })),
    paymentMethods: user.paymentMethods || [],
    favoriteBrands: user.favoriteBrands || [],
    favoriteBrandsDetails,
    wallet: (() => {
      const w = (user.wallets && user.wallets[0]) || user.wallet;
      return w
        ? {
            id: w.id,
            points: w.points,
            lifetimeEarn: w.lifetimeEarn,
            transactions: w.transactions ?? [],
          }
        : null;
    })(),
    createdAt: user.createdAt,
  };
};

module.exports = { sendOtp, verifyOtp, getMe, normalisePhone };
