/**
 * Apple Wallet (.pkpass) Pass Generator Service
 * Generates cryptographically signed Apple Wallet passes for earned stamp reward coupons.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http2 = require("http2");
const { PKPass } = require("passkit-generator");
const mainPrisma = require("../config/prisma");
const ApiError = require("../utils/ApiError");
const { decodeQrToken } = require("../utils/qrToken.utils");

let sharp = null;
try {
  sharp = require("sharp");
} catch (e) {
  // sharp may not be available in local environment
}

let cachedCerts = null;
let cachedAssets = null;

const loadCertificates = () => {
  if (cachedCerts) return cachedCerts;

  const certsDir = path.resolve(__dirname, "../../certs");
  const signerCertPath = path.join(certsDir, "signerCert.pem");
  const signerKeyPath = path.join(certsDir, "signerKey.pem");
  const wwdrPath = path.join(certsDir, "wwdr.pem");

  if (!fs.existsSync(signerCertPath) || !fs.existsSync(signerKeyPath) || !fs.existsSync(wwdrPath)) {
    throw new ApiError(500, "Apple Wallet certificates are not properly configured on the server.");
  }

  cachedCerts = {
    signerCert: fs.readFileSync(signerCertPath, "utf8"),
    signerKey: fs.readFileSync(signerKeyPath, "utf8"),
    wwdr: fs.readFileSync(wwdrPath, "utf8"),
  };

  return cachedCerts;
};

const loadDefaultAssets = async () => {
  if (cachedAssets) return cachedAssets;

  const localIcon = path.resolve(__dirname, "../assets/icon.png");
  const fallbackIcon = path.resolve(__dirname, "../../../servi_management/assets/icon.png");
  const iconPath = fs.existsSync(localIcon) ? localIcon : fallbackIcon;

  const localLogo = path.resolve(__dirname, "../assets/SERVI-LOGO-TRANSPARENT-WHITE.png");
  const fallbackLogo = path.resolve(__dirname, "../../../servi_website/public/SERVI-LOGO-TRANSPARENT-WHITE.png");
  const logoPath = fs.existsSync(localLogo) ? localLogo : fallbackLogo;

  let iconBuffer = Buffer.alloc(0);
  let logoBuffer = Buffer.alloc(0);

  if (fs.existsSync(iconPath)) {
    iconBuffer = fs.readFileSync(iconPath);
  }
  if (fs.existsSync(logoPath)) {
    logoBuffer = fs.readFileSync(logoPath);
  }

  let icon1x = iconBuffer;
  let icon2x = iconBuffer;
  let icon3x = iconBuffer;
  let logo1x = logoBuffer;
  let logo2x = logoBuffer;
  let logo3x = logoBuffer;

  if (sharp) {
    try {
      if (iconBuffer.length > 0) {
        icon1x = await sharp(iconBuffer).resize(29, 29).png().toBuffer();
        icon2x = await sharp(iconBuffer).resize(58, 58).png().toBuffer();
        icon3x = await sharp(iconBuffer).resize(87, 87).png().toBuffer();
      }
      if (logoBuffer.length > 0) {
        logo1x = await sharp(logoBuffer).resize({ width: 160, height: 50, fit: "inside" }).png().toBuffer();
        logo2x = await sharp(logoBuffer).resize({ width: 320, height: 100, fit: "inside" }).png().toBuffer();
        logo3x = await sharp(logoBuffer).resize({ width: 480, height: 150, fit: "inside" }).png().toBuffer();
      }
    } catch (e) {
      console.warn("[APPLE WALLET] Error resizing assets with sharp, using raw buffers:", e.message);
    }
  }

  cachedAssets = {
    icon: icon1x,
    icon2x: icon2x,
    icon3x: icon3x,
    logo: logo1x,
    logo2x: logo2x,
    logo3x: logo3x,
  };

  return cachedAssets;
};

/**
 * Generates an Apple Wallet .pkpass buffer for a specific EarnedCoupon
 * @param {string} couponIdOrCode - ID or code of the EarnedCoupon
 * @returns {Promise<{ buffer: Buffer, filename: string }>}
 */
const generateCouponPass = async (couponIdOrCode) => {
  if (!couponIdOrCode) {
    throw new ApiError(400, "Coupon identifier is required");
  }

  const coupon = await mainPrisma.earnedCoupon.findFirst({
    where: {
      OR: [{ id: couponIdOrCode }, { code: couponIdOrCode }],
    },
    include: {
      tenant: true,
      appUser: true,
    },
  });

  if (!coupon) {
    throw new ApiError(404, "Coupon not found");
  }

  const certs = loadCertificates();
  const assets = await loadDefaultAssets();

  const brandName = coupon.tenant?.name || "Servi Brand";
  const customerName = coupon.appUser?.name && coupon.appUser.name !== "Valued Customer"
    ? coupon.appUser.name
    : "Valued Customer";
  const prizeLabel = coupon.prizeLabel?.replace(" (Stamp Reward)", "") || "Free Reward Item";

  const expiryDate = new Date(coupon.expiresAt);
  const formattedExpiry = expiryDate.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const passJson = {
    passTypeIdentifier: process.env.APPLE_PASS_TYPE_ID || "pass.servi.Pass.Type.ID.wallet",
    teamIdentifier: process.env.APPLE_TEAM_ID || "2CC693L34B",
    serialNumber: `coupon_${coupon.code}`,
    organizationName: brandName,
    description: `${brandName} Reward Coupon`,
    formatVersion: 1,
    foregroundColor: "rgb(255, 255, 255)",
    backgroundColor: "rgb(0, 0, 0)", // Sleek black theme
    labelColor: "rgb(203, 213, 225)",
    coupon: {
      headerFields: [
        {
          key: "expires",
          label: "EXPIRES",
          value: formattedExpiry,
        },
      ],
      primaryFields: [
        {
          key: "reward",
          label: "FREE REWARD",
          value: prizeLabel,
        },
      ],
      secondaryFields: [
        {
          key: "brand",
          label: "BRAND",
          value: brandName,
        },
        {
          key: "customer",
          label: "CUSTOMER",
          value: customerName,
        },
      ],
      auxiliaryFields: [
        {
          key: "code",
          label: "COUPON CODE",
          value: coupon.code,
        },
      ],
      backFields: [
        {
          key: "instructions",
          label: "How to Redeem",
          value: "Show this pass at checkout or to the cashier. The cashier will scan the QR code to redeem your free reward.",
        },
        {
          key: "terms",
          label: "Terms & Conditions",
          value: "Valid for one-time use only at participating branches. Cannot be exchanged for cash or combined with other offers.",
        },
        {
          key: "expiryFull",
          label: "Valid Until",
          value: expiryDate.toISOString(),
        },
        {
          key: "codeFull",
          label: "Coupon Code",
          value: coupon.code,
        },
      ],
    },
    barcode: {
      format: "PKBarcodeFormatQR",
      message: coupon.code,
      messageEncoding: "iso-8859-1",
      altText: coupon.code,
    },
    barcodes: [
      {
        format: "PKBarcodeFormatQR",
        message: coupon.code,
        messageEncoding: "iso-8859-1",
        altText: coupon.code,
      },
    ],
  };

  const buffers = {
    "pass.json": Buffer.from(JSON.stringify(passJson)),
    "icon.png": assets.icon,
    "icon@2x.png": assets.icon2x || assets.icon,
    "icon@3x.png": assets.icon3x || assets.icon2x || assets.icon,
    "logo.png": brandLogoAssets?.logo || assets.logo,
    "logo@2x.png": brandLogoAssets?.logo2x || assets.logo2x || assets.logo,
    "logo@3x.png": brandLogoAssets?.logo3x || assets.logo3x || assets.logo2x || assets.logo,
  };

  const pass = new PKPass(buffers, certs);
  const buffer = pass.getAsBuffer();

  return {
    buffer,
    filename: `${coupon.code}.pkpass`,
    coupon,
  };
};

const getPhoneCandidates = (raw) => {
  if (!raw) return [];
  const digits = raw.toString().trim().replace(/\D/g, "");
  let base = digits;
  if (base.startsWith("966")) base = base.substring(3);
  if (base.startsWith("0")) base = base.substring(1);
  const set = new Set();
  if (base) {
    set.add(`+966${base}`);
    set.add(`966${base}`);
    set.add(`0${base}`);
    set.add(base);
  }
  const str = raw.toString().trim();
  if (str) {
    set.add(str);
    if (!str.startsWith("+")) set.add(`+${str}`);
  }
  return Array.from(set);
};

const parseHexRgb = (hex, fallback = { r: 15, g: 23, b: 42 }) => {
  if (!hex || typeof hex !== "string") return fallback;
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return fallback;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
};

const toRgbStr = ({ r, g, b }) => `rgb(${r}, ${g}, ${b})`;

const mixRgb = (c1, c2, t) => ({
  r: Math.round(c1.r + (c2.r - c1.r) * t),
  g: Math.round(c1.g + (c2.g - c1.g) * t),
  b: Math.round(c1.b + (c2.b - c1.b) * t),
});

const config = require("../config");

const loadBrandLogoAssets = async (logoUrl, fallbackAssets) => {
  if (!logoUrl || !sharp) return null;
  try {
    const resolvedUrl = config.getAppImageURL(logoUrl);
    if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const resp = await fetch(resolvedUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;

    const rawBuf = Buffer.from(await resp.arrayBuffer());
    const makeCircularLogo = async (size) => {
      const circleMask = Buffer.from(
        `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">
          <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff"/>
        </svg>`
      );
      const borderOverlay = Buffer.from(
        `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">
          <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2 - 1}" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.5"/>
        </svg>`
      );
      const resized = await sharp(rawBuf)
        .resize(size, size, { fit: "cover" })
        .png()
        .toBuffer();
      return sharp(resized)
        .composite([
          { input: circleMask, blend: "dest-in" },
          { input: borderOverlay, blend: "over" },
        ])
        .png()
        .toBuffer();
    };

    const [logo, logo2x, logo3x] = await Promise.all([
      makeCircularLogo(50),
      makeCircularLogo(100),
      makeCircularLogo(150),
    ]);
    return { logo, logo2x, logo3x };
  } catch (err) {
    console.warn("[APPLE WALLET] Brand logo fetch failed, using default Servi logo:", err.message);
    return fallbackAssets ? null : null;
  }
};

/**
 * Creates dynamic SVG for Apple Wallet storeCard strip image (375x123pt aspect ratio).
 * Matches the dark sleek card + soft teal/cyan glow + cyan gift ring design.
 * @param {number} collected - Number of stamps collected so far
 * @param {number} required - Total required stamps (slots = required + 1, including reward slot)
 * @param {string} [bgHex="#111418"] - Card background color hex
 * @param {number} [svgScale=1] - Output pixel scale relative to 750x246 (e.g. 1.5 for 1125x369 @3x)
 * @returns {string} SVG string
 */
function createStampStripSvg(collected, required, bgHex = "#111418", svgScale = 1) {
  const width = 750;
  const height = 246;
  const outWidth = Math.round(width * svgScale);
  const outHeight = Math.round(height * svgScale);

  const baseRgb = parseHexRgb(bgHex, { r: 17, g: 20, b: 24 });
  const baseColor = toRgbStr(baseRgb);
  const glowColor = "#1B3F4D";

  const total = Math.max(1, (required || 6) + 1);
  const isTwoRows = total > 7;
  const row1Count = isTwoRows ? Math.min(7, Math.ceil(total * 0.7)) : total;
  const row2Count = isTwoRows ? total - row1Count : 0;

  let r = 33;
  let sidePad = 48;
  let maxSpacing = 110;
  if (!isTwoRows) {
    if (total <= 4) {
      r = 46;
      sidePad = 48;
      maxSpacing = 175;
    } else if (total === 5) {
      r = 44;
      sidePad = 48;
      maxSpacing = 140;
    } else if (total === 6) {
      r = 40;
      sidePad = 44;
      maxSpacing = 124;
    } else {
      r = 36;
      sidePad = 42;
      maxSpacing = 108;
    }
  } else {
    r = 31;
    sidePad = 44;
    maxSpacing = 98;
  }

  const row1Y = isTwoRows ? 76 : height / 2;
  const row2Y = isTwoRows ? 168 : 0;
  const iconScale = r / 26;

  function stampIcon(cx, cy, scale, color, groupOpacity = 1) {
    const tx = (cx - 15 * scale).toFixed(2);
    const ty = (cy - 16.5 * scale).toFixed(2);
    const opAttr = groupOpacity < 1 ? ` opacity="${groupOpacity}"` : "";
    return `
      <g transform="translate(${tx}, ${ty}) scale(${scale.toFixed(3)})"${opAttr}>
        <path d="M15 2 C11.7 2 9 3.8 9 6 C9 7.2 10 8.3 11.4 9 C11.8 12.6 11.4 16.2 9.5 19.5 L7 19.5 C5.9 19.5 5 20.4 5 21.5 L5 26.5 C5 27.3 5.7 28 6.5 28 L23.5 28 C24.3 28 25 27.3 25 26.5 L25 21.5 C25 20.4 24.1 19.5 23 19.5 L20.5 19.5 C18.6 16.2 18.2 12.6 18.6 9 C20 8.3 21 7.2 21 6 C21 3.8 18.3 2 15 2 Z" fill="${color}" />
        <rect x="3" y="29" width="24" height="3" rx="1.5" fill="${color}" />
      </g>
    `;
  }

  function giftOutlineIcon(cx, cy, scale, color) {
    const tx = (cx - 15 * scale).toFixed(2);
    const ty = (cy - 14.5 * scale).toFixed(2);
    return `
      <g transform="translate(${tx}, ${ty}) scale(${scale.toFixed(3)})" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
        <rect x="4" y="8" width="22" height="5" rx="1.2" />
        <path d="M6.5 13 L6.5 25 C6.5 26.1 7.4 27 8.5 27 L21.5 27 C22.6 27 23.5 26.1 23.5 25 L23.5 13" />
        <line x1="15" y1="8" x2="15" y2="27" />
        <path d="M15 8 C15 5 11.5 3.5 10 5.5 C8.8 7 11 8 15 8 Z" />
        <path d="M15 8 C15 5 18.5 3.5 20 5.5 C21.2 7 19 8 15 8 Z" />
      </g>
    `;
  }

  function renderSlot(slotIdx, cx, cy) {
    const isLast = slotIdx === total - 1;
    const isCollected = isLast ? collected >= required : slotIdx < collected;

    if (isLast) {
      const ringStroke = "#38BDF8";
      const bgFill = isCollected ? "rgba(56, 189, 248, 0.16)" : "rgba(56, 189, 248, 0.08)";
      const iconCol = "#38BDF8";
      return `
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="${bgFill}" stroke="${ringStroke}" stroke-width="2" />
        ${giftOutlineIcon(cx, cy, iconScale, iconCol)}
      `;
    }

    if (isCollected) {
      return `
        <circle cx="${cx}" cy="${cy + 2}" r="${r}" fill="rgba(0, 0, 0, 0.35)" />
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="#FFFFFF" />
        ${stampIcon(cx, cy, iconScale, "#18181B")}
      `;
    }

    return `
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="rgba(255, 255, 255, 0.08)" stroke="rgba(255, 255, 255, 0.24)" stroke-width="1.8" />
      ${stampIcon(cx, cy, iconScale, "#FFFFFF", 0.45)}
    `;
  }

  function renderRow(startSlotIdx, count, cy) {
    if (count <= 0) return "";
    const usableSpan = width - 2 * (sidePad + r);
    const spacing = count > 1 ? Math.min(maxSpacing, usableSpan / (count - 1)) : 0;
    const startX = (width - (count - 1) * spacing) / 2;
    let out = "";
    for (let i = 0; i < count; i++) {
      out += renderSlot(startSlotIdx + i, startX + i * spacing, cy);
    }
    return out;
  }

  const circlesSvg = renderRow(0, row1Count, row1Y) + renderRow(row1Count, row2Count, row2Y);

  return `
    <svg width="${outWidth}" height="${outHeight}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="centerGlow" cx="38%" cy="45%" r="52%">
          <stop offset="0%" stop-color="${glowColor}" stop-opacity="0.9" />
          <stop offset="100%" stop-color="${baseColor}" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="${baseColor}" />
      <rect width="${width}" height="${height}" fill="url(#centerGlow)" />
      ${circlesSvg}
    </svg>
  `;
}

/**
 * Generates an Apple Wallet .pkpass buffer for a Customer's Personal Stamp Card
 * Works even if the customer has 0 stamps!
 * @param {Object} params - { customerId, tenantId, phone, token }
 * @returns {Promise<{ buffer: Buffer, filename: string, customer: Object, tenant: Object, currentStamps: number, requiredStamps: number }>}
 */
const generateCustomerStampPass = async ({ customerId, tenantId, phone, token }) => {
  let resolvedTenantId = tenantId;
  let stampId = null;

  if (token) {
    try {
      const decoded = decodeQrToken(token);
      resolvedTenantId = decoded.tenantId || resolvedTenantId;
      stampId = decoded.stampId || null;
    } catch (e) {
      // Ignored
    }
  }

  if (!resolvedTenantId && !customerId && !phone) {
    throw new ApiError(400, "Customer or Brand identifier is required");
  }

  // Find AppUser
  let user = null;
  if (customerId) {
    user = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  }
  if (!user && phone) {
    const candidates = getPhoneCandidates(phone);
    user = await mainPrisma.appUser.findFirst({
      where: { phone: { in: candidates } },
    });
  }

  if (!user) {
    throw new ApiError(404, "Customer not found");
  }

  // Find Tenant
  const tenant = await mainPrisma.tenant.findFirst({
    where: {
      OR: [{ id: resolvedTenantId }, { slug: resolvedTenantId }],
    },
    select: {
      id: true,
      name: true,
      slug: true,
      logoUrl: true,
      stampPrograms: true,
      dbUrl: true,
    },
  });

  if (!tenant) {
    throw new ApiError(404, "Brand not found");
  }

  const stampList = Array.isArray(tenant.stampPrograms) ? tenant.stampPrograms : [];
  const stampProg = (stampId ? stampList.find((s) => s.id === stampId) : null) || stampList[0] || null;

  // Calculate live synced stamps
  const { syncCustomerStamps } = require("../app/stamp/stamp.service");
  const syncResult = await syncCustomerStamps(user, tenant, stampProg);
  const currentStamps = syncResult.stamps || 0;
  const requiredStamps = Number(stampProg?.requiredStamps || 6);

  const brandName = tenant.name || "Servi Brand";
  const programName = stampProg?.nameEn || stampProg?.nameAr || "Stamp Card";
  const customerName = user.name && user.name !== "Valued Customer" ? user.name : "Valued Customer";
  const rewardText = stampProg?.rewardTextEn || stampProg?.rewardTextAr || "Free Reward on completion";

  const bgHex = "#111418";
  const bgRgb = parseHexRgb(bgHex);
  const fgColor = "rgb(255, 255, 255)";
  const lblColor = "rgb(148, 163, 184)";

  const certs = loadCertificates();
  const assets = await loadDefaultAssets();
  const brandLogoAssets = await loadBrandLogoAssets(tenant.logoUrl, assets);

  // Generate dynamic strip image with sharp at exact Apple storeCard strip dimensions (375x123pt)
  let strip1x = null;
  let strip2x = null;
  let strip3x = null;
  if (sharp) {
    try {
      const svg3x = createStampStripSvg(currentStamps, requiredStamps, bgHex, 1.5);
      strip3x = await sharp(Buffer.from(svg3x)).png().toBuffer();
      strip2x = await sharp(strip3x).resize(750, 246).png().toBuffer();
      strip1x = await sharp(strip3x).resize(375, 123).png().toBuffer();
    } catch (stripErr) {
      console.error("[APPLE WALLET] Error generating stamp strip image:", stripErr.message);
    }
  }

  // Format scannable QR payload (matches POS scanner format)
  const qrPayload = JSON.stringify({
    customerId: user.id,
    phone: user.phone,
    tenantId: tenant.id,
    type: "STAMP",
  });

  // AltText below QR code (e.g. SRV · 5050 · 5994)
  const phoneDigits = (user.phone || "").replace(/\D/g, "");
  const pLast8 = phoneDigits.slice(-8);
  const altText = pLast8.length >= 8
    ? `SRV · ${pLast8.slice(0, 4)} · ${pLast8.slice(4)}`
    : `SRV · ${phoneDigits.slice(-4) || "LOYALTY"}`;

  const serialNumber = `stamp_${user.id}_${tenant.id}`;
  const passTypeIdentifier = process.env.APPLE_PASS_TYPE_ID || "pass.servi.Pass.Type.ID.wallet";
  const webServiceBaseUrl = (
    process.env.APPLE_WALLET_WEB_SERVICE_URL ||
    process.env.PUBLIC_API_URL ||
    "https://test-api.intgservi.com/api"
  ).replace(/\/+$/, "");

  const passJson = {
    passTypeIdentifier,
    teamIdentifier: process.env.APPLE_TEAM_ID || "2CC693L34B",
    serialNumber,
    webServiceURL: `${webServiceBaseUrl}/app/apple-wallet`,
    authenticationToken: computePassAuthToken(serialNumber),
    organizationName: brandName,
    description: `${brandName} Stamp Card`,
    formatVersion: 1,
    foregroundColor: fgColor,
    backgroundColor: toRgbStr(bgRgb),
    labelColor: lblColor,
    logoText: brandName,
    storeCard: {
      headerFields: [
        {
          key: "stamps",
          label: "STAMPS",
          value: `${currentStamps}/${requiredStamps}`,
          textAlignment: "PKTextAlignmentRight",
          changeMessage: "Stamps updated: %@",
        },
      ],
      secondaryFields: [
        {
          key: "nextReward",
          label: "NEXT REWARD",
          value: rewardText,
          textAlignment: "PKTextAlignmentLeft",
          changeMessage: "Next reward: %@",
        },
        {
          key: "member",
          label: "MEMBER",
          value: customerName,
          textAlignment: "PKTextAlignmentRight",
        },
      ],
      backFields: [
        {
          key: "instructions",
          label: "How to Collect Stamps",
          value: "Show this pass to the cashier at the counter on every visit. The cashier will scan your QR code to stamp your card.",
        },
        {
          key: "status",
          label: "Current Status",
          value: `${currentStamps} of ${requiredStamps} stamps collected.`,
        },
        {
          key: "nextRewardDetails",
          label: "Next Reward",
          value: rewardText,
        },
        {
          key: "memberDetails",
          label: "Customer Account",
          value: `${customerName} (${user.phone})`,
        },
        {
          key: "brandDetails",
          label: "Brand & Program",
          value: `${brandName} — ${programName}`,
        },
        {
          key: "terms",
          label: "Terms & Conditions",
          value: "Stamps are collected on eligible orders at participating branches. Cannot be exchanged for cash. Non-transferable. Powered by Servi Loyalty.",
        },
      ],
    },
    barcode: {
      format: "PKBarcodeFormatQR",
      message: qrPayload,
      messageEncoding: "iso-8859-1",
      altText,
    },
    barcodes: [
      {
        format: "PKBarcodeFormatQR",
        message: qrPayload,
        messageEncoding: "iso-8859-1",
        altText,
      },
    ],
  };

  const buffers = {
    "pass.json": Buffer.from(JSON.stringify(passJson)),
    "icon.png": assets.icon,
    "icon@2x.png": assets.icon2x || assets.icon,
    "icon@3x.png": assets.icon3x || assets.icon2x || assets.icon,
    "logo.png": brandLogoAssets?.logo || assets.logo,
    "logo@2x.png": brandLogoAssets?.logo2x || assets.logo2x || assets.logo,
    "logo@3x.png": brandLogoAssets?.logo3x || assets.logo3x || assets.logo2x || assets.logo,
  };

  if (strip1x && strip2x) {
    buffers["strip.png"] = strip1x;
    buffers["strip@2x.png"] = strip2x;
    if (strip3x) {
      buffers["strip@3x.png"] = strip3x;
    }
  }

  const pass = new PKPass(buffers, certs);
  const buffer = pass.getAsBuffer();

  const cleanBrand = brandName.replace(/[^a-zA-Z0-9]/g, "_");
  const filename = `${cleanBrand}_StampCard.pkpass`;

  return {
    buffer,
    filename,
    customer: user,
    tenant,
    currentStamps,
    requiredStamps,
  };
};

/**
 * Generates an Apple Wallet .pkpass buffer for a Customer's Points Loyalty Card.
 * Works even if the customer has 0 points!
 * @param {Object} params - { customerId, tenantId, phone, token }
 * @returns {Promise<{ buffer: Buffer, filename: string, customer: Object, tenant: Object, points: number, tier: string, lifetimeEarn: number }>}
 */
const generateCustomerPointsPass = async ({ customerId, tenantId, phone, token }) => {
  let resolvedTenantId = tenantId;

  if (token) {
    try {
      const decoded = decodeQrToken(token);
      resolvedTenantId = decoded.tenantId || resolvedTenantId;
    } catch (e) {
      // Ignored
    }
  }

  if (!resolvedTenantId) {
    throw new ApiError(400, "Brand identifier (tenantId) is required");
  }
  if (!customerId && !phone) {
    throw new ApiError(400, "Customer identifier (customerId or phone) is required");
  }

  let user = null;
  if (customerId) {
    user = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  }
  if (!user && phone) {
    const candidates = getPhoneCandidates(phone);
    user = await mainPrisma.appUser.findFirst({
      where: { phone: { in: candidates } },
    });
  }

  if (!user) {
    throw new ApiError(404, "Customer not found");
  }

  const tenant = await mainPrisma.tenant.findFirst({
    where: {
      OR: [{ id: resolvedTenantId }, { slug: resolvedTenantId }],
    },
    select: {
      id: true,
      name: true,
      slug: true,
      logoUrl: true,
      currency: true,
      primaryColor: true,
      loyaltyEnabled: true,
      loyaltyEarnRate: true,
      loyaltyRedeemRate: true,
      loyaltyTiers: true,
    },
  });

  if (!tenant) {
    throw new ApiError(404, "Brand not found");
  }

  const wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: user.id, tenantId: tenant.id },
  });

  const currentPoints = Number(wallet?.points || 0);
  const lifetimeEarn = Number(wallet?.lifetimeEarn || 0);
  const rawTier = (wallet?.tier || "bronze").toString();
  const tierDisplay = rawTier.charAt(0).toUpperCase() + rawTier.slice(1);
  const redeemRate = Number(tenant.loyaltyRedeemRate || 100);
  const currency = tenant.currency || "SAR";
  const approxValue = redeemRate > 0 ? (currentPoints / redeemRate).toFixed(2) : "0.00";

  const brandName = tenant.name || "Servi Brand";
  const customerName = user.name && user.name !== "Valued Customer" ? user.name : "Valued Customer";

  const bgHex = "#111418";
  const bgRgb = parseHexRgb(bgHex);
  const fgColor = "rgb(255, 255, 255)";
  const lblColor = "rgb(148, 163, 184)";

  const certs = loadCertificates();
  const assets = await loadDefaultAssets();
  const brandLogoAssets = await loadBrandLogoAssets(tenant.logoUrl, assets);

  const qrPayload = JSON.stringify({
    customerId: user.id,
    phone: user.phone,
    tenantId: tenant.id,
    type: "POINTS",
  });

  const phoneDigits = (user.phone || "").replace(/\D/g, "");
  const pLast8 = phoneDigits.slice(-8);
  const altText = pLast8.length >= 8
    ? `SRV · ${pLast8.slice(0, 4)} · ${pLast8.slice(4)}`
    : `SRV · ${phoneDigits.slice(-4) || "LOYALTY"}`;

  const serialNumber = `points_${user.id}_${tenant.id}`;
  const passTypeIdentifier = process.env.APPLE_PASS_TYPE_ID || "pass.servi.Pass.Type.ID.wallet";
  const webServiceBaseUrl = (
    process.env.APPLE_WALLET_WEB_SERVICE_URL ||
    process.env.PUBLIC_API_URL ||
    "https://test-api.intgservi.com/api"
  ).replace(/\/+$/, "");

  const passJson = {
    passTypeIdentifier,
    teamIdentifier: process.env.APPLE_TEAM_ID || "2CC693L34B",
    serialNumber,
    webServiceURL: `${webServiceBaseUrl}/app/apple-wallet`,
    authenticationToken: computePassAuthToken(serialNumber),
    organizationName: brandName,
    description: `${brandName} Points Card`,
    formatVersion: 1,
    foregroundColor: fgColor,
    backgroundColor: toRgbStr(bgRgb),
    labelColor: lblColor,
    logoText: brandName,
    storeCard: {
      headerFields: [
        {
          key: "tier",
          label: "TIER",
          value: tierDisplay.toUpperCase(),
          textAlignment: "PKTextAlignmentRight",
          changeMessage: "Tier updated: %@",
        },
      ],
      primaryFields: [
        {
          key: "points",
          label: "POINTS BALANCE",
          value: `${currentPoints.toLocaleString()} pts`,
          changeMessage: "Points balance updated: %@",
        },
      ],
      secondaryFields: [
        {
          key: "value",
          label: "EST. VALUE",
          value: `${approxValue} ${currency}`,
          textAlignment: "PKTextAlignmentLeft",
        },
        {
          key: "member",
          label: "MEMBER",
          value: customerName,
          textAlignment: "PKTextAlignmentRight",
        },
      ],
      backFields: [
        {
          key: "instructions",
          label: "How to Earn & Redeem Points",
          value: "Show this pass to the cashier at checkout or order via Servi to earn points. Redeem your points for eligible items and rewards.",
        },
        {
          key: "balanceDetails",
          label: "Points Balance",
          value: `${currentPoints.toLocaleString()} pts (Lifetime earned: ${lifetimeEarn.toLocaleString()} pts)`,
        },
        {
          key: "redeemRateDetails",
          label: "Redemption Rate",
          value: `${redeemRate} pts = 1 ${currency}`,
        },
        {
          key: "memberDetails",
          label: "Customer Account",
          value: `${customerName} (${user.phone})`,
        },
        {
          key: "brandDetails",
          label: "Brand",
          value: `${brandName} — ${tierDisplay} Tier`,
        },
        {
          key: "terms",
          label: "Terms & Conditions",
          value: "Points are earned and redeemed on eligible orders at participating branches. Cannot be exchanged for cash. Powered by Servi Loyalty.",
        },
      ],
    },
    barcode: {
      format: "PKBarcodeFormatQR",
      message: qrPayload,
      messageEncoding: "iso-8859-1",
      altText,
    },
    barcodes: [
      {
        format: "PKBarcodeFormatQR",
        message: qrPayload,
        messageEncoding: "iso-8859-1",
        altText,
      },
    ],
  };

  const buffers = {
    "pass.json": Buffer.from(JSON.stringify(passJson)),
    "icon.png": assets.icon,
    "icon@2x.png": assets.icon2x || assets.icon,
    "icon@3x.png": assets.icon3x || assets.icon2x || assets.icon,
    "logo.png": brandLogoAssets?.logo || assets.logo,
    "logo@2x.png": brandLogoAssets?.logo2x || assets.logo2x || assets.logo,
    "logo@3x.png": brandLogoAssets?.logo3x || assets.logo3x || assets.logo2x || assets.logo,
  };

  const pass = new PKPass(buffers, certs);
  const buffer = pass.getAsBuffer();

  const cleanBrand = brandName.replace(/[^a-zA-Z0-9]/g, "_");
  const filename = `${cleanBrand}_PointsCard.pkpass`;

  return {
    buffer,
    filename,
    customer: user,
    tenant,
    points: currentPoints,
    tier: tierDisplay,
    lifetimeEarn,
  };
};

const computePassAuthToken = (serialNumber) => {
  const secret =
    process.env.APPLE_PASS_AUTH_SECRET ||
    process.env.JWT_SECRET ||
    "servi-apple-wallet-secret";
  return crypto
    .createHmac("sha256", secret)
    .update(String(serialNumber))
    .digest("hex")
    .slice(0, 32);
};

const verifyPassAuthToken = (serialNumber, authorizationHeader) => {
  if (!authorizationHeader || !authorizationHeader.startsWith("ApplePass ")) {
    return false;
  }
  const provided = authorizationHeader.slice("ApplePass ".length).trim();
  const expected = computePassAuthToken(serialNumber);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
};

const sendApnsEmptyPush = (pushToken, passTypeIdentifier, certs) => {
  return new Promise((resolve) => {
    const apnsHost =
      process.env.APPLE_APNS_SANDBOX === "true"
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";

    let client;
    try {
      client = http2.connect(apnsHost, {
        cert: certs.signerCert,
        key: certs.signerKey,
      });
    } catch (err) {
      return resolve({ ok: false, status: 0, error: err.message });
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {}
      resolve(result);
    };

    client.on("error", (err) => {
      finish({ ok: false, status: 0, error: err.message });
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(pushToken)}`,
      "apns-topic": passTypeIdentifier,
      "apns-push-type": "background",
      "content-type": "application/json",
    });

    let status = 0;
    let body = "";
    req.on("response", (headers) => {
      status = Number(headers[":status"] || 0);
    });
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      finish({ ok: status >= 200 && status < 300, status, body });
    });
    req.on("error", (err) => {
      finish({ ok: false, status: 0, error: err.message });
    });

    req.setTimeout(5000, () => {
      try {
        req.close();
      } catch {}
      finish({ ok: false, status: 0, error: "APNs timeout" });
    });

    req.write("{}");
    req.end();
  });
};

/**
 * Notify all registered iOS devices that a customer's stamp card pass changed.
 * Safe to call fire-and-forget; never throws.
 */
const pushWalletPassUpdate = async (prefix, customerId, tenantId) => {
  try {
    if (!customerId || !tenantId || !mainPrisma.appleWalletRegistration) return;

    const serialNumber = `${prefix}_${customerId}_${tenantId}`;
    const passTypeIdentifier =
      process.env.APPLE_PASS_TYPE_ID || "pass.servi.Pass.Type.ID.wallet";

    const registrations = await mainPrisma.appleWalletRegistration.findMany({
      where: { passTypeIdentifier, serialNumber },
    });

    if (!registrations || registrations.length === 0) return;

    await mainPrisma.appleWalletRegistration.updateMany({
      where: { passTypeIdentifier, serialNumber },
      data: { updatedAt: new Date() },
    });

    const certs = loadCertificates();
    await Promise.all(
      registrations.map(async (reg) => {
        const res = await sendApnsEmptyPush(reg.pushToken, passTypeIdentifier, certs);
        if (!res.ok) {
          console.warn(
            `[APPLE WALLET APNs] Push failed for ${serialNumber} (status ${res.status}):`,
            res.body || res.error
          );
          if (res.status === 410 || (res.body && res.body.includes("BadDeviceToken"))) {
            await mainPrisma.appleWalletRegistration
              .delete({ where: { id: reg.id } })
              .catch(() => {});
          }
        }
      })
    );
  } catch (err) {
    console.warn(`[APPLE WALLET APNs] pushWalletPassUpdate(${prefix}) error:`, err.message);
  }
};

/**
 * Notify all registered iOS devices that a customer's stamp card pass changed.
 * Safe to call fire-and-forget; never throws.
 */
const pushStampPassUpdate = (customerId, tenantId) =>
  pushWalletPassUpdate("stamp", customerId, tenantId);

/**
 * Notify all registered iOS devices that a customer's points card pass changed.
 * Safe to call fire-and-forget; never throws.
 */
const pushPointsPassUpdate = (customerId, tenantId) =>
  pushWalletPassUpdate("points", customerId, tenantId);

module.exports = {
  generateCouponPass,
  generateCustomerStampPass,
  generateCustomerPointsPass,
  createStampStripSvg,
  computePassAuthToken,
  verifyPassAuthToken,
  pushStampPassUpdate,
  pushPointsPassUpdate,
};
