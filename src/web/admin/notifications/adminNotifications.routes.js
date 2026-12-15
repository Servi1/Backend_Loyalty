const { Router } = require("express");
const ctrl = require("./adminNotifications.controller");
const { authenticate, authorize } = require("../../../middlewares/authMiddleware");

const router = Router();

// Protect all admin notification routes with super admin auth
router.use(authenticate, authorize("SUPER_ADMIN"));

router.get("/status", ctrl.getStatus);
router.get("/history", ctrl.getHistory);
router.post("/broadcast", ctrl.sendBroadcast);
router.put("/schedule/:id/cancel", ctrl.cancelScheduled);
router.post("/schedule/:id/cancel", ctrl.cancelScheduled);
router.post("/test-send", ctrl.sendTest);
router.delete("/history/:id", ctrl.deleteHistory);

// Control Center (Automated Rules, Settings, Logs)
router.get("/types", ctrl.listTypes);
router.patch("/types/:code/toggle", ctrl.toggleType);
router.put("/types/:code", ctrl.updateTypeConfig);
router.get("/settings", ctrl.getControlSettings);
router.put("/settings", ctrl.updateControlSettings);
router.get("/logs", ctrl.getControlLogs);
router.get("/tree", ctrl.getTreeData);
router.put("/overrides/brand", ctrl.upsertBrandOverride);
router.delete("/overrides/brand", ctrl.deleteBrandOverride);
router.put("/overrides/branch", ctrl.upsertBranchOverride);
router.delete("/overrides/branch", ctrl.deleteBranchOverride);

module.exports = router;
