/**
 * Emits real-time order status updates to branch, tenant, and customer user rooms,
 * and triggers APNs Live Activity updates when available.
 */
function emitOrderUpdate(io, order, tenantId) {
  if (!io || !order) return;

  if (order.branchId) {
    io.to(`branch:${order.branchId}`).emit("order:updated", order);
  }
  if (tenantId) {
    io.to(`tenant:${tenantId}`).emit("order:updated", order);
  }
  const customerTargetId = order.customerId || order.userId;
  if (customerTargetId) {
    io.to(`user:${customerTargetId}`).emit("order:updated", order);
    io.to(`user:${customerTargetId}`).emit("order:status", order);
  }

  try {
    const apnsLiveActivity = require("../services/apnsLiveActivity.service");
    apnsLiveActivity.sendOrderUpdate(order).catch(() => {});
  } catch {
    /* non-critical */
  }
}

module.exports = { emitOrderUpdate };
