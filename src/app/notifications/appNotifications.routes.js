const { Router } = require("express");
const catchAsync = require("../../utils/catchAsync");
const mainPrisma = require("../../config/prisma");
const apnsLiveActivity = require("../../services/apnsLiveActivity.service");
const { authenticateAppUser } = require("../middlewares/appAuth.middleware");
const notificationEngine = require("../../services/notificationEngine.service");

const router = Router();

/**
 * Register or update mobile app FCM device token (and optional language)
 * POST /api/app/notifications/register-token
 */
router.post(
  "/register-token",
  catchAsync(async (req, res) => {
    const { fcmToken, phone, language } = req.body;

    if (!fcmToken || typeof fcmToken !== "string" || !fcmToken.trim()) {
      return res.status(400).json({ success: false, message: "Valid fcmToken is required" });
    }

    const tokenToSave = fcmToken.trim();
    const updateData = { fcmToken: tokenToSave };
    if (language === "en" || language === "ar") {
      updateData.language = language;
    }

    let updatedUser = null;

    if (req.user && req.user.id) {
      updatedUser = await mainPrisma.appUser.update({
        where: { id: req.user.id },
        data: updateData
      }).catch(() => null);
    }

    if (!updatedUser && phone && typeof phone === "string") {
      updatedUser = await mainPrisma.appUser.update({
        where: { phone: phone.trim() },
        data: updateData
      }).catch(() => null);
    }

    res.json({
      success: true,
      message: "Device notification token registered successfully",
      data: { registered: !!updatedUser, fcmToken: tokenToSave }
    });
  })
);

/**
 * Register iOS ActivityKit Live Activity push token for an order
 * POST /api/app/notifications/register-live-activity-token
 */
router.post(
  "/register-live-activity-token",
  catchAsync(async (req, res) => {
    const { orderId, pushToken } = req.body;

    if (!orderId || typeof orderId !== "string" || !pushToken || typeof pushToken !== "string") {
      return res.status(400).json({
        success: false,
        message: "Valid orderId and pushToken are required",
      });
    }

    apnsLiveActivity.registerToken(orderId, pushToken, req.user?.id || null);

    res.json({
      success: true,
      message: "Live Activity push token registered successfully",
    });
  })
);

/**
 * Get customer notification preference switches
 * GET /api/app/notifications/settings
 */
router.get(
  "/settings",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    const user = await mainPrisma.appUser.findUnique({
      where: { id: req.user.id },
      select: {
        language: true,
        notifOrders: true,
        notifRewards: true,
        notifOffers: true,
        notifNearby: true,
        notifAccount: true,
      },
    });
    res.json({ success: true, data: user });
  })
);

/**
 * Update customer notification preference switches
 * PATCH /api/app/notifications/settings
 */
router.patch(
  "/settings",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    const { language, notifRewards, notifOffers, notifNearby } = req.body;
    const data = {};
    if (language === "en" || language === "ar") data.language = language;
    if (typeof notifRewards === "boolean") data.notifRewards = notifRewards;
    if (typeof notifOffers === "boolean") data.notifOffers = notifOffers;
    if (typeof notifNearby === "boolean") data.notifNearby = notifNearby;

    const updated = await mainPrisma.appUser.update({
      where: { id: req.user.id },
      data,
      select: {
        language: true,
        notifOrders: true,
        notifRewards: true,
        notifOffers: true,
        notifNearby: true,
        notifAccount: true,
      },
    });
    res.json({ success: true, data: updated });
  })
);

/**
 * Get customer in-app notification inbox (non-expired)
 * GET /api/app/notifications/inbox
 */
router.get(
  "/inbox",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    const items = await mainPrisma.inAppInbox.findMany({
      where: {
        customerId: req.user.id,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json({ success: true, data: items });
  })
);

/**
 * Mark an inbox notification as read
 * PATCH /api/app/notifications/inbox/:id/read
 */
router.patch(
  "/inbox/:id/read",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    await mainPrisma.inAppInbox.updateMany({
      where: { id: req.params.id, customerId: req.user.id },
      data: { isRead: true },
    });
    res.json({ success: true });
  })
);

/**
 * Report a local Nearby geofence notification triggered on-device
 * POST /api/app/notifications/nearby-triggered
 */
router.post(
  "/nearby-triggered",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    const { typeCode = "7.1", branchId, brandId, titleEn, bodyEn, titleAr, bodyAr, platform, language } = req.body;
    const settings = await mainPrisma.notificationSettings.findUnique({ where: { id: "default" } });
    await notificationEngine.logAndSaveInbox({
      customerId: req.user.id,
      typeCode,
      platform: platform || null,
      language: language || "en",
      titleEn: titleEn || "",
      bodyEn: bodyEn || "",
      titleAr: titleAr || "",
      bodyAr: bodyAr || "",
      opensScreen: "Brand page",
      entityId: brandId || branchId || null,
      result: "sent",
      saveToInbox: true,
      inboxDays: settings?.inboxDays || 30,
    });
    res.json({ success: true });
  })
);

/**
 * Mark a push notification as opened
 * POST /api/app/notifications/opened
 */
router.post(
  "/opened",
  authenticateAppUser,
  catchAsync(async (req, res) => {
    const { typeCode } = req.body;
    const latest = await mainPrisma.notificationLog.findFirst({
      where: {
        customerId: req.user.id,
        ...(typeCode ? { typeCode } : {}),
        openedAt: null,
      },
      orderBy: { sentAt: "desc" },
    });
    if (latest) {
      await mainPrisma.notificationLog.update({
        where: { id: latest.id },
        data: { result: "opened", openedAt: new Date() },
      });
    }
    res.json({ success: true });
  })
);

module.exports = router;
