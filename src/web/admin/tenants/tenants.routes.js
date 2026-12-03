const { Router } = require("express");
const ctrl = require("./tenants.controller");
const { authenticate, authorize } = require("../../../middlewares/authMiddleware");
const { extractTenant } = require("../../../middlewares/tenantMiddleware");

const router = Router();

// Profile endpoints for active tenant owner/staff
router.get("/profile/me", authenticate, extractTenant, ctrl.getProfile);
router.put("/profile/me", authenticate, extractTenant, ctrl.updateProfile);

// Admin-only endpoints
router.use(authenticate);
router.get("/sync-status", authorize("SUPER_ADMIN"), ctrl.getSyncStatus);
router.post("/:id/sync-orders", authorize("SUPER_ADMIN"), ctrl.syncTenantOrders);
router.get("/overview", authorize("SUPER_ADMIN"), ctrl.getOverview);
router.get("/orders", authorize("SUPER_ADMIN"), ctrl.getSuperAdminOrders);
router.get("/orders/:tenantId/:orderId", authorize("SUPER_ADMIN"), ctrl.getSuperAdminOrderDetail);
router.get("/subscriptions", authorize("SUPER_ADMIN"), ctrl.getSubscriptions);
router.get("/loyalty", extractTenant, authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getLoyaltyOverview);
router.get("/loyalty/tiers", authorize("SUPER_ADMIN"), ctrl.getSuperAdminTiers);
router.put("/loyalty/tiers", authorize("SUPER_ADMIN"), ctrl.updateSuperAdminTiers);
router.get("/loyalty/stamps/activity", authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getSuperAdminStampActivity);
router.get("/loyalty/stamps/overview", authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getSuperAdminStampsOverview);
router.get("/loyalty/stamps", authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getSuperAdminStampsOverview);
router.get("/loyalty/audit-logs", authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getLoyaltyAuditLogs);
router.get("/loyalty/customers", authorize("SUPER_ADMIN"), ctrl.getSuperAdminCustomers);
router.post("/loyalty/customers", authorize("SUPER_ADMIN"), ctrl.addSuperAdminCustomer);
router.post("/loyalty/customers/bulk-upload", authorize("SUPER_ADMIN"), ctrl.bulkUploadSuperAdminCustomers);
router.post("/loyalty/customers/:tenantId/:customerId/adjust-points", authorize("SUPER_ADMIN"), ctrl.adjustSuperAdminCustomerPoints);
router.post("/loyalty/customers/:customerId/adjust-points", authorize("SUPER_ADMIN"), ctrl.adjustSuperAdminCustomerPoints);
router.get("/loyalty/customers/:tenantId/:customerId", authorize("SUPER_ADMIN"), ctrl.getSuperAdminCustomerDetails);
router.delete("/loyalty/customers/:tenantId/:customerId", authorize("SUPER_ADMIN"), ctrl.deleteSuperAdminCustomer);
router.get("/invoices", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.getInvoices);
router.post("/invoices/:id/manual-pay", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.manualPayInvoice);
router.post("/invoices/:id/reset", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.resetInvoicePayment);
router.post("/invoices/:id/fast-forward-retry", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.fastForwardRetry);
router.post("/invoices/generate-recurring", authorize("SUPER_ADMIN"), ctrl.generateRecurringInvoices);
router.post("/invoices/generate-month-end", authorize("SUPER_ADMIN"), ctrl.generateMonthEndInvoices);
router.get("/:id/payment-methods", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.getPaymentMethods);
router.post("/:id/payment-methods", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.savePaymentMethod);
router.post("/:id/payment-methods/demo-outcome", authorize("SUPER_ADMIN", "BRAND_MANAGER"), ctrl.setDemoOutcome);
router.get("/users/all", authorize("SUPER_ADMIN"), ctrl.getAllSystemUsers);
router.get("/:id/users", authorize("SUPER_ADMIN"), ctrl.getTenantUsers);
router.get("/", authorize("SUPER_ADMIN"), ctrl.getAll);
router.get("/:id/products", authorize("SUPER_ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.getTenantProducts);
router.get("/:id", authorize("SUPER_ADMIN"), ctrl.getById);
router.post("/", authorize("SUPER_ADMIN"), ctrl.create);
router.put("/:id", authenticate, extractTenant, authorize("SUPER_ADMIN", "ADMIN", "BRAND_MANAGER", "CUSTOM", "WAREHOUSE_MANAGER"), ctrl.update);
router.patch("/:id/slots/toggle", authorize("SUPER_ADMIN"), ctrl.toggleSlot);
router.delete("/:id", authorize("SUPER_ADMIN"), ctrl.remove);

module.exports = router;
