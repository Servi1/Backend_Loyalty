const paymentService = require("../../../services/payment.service");
const billingService = require("../../../services/billing.service");
const catchAsync = require("../../../utils/catchAsync");
const tenantsService = require("./tenants.service");

const getAll = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;
  const tenants = await tenantsService.getAll({ startDate, endDate });
  res.json({ success: true, data: tenants });
});

const getById = catchAsync(async (req, res) => {
  const tenant = await tenantsService.getById(req.params.id);
  res.json({ success: true, data: tenant });
});

const create = catchAsync(async (req, res) => {
  const tenant = await tenantsService.create(req.body);
  res.status(201).json({ success: true, data: tenant });
});

const update = catchAsync(async (req, res) => {
  const isSuperAdmin = Boolean(
    req.admin ||
    req.user?.role === "SUPER_ADMIN" ||
    req.user?.role === "super_admin" ||
    (typeof req.user?.role === "string" && req.user.role.startsWith("admin-role-"))
  );

  if (!isSuperAdmin) {
    const targetTenantId = req.params.id;
    const userTenantId = req.tenant?.id || req.tenantId || req.user?.tenantId || req.headers["x-tenant-id"];
    const matchesTenant = userTenantId === targetTenantId ||
      (req.tenant && (req.tenant.id === targetTenantId || req.tenant.slug === targetTenantId));

    if (!matchesTenant) {
      return res.status(403).json({ success: false, message: "Forbidden: Cannot edit another brand's settings" });
    }
  }
  const tenant = await tenantsService.update(req.params.id, req.body, req.user);
  res.json({ success: true, data: tenant });
});

const remove = catchAsync(async (req, res) => {
  await tenantsService.remove(req.params.id);
  res.status(204).send();
});

const getProfile = catchAsync(async (req, res) => {
  if (!req.tenant) {
    const fallbackTenantId = req.user?.tenantId;
    if (fallbackTenantId) {
      const tenant = await tenantsService.getById(fallbackTenantId);
      return res.json({ success: true, data: tenant });
    }
    return res.status(400).json({ success: false, message: "Tenant context is required" });
  }
  res.json({ success: true, data: req.tenant });
});

const getOverview = catchAsync(async (_req, res) => {
  const overview = await tenantsService.getOverview();
  res.json({ success: true, data: overview });
});

const getSubscriptions = catchAsync(async (_req, res) => {
  const subscriptions = await tenantsService.getSubscriptions();
  res.json({ success: true, data: subscriptions });
});

const getLoyaltyOverview = catchAsync(async (req, res) => {
  const { startDate, endDate, tenantId: queryTenantId } = req.query;
  const isSuperAdmin = Boolean(req.admin) || req.user?.role === 'SUPER_ADMIN' || req.user?.role === 'super_admin';
  let tenantId = null;
  if (isSuperAdmin) {
    tenantId = queryTenantId && queryTenantId !== 'all' ? queryTenantId : null;
  } else {
    tenantId = req.tenant ? req.tenant.id : (req.user ? req.user.tenantId : null);
  }
  const loyalty = await tenantsService.getLoyaltyOverview({ startDate, endDate, tenantId });
  res.json({ success: true, data: loyalty });
});

const getInvoices = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;
  const invoices = await tenantsService.getInvoices({ startDate, endDate });
  res.json({ success: true, data: invoices });
});

const updateProfile = catchAsync(async (req, res) => {
  const targetTenantId = req.tenant?.id || req.user?.tenantId;
  if (!targetTenantId) {
    return res.status(400).json({ success: false, message: "Tenant context is required" });
  }
  const payload = { ...req.body };
  if (String(req.user?.role || "").toUpperCase() !== "SUPER_ADMIN") {
    delete payload.bookingPolicy;
  }
  const updated = await tenantsService.update(targetTenantId, payload);
  res.json({ success: true, data: updated });
});

const getSuperAdminOrders = catchAsync(async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 20;
  const status = req.query.status;
  const tenantId = req.query.tenantId;
  const { startDate, endDate } = req.query;

  const result = await tenantsService.getSuperAdminOrders({
    tenantId,
    startDate,
    endDate,
    status,
    page,
    limit,
  });
  res.json({ success: true, data: result });
});

const getSuperAdminCustomers = catchAsync(async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const search = req.query.search || "";
  const { startDate, endDate } = req.query;

  const result = await tenantsService.getSuperAdminCustomers({ search, page, limit, startDate, endDate });
  res.json({ success: true, data: result });
});

const getSuperAdminCustomerDetails = catchAsync(async (req, res) => {
  const { tenantId, customerId } = req.params;
  const result = await tenantsService.getSuperAdminCustomerDetails(tenantId, customerId);
  res.json({ success: true, data: result });
});

const getSuperAdminStampActivity = catchAsync(async (req, res) => {
  const isSuperAdmin = Boolean(req.admin) || req.user?.role === "SUPER_ADMIN" || req.user?.role === "super_admin";
  let tenantId = req.query.tenantId;
  if (!tenantId || tenantId === "all") {
    if (!isSuperAdmin) {
      if (req.tenant && req.tenant.id) {
        tenantId = req.tenant.id;
      } else if (req.headers["x-tenant-id"]) {
        tenantId = req.headers["x-tenant-id"];
      } else if (req.user && req.user.tenantId) {
        tenantId = req.user.tenantId;
      }
    } else {
      tenantId = null;
    }
  }
  const { startDate, endDate } = req.query;
  const result = await tenantsService.getSuperAdminStampActivity(tenantId, { startDate, endDate });
  res.json({ success: true, data: result });
});

const addSuperAdminCustomer = catchAsync(async (req, res) => {
  const customer = await tenantsService.addSuperAdminCustomer(req.body);
  res.status(201).json({ success: true, data: customer });
});

const deleteSuperAdminCustomer = catchAsync(async (req, res) => {
  const { tenantId, customerId } = req.params;
  await tenantsService.deleteSuperAdminCustomer(tenantId, customerId);
  res.status(204).send();
});

const getTenantUsers = catchAsync(async (req, res) => {
  const users = await tenantsService.getTenantUsers(req.params.id);
  res.json({ success: true, data: users });
});

const getAllSystemUsers = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;
  const users = await tenantsService.getAllSystemUsers({ startDate, endDate });
  res.json({ success: true, data: users });
});

const getSuperAdminOrderDetail = catchAsync(async (req, res) => {
  const { tenantId, orderId } = req.params;
  const result = await tenantsService.getSuperAdminOrderDetail(tenantId, orderId);
  res.json({ success: true, data: result });
});

const getSyncStatus = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;
  const result = await tenantsService.getSyncStatus({ startDate, endDate });
  res.json({ success: true, data: result });
});

const syncTenantOrders = catchAsync(async (req, res) => {
  const result = await tenantsService.syncTenantOrders(req.params.id);
  res.json({ success: true, data: result });
});

const toggleSlot = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { serviceType, slotIndex, active, deviceId } = req.body;
  const result = await tenantsService.toggleSlot(id, serviceType, slotIndex, active, deviceId);
  res.json({ success: true, data: result });
});

const bulkUploadSuperAdminCustomers = catchAsync(async (req, res) => {
  const result = await tenantsService.bulkUploadSuperAdminCustomers(req.body);
  res.json({ success: true, data: result });
});

const adjustSuperAdminCustomerPoints = catchAsync(async (req, res) => {
  const { tenantId, customerId } = req.params;
  const targetCustomerId = customerId || req.params.id || req.body.customerId;
  const targetTenantId = tenantId || req.body.tenantId;
  const result = await tenantsService.adjustSuperAdminCustomerPoints(targetTenantId, targetCustomerId, req.body);
  res.json({ success: true, data: result });
});

const getTenantProducts = catchAsync(async (req, res) => {
  const products = await tenantsService.getTenantProducts(req.params.id);
  res.json({ success: true, data: products });
});

const getSuperAdminTiers = catchAsync(async (_req, res) => {
  const tiers = await tenantsService.getSuperAdminTiers();
  res.json({ success: true, data: tiers });
});

const updateSuperAdminTiers = catchAsync(async (req, res) => {
  const tiers = await tenantsService.updateSuperAdminTiers(req.body.tiers, req.user);
  res.json({ success: true, message: "Global loyalty tiers updated successfully", data: tiers });
});

const getLoyaltyAuditLogs = catchAsync(async (req, res) => {
  const isSuperAdmin = Boolean(req.admin) || req.user?.role === "SUPER_ADMIN" || req.user?.role === "super_admin";
  let tenantId = req.query.tenantId;
  if (!tenantId || tenantId === "all") {
    if (!isSuperAdmin) {
      if (req.tenant && req.tenant.id) {
        tenantId = req.tenant.id;
      } else if (req.headers["x-tenant-id"]) {
        tenantId = req.headers["x-tenant-id"];
      } else if (req.user && req.user.tenantId) {
        tenantId = req.user.tenantId;
      }
    } else {
      tenantId = null;
    }
  }
  const result = await tenantsService.getLoyaltyAuditLogs(tenantId, req.query);
  res.json({ success: true, data: result });
});


const getSuperAdminStampsOverview = catchAsync(async (req, res) => {
  const isSuperAdmin = Boolean(req.admin) || req.user?.role === "SUPER_ADMIN" || req.user?.role === "super_admin";
  let tenantId = req.query.tenantId;
  if (!tenantId || tenantId === "all") {
    if (!isSuperAdmin) {
      if (req.tenant && req.tenant.id) {
        tenantId = req.tenant.id;
      } else if (req.headers["x-tenant-id"]) {
        tenantId = req.headers["x-tenant-id"];
      } else if (req.user && req.user.tenantId) {
        tenantId = req.user.tenantId;
      }
    } else {
      tenantId = null;
    }
  }
  const { startDate, endDate, search, status } = req.query;
  const result = await tenantsService.getSuperAdminStampsOverview(tenantId, { startDate, endDate, search, status });
  res.json({ success: true, data: result });
});


const manualPayInvoice = catchAsync(async (req, res) => {
  const { id } = req.params;
  const result = await paymentService.attemptInvoicePayment(id, "MANUAL", req.body);
  res.json({ success: true, data: result });
});

const fastForwardRetry = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { type } = req.body || {};
  const result = await paymentService.fastForwardRetry(id, type);
  res.json({ success: true, data: result });
});

const getPaymentMethods = catchAsync(async (req, res) => {
  const { id } = req.params;
  const methods = await paymentService.getTenantPaymentMethods(id);
  res.json({ success: true, data: methods });
});

const savePaymentMethod = catchAsync(async (req, res) => {
  const { id } = req.params;
  const method = await paymentService.saveTenantPaymentMethod(id, req.body);
  res.json({ success: true, data: method });
});

const setDemoOutcome = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { outcome } = req.body;
  const result = await paymentService.setDemoSimulateOutcome(id, outcome);
  res.json({ success: true, data: result });
});

const generateRecurringInvoices = catchAsync(async (req, res) => {
  const invoices = await billingService.generateMonthlyRecurringInvoices();
  res.json({ success: true, data: invoices });
});

const generateMonthEndInvoices = catchAsync(async (req, res) => {
  const invoices = await billingService.generateMonthEndTransactionFeeInvoices();
  res.json({ success: true, data: invoices });
});

const resetInvoicePayment = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { type } = req.body || {};
  const result = await paymentService.resetInvoicePayment(id, type);
  res.json({ success: true, data: result });
});

module.exports = {
  resetInvoicePayment,
  manualPayInvoice,
  fastForwardRetry,
  getPaymentMethods,
  savePaymentMethod,
  setDemoOutcome,
  generateRecurringInvoices,
  generateMonthEndInvoices,
  getAll,
  getById,
  create,
  update,
  remove,
  getProfile,
  updateProfile,
  getOverview,
  getSubscriptions,
  getLoyaltyOverview,
  getInvoices,
  getSuperAdminOrders,
  getSuperAdminOrderDetail,
  getSuperAdminCustomers,
  getSuperAdminCustomerDetails,
  getSuperAdminStampActivity,
  getSuperAdminStampsOverview,
  addSuperAdminCustomer,
  deleteSuperAdminCustomer,
  bulkUploadSuperAdminCustomers,
  adjustSuperAdminCustomerPoints,
  getTenantUsers,
  getAllSystemUsers,
  getSyncStatus,
  syncTenantOrders,
  toggleSlot,
  getTenantProducts,
  getSuperAdminTiers,
  updateSuperAdminTiers,
  getLoyaltyAuditLogs,
};
