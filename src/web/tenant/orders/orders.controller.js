const catchAsync = require("../../../utils/catchAsync");
const ordersService = require("./orders.service");
const ApiError = require("../../../utils/ApiError");

const create = catchAsync(async (req, res) => {
  if (req.tenant.subPos === false && req.user && req.user.role === "CASHIER") {
    throw new ApiError(403, "POS terminal ordering features are currently deactivated for this brand. Transactions are disabled.");
  }

  if (req.user && req.user.role === "CASHIER" && req.user.branch && req.user.branch.posEnabled === false) {
    throw new ApiError(403, "POS terminal access is currently disabled for this branch.");
  }

  const isCustomer = req.user.role === "CUSTOMER";
  const userId = isCustomer ? null : req.user.id;
  const customerId = isCustomer ? req.user.id : req.body.customerId;

  // Destructure out userId/customerId from body so they can't override the above
  const { userId: _bodyUserId, customerId: _bodyCustomerId, ...restBody } = req.body;

  const order = await ordersService.create(
    req.tenantDb,
    { userId, customerId, ...restBody, callerRole: req.user?.role },
    req.tenantId
  );
  // Emit to Socket.io so cashier POS and Brand Admin receive instantly
  const io = req.app.get("io");
  if (io) {
    io.to(`branch:${order.branchId}`).emit("order:new", order);
    if (req.tenantId) {
      io.to(`tenant:${req.tenantId}`).emit("order:new", order);
    }
  }
  res.status(201).json({ success: true, data: order });
});

const getByBranch = catchAsync(async (req, res) => {
  const { status, startDate, endDate } = req.query;
  const orders = await ordersService.getByBranch(req.tenantDb, req.params.branchId, status, startDate, endDate);
  res.json({ success: true, data: orders });
});

const getMyOrders = catchAsync(async (req, res) => {
  const isCustomer = req.user.role === "CUSTOMER";
  const orders = isCustomer
    ? await ordersService.getByCustomer(req.tenantDb, req.user.id)
    : await ordersService.getByUser(req.tenantDb, req.user.id);
  res.json({ success: true, data: orders });
});

const updateStatus = catchAsync(async (req, res) => {
  if (req.tenant.subPos === false && req.user && req.user.role === "CASHIER") {
    throw new ApiError(403, "POS terminal ordering features are currently deactivated for this brand. Transactions are disabled.");
  }
  if (req.tenant.subKds === false && req.user && req.user.role === "KITCHEN") {
    throw new ApiError(403, "KDS (Kitchen Display System) features are currently deactivated for this brand. Order status updates are disabled.");
  }

  if (req.user && req.user.role === "CASHIER" && req.user.branch && req.user.branch.posEnabled === false) {
    throw new ApiError(403, "POS terminal access is currently disabled for this branch.");
  }

  const order = await ordersService.updateStatus(
    req.tenantDb,
    req.params.id,
    req.body.status,
    req.tenantId,
    req.body.notes
  );
  // Notify via socket
  const io = req.app.get("io");
  if (io) {
    io.to(`branch:${order.branchId}`).emit("order:updated", order);
    if (req.tenantId) {
      io.to(`tenant:${req.tenantId}`).emit("order:updated", order);
    }
    const customerTargetId = order.customerId || order.userId;
    if (customerTargetId) {
      io.to(`user:${customerTargetId}`).emit("order:updated", order);
      io.to(`user:${customerTargetId}`).emit("order:status", order);
    }
  }
  try {
    const apnsLiveActivity = require("../../../services/apnsLiveActivity.service");
    apnsLiveActivity.sendOrderUpdate(order).catch(() => {});
  } catch { /* non-critical */ }
  res.json({ success: true, data: order });
});

const updateOrder = catchAsync(async (req, res) => {
  const order = await ordersService.updateOrder(
    req.tenantDb,
    req.params.id,
    req.body,
    req.tenantId
  );
  // Notify via socket
  const io = req.app.get("io");
  if (io) {
    io.to(`branch:${order.branchId}`).emit("order:updated", order);
    if (req.tenantId) {
      io.to(`tenant:${req.tenantId}`).emit("order:updated", order);
    }
    const customerTargetId = order.customerId || order.userId;
    if (customerTargetId) {
      io.to(`user:${customerTargetId}`).emit("order:updated", order);
      io.to(`user:${customerTargetId}`).emit("order:status", order);
    }
  }
  try {
    const apnsLiveActivity = require("../../../services/apnsLiveActivity.service");
    apnsLiveActivity.sendOrderUpdate(order).catch(() => {});
  } catch { /* non-critical */ }
  res.json({ success: true, data: order });
});

const getAll = catchAsync(async (req, res) => {
  const { status, branchId, startDate, endDate, page, limit } = req.query;
  const orders = await ordersService.getAll(req.tenantDb, { status, branchId, startDate, endDate, page, limit });
  res.json({ success: true, data: orders });
});

module.exports = { create, getByBranch, getMyOrders, updateStatus, updateOrder, getAll };
