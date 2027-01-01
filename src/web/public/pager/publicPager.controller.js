const catchAsync = require("../../../utils/catchAsync");
const pagersService = require("../../tenant/pagers/pagers.service");
const mainPrisma = require("../../../config/prisma");

const getPagerInfo = catchAsync(async (req, res) => {
  const info = await pagersService.getPublicPagerInfo(req.params.pagerId);
  res.json({ success: true, data: info });
});

const joinQueue = catchAsync(async (req, res) => {
  const io = req.app.get("io");
  const result = await pagersService.submitCustomerTicket(
    req.params.pagerId,
    req.body,
    mainPrisma,
    io
  );
  res.status(201).json({
    success: true,
    data: result.ticket,
    isExisting: result.isExisting,
    brand: result.brand,
  });
});

const getTicketStatus = catchAsync(async (req, res) => {
  const result = await pagersService.getPublicTicketStatus(req.params.ticketId, mainPrisma);
  res.json({ success: true, data: result.ticket, brand: result.brand });
});

const registerPushToken = catchAsync(async (req, res) => {
  const data = await pagersService.registerTicketPushToken(
    req.params.ticketId,
    req.body,
    mainPrisma
  );
  res.json({ success: true, data });
});

const registerLiveActivityToken = catchAsync(async (req, res) => {
  const { pushToken } = req.body || {};
  if (!pushToken || typeof pushToken !== "string" || !pushToken.trim()) {
    return res.status(400).json({ success: false, message: "Valid pushToken is required" });
  }
  const apnsLiveActivity = require("../../../services/apnsLiveActivity.service");
  apnsLiveActivity.registerPagerToken(req.params.ticketId, pushToken.trim());
  res.json({ success: true, message: "Pager Live Activity token registered" });
});

module.exports = {
  getPagerInfo,
  joinQueue,
  getTicketStatus,
  registerPushToken,
  registerLiveActivityToken,
};

