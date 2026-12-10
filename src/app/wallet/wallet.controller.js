const catchAsync = require("../../utils/catchAsync");
const walletService = require("./wallet.service");
const appleWalletService = require("../../services/appleWallet.service");

// ─── GET /wallet ──────────────────────────────────────────────────────────────
const getWallet = catchAsync(async (req, res) => {
  const tenantId = req.query.tenantId || req.tenantId || null;
  const wallet = await walletService.getWallet(req.tenantDb, req.user.id, tenantId);
  res.json({ success: true, data: wallet });
});

// ─── GET /wallet/all (or /customer/wallets) ──────────────────────────────────
const getAllWallets = catchAsync(async (req, res) => {
  const result = await walletService.getAllWallets(req.tenantDb, req.user.id);
  res.json({ success: true, ...result });
});

// ─── GET /wallet/transactions ─────────────────────────────────────────────────
const getTransactions = catchAsync(async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = Math.min(parseInt(req.query.limit) || 30, 100);
  const tenantId = req.query.tenantId || req.tenantId || null;
  const result = await walletService.getTransactions(req.tenantDb, req.user.id, { page, limit, tenantId });
  res.json({ success: true, ...result });
});

// ─── POST /wallet/transfer ───────────────────────────────────────────────────
const transferPoints = catchAsync(async (req, res) => {
  const { recipientPhone, points, message } = req.body;
  const result = await walletService.transferPoints(req.tenantDb, req.tenantId, req.user.id, {
    recipientPhone,
    points: parseInt(points),
    message
  });
  res.json({ success: true, message: "Points transferred successfully", data: result });
});

// ─── POST /wallet/gift-card ───────────────────────────────────────────────────
const sendGiftCard = catchAsync(async (req, res) => {
  const { recipientPhone, points, theme, senderName, recipientName, message } = req.body;
  const result = await walletService.sendGiftCard(req.tenantDb, req.tenantId, req.user.id, {
    recipientPhone,
    points: parseInt(points),
    theme,
    senderName,
    recipientName,
    message
  });
  res.json({ success: true, message: "Gift card sent successfully", data: result });
});

// ─── POST /wallet/verify-user ────────────────────────────────────────────────
const verifyUser = catchAsync(async (req, res) => {
  const { phone } = req.body;
  const result = await walletService.verifyUser(req.user.id, phone);
  res.json({ success: true, message: "User verified", data: result });
});

// ─── GET /wallet/gifts ────────────────────────────────────────────────────────
const getGifts = catchAsync(async (req, res) => {
  const gifts = await walletService.getGifts(req.tenantDb, req.user.id);
  res.json({ success: true, data: gifts });
});

// ─── POST /wallet/gifts/:giftId/claim ──────────────────────────────────────────
const claimGift = catchAsync(async (req, res) => {
  const result = await walletService.claimGift(req.tenantDb, req.tenantId, req.user.id, req.params.giftId);
  res.json({ success: true, message: "Gift claimed successfully", data: result });
});

// ─── POST /wallet/gifts/claim-all ──────────────────────────────────────────────
const claimAllGifts = catchAsync(async (req, res) => {
  const result = await walletService.claimAllGifts(req.tenantDb, req.tenantId, req.user.id);
  res.json({ success: true, message: "All gifts claimed successfully", data: result });
});

// ─── GET /wallet/leaderboard ──────────────────────────────────────────────────
const getLeaderboard = catchAsync(async (req, res) => {
  const { sortBy } = req.query;
  const result = await walletService.getLeaderboard(req.tenantDb, sortBy);
  res.json({ success: true, data: result });
});

// ─── GET /wallet/coupons ──────────────────────────────────────────────────────
const getCoupons = catchAsync(async (req, res) => {
  const coupons = await walletService.getCoupons(req.tenantDb, req.user.id);
  res.json({ success: true, data: coupons });
});

// ─── POST /wallet/coupons ─────────────────────────────────────────────────────
const addCoupon = catchAsync(async (req, res) => {
  const { prizeLabel, prizeImageUrl, code, expiresAt } = req.body;
  const coupon = await walletService.addCoupon(req.tenantDb, req.user.id, {
    prizeLabel,
    prizeImageUrl,
    code,
    expiresAt,
  });
  res.json({ success: true, message: "Coupon saved successfully", data: coupon });
});

// ─── GET /wallet/public-lookup ──────────────────────────────────────────────
const lookupPhone = catchAsync(async (req, res) => {
  const { tenantId } = req.params;
  const { phone } = req.query;
  const result = await walletService.lookupWalletByPhone(req.tenantDb, tenantId, phone);
  res.json({ success: true, data: result });
});

// ─── GET /wallet/apple-wallet & /wallet/public/apple-wallet ─────────────────
const downloadCustomerPointsPass = catchAsync(async (req, res) => {
  const customerId = req.user?.id || req.params.customerId || req.query.customerId;
  const tenantId = req.params.tenantId || req.query.tenantId || req.tenantId;
  const phone = req.query.phone;
  const token = req.query.token;

  const { buffer, filename } = await appleWalletService.generateCustomerPointsPass({
    customerId,
    tenantId,
    phone,
    token,
  });

  res.setHeader("Content-Type", "application/vnd.apple.pkpass");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", buffer.length);
  res.status(200).send(buffer);
});

// ─── GET /wallet/tiers ────────────────────────────────────────────────────────
const getLoyaltyTiers = catchAsync(async (req, res) => {
  const tenantId = req.query.tenantId || req.params.tenantId || req.tenantId || null;
  const tiers = await walletService.getLoyaltyTiers(tenantId);
  res.json({ success: true, data: tiers });
});

module.exports = {
  getWallet,
  getLoyaltyTiers,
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
  lookupPhone,
  downloadCustomerPointsPass,
};
