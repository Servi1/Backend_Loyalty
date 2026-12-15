const catchAsync = require("../../../utils/catchAsync");
const service = require("./adminNotifications.service");
const controlCenter = require("./notificationControlCenter.service");

const sendBroadcast = catchAsync(async (req, res) => {
  const { title, titleEn, titleAr, body, bodyEn, bodyAr, imageUrl, targetAudience, action, scheduledFor, repeatWeekly, repeatDays, repeatTime } = req.body;
  const sentBy = req.user ? req.user.name || req.user.email : "Super Admin";

  const result = await service.sendBroadcastNotification({
    title: titleEn || title || titleAr,
    titleEn,
    titleAr,
    body: bodyEn || body || bodyAr,
    bodyEn,
    bodyAr,
    imageUrl,
    targetAudience,
    action,
    sentBy,
    scheduledFor: scheduledFor || null,
    repeatWeekly: Boolean(repeatWeekly),
    repeatDays: Array.isArray(repeatDays) ? repeatDays : [],
    repeatTime: repeatTime || null,
  });

  const isScheduled = result.status === "SCHEDULED";

  res.json({
    success: true,
    message: isScheduled
      ? `Notification successfully scheduled for ${new Date(result.scheduledFor).toLocaleString()}`
      : "Broadcast notification sent successfully",
    data: result,
  });
});

const cancelScheduled = catchAsync(async (req, res) => {
  const { id } = req.params;
  const result = await service.cancelScheduledNotification(id);
  res.json({
    success: true,
    message: "Scheduled notification cancelled successfully",
    data: result,
  });
});

const sendTest = catchAsync(async (req, res) => {
  const { titleEn, titleAr, bodyEn, bodyAr, phone } = req.body;
  const result = await service.sendTestNotification({
    titleEn,
    titleAr,
    bodyEn,
    bodyAr,
    phone,
    sentBy: req.user ? req.user.name || req.user.email : "Super Admin",
  });

  res.json({
    success: true,
    message: "Test notification sent successfully",
    data: result,
  });
});

const getHistory = catchAsync(async (req, res) => {
  const result = await service.getBroadcastHistory();
  res.json({ success: true, data: result });
});

const deleteHistory = catchAsync(async (req, res) => {
  const { id } = req.params;
  await service.deleteBroadcastHistory(id);
  res.json({ success: true, message: "Broadcast history item deleted successfully" });
});

const getStatus = catchAsync(async (req, res) => {
  const result = await service.getFirebaseStatus();
  res.json({ success: true, data: result });
});

const listTypes = catchAsync(async (_req, res) => {
  const data = await controlCenter.listTypes();
  res.json({ success: true, data });
});

const toggleType = catchAsync(async (req, res) => {
  const data = await controlCenter.toggleType(req.params.code, req.body.enabled);
  res.json({ success: true, data });
});

const updateTypeConfig = catchAsync(async (req, res) => {
  const data = await controlCenter.updateTypeConfig(req.params.code, req.body, req.user?.email || req.user?.name);
  res.json({ success: true, data });
});

const getControlSettings = catchAsync(async (_req, res) => {
  const data = await controlCenter.getSettings();
  res.json({ success: true, data });
});

const updateControlSettings = catchAsync(async (req, res) => {
  const data = await controlCenter.updateSettings(req.body);
  res.json({ success: true, data });
});

const getControlLogs = catchAsync(async (req, res) => {
  const data = await controlCenter.getLogs(req.query);
  res.json({ success: true, data });
});

const getTreeData = catchAsync(async (_req, res) => {
  const data = await controlCenter.getTreeData();
  res.json({ success: true, data });
});

const upsertBrandOverride = catchAsync(async (req, res) => {
  const data = await controlCenter.upsertBrandOverride(req.body, req.user?.email || req.user?.name);
  res.json({ success: true, data });
});

const deleteBrandOverride = catchAsync(async (req, res) => {
  const { tenantId, typeCode } = req.query;
  const data = await controlCenter.deleteBrandOverride(String(tenantId), String(typeCode));
  res.json({ success: true, data });
});

const upsertBranchOverride = catchAsync(async (req, res) => {
  const data = await controlCenter.upsertBranchOverride(req.body, req.user?.email || req.user?.name);
  res.json({ success: true, data });
});

const deleteBranchOverride = catchAsync(async (req, res) => {
  const { tenantId, branchId, typeCode } = req.query;
  const data = await controlCenter.deleteBranchOverride(String(tenantId), String(branchId), String(typeCode));
  res.json({ success: true, data });
});

module.exports = {
  sendBroadcast,
  cancelScheduled,
  sendTest,
  getHistory,
  deleteHistory,
  getStatus,
  listTypes,
  toggleType,
  updateTypeConfig,
  getControlSettings,
  updateControlSettings,
  getControlLogs,
  getTreeData,
  upsertBrandOverride,
  deleteBrandOverride,
  upsertBranchOverride,
  deleteBranchOverride,
};
