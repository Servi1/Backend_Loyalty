/**
 * App Orders Routes
 *
 *   POST /api/app/:tenantId/orders            → place order
 *   GET  /api/app/:tenantId/orders            → my orders (paginated)
 *   GET  /api/app/:tenantId/orders/:orderId   → order detail
 *
 * All routes require authentication + CUSTOMER role.
 */

const { Router } = require("express");
const rateLimit = require("express-rate-limit");
const ctrl = require("./orders.controller");
const { authenticateAppUser } = require("../middlewares/appAuth.middleware");
const { requireAppTenant } = require("../middlewares/appTenant.middleware");
const upload = require("../../middlewares/uploadMiddleware");

const setReviewUploadDir = (req, _res, next) => {
  req.uploadDir = "reviews";
  next();
};

const router = Router();

const publicOrderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many orders submitted. Please wait a minute before trying again.",
  },
});

// Public checkout & tracking for guest ordering via QR code
router.post("/public", publicOrderLimiter, requireAppTenant, ctrl.placePublic);
router.get("/public/:orderId", requireAppTenant, ctrl.getPublicOne);

router.use(authenticateAppUser);

router.post("/", requireAppTenant, ctrl.place);
router.post("/validate-coupon", requireAppTenant, ctrl.validateCoupon);
router.post("/review-photos", setReviewUploadDir, upload.array("photos", 4), ctrl.uploadReviewPhotos);
router.get("/", ctrl.myOrders);
router.get("/:orderId", ctrl.getOne);
router.post("/:orderId/pay", ctrl.payOrder);
router.post("/:orderId/notify-arrived", ctrl.notifyArrived);
router.post("/:orderId/reschedule", ctrl.rescheduleBooking);
router.post("/:orderId/cancel", ctrl.cancelBooking);
router.post("/:orderId/review", setReviewUploadDir, upload.array("photos", 4), ctrl.submitReview);

module.exports = router;
