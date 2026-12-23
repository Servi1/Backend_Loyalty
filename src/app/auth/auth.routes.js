/**
 * App Auth Routes
 *
 * All routes are prefixed by the parent router:
 *   /api/app/:tenantId/auth/...
 *
 * Public:
 *   POST /otp/send    — request OTP
 *   POST /otp/verify  — verify OTP, receive JWT
 *
 * Authenticated:
 *   GET  /me          — get current customer profile
 */

const { Router } = require("express");
const rateLimit = require("express-rate-limit");
const ctrl = require("./auth.controller");
const { authenticateAppUser } = require("../middlewares/appAuth.middleware");

const router = Router();

const otpSendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many OTP requests. Please try again later." },
});

const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many verification attempts. Please try again later." },
});

// ── Public ────────────────────────────────────────────────────────────────────
router.post("/otp/send", otpSendLimiter, ctrl.sendOtp);
router.post("/otp/verify", otpVerifyLimiter, ctrl.verifyOtp);

// ── Authenticated ─────────────────────────────────────────────────────────────
router.get("/me", authenticateAppUser, ctrl.getMe);

module.exports = router;
