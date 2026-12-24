/**
 * App Branches Routes
 *
 *   GET /api/app/:tenantId/branches          → list open branches
 *   GET /api/app/:tenantId/branches/:id      → branch detail + tables
 *
 * Public — no auth required.
 */

const { Router } = require("express");
const rateLimit = require("express-rate-limit");
const ctrl = require("./branches.controller");

const tableRequestLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many table requests. Please wait a moment." },
});

const router = Router();

router.get("/qr/resolve", ctrl.resolveQrToken);
router.post("/qr/resolve", ctrl.resolveQrToken);
router.post("/qr/encode", ctrl.encodeQrTokenEndpoint);
router.get("/", ctrl.getAll);
router.get("/:branchId", ctrl.getOne);
router.get("/:branchId/pager", ctrl.getBranchPager);
router.get("/:branchId/staff", ctrl.getStaff);
router.get("/:branchId/schedule-slots", ctrl.getScheduleSlots);
router.get("/:branchId/discounts", ctrl.getBranchDiscounts);
router.get("/:branchId/staff/:staffId/slots", ctrl.getStaffSlots);
router.get("/staff/:staffId/slots", ctrl.getStaffSlots);
router.post("/tables/:tableId/requests", tableRequestLimiter, ctrl.requestTableService);

module.exports = router;
