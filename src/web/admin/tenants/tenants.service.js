const billingService = require("../../../services/billing.service");
const mainPrisma = require("../../../config/prisma");
const ApiError = require("../../../utils/ApiError");
const { Client } = require("pg");
const { exec } = require("child_process");
const util = require("util");
const execPromise = util.promisify(exec);
const config = require("../../../config");
const bcrypt = require("bcryptjs");
const { getTenantClient } = require("../../../config/tenantManager");
const { isOrderEligibleForLoyalty } = require("../../../shared/loyalty/loyaltyEligibility");


const getSubscriptionPausedMap = async () => {
  try {
    const rows = await mainPrisma.$queryRawUnsafe('SELECT "id", "subscriptionPaused" FROM "Tenant"');
    return new Map(rows.map((r) => [r.id, Boolean(r.subscriptionPaused)]));
  } catch {
    return new Map();
  }
};

const getAll = async (filters = {}) => {
  const where = {};
  if (filters.startDate || filters.endDate) {
    where.createdAt = {};
    if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) where.createdAt.lte = new Date(filters.endDate);
  }

  const [tenants, pausedMap] = await Promise.all([
    mainPrisma.tenant.findMany({
      where,
      orderBy: { createdAt: "desc" }
    }),
    getSubscriptionPausedMap()
  ]);

  const enrichedTenants = [];
  for (const tenant of tenants) {
    let branchesCount = 0;
    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      branchesCount = await tenantPrisma.branch.count();
    } catch (err) {
      console.error(`Failed to get branches count for tenant ${tenant.name}:`, err.message);
    }
    enrichedTenants.push({
      ...tenant,
      subscriptionPaused: pausedMap.has(tenant.id) ? pausedMap.get(tenant.id) : Boolean(tenant.subscriptionPaused),
      _count: {
        branches: branchesCount
      }
    });
  }

  return enrichedTenants;
};

const getById = async (id) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id } });
  if (!tenant) throw new ApiError(404, "Tenant not found");
  const pausedMap = await getSubscriptionPausedMap();
  let redeemItemIds = Array.isArray(tenant.loyaltyRedeemEligibleItemIds) ? tenant.loyaltyRedeemEligibleItemIds : null;
  let redeemItemNames = Array.isArray(tenant.loyaltyRedeemEligibleItemNames) ? tenant.loyaltyRedeemEligibleItemNames : null;
  if (!redeemItemIds) {
    try {
      const rawRedeem = await mainPrisma.$queryRawUnsafe(
        'SELECT "loyaltyRedeemEligibleItemIds", "loyaltyRedeemEligibleItemNames" FROM "Tenant" WHERE id = $1',
        id
      );
      if (Array.isArray(rawRedeem) && rawRedeem[0]) {
        redeemItemIds = rawRedeem[0].loyaltyRedeemEligibleItemIds || [];
        redeemItemNames = rawRedeem[0].loyaltyRedeemEligibleItemNames || [];
      }
    } catch (_) {}
  }
  return {
    ...tenant,
    subscriptionPaused: pausedMap.has(tenant.id) ? pausedMap.get(tenant.id) : Boolean(tenant.subscriptionPaused),
    loyaltyRedeemEligibleItemIds: redeemItemIds || [],
    loyaltyRedeemEligibleItemNames: redeemItemNames || [],
  };
};

const create = async (data) => {
  // Brand logo and branch cover image are mandatory at creation time
  const branchCover = data.branchCoverUrl || data.branchImageUrl || data.imageUrl || data.bannerUrl;
  if (!data.logoUrl || typeof data.logoUrl !== "string" || !data.logoUrl.trim()) {
    throw new ApiError(400, "Brand logo is required");
  }
  if (!branchCover || typeof branchCover !== "string" || !branchCover.trim()) {
    throw new ApiError(400, "Branch cover image is required");
  }

  // 0. Pre-check: Ensure slug is unique before doing heavy database creation
  const existingTenant = await mainPrisma.tenant.findUnique({ where: { slug: data.slug } });
  if (existingTenant) {
    throw new ApiError(400, "A brand with this slug already exists. Please choose a different Company No.");
  }

  // 1. Generate DB name based on slug
  const dbName = `tenant_${data.slug.replace(/[^a-zA-Z0-9]/g, "_")}_db`;

  // Dedicated connection string for upcoming tenant databases
  const tenantUser = process.env.TENANT_DB_USER || "Serbranddb";
  const tenantPass = encodeURIComponent(process.env.TENANT_DB_PASSWORD || "AjhsGkidrsksnkoaaehbisywa");
  const tenantHost = process.env.TENANT_DB_HOST || "localhost";
  const tenantPort = process.env.TENANT_DB_PORT || "5432";
  const tenantDbUrl = `postgresql://${tenantUser}:${tenantPass}@${tenantHost}:${tenantPort}/${dbName}?schema=public`;

  // 2. Connect to the default DB as admin to create the new database
  const mainDbUrl = process.env.DATABASE_URL;
  const client = new Client({ connectionString: mainDbUrl });

  try {
    await client.connect();
    // In PostgreSQL, CREATE DATABASE cannot run inside a transaction block
    await client.query(`CREATE DATABASE "${dbName}" OWNER "${tenantUser}"`);
    await client.query(`GRANT ALL PRIVILEGES ON DATABASE "${dbName}" TO "${tenantUser}"`);
  } catch (err) {
    if (err.code !== "42P04") { // 42P04 = duplicate_database
      throw new ApiError(500, `Failed to create physical database: ${err.message}`);
    }
  } finally {
    await client.end().catch(() => {});
  }

  // Grant schema permissions within the new tenant database
  try {
    const tenantSetupClient = new Client({
      connectionString: `postgresql://${process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).username + ':' + new URL(process.env.DATABASE_URL).password : 'Servidb:Vskkrskcwpwtvkkuec'}@${tenantHost}:${tenantPort}/${dbName}`
    });
    await tenantSetupClient.connect();
    await tenantSetupClient.query(`GRANT ALL ON SCHEMA public TO "${tenantUser}";`);
    await tenantSetupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${tenantUser}";`);
    await tenantSetupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${tenantUser}";`);
    await tenantSetupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO "${tenantUser}";`);
    await tenantSetupClient.end().catch(() => {});
  } catch (grantErr) {
    console.warn(`[Tenant DB Setup] Schema permission warning for ${dbName}:`, grantErr.message);
  }

  // 3. Push schema to the new database
  try {
    console.log(`Pushing schema to ${dbName}...`);
    // Run prisma db push using the specific schema and injecting the URL
    await execPromise(`npx prisma db push --schema=prisma/schema.tenant.prisma --accept-data-loss --skip-generate`, {
      env: { ...process.env, TENANT_DATABASE_URL: tenantDbUrl },
    });
  } catch (err) {
    throw new ApiError(500, `Failed to push schema to tenant DB: ${err.message}`);
  }

  // 3.5. Create initial BRAND_MANAGER, default branch with cover image, and seed default order types
  try {
    const tenantPrisma = getTenantClient(tenantDbUrl);

    if (data.adminEmail && data.adminPassword) {
      const hashedPassword = await bcrypt.hash(data.adminPassword, 10);
      const existingUser = await tenantPrisma.user.findUnique({
        where: { email: data.adminEmail }
      });
      if (!existingUser) {
        await tenantPrisma.user.create({
          data: {
            email: data.adminEmail,
            password: hashedPassword,
            name: "Brand Admin",
            role: "BRAND_MANAGER",
          }
        });
      } else {
        await tenantPrisma.user.update({
          where: { email: data.adminEmail },
          data: { password: hashedPassword }
        });
      }
    }

    // Seed default order types if empty
    const existingOrderTypes = await tenantPrisma.customOrderType.findMany();
    if (existingOrderTypes.length === 0) {
      await tenantPrisma.customOrderType.createMany({
        data: [
          { name: "Dine In", isActive: true },
          { name: "Takeaway", isActive: true },
          { name: "Delivery", isActive: true },
          { name: "Deliver to Car", isActive: true },
          { name: "Scheduled", isActive: true }
        ]
      });
    }

    // Seed initial default branch with the uploaded Branch Cover Image
    const existingBranches = await tenantPrisma.branch.findMany();
    if (existingBranches.length === 0) {
      await tenantPrisma.branch.create({
        data: {
          name: `${data.name} Main Branch`,
          nameAr: data.nameAr ? `${data.nameAr} - الفرع الرئيسي` : undefined,
          imageUrl: branchCover,
          isOpen: true,
          hours: "10am - 11pm",
          rating: 4.8,
          appServiEnabled: Boolean(data.subAppServi),
          posEnabled: Boolean(data.subPos),
          qrEnabled: Boolean(data.subQrTable || data.subQrCashier),
          kdsEnabled: Boolean(data.subKds),
          cdsEnabled: Boolean(data.subCds),
          pagerEnabled: Boolean(data.subPager),
          tablesEnabled: Boolean(data.subQrTable),
        }
      });
    } else {
      await tenantPrisma.branch.updateMany({
        data: { imageUrl: branchCover }
      });
    }
  } catch (err) {
    console.error("Failed to initialize tenant defaults:", err);
  }

  // 4. Save tenant to main registry
  const { adminEmail, adminPassword, adminName, branchCoverUrl, branchImageUrl, ...tenantData } = data;
  // Ensure Home Banner Carousel 1 (bannerUrl) is not set from branch cover
  if (!data.bannerUrl || data.bannerUrl === branchCover) {
    delete tenantData.bannerUrl;
  }

  // Strip ungenerated pager fields from Prisma create to prevent Unknown argument error
  const hasSubPagerCreate = tenantData.subPager !== undefined;
  const nextSubPagerCreate = Boolean(tenantData.subPager);
  delete tenantData.subPager;
  delete tenantData.pagerQuantity;
  delete tenantData.pricePager;
  delete tenantData.cyclePager;
  delete tenantData.feePager;

  const tenant = await mainPrisma.tenant.create({
    data: {
      ...tenantData,
      dbUrl: tenantDbUrl,
    },
  });

  if (hasSubPagerCreate || data.pagerQuantity !== undefined) {
    await mainPrisma.$executeRawUnsafe(
      'UPDATE "Tenant" SET "subPager" = $1, "pagerQuantity" = $2, "pricePager" = $3, "cyclePager" = $4, "feePager" = $5 WHERE id = $6',
      nextSubPagerCreate,
      Number(data.pagerQuantity || 5),
      Number(data.pricePager || 19.0),
      String(data.cyclePager || "monthly"),
      Number(data.feePager || 0.0),
      tenant.id
    ).catch(() => null);
  }

  // Record initial TenantSlotAddon entries for initial slot capacity
  const initialSlotFields = [
    { key: "posQuantity", serviceType: "pos", priceKey: "pricePos", defaultPrice: 49.0 },
    { key: "qrTableQuantity", serviceType: "qr_table", priceKey: "priceQrTable", defaultPrice: 19.0 },
    { key: "qrCashierQuantity", serviceType: "qr_cashier", priceKey: "priceQrCashier", defaultPrice: 9.0 },
    { key: "kdsQuantity", serviceType: "kds", priceKey: "priceKds", defaultPrice: 19.0 },
    { key: "cdsQuantity", serviceType: "cds", priceKey: "priceCds", defaultPrice: 9.0 },
    { key: "pagerQuantity", serviceType: "pager", priceKey: "pricePager", defaultPrice: 19.0 },
    { key: "branchLimit", serviceType: "branch", priceKey: "priceBranch", defaultPrice: 19.0 },
  ];

  for (const sf of initialSlotFields) {
    const qty = Number(tenantData[sf.key] || 0);
    if (qty > 0) {
      const pricePerUnit = tenantData[sf.priceKey] !== undefined ? Number(tenantData[sf.priceKey]) : sf.defaultPrice;
      try {
        await mainPrisma.tenantSlotAddon.create({
          data: {
            tenantId: tenant.id,
            serviceType: sf.serviceType,
            quantity: qty,
            pricePerUnit,
            notes: `Initial ${sf.serviceType.toUpperCase()} subscription (${qty} slot(s))`
          }
        });
      } catch (err) {
        console.error("Failed to record initial slot addon:", err.message);
      }
    }
  }

  return tenant;
};

const update = async (id, data, user = null) => {
  const existingTenant = await getById(id);

  const isSuperAdmin = Boolean(
    user && (
      user.role === "SUPER_ADMIN" ||
      user.role === "super_admin" ||
      (typeof user.role === "string" && user.role.startsWith("admin-role-")) ||
      user.isSuperAdmin
    )
  );

  // Security Hardening: Prevent Non-Super-Admins from modifying sensitive infrastructure/billing/DB settings
  if (user && !isSuperAdmin) {
    const allowedKeys = new Set([
      "name",
      "slug",
      "logoUrl",
      "category",
      "vatPercentage",
      "phone",
      "email",
      "description",
      "notes",
      "commercialRegister",
      "currency",
      "loyaltyEnabled",
      "loyaltyAddPoints",
      "loyaltyRedeemPoints",
      "loyaltyEarnRate",
      "loyaltyEarnMode",
      "loyaltyRedeemRate",
      "loyaltyTiers",
      "stampPrograms",
      "loyaltyEligibleItemIds",
      "loyaltyEligibleItemNames",
      "loyaltyItemPoints",
      "loyaltyRedeemEligibleItemIds",
      "loyaltyRedeemEligibleItemNames",
      "notificationsEnabled",
      "autoPayouts",
      "ordersEnabled",
    ]);

    const sanitizedData = {};
    for (const key of Object.keys(data)) {
      if (allowedKeys.has(key)) {
        sanitizedData[key] = data[key];
      }
    }
    data = sanitizedData;
  }

  // Track mid-month slot additions
  const slotFields = [
    { key: "posQuantity", serviceType: "pos", priceKey: "pricePos", defaultPrice: 49.0 },
    { key: "qrTableQuantity", serviceType: "qr_table", priceKey: "priceQrTable", defaultPrice: 19.0 },
    { key: "qrCashierQuantity", serviceType: "qr_cashier", priceKey: "priceQrCashier", defaultPrice: 9.0 },
    { key: "kdsQuantity", serviceType: "kds", priceKey: "priceKds", defaultPrice: 19.0 },
    { key: "cdsQuantity", serviceType: "cds", priceKey: "priceCds", defaultPrice: 9.0 },
    { key: "pagerQuantity", serviceType: "pager", priceKey: "pricePager", defaultPrice: 19.0 },
    { key: "branchLimit", serviceType: "branch", priceKey: "priceBranch", defaultPrice: 19.0 },
  ];

  for (const sf of slotFields) {
    if (data[sf.key] !== undefined && Number(data[sf.key]) > Number(existingTenant[sf.key] || 0)) {
      const addedQuantity = Number(data[sf.key]) - Number(existingTenant[sf.key] || 0);
      const pricePerUnit = data[sf.priceKey] !== undefined ? Number(data[sf.priceKey]) : Number(existingTenant[sf.priceKey] || sf.defaultPrice);

      try {
        await mainPrisma.tenantSlotAddon.create({
          data: {
            tenantId: id,
            serviceType: sf.serviceType,
            quantity: addedQuantity,
            pricePerUnit,
            notes: `Super Admin added +${addedQuantity} ${sf.serviceType.toUpperCase()} slot(s) mid-month`
          }
        });

        // Trigger separate Mid-Month Add-on Fee Invoice
        await billingService.generateMidMonthAddonInvoice(id, {
          serviceType: sf.serviceType,
          quantity: addedQuantity,
          pricePerUnit,
          label: sf.serviceType.toUpperCase() + " Slot"
        }).catch(err => console.error("Mid-month slot invoice generation error:", err.message));
      } catch (err) {
        console.error(`Failed to record slot addon for tenant ${id}:`, err.message);
      }
    }
  }

  // Track mid-month global feature license activations
  const toggleFields = [
    { key: "subBrandStory", serviceType: "brand_story", priceKey: "priceBrandStory", defaultPrice: 0.0 },
    { key: "subAppBrand", serviceType: "app_brand", priceKey: "priceAppBrand", defaultPrice: 99.0 },
    { key: "subAppServi", serviceType: "app_servi", priceKey: "priceAppServi", defaultPrice: 29.0 },
    { key: "subLoyalty", serviceType: "loyalty", priceKey: "priceLoyalty", defaultPrice: 0.0 },
    { key: "subStamps", serviceType: "stamps", priceKey: "priceStamps", defaultPrice: 0.0 },
    { key: "subCustomerNearStore", serviceType: "customer_near_store", priceKey: "priceCustomerNearStore", defaultPrice: 0.0 },
  ];

  for (const tf of toggleFields) {
    if (data[tf.key] === true && !existingTenant[tf.key]) {
      const pricePerUnit = data[tf.priceKey] !== undefined ? Number(data[tf.priceKey]) : Number(existingTenant[tf.priceKey] || tf.defaultPrice);
      try {
        await mainPrisma.tenantSlotAddon.create({
          data: {
            tenantId: id,
            serviceType: tf.serviceType,
            quantity: 1,
            pricePerUnit,
            notes: `Super Admin activated ${tf.serviceType.toUpperCase()} feature license mid-month`
          }
        });

        // Trigger separate Mid-Month Add-on Fee Invoice
        await billingService.generateMidMonthAddonInvoice(id, {
          serviceType: tf.serviceType,
          quantity: 1,
          pricePerUnit,
          label: tf.serviceType.toUpperCase() + " Feature License"
        }).catch(err => console.error("Mid-month feature invoice generation error:", err.message));
      } catch (err) {
        console.error(`Failed to record feature addon for tenant ${id}:`, err.message);
      }
    }
  }

  // Sanitize loyalty payload keys if passed from admin frontend
  if (data.enabled !== undefined) {
    if (data.loyaltyEnabled === undefined) {
      data.loyaltyEnabled = Boolean(data.enabled);
    }
    delete data.enabled;
  }

  // If subStamps is not subscribed, enforce disabled status for stampPrograms
  if (data.subStamps === false && existingTenant.stampPrograms && Array.isArray(existingTenant.stampPrograms)) {
    data.stampPrograms = existingTenant.stampPrograms.map(sp => ({ ...sp, enabled: false }));
  } else if (!existingTenant.subStamps && data.subStamps === undefined && data.stampPrograms && Array.isArray(data.stampPrograms)) {
    data.stampPrograms = data.stampPrograms.map(sp => ({ ...sp, enabled: false }));
  }

  // If subLoyalty is not subscribed, enforce disabled status for loyaltyEnabled and POS cashier toggles
  if (data.subLoyalty === false) {
    data.loyaltyEnabled = false;
    data.loyaltyAddPoints = false;
    data.loyaltyRedeemPoints = false;
  } else if (!existingTenant.subLoyalty && data.subLoyalty === undefined) {
    if (data.loyaltyEnabled) data.loyaltyEnabled = false;
    if (data.loyaltyAddPoints) data.loyaltyAddPoints = false;
    if (data.loyaltyRedeemPoints) data.loyaltyRedeemPoints = false;
  }

  // ─── Loyalty & Stamps Configuration Audit Log ─────────────
  try {
    const auditEntries = [];

    // 1. Points configuration diffs
    const pointsDiffs = [];
    if (data.loyaltyEnabled !== undefined && Boolean(data.loyaltyEnabled) !== Boolean(existingTenant.loyaltyEnabled)) {
      pointsDiffs.push({
        field: "loyaltyEnabled",
        label: "Points Program Status",
        labelAr: "حالة برنامج النقاط",
        oldValue: existingTenant.loyaltyEnabled ? "Active" : "Inactive",
        newValue: data.loyaltyEnabled ? "Active" : "Inactive"
      });
    }
    if (data.loyaltyAddPoints !== undefined && Boolean(data.loyaltyAddPoints) !== Boolean(existingTenant.loyaltyAddPoints)) {
      pointsDiffs.push({
        field: "loyaltyAddPoints",
        label: "Award Points at POS",
        labelAr: "منح النقاط في الكاشير",
        oldValue: existingTenant.loyaltyAddPoints ? "Enabled" : "Disabled",
        newValue: data.loyaltyAddPoints ? "Enabled" : "Disabled"
      });
    }
    if (data.loyaltyRedeemPoints !== undefined && Boolean(data.loyaltyRedeemPoints) !== Boolean(existingTenant.loyaltyRedeemPoints)) {
      pointsDiffs.push({
        field: "loyaltyRedeemPoints",
        label: "Redeem Points at POS",
        labelAr: "استبدال النقاط في الكاشير",
        oldValue: existingTenant.loyaltyRedeemPoints ? "Enabled" : "Disabled",
        newValue: data.loyaltyRedeemPoints ? "Enabled" : "Disabled"
      });
    }
    if (data.loyaltyEarnRate !== undefined && Number(data.loyaltyEarnRate) !== Number(existingTenant.loyaltyEarnRate)) {
      pointsDiffs.push({
        field: "loyaltyEarnRate",
        label: "Earn Rate",
        labelAr: "معدل كسب النقاط",
        oldValue: `${Number(existingTenant.loyaltyEarnRate)} SAR = 1 pt`,
        newValue: `${Number(data.loyaltyEarnRate)} SAR = 1 pt`
      });
    }
    if (data.loyaltyEarnMode !== undefined && data.loyaltyEarnMode !== existingTenant.loyaltyEarnMode) {
      pointsDiffs.push({
        field: "loyaltyEarnMode",
        label: "Earn Calculation Mode",
        labelAr: "طريقة حساب كسب النقاط",
        oldValue: existingTenant.loyaltyEarnMode === "item" ? "Fixed per Item" : "Based on Spend",
        newValue: data.loyaltyEarnMode === "item" ? "Fixed per Item" : "Based on Spend"
      });
    }
    if (data.loyaltyRedeemRate !== undefined && Number(data.loyaltyRedeemRate) !== Number(existingTenant.loyaltyRedeemRate)) {
      pointsDiffs.push({
        field: "loyaltyRedeemRate",
        label: "Redeem Rate",
        labelAr: "معدل استبدال النقاط",
        oldValue: `${Number(existingTenant.loyaltyRedeemRate)} pts = 1 SAR`,
        newValue: `${Number(data.loyaltyRedeemRate)} pts = 1 SAR`
      });
    }
    if (data.loyaltyEligibleItemIds !== undefined) {
      const oldLen = Array.isArray(existingTenant.loyaltyEligibleItemIds) ? existingTenant.loyaltyEligibleItemIds.length : 0;
      const newLen = Array.isArray(data.loyaltyEligibleItemIds) ? data.loyaltyEligibleItemIds.length : 0;
      if (oldLen !== newLen || JSON.stringify(existingTenant.loyaltyEligibleItemIds || []) !== JSON.stringify(data.loyaltyEligibleItemIds || [])) {
        pointsDiffs.push({
          field: "loyaltyEligibleItemIds",
          label: "Eligible Items",
          labelAr: "عناصر القائمة المؤهلة",
          oldValue: `${oldLen} item(s)`,
          newValue: `${newLen} item(s)`
        });
      }
    }
    if (data.loyaltyItemPoints !== undefined) {
      const oldKeys = Object.keys(existingTenant.loyaltyItemPoints || {}).length;
      const newKeys = Object.keys(data.loyaltyItemPoints || {}).length;
      if (oldKeys !== newKeys || JSON.stringify(existingTenant.loyaltyItemPoints || {}) !== JSON.stringify(data.loyaltyItemPoints || {})) {
        pointsDiffs.push({
          field: "loyaltyItemPoints",
          label: "Item Points Rates",
          labelAr: "نقاط العناصر المخصصة",
          oldValue: `${oldKeys} configured`,
          newValue: `${newKeys} configured`
        });
      }
    }

    if (pointsDiffs.length > 0) {
      const summaryEn = pointsDiffs.map(d => `${d.label}: ${d.oldValue} → ${d.newValue}`).join(" • ");
      const summaryAr = pointsDiffs.map(d => `${d.labelAr}: ${d.oldValue} ← ${d.newValue}`).join(" • ");
      auditEntries.push({
        tenantId: id,
        tenantName: existingTenant.name,
        userId: user?.id || null,
        userName: user?.name || user?.email?.split('@')[0] || "System Admin",
        userEmail: user?.email || null,
        userRole: user?.roleName || user?.role || "ADMIN",
        programType: "POINTS",
        action: "UPDATE_POINTS",
        summary: summaryEn,
        summaryAr: summaryAr,
        details: pointsDiffs,
      });
    }

    // 2. Stamp Cards diffs
    if (data.stampPrograms !== undefined) {
      const oldList = Array.isArray(existingTenant.stampPrograms) ? existingTenant.stampPrograms : [];
      const newList = Array.isArray(data.stampPrograms) ? data.stampPrograms : [];
      const oldProg = oldList[0] || null;
      const newProg = newList[0] || null;
      const stampDiffs = [];

      if (!oldProg && newProg) {
        stampDiffs.push({
          field: "stampCardCreated",
          label: "Stamp Card Program",
          labelAr: "برنامج بطاقة الأختام",
          oldValue: "None",
          newValue: `Created (${newProg.nameEn || "Stamp Card"})`
        });
        if (newProg.requiredStamps) {
          stampDiffs.push({
            field: "requiredStamps",
            label: "Target Required Stamps",
            labelAr: "الأختام المطلوبة للمكافأة",
            oldValue: "—",
            newValue: `${newProg.requiredStamps} stamps`
          });
        }
      } else if (oldProg && !newProg) {
        stampDiffs.push({
          field: "stampCardDeleted",
          label: "Stamp Card Program",
          labelAr: "برنامج بطاقة الأختام",
          oldValue: oldProg.nameEn || "Stamp Card",
          newValue: "Deleted"
        });
      } else if (oldProg && newProg) {
        if (Boolean(oldProg.enabled) !== Boolean(newProg.enabled)) {
          stampDiffs.push({
            field: "stampEnabled",
            label: "Stamp Card Status",
            labelAr: "حالة بطاقة الأختام",
            oldValue: oldProg.enabled ? "Active" : "Inactive",
            newValue: newProg.enabled ? "Active" : "Inactive"
          });
        }
        if (Number(oldProg.requiredStamps) !== Number(newProg.requiredStamps)) {
          stampDiffs.push({
            field: "requiredStamps",
            label: "Target Required Stamps",
            labelAr: "الأختام المطلوبة للمكافأة",
            oldValue: `${oldProg.requiredStamps} stamps`,
            newValue: `${newProg.requiredStamps} stamps`
          });
        }
        if ((oldProg.nameEn || "") !== (newProg.nameEn || "")) {
          stampDiffs.push({
            field: "nameEn",
            label: "Card Name (EN)",
            labelAr: "اسم البطاقة (إنجليزي)",
            oldValue: oldProg.nameEn || "—",
            newValue: newProg.nameEn || "—"
          });
        }
        if ((oldProg.nameAr || "") !== (newProg.nameAr || "")) {
          stampDiffs.push({
            field: "nameAr",
            label: "Card Name (AR)",
            labelAr: "اسم البطاقة (عربي)",
            oldValue: oldProg.nameAr || "—",
            newValue: newProg.nameAr || "—"
          });
        }
        if ((oldProg.rewardTextEn || "") !== (newProg.rewardTextEn || "")) {
          stampDiffs.push({
            field: "rewardTextEn",
            label: "Reward Text (EN)",
            labelAr: "نص المكافأة (إنجليزي)",
            oldValue: oldProg.rewardTextEn || "—",
            newValue: newProg.rewardTextEn || "—"
          });
        }
        if ((oldProg.rewardTextAr || "") !== (newProg.rewardTextAr || "")) {
          stampDiffs.push({
            field: "rewardTextAr",
            label: "Reward Text (AR)",
            labelAr: "نص المكافأة (عربي)",
            oldValue: oldProg.rewardTextAr || "—",
            newValue: newProg.rewardTextAr || "—"
          });
        }
        if ((oldProg.cardBgColor || "") !== (newProg.cardBgColor || "")) {
          stampDiffs.push({
            field: "cardBgColor",
            label: "Card Background Color",
            labelAr: "لون خلفية البطاقة",
            oldValue: oldProg.cardBgColor || "Default",
            newValue: newProg.cardBgColor || "Default"
          });
        }
        const oldEligibleNames = Array.isArray(oldProg.eligibleItemNames) && oldProg.eligibleItemNames.length > 0 ? oldProg.eligibleItemNames.join(", ") : "All Menu Items";
        const newEligibleNames = Array.isArray(newProg.eligibleItemNames) && newProg.eligibleItemNames.length > 0 ? newProg.eligibleItemNames.join(", ") : "All Menu Items";
        if (oldEligibleNames !== newEligibleNames) {
          stampDiffs.push({
            field: "eligibleItemNames",
            label: "Eligible Reward Items",
            labelAr: "الأصناف المؤهلة للمكافأة",
            oldValue: oldEligibleNames,
            newValue: newEligibleNames
          });
        }
      }

      if (stampDiffs.length > 0) {
        const summaryEn = stampDiffs.map(d => `${d.label}: ${d.oldValue} → ${d.newValue}`).join(" • ");
        const summaryAr = stampDiffs.map(d => `${d.labelAr}: ${d.oldValue} ← ${d.newValue}`).join(" • ");
        auditEntries.push({
          tenantId: id,
          tenantName: existingTenant.name,
          userId: user?.id || null,
          userName: user?.name || user?.email?.split('@')[0] || "System Admin",
          userEmail: user?.email || null,
          userRole: user?.roleName || user?.role || "ADMIN",
          programType: "STAMPS",
          action: "UPDATE_STAMPS",
          summary: summaryEn,
          summaryAr: summaryAr,
          details: stampDiffs,
        });
      }
    }

    if (auditEntries.length > 0) {
      await mainPrisma.loyaltyAuditLog.createMany({
        data: auditEntries
      });
    }
  } catch (auditErr) {
    console.error("Failed to record loyalty audit log:", auditErr.message);
  }

  // Stamp updatedAt onto stampPrograms entries when modified
  if (Array.isArray(data.stampPrograms)) {
    const nowIso = new Date().toISOString();
    data.stampPrograms = data.stampPrograms.map((sp) => ({
      ...sp,
      updatedAt: nowIso,
    }));
  }

  // Safely persist subscriptionPaused and pager fields via raw SQL so it works even if Prisma client predates schema patch
  const hasSubscriptionPaused = data.subscriptionPaused !== undefined;
  const nextSubscriptionPaused = Boolean(data.subscriptionPaused);
  if (hasSubscriptionPaused) {
    delete data.subscriptionPaused;
  }

  const hasSubPager = data.subPager !== undefined;
  const nextSubPager = Boolean(data.subPager);
  if (hasSubPager) delete data.subPager;

  const hasPagerQuantity = data.pagerQuantity !== undefined;
  const nextPagerQuantity = Number(data.pagerQuantity || 0);
  if (hasPagerQuantity) delete data.pagerQuantity;

  const hasPricePager = data.pricePager !== undefined;
  const nextPricePager = Number(data.pricePager || 0);
  if (hasPricePager) delete data.pricePager;

  const hasCyclePager = data.cyclePager !== undefined;
  const nextCyclePager = String(data.cyclePager || "monthly");
  if (hasCyclePager) delete data.cyclePager;

  const hasFeePager = data.feePager !== undefined;
  const nextFeePager = Number(data.feePager || 0);
  if (hasFeePager) delete data.feePager;

  const hasRedeemItemIds = data.loyaltyRedeemEligibleItemIds !== undefined;
  const nextRedeemItemIds = data.loyaltyRedeemEligibleItemIds;
  if (hasRedeemItemIds) delete data.loyaltyRedeemEligibleItemIds;

  const hasRedeemItemNames = data.loyaltyRedeemEligibleItemNames !== undefined;
  const nextRedeemItemNames = data.loyaltyRedeemEligibleItemNames;
  if (hasRedeemItemNames) delete data.loyaltyRedeemEligibleItemNames;

  if (data.loyaltyEarnMode !== undefined) {
    delete data.loyaltyEarnMode;
  }
  if (data.loyaltyItemPoints !== undefined) {
    delete data.loyaltyItemPoints;
  }

  const updated = Object.keys(data).length > 0
    ? await mainPrisma.tenant.update({ where: { id }, data })
    : existingTenant;

  if (hasRedeemItemIds || hasRedeemItemNames) {
    if (hasRedeemItemIds) {
      await mainPrisma.$executeRawUnsafe(
        'UPDATE "Tenant" SET "loyaltyRedeemEligibleItemIds" = $1::jsonb WHERE id = $2',
        JSON.stringify(nextRedeemItemIds || []),
        id
      ).catch((err) => console.error("Failed updating loyaltyRedeemEligibleItemIds:", err.message));
    }
    if (hasRedeemItemNames) {
      await mainPrisma.$executeRawUnsafe(
        'UPDATE "Tenant" SET "loyaltyRedeemEligibleItemNames" = $1::jsonb WHERE id = $2',
        JSON.stringify(nextRedeemItemNames || []),
        id
      ).catch((err) => console.error("Failed updating loyaltyRedeemEligibleItemNames:", err.message));
    }
  }

  if (hasSubscriptionPaused) {
    await mainPrisma.$executeRawUnsafe(
      'UPDATE "Tenant" SET "subscriptionPaused" = $1 WHERE id = $2',
      nextSubscriptionPaused,
      id
    ).catch((err) => console.error("Failed updating subscriptionPaused:", err.message));
  }

  if (hasSubPager || hasPagerQuantity || hasPricePager || hasCyclePager || hasFeePager) {
    const sets = [];
    const vals = [];
    let idx = 1;
    if (hasSubPager) { sets.push(`"subPager" = $${idx++}`); vals.push(nextSubPager); }
    if (hasPagerQuantity) { sets.push(`"pagerQuantity" = $${idx++}`); vals.push(nextPagerQuantity); }
    if (hasPricePager) { sets.push(`"pricePager" = $${idx++}`); vals.push(nextPricePager); }
    if (hasCyclePager) { sets.push(`"cyclePager" = $${idx++}`); vals.push(nextCyclePager); }
    if (hasFeePager) { sets.push(`"feePager" = $${idx++}`); vals.push(nextFeePager); }
    vals.push(id);
    await mainPrisma.$executeRawUnsafe(
      `UPDATE "Tenant" SET ${sets.join(", ")} WHERE id = $${idx}`,
      ...vals
    ).catch((err) => console.error("Failed updating pager fields:", err.message));
  }

  return {
    ...updated,
    subscriptionPaused: hasSubscriptionPaused ? nextSubscriptionPaused : Boolean(existingTenant.subscriptionPaused),
    subPager: hasSubPager ? nextSubPager : Boolean(existingTenant.subPager),
    pagerQuantity: hasPagerQuantity ? nextPagerQuantity : Number(existingTenant.pagerQuantity || 5),
    pricePager: hasPricePager ? nextPricePager : Number(existingTenant.pricePager || 19.0),
    cyclePager: hasCyclePager ? nextCyclePager : String(existingTenant.cyclePager || "monthly"),
    feePager: hasFeePager ? nextFeePager : Number(existingTenant.feePager || 0.0),
  };
};

const remove = async (id) => {
  const tenant = await getById(id);

  if (tenant && tenant.dbUrl) {
    try {
      const urlObj = new URL(tenant.dbUrl);
      const dbName = urlObj.pathname.replace("/", "");
      // Strictly validate database identifier pattern to prevent SQL injection
      if (dbName && /^tenant_[a-zA-Z0-9_]+$/.test(dbName)) {
        const mainDbUrl = process.env.DATABASE_URL;
        const client = new Client({ connectionString: mainDbUrl });
        await client.connect();
        // Terminate existing active connections to tenant DB using parameterized query
        await client.query(
          `SELECT pg_terminate_backend(pg_stat_activity.pid)
           FROM pg_stat_activity
           WHERE pg_stat_activity.datname = $1
             AND pid <> pg_backend_pid();`,
          [dbName]
        );
        await client.query(`DROP DATABASE IF EXISTS "${dbName}";`);
        await client.end();
        console.log(`Successfully dropped physical database ${dbName} for tenant ${tenant.slug}`);
      }
    } catch (err) {
      console.error(`Failed to drop physical DB for tenant ${tenant?.slug}:`, err.message);
    }
  }

  return mainPrisma.tenant.delete({ where: { id } });
};

const getOverview = async () => {
  const tenants = await mainPrisma.tenant.findMany();

  // Parallelize tenant database stats queries across all tenants
  const tenantResults = await Promise.all(
    tenants.map(async (tenant) => {
      let ordersCount = 0;
      let revenueSum = 0;
      let locationsCount = 0;
      let usersCount = 0;

      if (tenant.dbUrl) {
        try {
          const tenantPrisma = getTenantClient(tenant.dbUrl);
          const [oCount, oSum, lCount, uCount] = await Promise.all([
            tenantPrisma.order.count().catch(() => 0),
            tenantPrisma.order.aggregate({
              where: { status: "COMPLETED" },
              _sum: { total: true }
            }).catch(() => ({ _sum: { total: 0 } })),
            tenantPrisma.branch.count().catch(() => 0),
            tenantPrisma.user.count().catch(() => 0)
          ]);

          ordersCount = oCount || 0;
          revenueSum = oSum._sum?.total || 0;
          locationsCount = lCount || 0;
          usersCount = uCount || 0;
        } catch (err) {
          console.error(`Failed to fetch stats for tenant ${tenant.slug}:`, err.message);
        }
      }

      return {
        tenant,
        ordersCount,
        revenueSum,
        locationsCount,
        usersCount
      };
    })
  );

  let totalOrders = 0;
  let totalRevenue = 0;
  let totalLocations = 0;
  let totalUsers = 0;
  const tenantsOverview = [];

  for (const r of tenantResults) {
    totalOrders += r.ordersCount;
    totalRevenue += r.revenueSum;
    totalLocations += r.locationsCount;
    totalUsers += r.usersCount;

    tenantsOverview.push({
      id: r.tenant.id,
      name: r.tenant.name,
      slug: r.tenant.slug,
      plan: r.tenant.plan || "free",
      logo: r.tenant.name.charAt(0),
      ordersThisMonth: r.ordersCount,
      revenueThisMonth: r.revenueSum,
      locationsCount: r.locationsCount,
      status: r.tenant.isActive ? "active" : "inactive"
    });
  }

  return {
    platformStats: {
      totalOrders,
      totalRevenue,
      activeTenants: tenants.filter(t => t.isActive).length,
      totalUsers
    },
    tenants: tenantsOverview,
    totalLocations
  };
};

const getSubscriptions = async () => {
  const [tenants, pausedMap] = await Promise.all([
    mainPrisma.tenant.findMany({
      orderBy: { createdAt: "desc" }
    }),
    getSubscriptionPausedMap()
  ]);

  const subsList = [];
  let totalMRR = 0;
  let expiringSoonCount = 0;
  let activeCount = 0;

  for (const tenant of tenants) {
    const isPaused = pausedMap.has(tenant.id) ? pausedMap.get(tenant.id) : Boolean(tenant.subscriptionPaused);

    // Calculate current month's active subscription range
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();

    let monthStartedAt = new Date(currentYear, currentMonth, 1);
    const tenantCreatedAt = new Date(tenant.createdAt);
    if (tenantCreatedAt > monthStartedAt) {
      monthStartedAt = tenantCreatedAt;
    }
    const monthEndsAt = new Date(currentYear, currentMonth + 1, 0, 23, 59, 59, 999);

    const startedAt = monthStartedAt;
    const endsAt = monthEndsAt;

    let branchesList = [];
    let totalActiveTables = 0;
    let totalActivePos = 0;
    let totalActiveQrCashiers = 0;
    let totalKdsDevices = 0;
    let totalCdsDevices = 0;
    let totalPagerDevices = 0;

    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      const [dbBranches, kdsCountRes, cdsCountRes, pagerCountRes] = await Promise.all([
        tenantPrisma.branch.findMany({
          select: {
            id: true,
            name: true,
            city: true,
            isOpen: true,
            createdAt: true,
            ordersEnabled: true,
            menuEnabled: true,
            tablesEnabled: true,
            staffEnabled: true,
            qrEnabled: true,
            posEnabled: true,
            kdsEnabled: true,
            cdsEnabled: true,
            pagerEnabled: true,
            appServiEnabled: true,
            tables: {
              select: {
                id: true,
                label: true,
                createdAt: true,
                expiresAt: true,
                isActive: true
              }
            },
            posDevices: {
              select: {
                id: true,
                name: true,
                createdAt: true,
                expiresAt: true,
                isActive: true
              }
            },
            qrCashiers: {
              select: {
                id: true,
                name: true,
                createdAt: true,
                isActive: true
              }
            },
            _count: {
              select: {
                tables: true,
                posDevices: true,
                staff: true,
                qrCashiers: true
              }
            }
          }
        }),
        tenantPrisma.kdsDevice.count({ where: { isActive: true } }).catch(() => 0),
        tenantPrisma.$queryRawUnsafe('SELECT COUNT(*)::int AS cnt FROM "CdsDevice" WHERE "isActive" = true').then(r => Number(r?.[0]?.cnt || 0)).catch(() => 0),
        tenantPrisma.$queryRawUnsafe('SELECT COUNT(*)::int AS cnt FROM "PagerDevice" WHERE "isActive" = true').then(r => Number(r?.[0]?.cnt || 0)).catch(() => 0),
      ]);

      totalKdsDevices = Number(kdsCountRes || 0);
      totalCdsDevices = Number(cdsCountRes || 0);
      totalPagerDevices = Number(pagerCountRes || 0);

      // Auto-inactivate tables and POS devices that expired more than 7 days ago
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      for (const branch of dbBranches) {
        for (const t of branch.tables) {
          if (t.isActive && t.expiresAt && new Date(t.expiresAt) < sevenDaysAgo) {
            await tenantPrisma.table.update({
              where: { id: t.id },
              data: { isActive: false }
            });
            t.isActive = false;
          }
        }
        for (const p of branch.posDevices) {
          if (p.isActive && p.expiresAt && new Date(p.expiresAt) < sevenDaysAgo) {
            await tenantPrisma.posDevice.update({
              where: { id: p.id },
              data: { isActive: false }
            });
            p.isActive = false;
          }
        }
      }

      branchesList = dbBranches.map(b => {
        let bStart = new Date(currentYear, currentMonth, 1);
        if (b.createdAt && new Date(b.createdAt) > bStart) {
          bStart = new Date(b.createdAt);
        }

        const mappedTables = (b.tables || []).map(t => {
          if (t.isActive !== false) totalActiveTables++;
          let tStart = new Date(currentYear, currentMonth, 1);
          if (t.createdAt && new Date(t.createdAt) > tStart) {
            tStart = new Date(t.createdAt);
          }
          return {
            ...t,
            createdAt: tStart,
            expiresAt: monthEndsAt,
          };
        });

        const mappedPosDevices = (b.posDevices || []).map(p => {
          if (p.isActive !== false) totalActivePos++;
          let pStart = new Date(currentYear, currentMonth, 1);
          if (p.createdAt && new Date(p.createdAt) > pStart) {
            pStart = new Date(p.createdAt);
          }
          return {
            ...p,
            createdAt: pStart,
            expiresAt: monthEndsAt,
          };
        });

        const mappedQrCashiers = (b.qrCashiers || []).map(q => {
          if (q.isActive !== false) totalActiveQrCashiers++;
          let qStart = new Date(currentYear, currentMonth, 1);
          if (q.createdAt && new Date(q.createdAt) > qStart) {
            qStart = new Date(q.createdAt);
          }
          return {
            ...q,
            createdAt: qStart,
            expiresAt: monthEndsAt,
          };
        });

        return {
          id: b.id,
          name: b.name,
          city: b.city || "Unknown",
          startedAt: bStart,
          endsAt: monthEndsAt,
          status: b.isOpen ? "open" : "closed",
          ordersEnabled: b.ordersEnabled,
          menuEnabled: b.menuEnabled,
          tablesEnabled: b.tablesEnabled,
          staffEnabled: b.staffEnabled,
          qrEnabled: b.qrEnabled,
          posEnabled: b.posEnabled,
          kdsEnabled: b.kdsEnabled,
          cdsEnabled: b.cdsEnabled,
          pagerEnabled: b.pagerEnabled,
          appServiEnabled: b.appServiEnabled,
          tablesCount: b._count?.tables || 0,
          posDevicesCount: b._count?.posDevices || 0,
          staffCount: b._count?.staff || 0,
          qrCashiersCount: b._count?.qrCashiers || 0,
          tables: mappedTables,
          posDevices: mappedPosDevices,
          qrCashiers: mappedQrCashiers
        };
      });
    } catch (err) {
      console.error(`Failed to fetch branches for tenant ${tenant.slug} sub:`, err.message);
    }

    let amount = 0;
    const activeFeatures = [];

    const getMonthlyEquivalent = (price, cycleKey) => {
      const p = price !== undefined && price !== null ? Number(price) : 0.0;
      const cycle = tenant[cycleKey] || tenant.billingCycle || "monthly";
      return cycle === "yearly" ? (p / 12) : p;
    };

    if (tenant.subAppServi) { amount += getMonthlyEquivalent(tenant.priceAppServi, "cycleAppServi"); activeFeatures.push("APP servi"); }
    if (tenant.subAppBrand) { amount += getMonthlyEquivalent(tenant.priceAppBrand, "cycleAppBrand"); activeFeatures.push("APP brand"); }
    if (tenant.subPos) {
      const qty = Math.max(Number(tenant.posQuantity || 0), totalActivePos);
      amount += getMonthlyEquivalent(tenant.pricePos, "cyclePos") * qty;
      activeFeatures.push("POS");
    }
    if (tenant.subQrTable) {
      const qty = Math.max(Number(tenant.qrTableQuantity || 0), totalActiveTables);
      amount += getMonthlyEquivalent(tenant.priceQrTable, "cycleQrTable") * qty;
      activeFeatures.push("QR Table");
    }
    if (tenant.subQrCashier) {
      const qty = Math.max(Number(tenant.qrCashierQuantity || 0), totalActiveQrCashiers);
      amount += getMonthlyEquivalent(tenant.priceQrCashier, "cycleQrCashier") * qty;
      activeFeatures.push("QR Cashier");
    }
    if (tenant.subKds) {
      const qty = Math.max(Number(tenant.kdsQuantity || 0), totalKdsDevices);
      amount += getMonthlyEquivalent(tenant.priceKds, "cycleKds") * qty;
      activeFeatures.push("KDS");
    }
    if (tenant.subCds) {
      const qty = Math.max(Number(tenant.cdsQuantity || 0), totalCdsDevices);
      amount += getMonthlyEquivalent(tenant.priceCds, "cycleCds") * qty;
      activeFeatures.push("CDS");
    }
    if (tenant.subPager) {
      const qty = Math.max(Number(tenant.pagerQuantity || 0), totalPagerDevices);
      amount += getMonthlyEquivalent(tenant.pricePager, "cyclePager") * qty;
      activeFeatures.push("Pager");
    }
    if (tenant.subBranch) {
      const openBranches = branchesList.filter(b => b.status === "open").length;
      const qty = Math.max(Number(tenant.branchLimit || 0), openBranches);
      amount += getMonthlyEquivalent(tenant.priceBranch, "cycleBranch") * qty;
      activeFeatures.push("Physical Branches");
    }
    if (tenant.subBrandStory) { amount += getMonthlyEquivalent(tenant.priceBrandStory, "cycleBrandStory"); activeFeatures.push("Brand Story"); }
    if (tenant.subLoyalty) { amount += getMonthlyEquivalent(tenant.priceLoyalty, "cycleLoyalty"); activeFeatures.push("Loyalty Points"); }
    if (tenant.subStamps) { amount += getMonthlyEquivalent(tenant.priceStamps, "cycleStamps"); activeFeatures.push("Digital Stamps"); }
    if (tenant.subCustomerNearStore) { amount += getMonthlyEquivalent(tenant.priceCustomerNearStore, "cycleCustomerNearStore"); activeFeatures.push("Customer Near Store"); }

    amount = parseFloat(amount.toFixed(2));
    const planName = activeFeatures.length > 0 ? activeFeatures.join(", ") : "Free";

    const isBrandActive = Boolean(tenant.isActive) && !isPaused;
    if (isBrandActive) {
      activeCount++;
      totalMRR += amount;
    }

    // Check if expiring soon (within 14 days, aligned with frontend filter)
    const remainingDays = Math.ceil((endsAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
    if (isBrandActive && remainingDays >= 0 && remainingDays <= 14) {
      expiringSoonCount++;
    }

    subsList.push({
      tenantId: tenant.id,
      tenantName: tenant.name,
      logo: tenant.name.charAt(0),
      plan: planName,
      isActive: Boolean(tenant.isActive),
      subscriptionPaused: isPaused,
      status: isBrandActive ? "active" : "canceled",
      billingCycle: tenant.billingCycle || "monthly",
      amount: amount,
      startedAt: startedAt,
      endsAt: endsAt,
      branches: branchesList,
      subAppServi: tenant.subAppServi,
      subAppBrand: tenant.subAppBrand,
      subPos: tenant.subPos,
      subQrTable: tenant.subQrTable,
      subQrCashier: tenant.subQrCashier,
      subKds: tenant.subKds,
      subCds: tenant.subCds,
      subPager: tenant.subPager,
      subBranch: tenant.subBranch,
      subBrandStory: tenant.subBrandStory,
      subLoyalty: tenant.subLoyalty,
      subStamps: tenant.subStamps,
      subCustomerNearStore: tenant.subCustomerNearStore,
      kdsQuantity: tenant.kdsQuantity,
      cdsQuantity: tenant.cdsQuantity,
      pagerQuantity: tenant.pagerQuantity,
      pricePager: tenant.pricePager,
      cyclePager: tenant.cyclePager,
      priceLoyalty: tenant.priceLoyalty,
      cycleLoyalty: tenant.cycleLoyalty,
      priceStamps: tenant.priceStamps,
      cycleStamps: tenant.cycleStamps,
      priceCustomerNearStore: tenant.priceCustomerNearStore,
      cycleCustomerNearStore: tenant.cycleCustomerNearStore,
      priceBrandStory: tenant.priceBrandStory,
      cycleBrandStory: tenant.cycleBrandStory,
      priceAppBrand: tenant.priceAppBrand,
      cycleAppBrand: tenant.cycleAppBrand,
      priceAppServi: tenant.priceAppServi,
      cycleAppServi: tenant.cycleAppServi,
    });
  }

  return {
    total: tenants.length,
    active: activeCount,
    expiringSoon: expiringSoonCount,
    mrr: parseFloat(totalMRR.toFixed(2)),
    subscriptions: subsList
  };
};

const getLoyaltyOverview = async (filters = {}) => {
  const where = {};
  if (filters.tenantId) {
    where.id = filters.tenantId;
  }
  if (filters.startDate || filters.endDate) {
    where.createdAt = {};
    if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) where.createdAt.lte = new Date(filters.endDate);
  }

  const tenants = await mainPrisma.tenant.findMany({
    where,
    orderBy: { createdAt: "desc" }
  });

  const appUserWhere = {};
  if (filters.startDate || filters.endDate) {
    appUserWhere.createdAt = {};
    if (filters.startDate) appUserWhere.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) appUserWhere.createdAt.lte = new Date(filters.endDate);
  }
  const totalMembers = await mainPrisma.appUser.count({ where: appUserWhere });

  const rawRedeemRows = await mainPrisma.$queryRawUnsafe(
    'SELECT id, "loyaltyRedeemEligibleItemIds", "loyaltyRedeemEligibleItemNames" FROM "Tenant"'
  ).catch(() => []);
  const redeemMap = new Map();
  if (Array.isArray(rawRedeemRows)) {
    for (const r of rawRedeemRows) {
      redeemMap.set(r.id, {
        ids: Array.isArray(r.loyaltyRedeemEligibleItemIds) ? r.loyaltyRedeemEligibleItemIds : [],
        names: Array.isArray(r.loyaltyRedeemEligibleItemNames) ? r.loyaltyRedeemEligibleItemNames : [],
      });
    }
  }

  const programs = [];
  let totalRedemptions = 0;

  for (const tenant of tenants) {
    const redeemInfo = redeemMap.get(tenant.id) || { ids: [], names: [] };
    let membersCount = 0;
    let redemptionsCount = 0;

    try {
      const txCountWhere = { tenantId: tenant.id };
      if (filters.startDate || filters.endDate) {
        txCountWhere.createdAt = {};
        if (filters.startDate) txCountWhere.createdAt.gte = new Date(filters.startDate);
        if (filters.endDate) txCountWhere.createdAt.lte = new Date(filters.endDate);
      }
      const uniqueWallets = await mainPrisma.walletTransaction.groupBy({
        by: ['walletId'],
        where: txCountWhere
      });
      membersCount = uniqueWallets.length;

      const txWhere = { points: { lt: 0 }, tenantId: tenant.id };
      if (filters.startDate || filters.endDate) {
        txWhere.createdAt = {};
        if (filters.startDate) txWhere.createdAt.gte = new Date(filters.startDate);
        if (filters.endDate) txWhere.createdAt.lte = new Date(filters.endDate);
      }

      // Count redemptions: WalletTransaction table in main registry
      redemptionsCount = await mainPrisma.walletTransaction.count({
        where: txWhere
      });
    } catch (err) {
      console.error(`Failed to fetch loyalty stats for tenant ${tenant.slug}:`, err.message);
    }

    totalRedemptions += redemptionsCount;

    programs.push({
      id: tenant.id,
      tenantName: tenant.name,
      slug: tenant.slug,
      enabled: (tenant.subLoyalty ? tenant.loyaltyEnabled : false),
      subLoyalty: tenant.subLoyalty || false,
      subStamps: tenant.subStamps || false,
      loyaltyAddPoints: tenant.subLoyalty ? (tenant.loyaltyAddPoints !== false) : false,
      loyaltyRedeemPoints: tenant.subLoyalty ? (tenant.loyaltyRedeemPoints !== false) : false,
      earnRate: tenant.loyaltyEarnRate,
      loyaltyEarnMode: tenant.loyaltyEarnMode || "spend",
      redeemRate: tenant.loyaltyRedeemRate,
      loyaltyEligibleItemIds: Array.isArray(tenant.loyaltyEligibleItemIds) ? tenant.loyaltyEligibleItemIds : [],
      loyaltyEligibleItemNames: Array.isArray(tenant.loyaltyEligibleItemNames) ? tenant.loyaltyEligibleItemNames : [],
      loyaltyRedeemEligibleItemIds: redeemInfo.ids,
      loyaltyRedeemEligibleItemNames: redeemInfo.names,
      loyaltyItemPoints: tenant.loyaltyItemPoints || {},
      stampPrograms: (tenant.stampPrograms || []).map(sp => ({
        ...sp,
        enabled: tenant.subStamps ? sp.enabled : false
      })),
      membersCount,
      redemptions: redemptionsCount,
      type: "points"
    });
  }

  return {
    totalMembers,
    totalRedemptions,
    programs
  };
};

const getInvoices = async (filters = {}) => {
  const where = {};
  if (filters.startDate || filters.endDate) {
    where.createdAt = {};
    if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) where.createdAt.lte = new Date(filters.endDate);
  }

  const tenants = await mainPrisma.tenant.findMany({
    where,
    include: { slotAddons: true },
    orderBy: { createdAt: "desc" }
  });

  const dbInvoices = await mainPrisma.tenantInvoice.findMany({
    include: {
      tenant: { select: { id: true, name: true, slug: true } },
      payments: { orderBy: { createdAt: "desc" } }
    }
  }).catch(() => []);
  const dbInvoiceMap = new Map();
  for (const inv of dbInvoices) {
    dbInvoiceMap.set(inv.id, inv);
  }

  const invoices = [];

  const getDaysActiveInMonth = (startDate, endDate, year, month) => {
    const monthStart = new Date(year, month, 1);
    const monthEnd = new Date(year, month + 1, 0, 23, 59, 59, 999);
    const totalDays = new Date(year, month + 1, 0).getDate();

    const activeStart = new Date(Math.max(monthStart.getTime(), startDate.getTime()));
    const cycleEnd = new Date(Math.min(monthEnd.getTime(), endDate.getTime()));

    if (activeStart > cycleEnd) {
      return { daysActive: 0, cycleActiveDays: 0, remainingDays: 0, totalDays, period: "" };
    }

    // Convert to midnight calendar dates to eliminate time-of-day skew
    const startDay = new Date(activeStart.getFullYear(), activeStart.getMonth(), activeStart.getDate());
    const cycleEndDay = new Date(cycleEnd.getFullYear(), cycleEnd.getMonth(), cycleEnd.getDate());

    const cycleDiffDays = Math.round((cycleEndDay.getTime() - startDay.getTime()) / (24 * 60 * 60 * 1000)) + 1;
    const cycleActiveDays = Math.min(totalDays, Math.max(1, startDay.getDate() === 1 ? totalDays : cycleDiffDays));

    const now = new Date();
    const isCurrentMonth = (year === now.getFullYear() && month === now.getMonth());

    const todayDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    let remainingDays = 0;
    if (isCurrentMonth) {
      if (todayDay <= cycleEndDay) {
        remainingDays = Math.max(0, Math.round((cycleEndDay.getTime() - todayDay.getTime()) / (24 * 60 * 60 * 1000)) + 1);
      } else {
        remainingDays = 0;
      }
    } else if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth())) {
      remainingDays = 0;
    } else {
      remainingDays = cycleActiveDays;
    }

    const startStr = activeStart.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const endStr = cycleEnd.toLocaleDateString("en-US", { month: "short", day: "numeric" });

    return {
      daysActive: remainingDays,
      cycleActiveDays,
      remainingDays,
      totalDays,
      period: `${startStr} - ${endStr}`
    };
  };

  for (const tenant of tenants) {
    // 1. Fetch branches and registered devices from tenant DB
    let dbBranches = [];
    let dbPosDevices = [];
    let dbKdsDevices = [];
    let dbTables = [];
    let dbQrCashiers = [];
    let dbCdsDevices = [];

    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      dbBranches = await tenantPrisma.branch.findMany({
        select: {
          id: true,
          name: true,
          createdAt: true,
          tablesEnabled: true,
          posEnabled: true,
          qrEnabled: true,
          kdsEnabled: true,
          cdsEnabled: true,
          appServiEnabled: true,
          tablesSubscribedAt: true,
          posSubscribedAt: true,
          qrSubscribedAt: true,
          kdsSubscribedAt: true,
          cdsSubscribedAt: true,
          appServiSubscribedAt: true
        }
      });
      dbPosDevices = await tenantPrisma.posDevice.findMany({ include: { branch: true }, orderBy: { createdAt: "asc" } }).catch(() => []);
      dbKdsDevices = await tenantPrisma.kdsDevice.findMany({ include: { branch: true }, orderBy: { createdAt: "asc" } }).catch(() => []);
      dbTables = await tenantPrisma.table.findMany({ include: { branch: true }, orderBy: { createdAt: "asc" } }).catch(() => []);
      dbQrCashiers = await tenantPrisma.qrCashier.findMany({ include: { branch: true }, orderBy: { createdAt: "asc" } }).catch(() => []);
      dbCdsDevices = tenantPrisma.cdsDevice ? await tenantPrisma.cdsDevice.findMany({ include: { branch: true }, orderBy: { createdAt: "asc" } }).catch(() => []) : [];
    } catch (err) {
      console.error(`Failed to fetch devices for tenant ${tenant.slug} in getInvoices:`, err.message);
    }

    // 2. Loop through calendar months since signup
    const startedAt = tenant.createdAt;
    const now = new Date();

    let currentYear = startedAt.getFullYear();
    let currentMonth = startedAt.getMonth();

    const targetYear = now.getFullYear();
    const targetMonth = now.getMonth();

    while (currentYear < targetYear || (currentYear === targetYear && currentMonth <= targetMonth)) {
      const monthStart = new Date(currentYear, currentMonth, 1);
      const monthEnd = new Date(currentYear, currentMonth + 1, 0, 23, 59, 59, 999);
      const currentMonthEnd = monthEnd;

      let invoiceAmount = 0;
      const globalServices = [];
      const branchBreakdowns = [];

      // A. Global & Slot-based Subscription Services
      const globalServiceConfigs = [
        { flag: "subAppServi", priceKey: "priceAppServi", cycleKey: "cycleAppServi", defaultPrice: 0.0, label: "App Servi License", isSlot: false, typeKey: "app_servi" },
        { flag: "subAppBrand", priceKey: "priceAppBrand", cycleKey: "cycleAppBrand", defaultPrice: 0.0, label: "App Brand License", isSlot: false, typeKey: "app_brand" },
        { flag: "subPos", qtyKey: "posQuantity", priceKey: "pricePos", cycleKey: "cyclePos", defaultPrice: 0.0, label: "POS Terminal", isSlot: true, typeKey: "pos" },
        { flag: "subQrTable", qtyKey: "qrTableQuantity", priceKey: "priceQrTable", cycleKey: "cycleQrTable", defaultPrice: 0.0, label: "QR Table Dining", isSlot: true, typeKey: "qr_table" },
        { flag: "subQrCashier", qtyKey: "qrCashierQuantity", priceKey: "priceQrCashier", cycleKey: "cycleQrCashier", defaultPrice: 0.0, label: "QR Cashier Counter", isSlot: true, typeKey: "qr_cashier" },
        { flag: "subKds", qtyKey: "kdsQuantity", priceKey: "priceKds", cycleKey: "cycleKds", defaultPrice: 0.0, label: "KDS Kitchen Screen", isSlot: true, typeKey: "kds" },
        { flag: "subCds", qtyKey: "cdsQuantity", priceKey: "priceCds", cycleKey: "cycleCds", defaultPrice: 0.0, label: "CDS Customer Display", isSlot: true, typeKey: "cds" },
        { flag: "subPager", qtyKey: "pagerQuantity", priceKey: "pricePager", cycleKey: "cyclePager", defaultPrice: 19.0, label: "Pager Devices", isSlot: true, typeKey: "pager" },
        { flag: "subBranch", qtyKey: "branchLimit", priceKey: "priceBranch", cycleKey: "cycleBranch", defaultPrice: 0.0, label: "Branch Location", isSlot: true, typeKey: "branch" },
        { flag: "subBrandStory", priceKey: "priceBrandStory", cycleKey: "cycleBrandStory", defaultPrice: 0.0, label: "Brand Story Feature", isSlot: false, typeKey: "brand_story" },
        { flag: "subLoyalty", priceKey: "priceLoyalty", cycleKey: "cycleLoyalty", defaultPrice: 0.0, label: "Loyalty Points Program", isSlot: false, typeKey: "loyalty" },
        { flag: "subStamps", priceKey: "priceStamps", cycleKey: "cycleStamps", defaultPrice: 0.0, label: "Digital Stamps Program", isSlot: false, typeKey: "stamps" },
        { flag: "subCustomerNearStore", priceKey: "priceCustomerNearStore", cycleKey: "cycleCustomerNearStore", defaultPrice: 0.0, label: "Customer Near Store", isSlot: false, typeKey: "customer_near_store" },
      ];

      // Track base slot counts to align add-on slots with remaining registered devices
      const baseSlotCounts = {};

      for (const gsvc of globalServiceConfigs) {
        if (tenant[gsvc.flag]) {
          const featureAddon = (tenant.slotAddons || [])
            .filter(a => a.serviceType.toLowerCase() === gsvc.typeKey)
            .sort((a, b) => new Date(a.addedAt).getTime() - new Date(b.addedAt).getTime())[0];

          const featureSubscribedAt = featureAddon ? new Date(featureAddon.addedAt) : tenant.createdAt;
          const { daysActive, cycleActiveDays, remainingDays, totalDays, period } = getDaysActiveInMonth(featureSubscribedAt, currentMonthEnd, currentYear, currentMonth);

          if (cycleActiveDays > 0 || daysActive > 0) {
            const unitPrice = tenant[gsvc.priceKey] !== undefined && tenant[gsvc.priceKey] !== null ? Number(tenant[gsvc.priceKey]) : gsvc.defaultPrice;
            const serviceCycle = tenant[gsvc.cycleKey] || tenant.billingCycle || "monthly";
            const isYearly = String(serviceCycle).toLowerCase() === "yearly";

            // Monthly base price for monthly invoice calculations
            const effectiveMonthlyPrice = isYearly ? (unitPrice / 12) : unitPrice;
            
            // Subtract mid-month add-ons added in this month to get initial base slots
            const monthAddonQty = (tenant.slotAddons || [])
              .filter(a => {
                const d = new Date(a.addedAt);
                return a.serviceType.toLowerCase() === gsvc.typeKey && d.getFullYear() === currentYear && d.getMonth() === currentMonth;
              })
              .reduce((sum, a) => sum + Number(a.quantity || 0), 0);

            let yearlyDaysActive = daysActive;
            let yearlyDaysRemaining = 365 - daysActive;
            let yearlyPeriod = period;
            let yearlyTotalDays = 365;
            if (isYearly) {
              const subStart = featureSubscribedAt;
              const calendarYearEnd = new Date(currentYear, 11, 31, 23, 59, 59, 999);
              const activeStart = new Date(Math.max(new Date(currentYear, 0, 1).getTime(), subStart.getTime()));
              
              const totalMs = Math.max(0, calendarYearEnd.getTime() - activeStart.getTime());
              yearlyTotalDays = Math.max(1, Math.ceil(totalMs / (24 * 60 * 60 * 1000)));

              const remainingMs = Math.max(0, calendarYearEnd.getTime() - now.getTime());
              yearlyDaysRemaining = Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
              yearlyDaysActive = Math.max(0, yearlyTotalDays - yearlyDaysRemaining);

              const startStr = activeStart.toLocaleDateString("en-US", { month: "short", day: "numeric" });
              const endStr = calendarYearEnd.toLocaleDateString("en-US", { month: "short", day: "numeric" });
              yearlyPeriod = `${startStr} - ${endStr}`;
            }

            if (gsvc.isSlot) {
              let regDevices = [];
              if (gsvc.typeKey === "pos") regDevices = dbPosDevices;
              else if (gsvc.typeKey === "kds") regDevices = dbKdsDevices;
              else if (gsvc.typeKey === "qr_table") regDevices = dbTables;
              else if (gsvc.typeKey === "qr_cashier") regDevices = dbQrCashiers;
              else if (gsvc.typeKey === "cds") regDevices = dbCdsDevices;

              const rawCurrentQty = Math.max(Number(tenant[gsvc.qtyKey] || 0), regDevices.length);
              const quantity = Math.max(0, rawCurrentQty - monthAddonQty);
              baseSlotCounts[gsvc.typeKey] = quantity;

              const typeAddons = (tenant.slotAddons || [])
                .filter(a => a.serviceType.toLowerCase() === gsvc.typeKey)
                .sort((a, b) => new Date(a.addedAt).getTime() - new Date(b.addedAt).getTime());

              const slotPriceRecords = [];
              for (const addon of typeAddons) {
                const q = Number(addon.quantity || 1);
                for (let k = 0; k < q; k++) {
                  slotPriceRecords.push({
                    pricePerUnit: Number(addon.pricePerUnit),
                    addedAt: new Date(addon.addedAt)
                  });
                }
              }

              for (let i = 0; i < quantity; i++) {
                const slotRecord = slotPriceRecords[i] || null;
                const slotUnitPrice = slotRecord ? slotRecord.pricePerUnit : unitPrice;
                const slotMonthlyPrice = isYearly ? (slotUnitPrice / 12) : slotUnitPrice;

                const singleCost = slotMonthlyPrice * (cycleActiveDays / totalDays);
                const assigned = regDevices[i] || null;
                const isSlotCanceled = assigned ? assigned.isActive === false : (i >= Number(tenant[gsvc.qtyKey] || 0));
                const itemCharge = isSlotCanceled ? 0.0 : parseFloat(singleCost.toFixed(2));
                if (!isSlotCanceled) {
                  invoiceAmount += itemCharge;
                }

                globalServices.push({
                  id: `${gsvc.typeKey}_slot_${i + 1}`,
                  typeKey: gsvc.typeKey,
                  isSlot: true,
                  slotIndex: i + 1,
                  name: `${gsvc.label} Slot #${i + 1}`,
                  isCanceled: isSlotCanceled,
                  assignedDevice: assigned ? {
                    id: assigned.id,
                    name: assigned.name || assigned.label || `Device #${i + 1}`,
                    deviceKey: assigned.deviceKey || null,
                    branchName: assigned.branch?.name || "Main Branch",
                    isActive: assigned.isActive ?? true,
                  } : null,
                  price: slotUnitPrice,
                  billingCycle: serviceCycle,
                  isYearly,
                  monthlyTotal: parseFloat(slotMonthlyPrice.toFixed(2)),
                  amount: itemCharge,
                  quantity: 1,
                  daysActive: remainingDays,
                  cycleActiveDays,
                  remainingDays,
                  totalDays,
                  yearlyDaysActive,
                  yearlyTotalDays: isYearly ? yearlyTotalDays : 365,
                  yearlyDaysRemaining,
                  period: isYearly ? yearlyPeriod : period,
                  prorated: cycleActiveDays < totalDays
                });
              }
            } else {
              const monthlyPrice = effectiveMonthlyPrice;
              const cost = monthlyPrice * (cycleActiveDays / totalDays);

              invoiceAmount += cost;
              globalServices.push({
                id: `${gsvc.typeKey}_license`,
                typeKey: gsvc.typeKey,
                isSlot: false,
                slotIndex: 1,
                name: gsvc.label,
                isCanceled: false,
                price: unitPrice,
                billingCycle: serviceCycle,
                isYearly,
                monthlyTotal: parseFloat(monthlyPrice.toFixed(2)),
                amount: parseFloat(cost.toFixed(2)),
                quantity: 1,
                daysActive: remainingDays,
                cycleActiveDays,
                remainingDays,
                totalDays,
                yearlyDaysActive,
                yearlyTotalDays: isYearly ? yearlyTotalDays : 365,
                yearlyDaysRemaining,
                period: isYearly ? yearlyPeriod : period,
                prorated: cycleActiveDays < totalDays
              });
            }
          }
        }
      }

      // Mid-month Slot Add-ons are billed separately as dedicated MID_MONTH_ADDON invoices per Rule 2.
      // They are NOT re-injected into the 1st-of-month recurring invoice to prevent double-billing and preserve past invoice integrity.

      // B. Branch-level services
      for (const branch of dbBranches) {
        if (new Date(branch.createdAt) > currentMonthEnd) continue;

        const servicesList = [];
        let branchTotal = 0;

        // I. Branch Base Fee (if subBranch is enabled on tenant level)
        if (tenant.subBranch) {
          const { daysActive, cycleActiveDays, remainingDays, totalDays, period } = getDaysActiveInMonth(branch.createdAt, currentMonthEnd, currentYear, currentMonth);
          if (cycleActiveDays > 0 || daysActive > 0) {
            const price = tenant.priceBranch !== undefined ? tenant.priceBranch : 19.0;
            const cost = price * (cycleActiveDays / totalDays);
            branchTotal += cost;
            servicesList.push({
              name: "Branch Base Fee",
              price,
              amount: parseFloat(cost.toFixed(2)),
              daysActive: remainingDays,
              cycleActiveDays,
              remainingDays,
              totalDays,
              period,
              prorated: cycleActiveDays < totalDays
            });
          }
        }

        // II. Branch Feature Toggles are enabled/disabled per branch, but slot pricing is managed globally in Section A to prevent double-billing.

        if (servicesList.length > 0) {
          invoiceAmount += branchTotal;
          branchBreakdowns.push({
            branchId: branch.id,
            branchName: branch.name,
            total: parseFloat(branchTotal.toFixed(2)),
            services: servicesList
          });
        }
      }

      // C. Service Transaction Fees breakdown (calculates total fees based on transaction rates set in tenant configuration)
      let periodOrders = [];
      try {
        periodOrders = await mainPrisma.aggregatedOrder.findMany({
          where: {
            tenantId: tenant.id,
            createdAt: { gte: monthStart, lte: currentMonthEnd },
            status: "COMPLETED"
          }
        });
      } catch (err) {
        console.error(`Failed to fetch orders for fee calculation for tenant ${tenant.slug}:`, err.message);
      }

      const feeConfigs = [
        { key: "feeAppServi", label: "APP servi", sourceMatch: (o) => o.source === "app" },
        { key: "feeAppBrand", label: "APP brand", sourceMatch: (o) => o.source === "app_brand" || o.type === "DELIVERY" },
        { key: "feePos", label: "POS Integration", sourceMatch: (o) => o.source === "pos" },
        { key: "feeQrTable", label: "QR Table Dining", sourceMatch: (o) => o.source === "qr_table" },
        { key: "feeQrCashier", label: "QR Cashier", sourceMatch: (o) => o.source === "qr_cashier" },
        { key: "feeKds", label: "KDS Screen", sourceMatch: (o) => o.source === "kds" },
        { key: "feeCds", label: "CDS Screen", sourceMatch: (o) => o.source === "cds" },
        { key: "feeBranch", label: "Physical Branches", sourceMatch: (o) => false }
      ];

      const transactionFeesList = [];
      let totalTransactionFees = 0;

      for (const fc of feeConfigs) {
        const defaultRate = tenant[fc.key] !== undefined && tenant[fc.key] !== null ? Number(tenant[fc.key]) : 0.0;
        const matchingOrders = periodOrders.filter(fc.sourceMatch);
        const salesVolume = matchingOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);
        const feeAmount = matchingOrders.reduce((sum, o) => {
          const effectiveRate = (o.feeRate !== undefined && o.feeRate !== null && !isNaN(Number(o.feeRate)))
            ? Number(o.feeRate)
            : defaultRate;
          return sum + (Number(o.total || 0) * (effectiveRate / 100));
        }, 0);

        if (defaultRate > 0 || matchingOrders.length > 0 || fc.key === "feeAppServi" || fc.key === "feeAppBrand" || fc.key === "feePos") {
          totalTransactionFees += feeAmount;
          transactionFeesList.push({
            name: fc.label,
            feeRate: defaultRate,
            ordersCount: matchingOrders.length,
            salesVolume: parseFloat(salesVolume.toFixed(2)),
            feeAmount: parseFloat(feeAmount.toFixed(2))
          });
        }
      }

      // Only generate invoice if there are active features/services
      const activeFeatures = [];
      if (tenant.subAppServi) activeFeatures.push("APP servi");
      if (tenant.subAppBrand) activeFeatures.push("APP brand");
      if (tenant.subPos) activeFeatures.push("POS");
      if (tenant.subQrTable) activeFeatures.push("QR Table");
      if (tenant.subQrCashier) activeFeatures.push("QR Cashier");
      if (tenant.subKds) activeFeatures.push("KDS");
      if (tenant.subCds) activeFeatures.push("CDS");
      if (tenant.subPager) activeFeatures.push("Pager");
      if (tenant.subBranch) activeFeatures.push("Physical Branches");
      if (tenant.subBrandStory) activeFeatures.push("Brand Story");
      if (tenant.subLoyalty) activeFeatures.push("Loyalty Points");
      if (tenant.subStamps) activeFeatures.push("Digital Stamps");
      if (tenant.subCustomerNearStore) activeFeatures.push("Customer Near Store");
      const planName = activeFeatures.length > 0 ? activeFeatures.join(", ") : "Free";

      const startPeriodStr = new Date(Math.max(monthStart.getTime(), startedAt.getTime())).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      const endPeriodStr = currentMonthEnd.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

      const invoiceDate = new Date(currentYear, currentMonth, 1);
      let match = true;
      if (filters.startDate && invoiceDate < new Date(filters.startDate)) match = false;
      if (filters.endDate && invoiceDate > new Date(filters.endDate)) match = false;

      if (match) {
        const totalBilledAmount = invoiceAmount + totalTransactionFees;
        const baseId = `INV-${tenant.slug.toUpperCase()}-${currentYear}${String(currentMonth + 1).padStart(2, "0")}`;
        const subInvoiceId = `${baseId}-SUB`;
        const feeInvoiceId = `${baseId}-FEES`;

        const subRecord = dbInvoiceMap.get(subInvoiceId);
        const feeRecord = dbInvoiceMap.get(feeInvoiceId);

        const subStatus = subRecord
          ? (subRecord.status === "PAID" ? "paid" : (subRecord.status === "PAYMENT_FAILED" ? "overdue" : "pending"))
          : (tenant.isActive ? "paid" : "overdue");

        const feeStatus = feeRecord
          ? (feeRecord.status === "PAID" ? "paid" : (feeRecord.status === "PAYMENT_FAILED" ? "overdue" : "pending"))
          : (tenant.isActive ? "paid" : "overdue");

        const overallStatus = (subStatus === "overdue" || feeStatus === "overdue")
          ? "overdue"
          : (subStatus === "paid" && feeStatus === "paid" ? "paid" : "pending");

        invoices.push({
          id: baseId,
          type: "SUBSCRIPTION_MONTHLY",
          subInvoiceId,
          feeInvoiceId,
          tenantId: tenant.id,
          tenantName: tenant.name,
          plan: planName,
          period: `${startPeriodStr} - ${endPeriodStr}`,
          amount: parseFloat(totalBilledAmount.toFixed(2)),
          subscriptionAmount: parseFloat(invoiceAmount.toFixed(2)),
          status: overallStatus,
          subStatus,
          feeStatus,
          subDbStatus: subRecord?.status || null,
          feeDbStatus: feeRecord?.status || null,
          dbStatus: subRecord?.status || feeRecord?.status || null,
          autoPaymentAttempts: subRecord?.autoPaymentAttempts ?? feeRecord?.autoPaymentAttempts ?? 0,
          allowManualPayment: subRecord?.allowManualPayment || feeRecord?.allowManualPayment || false,
          nextRetryAt: subRecord?.nextRetryAt || feeRecord?.nextRetryAt || null,
          lastPaymentError: subRecord?.lastPaymentError || feeRecord?.lastPaymentError || null,
          subAutoPaymentAttempts: subRecord?.autoPaymentAttempts ?? 0,
          subAllowManualPayment: subRecord?.allowManualPayment ?? false,
          subNextRetryAt: subRecord?.nextRetryAt ?? null,
          subLastPaymentError: subRecord?.lastPaymentError ?? null,
          feeAutoPaymentAttempts: feeRecord?.autoPaymentAttempts ?? 0,
          feeAllowManualPayment: feeRecord?.allowManualPayment ?? false,
          feeNextRetryAt: feeRecord?.nextRetryAt ?? null,
          feeLastPaymentError: feeRecord?.lastPaymentError ?? null,
          createdAt: new Date(currentYear, currentMonth, 1),
          breakdown: {
            globalServices,
            branches: branchBreakdowns,
            transactionFees: transactionFeesList,
            totalTransactionFees: parseFloat(totalTransactionFees.toFixed(2))
          },
          payments: [...(subRecord?.payments || []), ...(feeRecord?.payments || [])]
        });
      }

      currentMonth++;
      if (currentMonth > 11) {
        currentMonth = 0;
        currentYear++;
      }
    }
  }

  // Also include mid-month add-on invoices from DB
  const addonInvoices = dbInvoices.filter(i => i.type === "MID_MONTH_ADDON");
  for (const addInv of addonInvoices) {
    if (filters.startDate && new Date(addInv.createdAt) < new Date(filters.startDate)) continue;
    if (filters.endDate && new Date(addInv.createdAt) > new Date(filters.endDate)) continue;
    const startStr = new Date(addInv.periodStart).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    const endStr = new Date(addInv.periodEnd).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    const rawBreakdown = addInv.breakdown || {};
    const normGlobalServices = (rawBreakdown.globalServices || []).map((s, idx) => {
      const unitPrice = s.price !== undefined ? Number(s.price) : (s.unitPrice !== undefined ? Number(s.unitPrice) : 0);
      const amount = s.amount !== undefined ? Number(s.amount) : (s.total !== undefined ? Number(s.total) : 0);
      return {
        id: s.id || `addon_svc_${idx}`,
        name: s.name || s.serviceType || "Add-on Service",
        typeKey: s.typeKey || (s.serviceType || "svc").toLowerCase(),
        isSlot: true,
        slotIndex: idx + 1,
        price: unitPrice,
        unitPrice,
        amount,
        total: amount,
        quantity: s.quantity || 1,
        daysActive: s.daysActive || s.proratedDays || s.remainingDays || 1,
        remainingDays: s.remainingDays || s.proratedDays || 1,
        totalDays: s.totalDays || 30,
        period: s.period || `${startStr} - ${endStr}`,
        prorated: true
      };
    });

    invoices.push({
      id: addInv.id,
      type: addInv.type || "MID_MONTH_ADDON",
      subInvoiceId: addInv.id,
      tenantId: addInv.tenantId,
      tenantName: addInv.tenant?.name || "Brand",
      plan: addInv.title,
      period: `${startStr} - ${endStr}`,
      amount: addInv.amount,
      subscriptionAmount: addInv.subtotal,
      status: addInv.status === "PAID" ? "paid" : (addInv.status === "PAYMENT_FAILED" ? "overdue" : "pending"),
      subStatus: addInv.status === "PAID" ? "paid" : "overdue",
      feeStatus: "paid",
      dbStatus: addInv.status,
      subDbStatus: addInv.status,
      autoPaymentAttempts: addInv.autoPaymentAttempts,
      subAutoPaymentAttempts: addInv.autoPaymentAttempts,
      allowManualPayment: addInv.allowManualPayment,
      subAllowManualPayment: addInv.allowManualPayment,
      nextRetryAt: addInv.nextRetryAt,
      subNextRetryAt: addInv.nextRetryAt,
      lastPaymentError: addInv.lastPaymentError,
      subLastPaymentError: addInv.lastPaymentError,
      createdAt: addInv.createdAt,
      breakdown: {
        ...rawBreakdown,
        globalServices: normGlobalServices,
        branches: rawBreakdown.branches || [],
        transactionFees: rawBreakdown.transactionFees || []
      },
      payments: addInv.payments || []
    });
  }

  // Sort invoices by date descending
  invoices.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  return invoices;
};

const getSuperAdminOrders = async ({ tenantId, startDate, endDate, status, page = 1, limit = 20 }) => {
  // Directly query aggregatedOrder registry for instant response; orders sync in real time via order lifecycle hooks

  const where = {};
  if (status) where.status = status;
  if (tenantId) {
    if (typeof tenantId === "string" && tenantId.includes(",")) {
      where.tenantId = { in: tenantId.split(",").map(t => t.trim()) };
    } else if (Array.isArray(tenantId)) {
      where.tenantId = { in: tenantId };
    } else {
      where.tenantId = tenantId;
    }
  }

  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      where.createdAt.lte = end;
    }
  }

  const skip = (page - 1) * limit;
  const [total, orders] = await Promise.all([
    mainPrisma.aggregatedOrder.count({ where }),
    mainPrisma.aggregatedOrder.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: { tenant: true }
    })
  ]);

  const formattedOrders = orders.map((order) => {
    const resolvedFee = (order.feeRate !== undefined && order.feeRate !== null && !isNaN(Number(order.feeRate)))
      ? Number(order.feeRate)
      : resolveTenantFeeRate(order.tenant, order.source);

    let resolvedTotal = Number(order.total || 0);
    // If order.items is available and order.total is equal to items subtotal without VAT, ensure total includes 15% VAT
    if (Array.isArray(order.items) && order.items.length > 0) {
      const itemsSubtotal = order.items.reduce((sum, i) => sum + (Number(i.price || 0) * Number(i.quantity || 1)), 0);
      if (itemsSubtotal > 0 && Math.abs(resolvedTotal - itemsSubtotal) < 0.15) {
        resolvedTotal = Number((itemsSubtotal * 1.15).toFixed(2));
      }
    }

    return {
      ...order,
      total: resolvedTotal,
      feeRate: resolvedFee
    };
  });

  return {
    total,
    orders: formattedOrders,
    page,
    limit
  };
};

const resolveTenantFeeRate = (tenant, source) => {
  if (!tenant) return 0.0;
  const src = (source || "pos").toLowerCase();
  if (src === "app") return Number(tenant.feeAppServi !== undefined && tenant.feeAppServi !== null ? tenant.feeAppServi : 0.0);
  if (src === "app_brand") return Number(tenant.feeAppBrand !== undefined && tenant.feeAppBrand !== null ? tenant.feeAppBrand : 0.0);
  if (src === "pos") return Number(tenant.feePos !== undefined && tenant.feePos !== null ? tenant.feePos : 0.0);
  if (src === "qr_table") return Number(tenant.feeQrTable !== undefined && tenant.feeQrTable !== null ? tenant.feeQrTable : 0.0);
  if (src === "qr_cashier") return Number(tenant.feeQrCashier !== undefined && tenant.feeQrCashier !== null ? tenant.feeQrCashier : 0.0);
  if (src === "kds") return Number(tenant.feeKds !== undefined && tenant.feeKds !== null ? tenant.feeKds : 0.0);
  if (src === "cds") return Number(tenant.feeCds !== undefined && tenant.feeCds !== null ? tenant.feeCds : 0.0);
  return 0.0;
};

const resolveCustomerName = (order, appUsersMap = null) => {
  if (order.notes) {
    const match = order.notes.match(/Customer:\s*([^|]+)/i);
    if (match && match[1].trim()) return match[1].trim();
  }
  if (order.customerId) {
    if (appUsersMap && appUsersMap.has(order.customerId)) {
      const u = appUsersMap.get(order.customerId);
      if (u) return u.name || u.phone || "Customer Walk-in";
    }
  }
  if (order.customerPhone) return order.customerPhone;
  return "Customer Walk-in";
};

let isSyncAllInProgress = false;
let lastSyncAllTimestamp = 0;

const syncAllTenantOrders = async (options = {}) => {
  const { force = false, recentOnly = true } = options;
  const now = Date.now();

  // Guard against concurrent executions or excessive triggers
  if (isSyncAllInProgress) {
    console.log("[ORDER SYNC] Sync is already running in background. Skipping duplicate trigger.");
    return { skipped: true, reason: "in_progress" };
  }
  if (!force && (now - lastSyncAllTimestamp < 3 * 60 * 1000)) {
    return { skipped: true, reason: "throttled" };
  }

  isSyncAllInProgress = true;
  lastSyncAllTimestamp = now;
  console.log("🔄 Starting aggregated orders synchronization...");

  try {
    const tenants = await mainPrisma.tenant.findMany({ where: { isActive: true } });
    let totalSynced = 0;

    for (const tenant of tenants) {
      try {
        const tenantDb = getTenantClient(tenant.dbUrl);

        // Incremental sync: unless forced, sync orders from the last 48 hours for fast performance
        const orderWhere = (recentOnly && !force)
          ? { updatedAt: { gte: new Date(now - 48 * 60 * 60 * 1000) } }
          : {};

        const orders = await tenantDb.order.findMany({
          where: orderWhere,
          include: { branch: true, items: { include: { menuItem: true } } },
          take: 500,
          orderBy: { updatedAt: "desc" }
        });

        if (orders.length === 0) continue;

        // Fetch only the appUsers associated with these specific orders
        const customerIds = Array.from(new Set(orders.map(o => o.customerId).filter(Boolean)));
        let appUsersMap = new Map();
        if (customerIds.length > 0) {
          const appUsers = await mainPrisma.appUser.findMany({
            where: { id: { in: customerIds } }
          });
          appUsersMap = new Map(appUsers.map(u => [u.id, u]));
        }

        for (const order of orders) {
          const resolvedFee = (order.feeRate !== undefined && order.feeRate !== null && !isNaN(Number(order.feeRate)))
            ? Number(order.feeRate)
            : resolveTenantFeeRate(tenant, order.source);

          const cName = resolveCustomerName(order, appUsersMap);
          const cPhone = order.customerPhone || (order.customerId ? appUsersMap.get(order.customerId)?.phone : null) || null;

          const formattedItems = Array.isArray(order.items) ? order.items.map(i => ({
            id: i.id,
            quantity: i.quantity || 1,
            price: Number(i.price || 0),
            notes: i.notes || null,
            name: i.menuItem?.name || i.name || "Item",
          })) : null;

          await mainPrisma.aggregatedOrder.upsert({
            where: { id: `${tenant.id}_${order.id}` },
            create: {
              id: `${tenant.id}_${order.id}`,
              tenantId: tenant.id,
              orderId: order.id,
              orderNumber: order.orderNumber,
              status: order.status,
              type: order.type,
              total: order.total,
              notes: order.notes,
              customerName: cName,
              customerPhone: cPhone,
              branchName: order.branch?.name || "Register Terminal",
              feeRate: resolvedFee,
              source: order.source || "pos",
              paymentMethod: order.paymentMethod || null,
              pointsRedeemed: order.pointsRedeemed ?? null,
              staffId: order.staffId || null,
              staffName: order.staffName || null,
              selectedSlot: order.selectedSlot || null,
              selectedSlotDate: order.selectedSlotDate || null,
              items: formattedItems || undefined,
              createdAt: order.createdAt,
              updatedAt: order.updatedAt,
            },
            update: {
              status: order.status,
              total: order.total,
              notes: order.notes,
              customerName: cName,
              customerPhone: cPhone,
              branchName: order.branch?.name || "Register Terminal",
              feeRate: resolvedFee,
              source: order.source || "pos",
              paymentMethod: order.paymentMethod || null,
              pointsRedeemed: order.pointsRedeemed ?? null,
              staffId: order.staffId || null,
              staffName: order.staffName || null,
              selectedSlot: order.selectedSlot || null,
              selectedSlotDate: order.selectedSlotDate || null,
              items: formattedItems || undefined,
              updatedAt: order.updatedAt,
            }
          });
          totalSynced++;
        }
      } catch (err) {
        console.error(`Failed to sync orders for tenant ${tenant.name}:`, err.message);
      }
    }
    console.log(`✅ Synchronized ${totalSynced} orders across all tenants.`);
    return { success: true, totalSynced };
  } catch (error) {
    console.error("Failed to run order sync:", error.message);
    return { success: false, error: error.message };
  } finally {
    isSyncAllInProgress = false;
  }
};

const getCustomerTier = (wallet, tenant = null, customer = null) => {
  if (tenant && Array.isArray(tenant.loyaltyTiers) && tenant.loyaltyTiers.length > 0) {
    const loyaltyService = require("../../tenant/loyalty/loyalty.service");
    const tierObj = loyaltyService.getCustomerTierDetails(customer, wallet, tenant.loyaltyTiers);
    if (tierObj && tierObj.name) return tierObj.name.toLowerCase();
  }
  if (wallet && wallet.tier && wallet.tier.toLowerCase() !== "bronze") {
    return wallet.tier.toLowerCase();
  }
  const points = wallet?.points || 0;
  if (points >= 1000) return "platinum";
  if (points >= 600) return "gold";
  if (points >= 450) return "silver";
  if (points >= 100) return "bronze";
  return "starter";
};

const getSuperAdminCustomers = async ({ search = "", page = 1, limit = 10, startDate, endDate }) => {
  const skip = (page - 1) * limit;
  const where = {};

  if (search) {
    const cleanSearch = search.trim();
    where.OR = [
      { name: { contains: cleanSearch, mode: "insensitive" } },
      { phone: { contains: cleanSearch, mode: "insensitive" } },
      { email: { contains: cleanSearch, mode: "insensitive" } },
    ];
  }

  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }

  const tenants = await mainPrisma.tenant.findMany({ select: { id: true, name: true, loyaltyTiers: true } });

  const [customers, total] = await Promise.all([
    mainPrisma.appUser.findMany({
      where,
      include: {
        wallets: {
          include: {
            tenant: { select: { id: true, name: true, loyaltyTiers: true } },
            transactions: {
              orderBy: { createdAt: "asc" }
            }
          }
        }
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    mainPrisma.appUser.count({ where }),
  ]);

  const customerPhones = customers.map(c => c.phone).filter(Boolean);
  const recentOrders = customerPhones.length > 0 ? await mainPrisma.aggregatedOrder.findMany({
    where: { customerPhone: { in: customerPhones } },
    select: { customerPhone: true, branchName: true },
    orderBy: { createdAt: "desc" }
  }) : [];

  const branchByPhone = {};
  for (const ord of recentOrders) {
    if (ord.customerPhone && ord.branchName && !branchByPhone[ord.customerPhone]) {
      branchByPhone[ord.customerPhone] = ord.branchName;
    }
  }

  return {
    customers: customers.map((c) => {
      const activeWallets = c.wallets || [];
      const primaryWallet = activeWallets[0] || null;
      let tenantName = primaryWallet?.tenant?.name || "Servi Platform";
      let tenantId = primaryWallet?.tenantId || null;
      const totalPoints = activeWallets.reduce((acc, w) => acc + (w.points || 0), 0);
      const bName = (c.phone && branchByPhone[c.phone]) ? branchByPhone[c.phone] : "Main Branch";
      const primaryTenant = primaryWallet?.tenantId ? tenants.find(t => t.id === primaryWallet.tenantId) : null;

      return {
        id: c.id,
        customerId: c.id,
        tenantId,
        name: c.name || "Unnamed",
        phone: c.phone,
        email: c.email,
        source: c.source || "app",
        tenantName,
        branch: bName,
        branchName: bName,
        points: totalPoints,
        wallets: activeWallets.map(w => {
          const wTenant = w.tenantId ? tenants.find(t => t.id === w.tenantId) : null;
          return {
            tenantId: w.tenantId,
            tenantName: w.tenant?.name || "Global",
            points: w.points,
            tier: getCustomerTier(w, wTenant, c)
          };
        }),
        tier: getCustomerTier(primaryWallet, primaryTenant, c),
        joinedAt: c.createdAt,
      };
    }),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

const getSuperAdminCustomerDetails = async (tenantId, customerId) => {
  let targetTenantId = (tenantId && tenantId !== "null" && tenantId !== "undefined" && tenantId !== "all")
    ? tenantId
    : null;

  let tenant = null;
  if (targetTenantId) {
    tenant = await mainPrisma.tenant.findFirst({
      where: {
        OR: [{ id: targetTenantId }, { slug: targetTenantId }]
      }
    });
    if (tenant) {
      targetTenantId = tenant.id;
    }
  }

  const customer = await mainPrisma.appUser.findUnique({
    where: { id: customerId }
  });
  if (!customer) throw new ApiError(404, "Customer not found");

  // Fetch all wallets belonging to this customer
  let customerWallets = await mainPrisma.wallet.findMany({
    where: { appUserId: customerId },
    include: {
      tenant: { select: { id: true, name: true } },
      transactions: {
        orderBy: { createdAt: "desc" },
        take: 100,
      },
    },
  });

  let wallet = null;
  if (targetTenantId) {
    wallet = customerWallets.find((w) => w.tenantId === targetTenantId) || null;
    if (!wallet) {
      try {
        wallet = await mainPrisma.wallet.create({
          data: {
            appUserId: customerId,
            tenantId: targetTenantId,
            points: 0,
            lifetimeEarn: 0,
          },
          include: {
            tenant: { select: { id: true, name: true } },
            transactions: { orderBy: { createdAt: "desc" }, take: 100 },
          },
        });
        customerWallets.push(wallet);
      } catch (e) {
        console.error("Failed to auto-create wallet in customer details:", e.message);
      }
    }
  } else {
    wallet = customerWallets[0] || null;
  }

  // Construct phone variations for flexible matching (+966550505994, 966550505994, 0550505994, 550505994)
  const phoneVariations = [];
  if (customer.phone) {
    const clean = customer.phone.trim().replace(/\s+/g, "");
    const digitsOnly = clean.replace(/\D/g, "");
    const withoutPlus = clean.replace(/^\+/, "");
    const last9 = digitsOnly.length >= 9 ? digitsOnly.slice(-9) : digitsOnly;

    phoneVariations.push(clean, withoutPlus, digitsOnly, `+966${last9}`, `966${last9}`, `0${last9}`, last9);
  }
  const uniquePhones = Array.from(new Set(phoneVariations)).filter(Boolean);

  const rawOrders = [];
  // Search all active brand tenant databases to gather complete order history across all brands for this customer
  const targetTenants = await mainPrisma.tenant.findMany();

  for (const t of targetTenants) {
    try {
      const tenantPrisma = getTenantClient(t.dbUrl);
      const OR = [
        { customerId },
        { userId: customerId },
      ];
      if (uniquePhones.length > 0) {
        OR.push({ customerPhone: { in: uniquePhones } });
      }

      const tenantOrders = await tenantPrisma.order.findMany({
        where: { OR },
        include: {
          branch: true,
          items: {
            include: {
              menuItem: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      tenantOrders.forEach((o) => {
        rawOrders.push({
          ...o,
          tenantId: t.id,
          tenantName: t.name,
          loyaltyEarnRate: t.loyaltyEarnRate,
        });
      });
    } catch (err) {
      console.error(`Failed to fetch orders from tenant ${t.slug} for customer details:`, err.message);
    }
  }

  const customerCoupons = await mainPrisma.earnedCoupon.findMany({
    where: { appUserId: customerId },
    include: {
      tenant: { select: { id: true, name: true, stampPrograms: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const orders = rawOrders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const visits = orders.map((o) => ({
    id: `v_${o.id}`,
    date: new Date(o.createdAt).toISOString().slice(0, 10),
    branch: o.branch?.name || "Register Terminal",
    city: o.branch?.city || "Riyadh",
    tenantId: o.tenantId || null,
    tenantName: o.tenantName || "Servi Platform",
  }));

  // Collect transactions from ALL customer wallets to support per-brand filtering in frontend
  const allTransactions = await mainPrisma.walletTransaction.findMany({
    where: {
      wallet: { appUserId: customerId },
    },
    include: {
      wallet: {
        include: {
          tenant: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const ordersMap = new Map();
  orders.forEach((o) => {
    if (o.orderNumber) ordersMap.set(o.orderNumber, o);
    if (o.id) ordersMap.set(o.id, o);
  });

  const seenTxKeys = new Set();
  const pointsHistory = [];

  for (const t of allTransactions) {
    const orderRef = t.orderNumber || t.orderId;
    const key = orderRef ? `${t.walletId}_${orderRef}_${t.points}` : t.id;
    if (seenTxKeys.has(key)) continue;
    seenTxKeys.add(key);

    const desc = (t.description || "").toLowerCase();

    // Keep loyalty points history strictly for points only - exclude zero-point and stamp entries
    const isStampDesc =
      desc.includes("stamp reward") ||
      desc.includes("stamp coupon") ||
      desc.startsWith("generated stamp") ||
      desc.startsWith("claimed stamp") ||
      desc.startsWith("redeemed stamp");
    if (isStampDesc || t.points === 0) continue;

    let type = t.points >= 0 ? "earned" : "redeemed";

    if (desc.includes("refund") || desc.includes("reverse")) {
      type = "refunded";
    } else if (desc.includes("gift sent") || desc.includes("transferred to") || desc.includes("transfer out")) {
      type = "transferred";
    } else if (desc.includes("claimed gift") || desc.includes("transferred from") || desc.includes("received gift")) {
      type = "received";
    }

    const linkedOrder = orderRef ? ordersMap.get(orderRef) : null;
    const txDate = linkedOrder?.createdAt || t.createdAt;

    const walletForTx = customerWallets.find((w) => w.id === t.walletId);
    const brandName = linkedOrder?.tenantName || walletForTx?.tenant?.name || tenant?.name || "Platform";
    const txTenantId = walletForTx?.tenantId || linkedOrder?.tenantId || tenant?.id || null;

    // Clean up any (+X Stamp) annotations from the points transaction description
    let cleanReason = t.description || "Loyalty points transaction";
    cleanReason = cleanReason
      .replace(/\s*\(\+\d+\s*stamps?\)/gi, "")
      .replace(/\s*&\s*\+\d+\s*stamp\(?s?\)?\s*earned/gi, "Points earned")
      .trim();
    if (!cleanReason) cleanReason = "Points earned";

    pointsHistory.push({
      id: t.id,
      date: new Date(txDate).toISOString().slice(0, 10),
      type,
      points: Math.abs(t.points),
      rawPoints: t.points,
      reason: cleanReason,
      brandName,
      tenantId: txTenantId,
    });
  }

  const orderHistory = orders.map((o) => {
    const earnPointsTx = allTransactions.find(
      (tx) => tx.points > 0 &&
              ((tx.orderNumber && tx.orderNumber === o.orderNumber) ||
               (tx.orderId && tx.orderId === o.id) ||
               (tx.description && tx.description.includes(o.orderNumber)))
    );
    let pointsEarned = 0;
    if ((o.status || "").toUpperCase() === "COMPLETED" && (o.paymentMethod || "").toLowerCase() !== "points") {
      if (earnPointsTx) {
        pointsEarned = Math.abs(earnPointsTx.points);
      }
    }

    return {
      id: o.id,
      orderNumber: o.orderNumber,
      createdAt: o.createdAt,
      date: new Date(o.createdAt).toISOString().slice(0, 10),
      branch: o.branch?.name || "Register Terminal",
      branchName: o.branch?.name || "Register Terminal",
      tenantId: o.tenantId || tenant?.id || null,
      tenantName: o.tenantName || tenant?.name || "Servi Platform",
      source: o.source || "pos",
      type: o.type || "DINE_IN",
      status: o.status || "COMPLETED",
      paymentMethod: o.paymentMethod || "cash",
      items: o.items ? o.items.reduce((acc, item) => acc + item.quantity, 0) : 0,
      itemsList: (o.items || []).map((i) => ({
        id: i.id,
        menuItemId: i.menuItemId || i.itemId || i.id,
        quantity: i.quantity,
        price: Number(i.price || 0),
        name: i.menuItem?.name || i.name || i.title || "Menu Item",
      })),
      total: Number(o.total || 0),
      pointsEarned,
    };
  });

  const totalPoints = customerWallets.reduce((acc, w) => acc + (w.points || 0), 0);

  return {
    id: customer.id,
    customerId: customer.id,
    tenantId: tenant?.id || null,
    name: customer.name || "Unnamed",
    phone: customer.phone,
    email: customer.email,
    source: customer.source || "app",
    tenantName: tenant?.name || "Servi Platform",
    points: totalPoints,
    brandPoints: wallet ? wallet.points : totalPoints,
    wallets: customerWallets.map((w) => ({
      tenantId: w.tenantId,
      tenantName: w.tenant?.name || "Global",
      points: w.points,
      tier: getCustomerTier(w, tenant, customer),
    })),
    tier: getCustomerTier(wallet, tenant, customer),
    joinedAt: customer.createdAt,
    pointsHistory,
    stampHistory: await (async () => {
      const history = [];

      for (const tObj of targetTenants) {
        const stampProg = Array.isArray(tObj?.stampPrograms) ? tObj.stampPrograms[0] : null;
        const requiredStamps = Number(stampProg?.requiredStamps || 4);
        const isStampActive = Boolean(tObj.subStamps === true && stampProg && stampProg.enabled !== false);
        const eligibleIds = Array.isArray(stampProg?.eligibleItemIds) ? stampProg.eligibleItemIds.map(String).filter(Boolean) : [];
        const eligibleNames = Array.isArray(stampProg?.eligibleItemNames) ? stampProg.eligibleItemNames.map(n => String(n).toLowerCase().trim()).filter(Boolean) : [];

        // 1. Coupons for this brand
        const brandCoupons = (customerCoupons || []).filter(c => c.tenantId === tObj.id);
        const couponEvents = [];
        brandCoupons.forEach((c) => {
          if (c.isUsed) {
            couponEvents.push({
              id: `redeem_${c.id}`,
              date: new Date(c.usedAt || c.updatedAt || c.createdAt),
              status: "redeemed",
              reason: `Redeemed for ${c.prizeLabel}`,
              stampsCount: `0/${requiredStamps}`,
              branchName: c.branchName || "—",
              brandName: tObj.name || "Brand",
              tenantId: tObj.id,
              couponCode: c.code,
              type: "coupon_redeem",
            });
          }

          if (c.expiresAt && !c.isUsed && new Date(c.expiresAt) < new Date()) {
            couponEvents.push({
              id: `exp_${c.id}`,
              date: new Date(c.expiresAt),
              status: "expired",
              reason: `Expired: ${c.prizeLabel}`,
              stampsCount: `${requiredStamps}/${requiredStamps}`,
              branchName: "—",
              brandName: tObj.name || "Brand",
              tenantId: tObj.id,
              couponCode: c.code,
              type: "coupon_exp",
            });
          }

          couponEvents.push({
            id: `gen_${c.id}`,
            date: new Date(c.createdAt),
            status: "generated",
            reason: `Generated for ${c.prizeLabel}`,
            stampsCount: `${requiredStamps}/${requiredStamps}`,
            branchName: "—",
            brandName: tObj.name || "Brand",
            tenantId: tObj.id,
            couponCode: c.code,
            type: "coupon_gen",
          });
        });

        // 2. Completed orders for this brand that earned stamps
        const brandOrders = orderHistory.filter(o => o.tenantId === tObj.id && (o.status || "").toUpperCase() === "COMPLETED");
        const orderEvents = [];
        if (stampProg) {
          for (const o of brandOrders) {
            // Skip coupon claim orders or free reward orders from generating stamp activity
            const pm = (o.paymentMethod || "").toLowerCase();
            const notes = o.notes || "";
            if (
              pm === "coupon" ||
              pm === "free_reward" ||
              notes.includes("Free Stamp Reward") ||
              notes.includes("Stamp Reward Coupon") ||
              notes.includes("[STAMPS_ELIGIBLE:false]")
            ) {
              continue;
            }

            // Real-time check: was stamps enabled at the exact moment this order was placed?
            const isEligible = await isOrderEligibleForLoyalty(o, tObj.id, "STAMPS", tObj);
            if (!isEligible) {
              continue;
            }

            let earnedStamps = 0;
            if (Array.isArray(o.itemsList)) {
              o.itemsList.forEach((it) => {
                // Free reward items (price 0) do not earn stamps
                if (Number(it.price || 0) === 0) return;
                const mId = String(it.menuItemId || it.itemId || it.id || "");
                const itName = String(it.name || "").toLowerCase().trim();
                const matchesId = eligibleIds.length === 0 || (mId && eligibleIds.includes(mId));
                const matchesName = eligibleNames.length > 0 && itName && eligibleNames.some(en => itName.includes(en) || en.includes(itName));

                if (eligibleIds.length === 0 || matchesId || matchesName) {
                  earnedStamps += Number(it.quantity || 1);
                }
              });
            }

            if (earnedStamps > 0) {
              orderEvents.push({
                id: `order_${o.id}`,
                date: new Date(o.createdAt || o.date),
                earnedStamps,
                reason: `Earned for Order #${o.orderNumber || o.id.slice(0, 6)}`,
                branchName: o.branch || o.branchName || "Register Terminal",
                brandName: o.tenantName || tObj.name || "Brand",
                tenantId: tObj.id,
                type: "order",
              });
            }
          }
        }

        // 3. Manual stamp adjustments from wallet transactions for this brand
        const adjustEvents = [];
        const walletTxs = allTransactions.filter(
          (tx) => tx.tenantId === tObj.id || tx.wallet?.tenantId === tObj.id
        );

        walletTxs.forEach((tx) => {
          const desc = tx.description || "";
          const isStampAdjust =
            tx.points === 0 &&
            (desc.includes("[STAMP_ADJUST:") ||
              desc.toLowerCase().includes("stamps adjusted") ||
              desc.toLowerCase().includes("stamp(s)"));

          if (!isStampAdjust) return;

          const matchMeta = desc.match(
            /\[STAMP_ADJUST:(?:mode=([^:]+):)?delta=([-\d]+)(?::total=([-\d]+))?\]/
          );
          let adjMode = "adjust";
          let delta = 0;
          let total = null;

          if (matchMeta) {
            adjMode = matchMeta[1] || "";
            delta = parseInt(matchMeta[2], 10) || 0;
            total = matchMeta[3] !== undefined ? parseInt(matchMeta[3], 10) : null;
          } else {
            const legacyMatch = desc.match(/Stamps adjusted \(([+-]?\d+)\s*stamps?\)/i);
            if (legacyMatch) {
              delta = parseInt(legacyMatch[1], 10) || 0;
              adjMode = delta < 0 ? "deduct" : "add";
            }
          }

          const cleanReason =
            desc.replace(/\[STAMP_ADJUST:[^\]]+\]\s*/, "") || "Stamps adjusted";

          adjustEvents.push({
            id: `adjust_${tx.id}`,
            date: new Date(tx.createdAt),
            status: "adjusted",
            reason: cleanReason,
            stampsGenerated: delta,
            stampsRequired: requiredStamps,
            branchName: "—",
            brandName: tObj.name || "Brand",
            tenantId: tObj.id,
            couponCode: null,
            type: "stamp_adjust",
            mode: adjMode,
            delta,
            total,
          });
        });

        // 4. Chronological timeline to track stamp card cycle (0 -> 1/N -> 2/N -> N/N -> Generated)
        const combined = [...couponEvents, ...orderEvents, ...adjustEvents];
        combined.sort((a, b) => a.date - b.date);

        let cumulative = 0;
        let hasUnclaimedCoupon = false;
        let lastCompletedOrderIdx = -1;

        combined.forEach((ev) => {
          if (ev.type === "order") {
            if (hasUnclaimedCoupon) {
              // Customer already has an unclaimed reward coupon — card stays capped, no new stamps earned
              return;
            }
            cumulative += ev.earnedStamps;
            const isCompleted = cumulative >= requiredStamps;
            const display = Math.min(cumulative, requiredStamps);
            const historyIdx = history.length;
            history.push({
              id: ev.id,
              date: ev.date.toISOString(),
              status: isCompleted ? "completed" : "earned",
              reason: ev.reason,
              stampsCount: `${display}/${requiredStamps}`,
              branchName: ev.branchName,
              brandName: ev.brandName,
              tenantId: ev.tenantId,
              couponCode: null,
            });
            if (isCompleted) {
              cumulative = requiredStamps;
              lastCompletedOrderIdx = historyIdx;
            }
          } else if (ev.type === "stamp_adjust") {
            if (typeof ev.total === "number" && !isNaN(ev.total)) {
              cumulative = Math.min(requiredStamps, Math.max(0, ev.total));
            } else {
              cumulative = Math.min(requiredStamps, Math.max(0, cumulative + (ev.delta || 0)));
            }
            if (cumulative < requiredStamps) {
              hasUnclaimedCoupon = false;
            }
            const isCompleted = cumulative >= requiredStamps;
            const historyIdx = history.length;
            history.push({
              id: ev.id,
              date: ev.date.toISOString(),
              status: "adjusted",
              reason: ev.reason,
              stampsCount: `${cumulative}/${requiredStamps}`,
              branchName: ev.branchName,
              brandName: ev.brandName,
              tenantId: ev.tenantId,
              couponCode: null,
            });
            if (isCompleted) {
              cumulative = requiredStamps;
              lastCompletedOrderIdx = historyIdx;
            }
          } else if (ev.type === "coupon_gen") {
            hasUnclaimedCoupon = true;
            history.push({
              id: ev.id,
              date: ev.date.toISOString(),
              status: ev.status,
              reason: ev.reason,
              stampsCount: ev.stampsCount,
              branchName: ev.branchName,
              brandName: ev.brandName,
              tenantId: ev.tenantId,
              couponCode: ev.couponCode || null,
            });
            if (lastCompletedOrderIdx >= 0 && history[lastCompletedOrderIdx] && !history[lastCompletedOrderIdx].couponCode) {
              history[lastCompletedOrderIdx].couponCode = ev.couponCode;
            }
            lastCompletedOrderIdx = -1;
          } else if (ev.type === "coupon_redeem") {
            hasUnclaimedCoupon = false;
            cumulative = 0;
            history.push({
              id: ev.id,
              date: ev.date.toISOString(),
              status: ev.status,
              reason: ev.reason,
              stampsCount: ev.stampsCount,
              branchName: ev.branchName,
              brandName: ev.brandName,
              tenantId: ev.tenantId,
              couponCode: ev.couponCode || null,
            });
          } else {
            history.push({
              id: ev.id,
              date: ev.date.toISOString(),
              status: ev.status,
              reason: ev.reason,
              stampsCount: ev.stampsCount,
              branchName: ev.branchName,
              brandName: ev.brandName,
              tenantId: ev.tenantId,
              couponCode: ev.couponCode || null,
            });
          }
        });
      }

      history.sort((a, b) => new Date(b.date) - new Date(a.date));
      return history;
    })(),
    orders: orderHistory,
    visits,
  };
};

const normalizeSaudiPhone = (rawPhone) => {
  if (!rawPhone) return "";
  let digits = rawPhone.toString().trim().replace(/[\s\-\(\)]/g, "");
  if (digits.startsWith("00966")) {
    digits = "+966" + digits.substring(5);
  }
  if (digits.startsWith("+966")) {
    let rest = digits.substring(4);
    if (rest.startsWith("0")) rest = rest.substring(1);
    return "+966" + rest;
  }
  if (digits.startsWith("966")) {
    let rest = digits.substring(3);
    if (rest.startsWith("0")) rest = rest.substring(1);
    return "+966" + rest;
  }
  if (digits.startsWith("0")) {
    digits = digits.substring(1);
  }
  if (/^5\d{8}$/.test(digits)) {
    return "+966" + digits;
  }
  if (!digits.startsWith("+") && digits.length >= 9) {
    return "+966" + digits;
  }
  return digits.startsWith("+") ? digits : `+${digits}`;
};

const addSuperAdminCustomer = async ({ tenantId, name, phone, email, points = 0, tier }) => {
  const targetTenantId = (tenantId && tenantId !== "null" && tenantId !== "undefined" && tenantId !== "all")
    ? tenantId
    : null;

  const tenant = targetTenantId ? await mainPrisma.tenant.findUnique({ where: { id: targetTenantId } }) : null;

  if (!phone) throw new ApiError(400, "Phone number is required");
  const normalizedPhone = normalizeSaudiPhone(phone);

  let customer = await mainPrisma.appUser.findUnique({ where: { phone: normalizedPhone } });
  if (customer) {
    throw new ApiError(400, "Customer with this phone already exists");
  } else {
    customer = await mainPrisma.appUser.create({
      data: { name, phone: normalizedPhone, email },
    });
  }

  // Create/update brand-specific wallet
  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customer.id, tenantId: targetTenantId },
  });
  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: {
        appUserId: customer.id,
        tenantId: targetTenantId,
        points,
        lifetimeEarn: points,
        tier: tier || "bronze",
      },
    });
  } else {
    const updateData = {};
    if (points > 0) {
      updateData.points = { increment: points };
      updateData.lifetimeEarn = { increment: points };
    }
    if (tier) {
      updateData.tier = tier;
    }
    if (Object.keys(updateData).length > 0) {
      wallet = await mainPrisma.wallet.update({
        where: { id: wallet.id },
        data: updateData,
      });
    }
  }

  if (points > 0) {
    await mainPrisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points,
        description: "Starting balance (Admin enrolled)",
        tenantId: targetTenantId,
      },
    });
  }

  return {
    id: customer.id,
    customerId: customer.id,
    tenantId: targetTenantId,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    tenantName: tenant?.name || "Servi Platform",
    points: wallet.points,
    tier: getCustomerTier(wallet),
    joinedAt: customer.createdAt,
  };
};

const bulkUploadSuperAdminCustomers = async ({ tenantId, customers }) => {
  if (!Array.isArray(customers) || customers.length === 0) {
    throw new ApiError(400, "No customer data provided for bulk upload");
  }

  // Resolve target brand(s)
  let targetTenantIds = [];
  if (tenantId && tenantId !== "null" && tenantId !== "undefined" && tenantId !== "all") {
    const tenant = await mainPrisma.tenant.findFirst({
      where: { OR: [{ id: tenantId }, { slug: tenantId }] }
    });
    if (tenant) {
      targetTenantIds = [tenant.id];
    }
  }

  // If no specific brand selected or "all", apply to all active brands
  if (targetTenantIds.length === 0) {
    const activeTenants = await mainPrisma.tenant.findMany({
      where: { isActive: true },
      select: { id: true }
    });
    targetTenantIds = activeTenants.map(t => t.id);
  }

  let createdCount = 0;
  let updatedCount = 0;
  const errors = [];

  for (let i = 0; i < customers.length; i++) {
    const row = customers[i];
    const rowNum = i + 1;
    const name = (row.name || "").trim() || "Unnamed Customer";
    const rawPhone = row.phone || row["phone no"] || row.phone_number || row["phone_number"] || row.mobile || "";

    if (!rawPhone) {
      errors.push(`Row ${rowNum}: Phone number is required`);
      continue;
    }

    const formatSaudiPhone = (raw) => {
      if (!raw) return "";
      let digits = raw.toString().trim().replace(/\D/g, "");
      while (digits.length > 9) {
        if (digits.startsWith("966")) {
          digits = digits.substring(3);
        } else if (digits.startsWith("0")) {
          digits = digits.substring(1);
        } else {
          break;
        }
      }
      if (digits.startsWith("0")) {
        digits = digits.substring(1);
      }
      if (digits.length === 9) {
        return "+966" + digits;
      }
      return raw.toString().startsWith("+") ? raw.toString().trim() : `+${digits}`;
    };

    const normalizedPhone = formatSaudiPhone(rawPhone);
    const points = Math.max(0, Number(row.points) || 0);
    const tier = (row.tier || "bronze").toString().trim().toLowerCase();
    const rawEmail = (row.email || "").trim();
    const email = (rawEmail && rawEmail.includes("@")) ? rawEmail : null;

    try {
      let customer = await mainPrisma.appUser.findUnique({ where: { phone: normalizedPhone } });
      if (!customer) {
        let safeEmail = email;
        if (safeEmail) {
          const existingEmail = await mainPrisma.appUser.findUnique({ where: { email: safeEmail } });
          if (existingEmail) safeEmail = null;
        }
        customer = await mainPrisma.appUser.create({
          data: { name, phone: normalizedPhone, email: safeEmail },
        });
        createdCount++;
      } else {
        if (name && name !== "Unnamed Customer" && customer.name !== name) {
          customer = await mainPrisma.appUser.update({
            where: { id: customer.id },
            data: { name },
          });
        }
        updatedCount++;
      }

      // Create or update brand wallet for each target brand
      for (const tId of targetTenantIds) {
        let wallet = await mainPrisma.wallet.findFirst({
          where: { appUserId: customer.id, tenantId: tId },
        });
        if (!wallet) {
          wallet = await mainPrisma.wallet.create({
            data: {
              appUserId: customer.id,
              tenantId: tId,
              points,
              lifetimeEarn: points,
              tier: tier || "bronze",
            },
          });
        } else {
          const updateData = {};
          if (points > 0) {
            updateData.points = { increment: points };
            updateData.lifetimeEarn = { increment: points };
          }
          if (tier) {
            updateData.tier = tier;
          }
          wallet = await mainPrisma.wallet.update({
            where: { id: wallet.id },
            data: updateData,
          });
        }

        if (points > 0) {
          await mainPrisma.walletTransaction.create({
            data: {
              walletId: wallet.id,
              points,
              description: "Bulk Upload by Super Admin",
              tenantId: tId,
            },
          });
        }
      }
    } catch (err) {
      console.error(`Error processing bulk row ${rowNum}:`, err.message);
      errors.push(`Row ${rowNum} (${name}): ${err.message}`);
    }
  }

  return {
    success: true,
    total: customers.length,
    createdCount,
    updatedCount,
    errors,
    message: `Successfully processed ${createdCount + updatedCount} customers (${createdCount} new accounts created).`,
  };
};

const adjustSuperAdminCustomerPoints = async (tenantId, customerId, { action = "add", mode = "delta", points = 0, tier, reason }) => {
  const customer = await mainPrisma.appUser.findUnique({ where: { id: customerId } });
  if (!customer) throw new ApiError(404, "Customer not found");

  const targetTenantId = (tenantId && tenantId !== "null" && tenantId !== "undefined" && tenantId !== "all")
    ? tenantId
    : null;

  const tenant = targetTenantId ? await mainPrisma.tenant.findUnique({ where: { id: targetTenantId } }) : null;

  let wallet = await mainPrisma.wallet.findFirst({
    where: { appUserId: customer.id, tenantId: targetTenantId },
  });
  if (!wallet) {
    wallet = await mainPrisma.wallet.create({
      data: { appUserId: customer.id, tenantId: targetTenantId, points: 0, lifetimeEarn: 0, tier: tier || "bronze" },
    });
  }

  let deltaPoints = 0;
  let newTotalPoints = wallet.points;

  if (action === "add") {
    deltaPoints = Number(points) || 0;
    newTotalPoints = wallet.points + deltaPoints;
  } else if (action === "adjust") {
    if (mode === "set") {
      newTotalPoints = Number(points) || 0;
      deltaPoints = newTotalPoints - wallet.points;
    } else if (mode === "deduct") {
      deltaPoints = -(Math.abs(Number(points) || 0));
      newTotalPoints = wallet.points + deltaPoints;
    } else {
      deltaPoints = Number(points) || 0;
      newTotalPoints = wallet.points + deltaPoints;
    }
  }

  if (newTotalPoints < 0) {
    throw new ApiError(400, `Insufficient point balance. Customer currently has ${wallet.points} points for this brand and cannot be adjusted to ${newTotalPoints}.`);
  }

  const updatedWalletForTier = {
    ...wallet,
    points: newTotalPoints,
    lifetimeEarn: wallet.lifetimeEarn + (deltaPoints > 0 ? deltaPoints : 0),
  };

  const autoTier = getCustomerTier(updatedWalletForTier, tenant, customer);

  const updateData = { points: newTotalPoints };
  if (deltaPoints > 0) {
    updateData.lifetimeEarn = { increment: deltaPoints };
  }
  if (tier && typeof tier === "string" && tier.trim() !== "") {
    updateData.tier = tier.toLowerCase();
  } else {
    updateData.tier = (autoTier || "bronze").toLowerCase();
  }

  wallet = await mainPrisma.wallet.update({
    where: { id: wallet.id },
    data: updateData,
  });

  if (deltaPoints !== 0) {
    await mainPrisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        points: deltaPoints,
        description: reason || (action === "add" ? "Points added by Super Admin" : "Points adjusted by Super Admin"),
        tenantId: targetTenantId,
      },
    });
  }

  return {
    id: customer.id,
    customerId: customer.id,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    tenantName: tenant?.name || "Servi Platform",
    points: wallet.points,
    tier: getCustomerTier(wallet),
  };
};

const deleteSuperAdminCustomer = async (tenantId, customerId) => {
  if (tenantId && tenantId !== "all" && tenantId !== "null" && tenantId !== "undefined") {
    // Remove brand-specific wallet and transactions
    await mainPrisma.wallet.deleteMany({
      where: { appUserId: customerId, tenantId }
    });
    // Check if user has any remaining wallets across other brands
    const remainingWallets = await mainPrisma.wallet.count({
      where: { appUserId: customerId }
    });
    if (remainingWallets === 0) {
      await mainPrisma.appUser.delete({
        where: { id: customerId }
      }).catch(() => {});
    }
  } else {
    // Delete entire user account (cascades to all wallets and transactions)
    await mainPrisma.appUser.delete({
      where: { id: customerId }
    });
  }
};

const getTenantUsers = async (tenantId) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new ApiError(404, "Tenant not found");

  const tenantPrisma = getTenantClient(tenant.dbUrl);
  return tenantPrisma.user.findMany({
    orderBy: { createdAt: "desc" }
  });
};

const getAllSystemUsers = async (filters = {}) => {
  const where = {};
  if (filters.startDate || filters.endDate) {
    where.createdAt = {};
    if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) where.createdAt.lte = new Date(filters.endDate);
  }

  const superAdmins = await mainPrisma.superAdmin.findMany({
    where,
    orderBy: { createdAt: "desc" }
  });

  const mergedUsers = superAdmins.map((admin) => ({
    id: admin.id,
    name: admin.name || "Super Admin",
    email: admin.email,
    role: "super_admin",
    tenantName: "Servi Platform",
    status: "active",
    lastActive: admin.createdAt,
    createdAt: admin.createdAt,
  }));

  const tenants = await mainPrisma.tenant.findMany({ where: { isActive: true } });

  for (const tenant of tenants) {
    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      const staffUsers = await tenantPrisma.user.findMany({
        where,
        orderBy: { createdAt: "desc" }
      });

      const tenantMapped = staffUsers.map((su) => ({
        id: su.id,
        name: su.name || "Staff Member",
        email: su.email || "",
        role: su.role.toLowerCase(),
        tenantName: tenant.name,
        status: "active",
        lastActive: su.createdAt,
        createdAt: su.createdAt,
      }));

      mergedUsers.push(...tenantMapped);
    } catch (err) {
      console.error(`Failed to fetch staff users for tenant ${tenant.name}:`, err.message);
    }
  }

  return mergedUsers;
};

const getSuperAdminOrderDetail = async (tenantId, orderId) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new ApiError(404, "Tenant not found");

  let order = null;
  try {
    const tenantPrisma = getTenantClient(tenant.dbUrl);
    order = await tenantPrisma.order.findFirst({
      where: {
        OR: [
          { id: orderId },
          { orderNumber: orderId }
        ]
      },
      include: {
        items: {
          include: {
            menuItem: true
          }
        },
        branch: true,
        user: true,
        customOrderType: true
      }
    });
  } catch (err) {
    console.warn(`[getSuperAdminOrderDetail] Tenant DB query warning: ${err.message}`);
  }

  // Fall back to main database AggregatedOrder if order record was missing from tenant database
  if (!order) {
    const aggOrder = await mainPrisma.aggregatedOrder.findFirst({
      where: {
        tenantId,
        OR: [
          { id: `${tenantId}_${orderId}` },
          { orderId: orderId },
          { orderNumber: orderId }
        ]
      }
    });

    if (aggOrder) {
      order = {
        id: aggOrder.orderId,
        orderNumber: aggOrder.orderNumber,
        status: aggOrder.status,
        type: aggOrder.type,
        total: aggOrder.total,
        notes: aggOrder.notes,
        feeRate: aggOrder.feeRate,
        source: aggOrder.source,
        paymentMethod: aggOrder.paymentMethod,
        createdAt: aggOrder.createdAt,
        updatedAt: aggOrder.updatedAt,
        user: aggOrder.customerName ? { name: aggOrder.customerName, phone: aggOrder.customerPhone } : null,
        branch: aggOrder.branchName ? { name: aggOrder.branchName } : null,
        items: []
      };
    }
  }

  if (!order) throw new ApiError(404, "Order not found");

  // If order.items is available and order.total equals items subtotal without VAT, ensure total includes 15% VAT
  if (Array.isArray(order.items) && order.items.length > 0) {
    const itemsSubtotal = order.items.reduce((sum, i) => sum + (Number(i.price || 0) * Number(i.quantity || 1)), 0);
    if (itemsSubtotal > 0 && Math.abs(Number(order.total || 0) - itemsSubtotal) < 0.15) {
      order.total = Number((itemsSubtotal * 1.15).toFixed(2));
    }
  }

  // Calculate points earned for this order if COMPLETED and paid via Cash, Card, Apple Pay, etc.
  let pointsEarned = 0;
  const pm = (order.paymentMethod || "").toLowerCase();
  const isCouponReward =
    pm === "coupon" ||
    pm === "free_reward" ||
    (order.notes &&
      (order.notes.includes("Free Stamp Reward") ||
        order.notes.includes("Stamp Reward Coupon") ||
        order.notes.includes("[POINTS_ELIGIBLE:false]")));
  const isPointsPayment = pm === "points" || (order.notes && (order.notes.includes("Paid by Loyalty Points") || order.notes.includes("Points Payment")));

  if (!isCouponReward && !isPointsPayment && (order.status || "").toUpperCase() === "COMPLETED") {
    const earnTx = await mainPrisma.walletTransaction.findFirst({
      where: {
        points: { gt: 0 },
        OR: [
          { orderId: order.id },
          { orderNumber: order.orderNumber },
          { description: { contains: order.orderNumber } }
        ]
      }
    });

    if (earnTx) {
      pointsEarned = Math.abs(earnTx.points);
    } else if (order.loyaltyEarnRate !== undefined && order.loyaltyEarnRate !== null && Number(order.loyaltyEarnRate) > 0) {
      pointsEarned = Math.floor(Number(order.total || 0) * Number(order.loyaltyEarnRate));
    } else {
      pointsEarned = 0;
    }
  }

  return {
    ...order,
    pointsEarned,
    pointsRedeemed: order.pointsRedeemed ?? (isPointsPayment ? Math.ceil(Number(order.total || 0) * 10) : null),
    tenant: {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      loyaltyEnabled: tenant.loyaltyEnabled ?? true,
      loyaltyEarnRate: Number(tenant.loyaltyEarnRate || 1.0)
    }
  };
};

const getSyncStatus = async ({ startDate, endDate } = {}) => {
  const tenants = await mainPrisma.tenant.findMany({
    select: {
      id: true,
      name: true,
      dbUrl: true,
      lastOrderSyncAt: true
    }
  });

  const dateFilter = {};
  if (startDate || endDate) {
    if (startDate) dateFilter.gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      dateFilter.lte = end;
    }
  }

  const statusList = [];
  for (const tenant of tenants) {
    let tenantOrdersCount = 0;
    let isOnline = true;
    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      const where = {};
      if (startDate || endDate) {
        where.createdAt = dateFilter;
      }
      tenantOrdersCount = await tenantPrisma.order.count({ where });
    } catch (err) {
      console.error(`Failed to connect or query orders for tenant ${tenant.name}:`, err.message);
      isOnline = false;
    }

    const aggWhere = { tenantId: tenant.id };
    if (startDate || endDate) {
      aggWhere.createdAt = dateFilter;
    }
    const aggregatedOrdersCount = await mainPrisma.aggregatedOrder.count({
      where: aggWhere
    });

    statusList.push({
      id: tenant.id,
      name: tenant.name,
      lastOrderSyncAt: tenant.lastOrderSyncAt,
      tenantOrdersCount: isOnline ? tenantOrdersCount : null,
      aggregatedOrdersCount,
      isOnline
    });
  }

  return statusList;
};

const syncTenantOrders = async (tenantId) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new ApiError(404, "Tenant not found");

  const tenantDb = getTenantClient(tenant.dbUrl);
  const orders = await tenantDb.order.findMany({
    include: { user: true, branch: true, items: { include: { menuItem: true } } }
  });

  const tenantOrderIds = orders.map((o) => o.id);

  // Delete stale aggregated orders in the main DB that do not exist in the tenant DB anymore
  await mainPrisma.aggregatedOrder.deleteMany({
    where: {
      tenantId: tenant.id,
      orderId: { notIn: tenantOrderIds }
    }
  });

  // Also keep the main Order table aligned
  await mainPrisma.order.deleteMany({
    where: {
      tenantId: tenant.id,
      id: { notIn: tenantOrderIds }
    }
  });

  const appUsers = await mainPrisma.appUser.findMany();
  const appUsersMap = new Map(appUsers.map(u => [u.id, u]));

  let syncedCount = 0;
  for (const order of orders) {
    const cName = resolveCustomerName(order, appUsersMap);
    const cPhone = order.customerPhone || (order.customerId ? appUsersMap.get(order.customerId)?.phone : null) || null;

    const formattedItems = Array.isArray(order.items) ? order.items.map(i => ({
      id: i.id,
      quantity: i.quantity || 1,
      price: Number(i.price || 0),
      notes: i.notes || null,
      name: i.menuItem?.name || i.name || "Item",
    })) : null;

    await mainPrisma.aggregatedOrder.upsert({
      where: { id: `${tenant.id}_${order.id}` },
      create: {
        id: `${tenant.id}_${order.id}`,
        tenantId: tenant.id,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        type: order.type,
        total: order.total,
        notes: order.notes,
        customerName: cName,
        customerPhone: cPhone,
        branchName: order.branch?.name || "Register Terminal",
        feeRate: order.feeRate || 0.0,
        source: order.source || "pos",
        paymentMethod: order.paymentMethod || null,
        pointsRedeemed: order.pointsRedeemed ?? null,
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        items: formattedItems || undefined,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
      update: {
        status: order.status,
        total: order.total,
        notes: order.notes,
        customerName: cName,
        customerPhone: cPhone,
        branchName: order.branch?.name || "Register Terminal",
        feeRate: order.feeRate || 0.0,
        source: order.source || "pos",
        paymentMethod: order.paymentMethod || null,
        pointsRedeemed: order.pointsRedeemed ?? null,
        staffId: order.staffId || null,
        staffName: order.staffName || null,
        selectedSlot: order.selectedSlot || null,
        selectedSlotDate: order.selectedSlotDate || null,
        items: formattedItems || undefined,
        updatedAt: order.updatedAt,
      }
    });
    syncedCount++;
  }

  const syncDate = new Date();
  await mainPrisma.tenant.update({
    where: { id: tenant.id },
    data: { lastOrderSyncAt: syncDate }
  });

  return {
    syncedCount,
    lastOrderSyncAt: syncDate
  };
};

const toggleSlot = async (tenantId, serviceType, slotIndex, active, deviceId) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new ApiError(404, "Tenant not found");

  const isBoolActive = active === true || active === "true";

  const qtyKeyMap = {
    pos: "posQuantity",
    qr_table: "qrTableQuantity",
    qr_cashier: "qrCashierQuantity",
    kds: "kdsQuantity",
    cds: "cdsQuantity",
    pager: "pagerQuantity",
    branch: "branchLimit",
  };

  const fieldKey = qtyKeyMap[serviceType?.toLowerCase()];
  if (!fieldKey) return { tenantId, serviceType, slotIndex, active: isBoolActive };

  const currentQty = Number(tenant[fieldKey] || 1);
  let newQty = currentQty;

  if (!isBoolActive && currentQty > 0) {
    newQty = Math.max(0, currentQty - 1);
  } else if (isBoolActive) {
    newQty = currentQty + 1;
  }

  const flagKeyMap = {
    pos: "subPos",
    qr_table: "subQrTable",
    qr_cashier: "subQrCashier",
    kds: "subKds",
    cds: "subCds",
    pager: "subPager",
    branch: "subBranch",
  };

  const subFlagKey = flagKeyMap[serviceType?.toLowerCase()];
  const updateData = { [fieldKey]: newQty };
  if (subFlagKey) {
    updateData[subFlagKey] = newQty > 0;
  }

  await mainPrisma.tenant.update({
    where: { id: tenantId },
    data: updateData,
  });

  // Also update physical hardware device isActive status if assigned
  if (tenant.dbUrl && (deviceId || slotIndex)) {
    try {
      const tenantPrisma = getTenantClient(tenant.dbUrl);
      const sType = serviceType?.toLowerCase();
      
      let targetDeviceId = deviceId;
      if (!targetDeviceId) {
        if (sType === "pos") {
          const dev = await tenantPrisma.posDevice.findMany({ orderBy: { createdAt: "asc" } });
          if (dev[slotIndex - 1]) targetDeviceId = dev[slotIndex - 1].id;
        } else if (sType === "kds") {
          const dev = await tenantPrisma.kdsDevice.findMany({ orderBy: { createdAt: "asc" } });
          if (dev[slotIndex - 1]) targetDeviceId = dev[slotIndex - 1].id;
        } else if (sType === "qr_table") {
          const dev = await tenantPrisma.table.findMany({ orderBy: { createdAt: "asc" } });
          if (dev[slotIndex - 1]) targetDeviceId = dev[slotIndex - 1].id;
        } else if (sType === "qr_cashier") {
          const dev = await tenantPrisma.qrCashier.findMany({ orderBy: { createdAt: "asc" } });
          if (dev[slotIndex - 1]) targetDeviceId = dev[slotIndex - 1].id;
        }
      }

      if (targetDeviceId) {
        if (sType === "pos") {
          await tenantPrisma.posDevice.update({ where: { id: targetDeviceId }, data: { isActive: isBoolActive } }).catch((err) => console.error("Error updating posDevice isActive:", err.message));
        } else if (sType === "kds") {
          await tenantPrisma.kdsDevice.update({ where: { id: targetDeviceId }, data: { isActive: isBoolActive } }).catch((err) => console.error("Error updating kdsDevice isActive:", err.message));
        } else if (sType === "qr_table") {
          await tenantPrisma.table.update({ where: { id: targetDeviceId }, data: { isActive: isBoolActive } }).catch((err) => console.error("Error updating table isActive:", err.message));
        } else if (sType === "qr_cashier") {
          await tenantPrisma.qrCashier.update({ where: { id: targetDeviceId }, data: { isActive: isBoolActive } }).catch((err) => console.error("Error updating qrCashier isActive:", err.message));
        }
      }
    } catch (err) {
      console.error("[TOGGLE SLOT] Failed to update tenant device isActive:", err.message);
    }
  }

  return {
    tenantId,
    serviceType,
    slotIndex,
    active: isBoolActive,
    previousQuantity: currentQty,
    newQuantity: newQty,
  };
};

const getTenantProducts = async (tenantId) => {
  const tenant = await mainPrisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant || !tenant.dbUrl) return [];

  try {
    const tenantPrisma = getTenantClient(tenant.dbUrl);
    const items = await tenantPrisma.menuItem.findMany({
      select: {
        id: true,
        name: true,
        nameAr: true,
        price: true,
        imageUrl: true,
        categoryId: true,
        category: {
          select: { name: true, nameAr: true }
        }
      },
      orderBy: { name: "asc" }
    });
    return items;
  } catch (err) {
    console.error(`Failed to fetch menu items for tenant ${tenantId}:`, err.message);
    return [];
  }
};

const getSuperAdminStampActivity = async (tenantId = null, dateParams = {}) => {
  let resolvedTenantId = null;
  if (tenantId && tenantId !== "all" && tenantId !== "null" && tenantId !== "undefined") {
    const matched = await mainPrisma.tenant.findFirst({
      where: {
        OR: [{ id: tenantId }, { slug: tenantId }]
      },
      select: { id: true }
    });
    if (matched) {
      resolvedTenantId = matched.id;
    } else {
      resolvedTenantId = tenantId;
    }
  }

  const where = {};
  if (resolvedTenantId) {
    where.tenantId = resolvedTenantId;
  }
  if (dateParams?.startDate || dateParams?.endDate) {
    where.createdAt = {};
    if (dateParams.startDate) where.createdAt.gte = new Date(dateParams.startDate);
    if (dateParams.endDate) {
      const end = new Date(dateParams.endDate);
      end.setHours(23, 59, 59, 999);
      where.createdAt.lte = end;
    }
  }

  // 1. Fetch recent earned coupons
  const coupons = await mainPrisma.earnedCoupon.findMany({
    where,
    include: {
      appUser: { select: { id: true, name: true, phone: true } },
      tenant: { select: { id: true, name: true, stampPrograms: true, subStamps: true, dbUrl: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  // 2. Fetch active tenants to get completed orders
  const tenantWhere = { isActive: true };
  if (resolvedTenantId) {
    tenantWhere.id = resolvedTenantId;
  }
  const tenants = await mainPrisma.tenant.findMany({ where: tenantWhere });

  // Map of app users for resolving names and phones
  const appUsers = await mainPrisma.appUser.findMany({
    select: { id: true, name: true, phone: true }
  });
  const userById = new Map();
  const userByPhone = new Map();
  appUsers.forEach((u) => {
    if (u.id) userById.set(u.id, u);
    if (u.phone) {
      const clean = u.phone.trim();
      userByPhone.set(clean, u);
      const digits = clean.replace(/\D/g, "");
      if (digits) userByPhone.set(digits, u);
      const last9 = digits.slice(-9);
      if (last9) userByPhone.set(last9, u);
    }
  });

  const activity = [];

  for (const t of tenants) {
    const stampProg = Array.isArray(t.stampPrograms) ? t.stampPrograms[0] : null;
    const requiredStamps = Number(stampProg?.requiredStamps || 4);
    const isStampActive = Boolean(t.subStamps === true && stampProg && stampProg.enabled !== false);
    const eligibleIds = Array.isArray(stampProg?.eligibleItemIds) ? stampProg.eligibleItemIds.map(String).filter(Boolean) : [];
    const eligibleNames = Array.isArray(stampProg?.eligibleItemNames) ? stampProg.eligibleItemNames.map((n) => String(n).toLowerCase().trim()).filter(Boolean) : [];

    // Coupons for this tenant
    const tCoupons = coupons.filter((c) => c.tenantId === t.id);
    const couponEvents = [];
    tCoupons.forEach((c) => {
      const cUserKey = c.appUser?.phone || c.appUserId || "unknown";
      if (c.isUsed) {
        couponEvents.push({
          id: `redeem_${c.id}`,
          date: new Date(c.usedAt || c.updatedAt || c.createdAt),
          status: "redeemed",
          reason: `Redeemed for ${c.prizeLabel}`,
          stampsCount: `0/${requiredStamps}`,
          stampsGenerated: requiredStamps,
          stampsRequired: requiredStamps,
          generatedBy: "Cashier / Counter Staff (Redeemed)",
          branchName: c.branchName || "Main Branch",
          brandName: t.name || "Brand",
          tenantId: t.id,
          customerName: c.appUser?.name || "Valued Customer",
          customerPhone: c.appUser?.phone || "—",
          userKey: cUserKey,
          couponCode: c.code,
          type: "coupon_redeem",
        });
      }
      if (c.expiresAt && !c.isUsed && new Date(c.expiresAt) < new Date()) {
        couponEvents.push({
          id: `exp_${c.id}`,
          date: new Date(c.expiresAt),
          status: "expired",
          reason: `Expired: ${c.prizeLabel}`,
          stampsCount: `${requiredStamps}/${requiredStamps}`,
          stampsGenerated: 0,
          stampsRequired: requiredStamps,
          generatedBy: "System (Expired Reward)",
          branchName: "—",
          brandName: t.name || "Brand",
          tenantId: t.id,
          customerName: c.appUser?.name || "Valued Customer",
          customerPhone: c.appUser?.phone || "—",
          userKey: cUserKey,
          couponCode: c.code,
          type: "coupon_exp",
        });
      }
      couponEvents.push({
        id: `gen_${c.id}`,
        date: new Date(c.createdAt),
        status: "generated",
        reason: `Generated for ${c.prizeLabel}`,
        stampsCount: `${requiredStamps}/${requiredStamps}`,
        stampsGenerated: requiredStamps,
        stampsRequired: requiredStamps,
        generatedBy: "Customer Self-Service (Stamp Card Claim)",
        branchName: "—",
        brandName: t.name || "Brand",
        tenantId: t.id,
        customerName: c.appUser?.name || "Valued Customer",
        customerPhone: c.appUser?.phone || "—",
        userKey: cUserKey,
        couponCode: c.code,
        type: "coupon_gen",
      });
    });

    // Orders for this tenant that earned stamps
    const orderEvents = [];
    if (t.dbUrl && stampProg) {
      try {
        const tenantDb = getTenantClient(t.dbUrl);
        const orderWhere = { status: "COMPLETED" };
        if (dateParams?.startDate || dateParams?.endDate) {
          orderWhere.createdAt = {};
          if (dateParams.startDate) orderWhere.createdAt.gte = new Date(dateParams.startDate);
          if (dateParams.endDate) {
            const end = new Date(dateParams.endDate);
            end.setHours(23, 59, 59, 999);
            orderWhere.createdAt.lte = end;
          }
        }

        const orders = await tenantDb.order.findMany({
          where: orderWhere,
          include: { branch: true, user: true, items: { include: { menuItem: true } } },
          orderBy: { createdAt: "asc" },
          take: 500,
        });

        for (const o of orders) {
          // Skip coupon claim orders or free reward orders from generating stamp activity
          const pm = (o.paymentMethod || "").toLowerCase();
          const notes = o.notes || "";
          if (
            pm === "coupon" ||
            pm === "free_reward" ||
            notes.includes("Free Stamp Reward") ||
            notes.includes("Stamp Reward Coupon") ||
            notes.includes("[STAMPS_ELIGIBLE:false]")
          ) {
            continue;
          }

          // Real-time check: was stamps enabled at the exact moment this order was placed?
          const isEligible = await isOrderEligibleForLoyalty(o, t.id, "STAMPS", t);
          if (!isEligible) {
            continue;
          }

          let earnedStamps = 0;
          if (Array.isArray(o.items)) {
            o.items.forEach((it) => {
              // Free reward items (price 0) do not earn stamps
              if (Number(it.price || 0) === 0) return;
              const mId = String(it.menuItemId || it.itemId || it.id || "");
              const itName = String(it.name || it.menuItem?.name || "").toLowerCase().trim();
              const matchesId = eligibleIds.length === 0 || (mId && eligibleIds.includes(mId));
              const matchesName = eligibleNames.length > 0 && itName && eligibleNames.some((en) => itName.includes(en) || en.includes(itName));

              if (eligibleIds.length === 0 || matchesId || matchesName) {
                earnedStamps += Number(it.quantity || 1);
              }
            });
          }

          if (earnedStamps > 0) {
            let resolvedUser = null;
            if (o.customerId) resolvedUser = userById.get(o.customerId);
            if (!resolvedUser && o.customerPhone) {
              const clean = o.customerPhone.trim();
              const last9 = clean.replace(/\D/g, "").slice(-9);
              resolvedUser = userByPhone.get(clean) || userByPhone.get(last9);
            }

            const cName = resolvedUser?.name || o.customerName || "Valued Customer";
            const cPhone = o.customerPhone || resolvedUser?.phone || "—";
            const cUserKey = cPhone !== "—" ? cPhone : (o.customerId || `order_${o.id}`);

            let generatedBy = "POS Cashier";
            if (o.staffName) {
              generatedBy = `Staff (${o.staffName})`;
            } else if (o.user?.name) {
              generatedBy = `Staff (${o.user.name})`;
            } else if (o.source === "qr_table") {
              generatedBy = "QR Table (Customer Order)";
            } else if (o.source === "qr_cashier") {
              generatedBy = "QR Cashier Counter";
            } else if (o.source === "app") {
              generatedBy = "App Self-Service (Customer)";
            } else if (o.source === "pos") {
              generatedBy = o.posUnit ? `POS (${o.posUnit})` : "POS Cashier";
            }

            orderEvents.push({
              id: `order_${o.id}`,
              date: new Date(o.createdAt),
              earnedStamps,
              stampsGenerated: earnedStamps,
              stampsRequired: requiredStamps,
              generatedBy,
              reason: `Earned for Order #${o.orderNumber || o.id.slice(0, 6)}`,
              branchName: o.branch?.name || "Main Branch",
              brandName: t.name || "Brand",
              tenantId: t.id,
              customerName: cName,
              customerPhone: cPhone,
              userKey: cUserKey,
              couponCode: null,
              type: "order",
            });
          }
        }
      } catch (err) {
        console.error(`Failed to fetch orders for stamp activity from tenant ${t.name}:`, err.message);
      }
    }

    // Fetch manual stamp adjustments for this tenant
    const adjustEvents = [];
    try {
      const stampTxWhere = {
        tenantId: t.id,
        points: 0,
        OR: [
          { description: { contains: "STAMP" } },
          { description: { contains: "stamp", mode: "insensitive" } },
        ],
      };
      if (dateParams?.startDate || dateParams?.endDate) {
        stampTxWhere.createdAt = {};
        if (dateParams.startDate) stampTxWhere.createdAt.gte = new Date(dateParams.startDate);
        if (dateParams.endDate) {
          const end = new Date(dateParams.endDate);
          end.setHours(23, 59, 59, 999);
          stampTxWhere.createdAt.lte = end;
        }
      }

      const stampAdjustTxs = await mainPrisma.walletTransaction.findMany({
        where: stampTxWhere,
        include: {
          wallet: {
            include: {
              appUser: { select: { id: true, name: true, phone: true } },
            },
          },
        },
        orderBy: { createdAt: "asc" },
      });

      stampAdjustTxs.forEach((tx) => {
        const user = tx.wallet?.appUser;
        const cName = user?.name || "Valued Customer";
        const cPhone = user?.phone || "—";
        const cUserKey = cPhone !== "—" ? cPhone : (user?.id || `wallet_${tx.walletId}`);
        const desc = tx.description || "";
        const matchMeta = desc.match(/\[STAMP_ADJUST:(?:mode=([^:]+):)?delta=([-\d]+)(?::total=([-\d]+))?\]/);
        let adjMode = "adjust";
        let delta = 0;
        let total = null;

        if (matchMeta) {
          adjMode = matchMeta[1] || "";
          delta = parseInt(matchMeta[2], 10) || 0;
          total = matchMeta[3] !== undefined ? parseInt(matchMeta[3], 10) : null;
        } else {
          const legacyMatch = desc.match(/Stamps adjusted \(([+-]?\d+)\s*stamps?\)/i);
          if (legacyMatch) {
            delta = parseInt(legacyMatch[1], 10) || 0;
            adjMode = delta < 0 ? "deduct" : "add";
          }
        }

        const cleanReason = desc.replace(/\[STAMP_ADJUST:[^\]]+\]\s*/, "") || "Stamps adjusted";

        adjustEvents.push({
          id: `adjust_${tx.id}`,
          date: new Date(tx.createdAt),
          status: "adjusted",
          reason: cleanReason,
          stampsGenerated: delta,
          stampsRequired: requiredStamps,
          generatedBy: "Staff (Manual Stamp Adjustment)",
          branchName: "—",
          brandName: t.name || "Brand",
          tenantId: t.id,
          customerName: cName,
          customerPhone: cPhone,
          userKey: cUserKey,
          couponCode: null,
          type: "stamp_adjust",
          mode: adjMode,
          delta,
          total,
        });
      });
    } catch (err) {
      console.error(`Failed to fetch stamp adjustments for tenant ${t.name}:`, err.message);
    }

    // Combine and group by userKey to calculate stamp progress per customer
    const userGroups = new Map();
    [...couponEvents, ...orderEvents, ...adjustEvents].forEach((item) => {
      const k = item.userKey || "unknown";
      if (!userGroups.has(k)) userGroups.set(k, []);
      userGroups.get(k).push(item);
    });

    for (const [_, items] of userGroups.entries()) {
      items.sort((a, b) => a.date - b.date);
      let cumulative = 0;
      let hasUnclaimedCoupon = false;
      let lastCompletedIdx = -1;

      items.forEach((item) => {
        if (item.type === "order") {
          if (hasUnclaimedCoupon) {
            // Customer already has an unclaimed reward coupon — card is capped, no new stamps earned
            return;
          }
          cumulative += item.earnedStamps;
          const isCompleted = cumulative >= requiredStamps;
          const display = Math.min(cumulative, requiredStamps);
          const actIdx = activity.length;
          activity.push({
            id: item.id,
            date: item.date.toISOString(),
            status: isCompleted ? "completed" : "earned",
            reason: item.reason,
            stampsCount: `${display}/${requiredStamps}`,
            stampsGenerated: item.stampsGenerated,
            stampsRequired: requiredStamps,
            generatedBy: item.generatedBy,
            branchName: item.branchName,
            brandName: item.brandName,
            tenantId: item.tenantId,
            customerName: item.customerName,
            customerPhone: item.customerPhone,
            couponCode: null,
          });
          if (isCompleted) {
            cumulative = requiredStamps;
            lastCompletedIdx = actIdx;
          }
        } else if (item.type === "stamp_adjust") {
          if (item.mode === "set" && typeof item.total === "number" && !isNaN(item.total)) {
            cumulative = Math.min(requiredStamps, Math.max(0, item.total));
          } else {
            cumulative = Math.min(requiredStamps, Math.max(0, cumulative + (item.delta || 0)));
          }
          if (cumulative < requiredStamps) {
            hasUnclaimedCoupon = false;
          }
          const isCompleted = cumulative >= requiredStamps;
          const actIdx = activity.length;
          activity.push({
            id: item.id,
            date: item.date.toISOString(),
            status: "adjusted",
            reason: item.reason,
            stampsCount: `${cumulative}/${requiredStamps}`,
            stampsGenerated: item.stampsGenerated,
            stampsRequired: requiredStamps,
            generatedBy: item.generatedBy,
            branchName: item.branchName,
            brandName: item.brandName,
            tenantId: item.tenantId,
            customerName: item.customerName,
            customerPhone: item.customerPhone,
            couponCode: null,
          });
          if (isCompleted) {
            cumulative = requiredStamps;
            lastCompletedIdx = actIdx;
          }
        } else if (item.type === "coupon_gen") {
          hasUnclaimedCoupon = true;
          activity.push({
            id: item.id,
            date: item.date.toISOString(),
            status: item.status,
            reason: item.reason,
            stampsCount: item.stampsCount,
            stampsGenerated: item.stampsGenerated,
            stampsRequired: requiredStamps,
            generatedBy: item.generatedBy,
            branchName: item.branchName,
            brandName: item.brandName,
            tenantId: item.tenantId,
            customerName: item.customerName,
            customerPhone: item.customerPhone,
            couponCode: item.couponCode || null,
          });
          if (lastCompletedIdx >= 0 && activity[lastCompletedIdx] && !activity[lastCompletedIdx].couponCode) {
            activity[lastCompletedIdx].couponCode = item.couponCode;
          }
          lastCompletedIdx = -1;
        } else if (item.type === "coupon_redeem") {
          hasUnclaimedCoupon = false;
          cumulative = 0;
          activity.push({
            id: item.id,
            date: item.date.toISOString(),
            status: item.status,
            reason: item.reason,
            stampsCount: item.stampsCount,
            stampsGenerated: item.stampsGenerated,
            stampsRequired: requiredStamps,
            generatedBy: item.generatedBy,
            branchName: item.branchName,
            brandName: item.brandName,
            tenantId: item.tenantId,
            customerName: item.customerName,
            customerPhone: item.customerPhone,
            couponCode: item.couponCode || null,
          });
        } else {
          activity.push({
            id: item.id,
            date: item.date.toISOString(),
            status: item.status,
            reason: item.reason,
            stampsCount: item.stampsCount,
            stampsGenerated: item.stampsGenerated,
            stampsRequired: requiredStamps,
            generatedBy: item.generatedBy,
            branchName: item.branchName,
            brandName: item.brandName,
            tenantId: item.tenantId,
            customerName: item.customerName,
            customerPhone: item.customerPhone,
            couponCode: item.couponCode || null,
          });
        }
      });
    }
  }

  // 3. Fallback: Include any standalone walletTransactions mentioning Stamp not yet represented
  const seenOrderIds = new Set(activity.map((a) => a.id));
  const seenOrderNumbers = new Set();
  activity.forEach((a) => {
    const match = a.reason && a.reason.match(/#([A-Za-z0-9\-]+)/);
    if (match) seenOrderNumbers.add(match[1]);
  });

  const txWhere = {
    description: { contains: "Stamp", mode: "insensitive" },
  };
  if (resolvedTenantId) {
    txWhere.tenantId = resolvedTenantId;
  }
  if (dateParams?.startDate || dateParams?.endDate) {
    txWhere.createdAt = {};
    if (dateParams.startDate) txWhere.createdAt.gte = new Date(dateParams.startDate);
    if (dateParams.endDate) {
      const end = new Date(dateParams.endDate);
      end.setHours(23, 59, 59, 999);
      txWhere.createdAt.lte = end;
    }
  }

  try {
    const stampTxs = await mainPrisma.walletTransaction.findMany({
      where: txWhere,
      include: {
        wallet: {
          include: {
            appUser: { select: { id: true, name: true, phone: true } },
            tenant: { select: { id: true, name: true, stampPrograms: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });

    stampTxs.forEach((tx) => {
      const ref = tx.orderNumber ? tx.orderNumber.replace(/^#/, "") : null;
      if (ref && seenOrderNumbers.has(ref)) return;
      if (tx.orderId && seenOrderIds.has(`order_${tx.orderId}`)) return;
      const desc = (tx.description || "").toLowerCase();
      if (desc.includes("generated") || desc.includes("claimed") || desc.includes("redeem") || desc.includes("stamp_adjust") || desc.includes("stamps adjusted")) return;

      const tId = tx.tenantId || tx.wallet?.tenantId;
      const stampProg = Array.isArray(tx.wallet?.tenant?.stampPrograms) ? tx.wallet.tenant.stampPrograms[0] : null;
      const requiredStamps = Number(stampProg?.requiredStamps || 4);
      const match = tx.description ? tx.description.match(/\+(\d+)\s*Stamp/i) : null;
      const earnedQty = match ? Number(match[1]) : 1;
      const isCompleted = earnedQty >= requiredStamps;

      activity.push({
        id: `tx_${tx.id}`,
        date: new Date(tx.createdAt).toISOString(),
        status: isCompleted ? "completed" : "earned",
        reason: tx.orderNumber ? `Earned for Order #${tx.orderNumber}` : (tx.description || "Earned stamps"),
        stampsCount: isCompleted ? `${requiredStamps}/${requiredStamps}` : `${earnedQty}/${requiredStamps}`,
        stampsGenerated: earnedQty,
        stampsRequired: requiredStamps,
        generatedBy: "System Transaction / Order",
        branchName: "Main Branch",
        brandName: tx.wallet?.tenant?.name || "Brand",
        tenantId: tId,
        customerName: tx.wallet?.appUser?.name || "Valued Customer",
        customerPhone: tx.wallet?.appUser?.phone || "—",
        couponCode: null,
      });
    });
  } catch (txErr) {
    console.error("Failed to query fallback stamp transactions:", txErr.message);
  }

  activity.sort((a, b) => new Date(b.date) - new Date(a.date));
  return activity;
};

const getSuperAdminTiers = async () => {
  const loyaltyService = require("../../tenant/loyalty/loyalty.service");
  return loyaltyService.getTiers(null);
};

const updateSuperAdminTiers = async (tiers, user = null) => {
  const loyaltyService = require("../../tenant/loyalty/loyalty.service");
  return loyaltyService.updateTiers(null, tiers, { applyToAll: true }, user);
};

const getLoyaltyAuditLogs = async (tenantId = null, queryParams = {}) => {
  const { programType, search, limit = 50, page = 1 } = queryParams;
  const where = {};

  if (tenantId && tenantId !== "all") {
    where.tenantId = tenantId;
  }

  if (programType && programType !== "ALL") {
    where.programType = programType.toUpperCase();
  }

  if (search && search.trim()) {
    const q = search.trim();
    where.OR = [
      { userName: { contains: q, mode: "insensitive" } },
      { userEmail: { contains: q, mode: "insensitive" } },
      { tenantName: { contains: q, mode: "insensitive" } },
      { summary: { contains: q, mode: "insensitive" } },
      { summaryAr: { contains: q, mode: "insensitive" } }
    ];
  }

  const take = Math.min(Math.max(1, Number(limit) || 50), 100);
  const skip = (Math.max(1, Number(page) || 1) - 1) * take;

  const [total, logs] = await Promise.all([
    mainPrisma.loyaltyAuditLog.count({ where }),
    mainPrisma.loyaltyAuditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take,
      skip,
      include: {
        tenant: {
          select: { id: true, name: true, nameAr: true, logoUrl: true }
        }
      }
    })
  ]);

  return { total, page: Number(page) || 1, limit: take, logs };
};


const getSuperAdminStampsOverview = async (tenantId = null, queryParams = {}) => {
  const { startDate, endDate } = queryParams;
  const activity = await getSuperAdminStampActivity(tenantId, { startDate, endDate });

  const tenantWhere = { subStamps: true };
  if (tenantId && tenantId !== "all") {
    tenantWhere.OR = [{ id: tenantId }, { slug: tenantId }];
  }
  const stampTenants = await mainPrisma.tenant.findMany({
    where: tenantWhere,
    select: { id: true, name: true, slug: true, logoUrl: true, stampPrograms: true, subStamps: true },
  });

  const tenantMap = new Map();
  stampTenants.forEach((t) => tenantMap.set(t.id, t));

  const walletWhere = {
    OR: [
      { stamps: { gt: 0 } },
      { tenantId: { in: stampTenants.map((t) => t.id) } },
    ],
  };
  if (tenantId && tenantId !== "all") {
    walletWhere.tenantId = tenantId;
  }

  const wallets = await mainPrisma.wallet.findMany({
    where: walletWhere,
    include: {
      appUser: { select: { id: true, name: true, phone: true, email: true } },
      tenant: { select: { id: true, name: true, slug: true, logoUrl: true, stampPrograms: true } },
    },
    orderBy: { updatedAt: "desc" },
  });

  const couponWhere = {};
  if (tenantId && tenantId !== "all") couponWhere.tenantId = tenantId;
  const coupons = await mainPrisma.earnedCoupon.findMany({
    where: couponWhere,
    include: {
      appUser: { select: { id: true, name: true, phone: true } },
      tenant: { select: { id: true, name: true, logoUrl: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const couponByUserTenant = new Map();
  coupons.forEach((c) => {
    const key = `${c.appUserId}_${c.tenantId}`;
    if (!couponByUserTenant.has(key)) couponByUserTenant.set(key, []);
    couponByUserTenant.get(key).push(c);
  });

  const customerCards = wallets.map((w) => {
    const t = w.tenant || tenantMap.get(w.tenantId) || {};
    const stampProg = Array.isArray(t.stampPrograms) ? t.stampPrograms[0] : null;
    const requiredStamps = Number(stampProg?.requiredStamps || 6);
    const userCoupons = couponByUserTenant.get(`${w.appUserId}_${w.tenantId}`) || [];
    const activeCoupon = userCoupons.find((c) => !c.isUsed && (!c.expiresAt || new Date(c.expiresAt) > new Date())) || null;
    const redeemedCouponsCount = userCoupons.filter((c) => c.isUsed).length;

    let cardStatus = "in_progress";
    if (activeCoupon) {
      cardStatus = "claimed";
    } else if ((w.stamps || 0) >= requiredStamps) {
      cardStatus = "completed";
    }

    return {
      walletId: w.id,
      customerId: w.appUserId,
      customerName: w.appUser?.name || "Valued Customer",
      customerPhone: w.appUser?.phone || "—",
      customerEmail: w.appUser?.email || "—",
      tenantId: w.tenantId,
      brandName: t.name || "Brand",
      brandSlug: t.slug,
      brandLogo: t.logoUrl,
      programName: stampProg?.nameEn || "Stamp Program",
      programNameAr: stampProg?.nameAr || "",
      stamps: w.stamps || 0,
      requiredStamps,
      status: cardStatus,
      activeCoupon: activeCoupon ? {
        id: activeCoupon.id,
        code: activeCoupon.code,
        prizeLabel: activeCoupon.prizeLabel,
        expiresAt: activeCoupon.expiresAt,
        winDate: activeCoupon.winDate,
      } : null,
      totalRedeemed: redeemedCouponsCount,
      updatedAt: w.updatedAt,
    };
  });

  const totalStampsGenerated = activity
    .filter((a) => a.status === "earned" || a.status === "completed" || a.status === "adjusted")
    .reduce((sum, a) => sum + (Number(a.stampsGenerated) > 0 ? Number(a.stampsGenerated) : 0), 0);

  const totalRewardsClaimed = coupons.length;
  const totalRewardsRedeemed = coupons.filter((c) => c.isUsed).length;
  const totalActiveCards = customerCards.filter((c) => c.stamps > 0 || c.activeCoupon).length;
  const totalStampBrands = stampTenants.length;

  return {
    stats: {
      totalStampsGenerated,
      totalRewardsClaimed,
      totalRewardsRedeemed,
      totalActiveCards,
      totalStampBrands,
      totalEvents: activity.length,
    },
    activity,
    customerCards,
    brands: stampTenants.map((t) => ({
      id: t.id,
      name: t.name,
      slug: t.slug,
      logoUrl: t.logoUrl,
      stampProgram: Array.isArray(t.stampPrograms) ? t.stampPrograms[0] : null,
    })),
  };
};

module.exports = {
  getAll,
  getById,
  create,
  update,
  remove,
  getOverview,
  getSubscriptions,
  getLoyaltyOverview,
  getInvoices,
  getSuperAdminOrders,
  getSuperAdminOrderDetail,
  syncAllTenantOrders,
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


