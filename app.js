const express = require("express");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const cookieParser = require("cookie-parser");
const config = require("./src/config");
const { errorHandler } = require("./src/middlewares/errorHandler");
const billingService = require("./src/services/billing.service");
const paymentService = require("./src/services/payment.service");

// ─── Feature Routes ──────────────────────────────────
const authRoutes = require("./src/shared/auth/auth.routes");
const tenantsRoutes = require("./src/web/admin/tenants/tenants.routes");
const adminUsersRoutes = require("./src/web/admin/users/adminUsers.routes");
const adminRolesRoutes = require("./src/web/admin/roles/adminRoles.routes");
const settingsRoutes = require("./src/web/admin/settings/settings.routes");
const settingsService = require("./src/web/admin/settings/settings.service");
const adminNotificationsRoutes = require("./src/web/admin/notifications/adminNotifications.routes");
const tenantCategoriesRoutes = require("./src/web/admin/categories/categories.routes");
const globalOrderTypesRoutes = require("./src/web/admin/order-types/globalOrderTypes.routes");
const branchesRoutes = require("./src/web/tenant/branches/branches.routes");
const menusRoutes = require("./src/web/tenant/menus/menus.routes");
const ordersRoutes = require("./src/web/tenant/orders/orders.routes");
const loyaltyRoutes = require("./src/web/tenant/loyalty/loyalty.routes");
const uploadsRoutes = require("./src/web/tenant/uploads/uploads.routes");
const usersRoutes = require("./src/web/tenant/users/users.routes");
const tenantRolesRoutes = require("./src/web/tenant/roles/tenantRoles.routes");
const tablesRoutes = require("./src/web/tenant/tables/tables.routes");
const inventoryRoutes = require("./src/web/tenant/inventory/inventory.routes");
const warehousesRoutes = require("./src/web/tenant/warehouses/warehouses.routes");
const productRequestsRoutes = require("./src/web/tenant/product-requests/product-requests.routes");
const posDevicesRoutes = require("./src/web/tenant/pos-devices/pos-devices.routes");
const kdsDevicesRoutes = require("./src/web/tenant/kds-devices/kds-devices.routes");
const cdsDevicesRoutes = require("./src/web/tenant/cds-devices/cds-devices.routes");
const qrCashiersRoutes = require("./src/web/tenant/qr-cashiers/qr-cashiers.routes");
const pagersRoutes = require("./src/web/tenant/pagers/pagers.routes");
const publicPagerRoutes = require("./src/web/public/pager/publicPager.routes");
const posRoutes = require("./src/pos/pos.routes");
const kdsRoutes = require("./src/kds/kds.routes");
const discountsRoutes = require("./src/web/tenant/discounts/discounts.routes");
const couponsRoutes = require("./src/web/tenant/coupons/coupons.routes");
const customPaymentTypesRoutes = require("./src/web/tenant/custom-payment-types/customPaymentTypes.routes");
const locationGroupsRoutes = require("./src/web/tenant/location-groups/locationGroups.routes");
const customOrderTypesRoutes = require("./src/web/tenant/custom-order-types/customOrderTypes.routes");
const notificationsRoutes = require("./src/web/tenant/notifications/notifications.routes");
const zatcaRoutes = require("./src/web/tenant/zatca/zatca.routes");

// ─── Mobile App Routes ────────────────────────────────
// ─── Mobile App Routes ────────────────────────────────
const appRouter = require("./src/app/index");

const app = express();

// ─── Global Middlewares ──────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginEmbedderPolicy: false,
  })
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
if (config.nodeEnv === "development") app.use(morgan("dev"));

// ─── IP and MAC-based Rate Limiter (Protection against IP-rotating attacks) ───
const { rateLimiter } = require("./src/middlewares/rateLimiter");
app.use(rateLimiter);

// ─── Serve uploaded files statically ─────────────────
app.use(
  "/uploads",
  (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  },
  express.static(path.join(__dirname, "uploads"), {
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    }
  })
);

// ─── Health Check ────────────────────────────────────
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

const { extractTenant } = require("./src/middlewares/tenantMiddleware");
const { authenticate, authorize } = require("./src/middlewares/authMiddleware");
const { authenticatePos } = require("./src/middlewares/posMiddleware");
const { authenticateKds } = require("./src/middlewares/kdsMiddleware");
const supportRoutes = require("./src/web/admin/support/support.routes");

// 1. Super Admin API
app.use("/api/admin/tenants", tenantsRoutes);
app.use("/api/admin/users", adminUsersRoutes);
app.use("/api/admin/roles", adminRolesRoutes);
app.use("/api/admin/settings", settingsRoutes);
app.use("/api/admin/notifications", adminNotificationsRoutes);
app.use("/api/admin/categories", tenantCategoriesRoutes);
app.use("/api/admin/global-order-types", globalOrderTypesRoutes);
app.use("/api/admin/support", supportRoutes);
app.use("/api/admin/blocked-clients", require("./src/web/admin/blocked-clients/blockedClients.routes"));
app.use("/api/auth", authRoutes); // auth handles both super admin and tenant logins
app.use("/api/pos", authenticatePos, posRoutes);
app.use("/api/kds", authenticateKds, kdsRoutes);

const mainPrisma = require("./src/config/prisma");

const ApiError = require("./src/utils/ApiError");

// 2. Tenant API (requires tenantId)
const tenantRouter = express.Router({ mergeParams: true });
tenantRouter.use(extractTenant);
tenantRouter.get("/info", async (req, res, next) => {
  try {
    const tableCount = await req.tenantDb.table.count();
    const posCount = await req.tenantDb.posDevice.count();
    const branchCount = await req.tenantDb.branch.count();
    const kdsCount = await req.tenantDb.kdsDevice.count();
    const qrCashierCount = await req.tenantDb.qrCashier.count();
    const cdsCount = req.tenantDb.cdsDevice ? await req.tenantDb.cdsDevice.count().catch(() => 0) : 0;
    const pagerRows = await req.tenantDb.$queryRawUnsafe('SELECT COUNT(*)::int AS c FROM "Pager"').catch(() => [{ c: 0 }]);
    const pagerCount = Number(pagerRows?.[0]?.c || 0);

    const marketSetting = await mainPrisma.systemSetting.findUnique({
      where: { key: "marketEnabled" }
    });
    const globalMarketEnabled = marketSetting ? marketSetting.value !== "false" : true;

    // Never leak database connection string or credentials to clients
    const { dbUrl, ...safeTenant } = req.tenant || {};

    res.json({
      success: true,
      data: {
        ...safeTenant,
        marketEnabled: globalMarketEnabled,
        activeTablesCount: tableCount,
        activePosCount: posCount,
        activeBranchesCount: branchCount,
        activeKdsCount: kdsCount,
        activeCdsCount: cdsCount,
        activeQrCashiersCount: qrCashierCount,
        activePagersCount: pagerCount
      }
    });
  } catch (err) {
    next(err);
  }
});
tenantRouter.post("/market/buy", authenticate, authorize("ADMIN", "BRAND_MANAGER", "SUPER_ADMIN"), async (req, res, next) => {
  try {
    const marketSetting = await mainPrisma.systemSetting.findUnique({
      where: { key: "marketEnabled" }
    });
    const globalMarketEnabled = marketSetting ? marketSetting.value !== "false" : true;
    if (globalMarketEnabled === false) {
      return next(new ApiError(403, "Market purchases are deactivated globally. Please contact system support."));
    }
    const { addPosCount, addTableCount, addBranchCount, addKdsCount, addCdsCount, addQrCashierCount, addPagerCount } = req.body;
    const tenantId = req.tenantId;

    const currentTenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
    if (!currentTenant) return next(new ApiError(404, "Tenant not found"));

    const posInc = Math.max(0, Number(addPosCount) || 0);
    const tableInc = Math.max(0, Number(addTableCount) || 0);
    const branchInc = Math.max(0, Number(addBranchCount) || 0);
    const kdsInc = Math.max(0, Number(addKdsCount) || 0);
    const cdsInc = Math.max(0, Number(addCdsCount) || 0);
    const qrCashierInc = Math.max(0, Number(addQrCashierCount) || 0);
    const pagerInc = Math.max(0, Number(addPagerCount) || 0);

    if (posInc === 0 && tableInc === 0 && branchInc === 0 && kdsInc === 0 && cdsInc === 0 && qrCashierInc === 0 && pagerInc === 0) {
      return next(new ApiError(400, "At least one valid slot quantity increment must be specified"));
    }

    if (pagerInc > 0) {
      const currentBranchesCount = await req.tenantDb.branch.count();
      const nextPagerTotal = Number(currentTenant.pagerQuantity || 0) + pagerInc;
      if (nextPagerTotal > currentBranchesCount) {
        return next(
          new ApiError(
            400,
            `Only 1 pager per branch is allowed. You currently have ${currentBranchesCount} branch(es) and ${currentTenant.pagerQuantity || 0} pager slot(s).`
          )
        );
      }
    }

    const updated = await mainPrisma.tenant.update({
      where: { id: tenantId },
      data: {
        posQuantity: { increment: posInc },
        qrTableQuantity: { increment: tableInc },
        branchLimit: { increment: branchInc },
        kdsQuantity: { increment: kdsInc },
        cdsQuantity: { increment: cdsInc },
        qrCashierQuantity: { increment: qrCashierInc },
        pagerQuantity: { increment: pagerInc }
      }
    });

    // If card details were submitted in the checkout modal, save as default tenant payment method
    if (req.body.cardNumber) {
      const cleanNum = String(req.body.cardNumber).replace(/\s+/g, "");
      const last4 = cleanNum.slice(-4) || "4242";
      let expiryMonth = 12;
      let expiryYear = 2028;
      if (req.body.expiry && req.body.expiry.includes("/")) {
        const [m, y] = req.body.expiry.split("/");
        expiryMonth = parseInt(m, 10) || 12;
        expiryYear = 2000 + (parseInt(y, 10) || 28);
      }
      await paymentService.saveTenantPaymentMethod(tenantId, {
        cardholder: req.body.cardName || "Brand Owner",
        last4,
        expiryMonth,
        expiryYear,
        brand: cleanNum.startsWith("4") ? "Visa" : (cleanNum.startsWith("5") ? "Mastercard" : "Mada"),
        type: "credit_card"
      }).catch(err => console.warn("Failed to save card in market buy:", err.message));
    }

    // Record TenantSlotAddon entries so mid-month purchases sync with Super Admin Billing
    const purchases = [
      { serviceType: "pos", quantity: posInc, priceKey: "pricePos", defaultPrice: 49.0, label: "POS Terminal" },
      { serviceType: "qr_table", quantity: tableInc, priceKey: "priceQrTable", defaultPrice: 19.0, label: "QR Table Dining" },
      { serviceType: "branch", quantity: branchInc, priceKey: "priceBranch", defaultPrice: 19.0, label: "Branch Location" },
      { serviceType: "kds", quantity: kdsInc, priceKey: "priceKds", defaultPrice: 19.0, label: "KDS Screen" },
      { serviceType: "cds", quantity: cdsInc, priceKey: "priceCds", defaultPrice: 9.0, label: "CDS Screen" },
      { serviceType: "qr_cashier", quantity: qrCashierInc, priceKey: "priceQrCashier", defaultPrice: 9.0, label: "QR Cashier" },
      { serviceType: "pager", quantity: pagerInc, priceKey: "pricePager", defaultPrice: 19.0, label: "Digital Pager" }
    ];

    for (const p of purchases) {
      if (p.quantity > 0) {
        const unitPrice = currentTenant[p.priceKey] !== undefined && currentTenant[p.priceKey] !== null
          ? Number(currentTenant[p.priceKey])
          : p.defaultPrice;

        try {
          await mainPrisma.tenantSlotAddon.create({
            data: {
              tenantId,
              serviceType: p.serviceType,
              quantity: p.quantity,
              pricePerUnit: unitPrice,
              notes: `Purchased +${p.quantity} ${p.serviceType.toUpperCase()} slot(s) via Brand Market`
            }
          });

          // Trigger separate Mid-Month Add-on Fee Invoice for this purchase covering current month
          await billingService.generateMidMonthAddonInvoice(tenantId, {
            serviceType: p.serviceType,
            label: p.label || `${p.serviceType.toUpperCase()} Slots`,
            quantity: p.quantity,
            pricePerUnit: unitPrice
          });
        } catch (err) {
          console.error(`Failed to record slot addon / billing invoice for tenant ${tenantId}:`, err.message);
        }
      }
    }

    const tableCount = await req.tenantDb.table.count();
    const posCount = await req.tenantDb.posDevice.count();
    const branchCount = await req.tenantDb.branch.count();
    const kdsCount = await req.tenantDb.kdsDevice.count();
    const qrCashierCount = await req.tenantDb.qrCashier.count();
    const cdsCount = req.tenantDb.cdsDevice ? await req.tenantDb.cdsDevice.count().catch(() => 0) : 0;
    const pagerRows = await req.tenantDb.$queryRawUnsafe('SELECT COUNT(*)::int AS c FROM "Pager"').catch(() => [{ c: 0 }]);
    const pagerCount = Number(pagerRows?.[0]?.c || 0);

    res.json({
      success: true,
      data: {
        ...updated,
        marketEnabled: globalMarketEnabled,
        activeTablesCount: tableCount,
        activePosCount: posCount,
        activeBranchesCount: branchCount,
        activeKdsCount: kdsCount,
        activeCdsCount: cdsCount,
        activeQrCashiersCount: qrCashierCount,
        activePagersCount: pagerCount
      }
    });
  } catch (error) {
    next(error);
  }
});
tenantRouter.use("/branches", branchesRoutes);
tenantRouter.use("/users", usersRoutes);
tenantRouter.use("/roles", tenantRolesRoutes);
tenantRouter.use("/tables", tablesRoutes);
tenantRouter.use("/inventory", inventoryRoutes);
tenantRouter.use("/warehouses", warehousesRoutes);
tenantRouter.use("/product-requests", productRequestsRoutes);
tenantRouter.use("/pos-devices", posDevicesRoutes);
tenantRouter.use("/kds-devices", kdsDevicesRoutes);
tenantRouter.use("/cds-devices", cdsDevicesRoutes);
tenantRouter.use("/qr-cashiers", qrCashiersRoutes);
tenantRouter.use("/pagers", pagersRoutes);
tenantRouter.use("/menus", menusRoutes);
tenantRouter.use("/orders", ordersRoutes);
tenantRouter.use("/loyalty", loyaltyRoutes);
tenantRouter.use("/uploads", uploadsRoutes);
tenantRouter.use("/discounts", discountsRoutes);
tenantRouter.use("/coupons", couponsRoutes);
tenantRouter.use("/custom-payment-types", customPaymentTypesRoutes);
tenantRouter.use("/location-groups", locationGroupsRoutes);
tenantRouter.use("/custom-order-types", customOrderTypesRoutes);
tenantRouter.use("/notifications", notificationsRoutes);
tenantRouter.use("/", zatcaRoutes);

app.use("/api/tenant/:tenantId", tenantRouter);

// Standalone HTML / PDF Endpoint for React Native WebView & App Store Submission
// Standalone PDF / HTML Endpoint for React Native WebView & App Store Submission
app.get(["/privacy-policy", "/api/privacy-policy", "/api/app/content/privacy-policy/pdf"], async (req, res, next) => {
  try {
    const hostUrl = `${req.protocol}://${req.get("host")}`;
    const data = await settingsService.getAppContent(hostUrl);

    // If explicit HTML format requested
    if (req.query.format === "html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Privacy Policy - Servi</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 800px; margin: 0 auto; padding: 2rem 1.5rem; background-color: #f9fafb; }
    .card { background: #ffffff; border-radius: 1rem; padding: 2.5rem; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05), 0 2px 4px -1px rgba(0,0,0,0.03); border: 1px solid #e5e7eb; }
    h1 { color: #4f46e5; margin-top: 0; font-size: 1.875rem; font-weight: 800; border-bottom: 2px solid #f3f4f6; padding-bottom: 1rem; }
    h2, h3 { color: #374151; margin-top: 1.75rem; margin-bottom: 0.5rem; }
    p { margin-bottom: 1rem; font-size: 0.95rem; color: #4b5563; }
    footer { margin-top: 2rem; font-size: 0.8rem; color: #9ca3af; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Privacy Policy</h1>
    ${data.html}
  </div>
  <footer>&copy; ${new Date().getFullYear()} Servi Platform. All rights reserved.</footer>
</body>
</html>`);
    }

    // Custom uploaded PDF file override
    if (data.customPdfUploaded && data.pdfRelativePath) {
      const fs = require("fs");
      const pdfPath = path.join(__dirname, data.pdfRelativePath);
      if (fs.existsSync(pdfPath)) {
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", 'inline; filename="privacy-policy.pdf"');
        return res.sendFile(pdfPath);
      }
    }

    // Default: Stream dynamically generated PDF from Policy Points
    return settingsService.generatePrivacyPolicyPDF(res, data);
  } catch (err) {
    next(err);
  }
});

// Standalone PDF Endpoint for FAQs
app.get(["/faq", "/faq.pdf", "/api/faq", "/api/app/content/faq-pdf", "/api/app/content/faq/pdf"], async (req, res, next) => {
  try {
    const hostUrl = `${req.protocol}://${req.get("host")}`;
    const data = await settingsService.getAppContent(hostUrl);
    return settingsService.generateFaqPDF(res, data.faqList);
  } catch (err) {
    next(err);
  }
});

// Public App Content Endpoints (Privacy Policy & FAQs)
app.get("/api/app/content", async (req, res, next) => {
  try {
    const hostUrl = `${req.protocol}://${req.get("host")}`;
    const lang = req.query.lang || req.headers["accept-language"] || "en";
    const data = await settingsService.getAppContent(hostUrl, lang);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

app.get("/api/app/content/privacy-policy", async (req, res, next) => {
  try {
    const hostUrl = `${req.protocol}://${req.get("host")}`;
    const lang = req.query.lang || req.headers["accept-language"] || "en";
    const data = await settingsService.getAppContent(hostUrl, lang);
    res.json({
      success: true,
      data: {
        type: "pdf",
        pdfUrl: data.pdfUrl,
        policyPoints: data.policyPoints,
        content: data.privacyPolicy,
        html: data.html,
        text: data.text,
        url: data.privacyPolicyUrl
      }
    });
  } catch (err) {
    next(err);
  }
});

app.get("/api/app/content/faq", async (req, res, next) => {
  try {
    const hostUrl = `${req.protocol}://${req.get("host")}`;
    const lang = req.query.lang || req.headers["accept-language"] || "en";
    const data = await settingsService.getAppContent(hostUrl, lang);
    res.json({ success: true, data: data.faqList });
  } catch (err) {
    next(err);
  }
});

// 3. Mobile App API
const branchCtrl = require("./src/app/branches/branches.controller");
app.get("/api/app/qr/resolve", branchCtrl.resolveQrToken);
app.post("/api/app/qr/encode", branchCtrl.encodeQrTokenEndpoint);

// Global app auth router (tenant-independent)
const globalAuthRouter = require("./src/app/auth/globalAuth.routes");
const appNotificationsRoutes = require("./src/app/notifications/appNotifications.routes");
const { authenticateAppUser } = require("./src/app/middlewares/appAuth.middleware");
const walletCtrl = require("./src/app/wallet/wallet.controller");
const appSupportRoutes = require("./src/app/support/appSupport.routes");

// Public Customer Pager endpoints (mobile-first queue submit & live status)
app.use(["/api/public/pager", "/api/app/pager", "/public/pager"], publicPagerRoutes);

app.use("/api/app/auth", globalAuthRouter);
app.use("/api/app/notifications", appNotificationsRoutes);

const notificationEngine = require("./src/services/notificationEngine.service");
app.get(["/api/app/config", "/app/config"], async (_req, res, next) => {
  try {
    const cfg = await notificationEngine.getAppConfig();
    res.json({ success: true, ...cfg, data: cfg });
  } catch (err) {
    next(err);
  }
});
app.use("/api/customer/wallets", authenticateAppUser, walletCtrl.getAllWallets);
app.use("/api/app/support", appSupportRoutes);

// Public categories endpoints for mobile app (/api/categories, /categories)
const appCategoriesRoutes = require("./src/app/categories/categories.routes");
app.use(["/api/categories", "/categories"], appCategoriesRoutes);

const { optionalAppTenant } = require("./src/app/middlewares/appTenant.middleware");

// Global app router for tenant-independent requests (e.g. wallet, profile, brands, cart)
app.use("/api/app", optionalAppTenant, appRouter);

// Separate router so app endpoints never collide with dashboard routes.
const appTenantRouter = express.Router({ mergeParams: true });
appTenantRouter.use(optionalAppTenant);
appTenantRouter.use("/", appRouter);

app.use("/api/app/:tenantId", appTenantRouter);

// ─── 404 Fallback & Error Handler ───────────────────
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});
app.use(errorHandler);

// Start background periodic order sync worker to guarantee 100% real-time order consistency
const tenantsService = require("./src/web/admin/tenants/tenants.service");
setTimeout(() => {
  tenantsService.syncAllTenantOrders().catch(err => console.error("[BACKGROUND ORDER SYNC] Initial sync warning:", err.message));
  try { require("./src/shared/workers/billingScheduler.worker").startBillingScheduler(); } catch(e) { console.error("[BILLING WORKER START ERROR]", e); }
}, 5000);

setInterval(() => {
  tenantsService.syncAllTenantOrders().catch(err => console.error("[BACKGROUND ORDER SYNC] Periodic sync warning:", err.message));
}, 2 * 60 * 1000);

module.exports = app;
