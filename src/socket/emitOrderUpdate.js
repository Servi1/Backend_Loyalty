/**
 * Emits real-time order status updates to branch, tenant, and customer user rooms,
 * and triggers APNs Live Activity updates when available.
 */
async function emitOrderUpdate(io, order, tenantId) {
  if (!io || !order) return;

  if (order.branchId) {
    io.to(`branch:${order.branchId}`).emit("order:updated", order);
  }
  if (tenantId) {
    io.to(`tenant:${tenantId}`).emit("order:updated", order);
  }

  const userTargets = new Set();
  if (order.customerId) userTargets.add(String(order.customerId));
  if (order.userId) userTargets.add(String(order.userId));

  // Also resolve appUserId from main DB so mobile app users always receive updates
  // even when tenant order.customerId is null or differs from AppUser.id.
  if (order.id) {
    try {
      const mainPrisma = require("../config/prisma");
      const mainOrder = await mainPrisma.order.findUnique({
        where: { id: order.id },
        select: { appUserId: true },
      });
      if (mainOrder?.appUserId) {
        userTargets.add(String(mainOrder.appUserId));
      }
    } catch {
      /* non-critical */
    }
  }

  for (const targetId of userTargets) {
    io.to(`user:${targetId}`).emit("order:updated", order);
    io.to(`user:${targetId}`).emit("order:status", order);
  }

  try {
    const apnsLiveActivity = require("../services/apnsLiveActivity.service");
    apnsLiveActivity.sendOrderUpdate(order).catch(() => {});
  } catch {
    /* non-critical */
  }
}

module.exports = { emitOrderUpdate };
