/**
 * Auto-enable matching CustomOrderType(s) (e.g., Dine In / Takeaway) across all
 * MenuItems when a QR Table or QR Cashier is added for a tenant.
 */
async function enableOrderTypeForAllMenuItems(db, namePattern, fallbackPattern = null) {
  try {
    const orderTypes = await db.customOrderType.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
    });
    let targets = orderTypes.filter((ot) => namePattern.test(String(ot.name || "")));
    if (targets.length === 0 && fallbackPattern) {
      targets = orderTypes.filter((ot) => fallbackPattern.test(String(ot.name || "")));
    }
    if (targets.length === 0) return;
    const targetIds = targets.map((t) => t.id);

    const items = await db.menuItem.findMany({
      select: { id: true, customOrderTypeIds: true },
    });

    for (const item of items) {
      let ids = [];
      if (Array.isArray(item.customOrderTypeIds)) {
        ids = item.customOrderTypeIds;
      } else if (typeof item.customOrderTypeIds === "string") {
        try {
          const parsed = JSON.parse(item.customOrderTypeIds);
          if (Array.isArray(parsed)) ids = parsed;
        } catch {}
      }
      const missingIds = targetIds.filter((tid) => !ids.includes(tid));
      if (missingIds.length > 0) {
        await db.menuItem.update({
          where: { id: item.id },
          data: { customOrderTypeIds: [...ids, ...missingIds] },
        });
      }
    }
  } catch (err) {
    console.error("[MenuOrderTypeHelper] Failed to auto-enable order type on menu items:", err.message);
  }
}

module.exports = { enableOrderTypeForAllMenuItems };
