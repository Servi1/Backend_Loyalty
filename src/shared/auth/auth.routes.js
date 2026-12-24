const { Router } = require("express");
const rateLimit = require("express-rate-limit");
const authController = require("./auth.controller");
const { authenticate } = require("../../middlewares/authMiddleware");
const { extractTenant } = require("../../middlewares/tenantMiddleware");

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many authentication attempts. Please try again later." },
});

// ─── Super Admin Portal ──────────────────────────────
router.post("/super-admin/login", authLimiter, authController.superAdminLogin);

// ─── Consumer App (OTP) ──────────────────────────────
router.post("/otp/send", authLimiter, extractTenant, authController.sendOtp);
router.post("/otp/verify", authLimiter, extractTenant, authController.verifyOtp);

// ─── B2B Portal (Email / Password) ───────────────────
router.post("/login", authLimiter, extractTenant, authController.login);
router.post("/logout", extractTenant, authController.logout);
router.post("/pos/logout", extractTenant, authController.posLogout);
router.post("/kds/login", authLimiter, extractTenant, authController.kdsLogin);
router.post("/kds/logout", extractTenant, authController.kdsLogout);

// ─── Current User ────────────────────────────────────
router.get("/me", extractTenant, authenticate, authController.getMe);


// ─── Dashboard Email Login OTP ───────────────────────
router.post("/verify-login-otp", authLimiter, authController.verifyLoginOtp);
router.post("/resend-login-otp", authLimiter, authController.resendLoginOtp);

// ─── Password Reset ──────────────────────────────────
router.post("/forgot-password", authLimiter, authController.forgotPassword);
router.post("/verify-reset-token", authController.verifyResetToken);
router.post("/reset-password", authController.resetPassword);

module.exports = router;
