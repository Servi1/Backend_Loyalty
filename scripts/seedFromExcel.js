require("dotenv").config({ path: require("path").join(__dirname, "../.env") });

const path = require("path");
const fs = require("fs");
const util = require("util");
const { exec } = require("child_process");
const execPromise = util.promisify(exec);
const bcrypt = require("bcryptjs");
const { Client } = require("pg");
const ExcelJS = require("exceljs");

const { PrismaClient: TenantPrismaClient } = require("@prisma/client-tenant");
const mainPrisma = require("../src/config/prisma");

// ─── CLI Args ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const fileArg = args.find((a) => !a.startsWith("--"));
const DRY_RUN = args.includes("--dry-run");
const DIRECT_URLS = args.includes("--direct-urls");
const uploadUrlFlag = args.find((a) => a.startsWith("--upload-url="));
const UPLOAD_BASE_URL = (
  (uploadUrlFlag ? uploadUrlFlag.split("=")[1] : null) ||
  process.env.UPLOAD_BASE_URL ||
  "https://test2-api.intgservi.com"
).replace(/\/$/, "");

const EXCEL_PATH = fileArg
  ? path.resolve(process.cwd(), fileArg)
  : path.join(__dirname, "demo-seed-template.xlsx");

const VALID_ROLES = new Set([
  "BRAND_MANAGER",
  "BRANCH_MANAGER",
  "CASHIER",
  "WAITER",
  "KITCHEN",
  "CUSTOM",
  "WAREHOUSE_MANAGER",
]);

// ─── Helpers ────────────────────────────────────────────────────────────────
function unwrapCell(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") {
    if (val.hyperlink) return String(val.hyperlink).trim();
    if (val.text) return String(val.text).trim();
    if (Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text || "").join("").trim();
    }
    if (val.result !== undefined) return String(val.result).trim();
  }
  return String(val).trim();
}

function toBool(val, defaultVal = false) {
  const s = unwrapCell(val).toLowerCase();
  if (!s) return defaultVal;
  return ["true", "1", "yes", "y"].includes(s);
}

function toNum(val, defaultVal = null) {
  const s = unwrapCell(val);
  if (!s) return defaultVal;
  const n = Number(s);
  return Number.isFinite(n) ? n : defaultVal;
}

function readSheetRows(wb, sheetName) {
  const ws = wb.getWorksheet(sheetName);
  if (!ws) return [];

  const headers = [];
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    headers[colNumber] = unwrapCell(cell.value);
  });

  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj = {};
    let hasData = false;
    headers.forEach((h, colIdx) => {
      if (!h) return;
      const cellVal = unwrapCell(row.getCell(colIdx).value);
      obj[h] = cellVal;
      if (cellVal !== "") hasData = true;
    });
    if (hasData) rows.push(obj);
  });
  return rows;
}

const imageCache = new Map();

async function resolveAndUploadImage(rawUrl, type = "menus") {
  const url = unwrapCell(rawUrl);
  if (!url) return null;
  if (url.startsWith("/uploads/")) return url;

  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return url;
  }

  if (DIRECT_URLS || DRY_RUN) {
    return url;
  }

  const cacheKey = `${type}:${url}`;
  if (imageCache.has(cacheKey)) {
    return imageCache.get(cacheKey);
  }

  try {
    const imgRes = await fetch(url);
    if (!imgRes.ok) {
      throw new Error(`HTTP ${imgRes.status} downloading ${url}`);
    }
    const contentType = imgRes.headers.get("content-type") || "image/jpeg";
    const ext = contentType.includes("png")
      ? "png"
      : contentType.includes("webp")
      ? "webp"
      : contentType.includes("gif")
      ? "gif"
      : "jpg";
    const buffer = Buffer.from(await imgRes.arrayBuffer());

    const form = new FormData();
    form.append("image", new Blob([buffer], { type: contentType }), `seed-${Date.now()}.${ext}`);

    const uploadRes = await fetch(`${UPLOAD_BASE_URL}/api/upload?type=${encodeURIComponent(type)}`, {
      method: "POST",
      body: form,
    });

    if (!uploadRes.ok) {
      const txt = await uploadRes.text().catch(() => "");
      throw new Error(`Upload server HTTP ${uploadRes.status}: ${txt.slice(0, 120)}`);
    }

    const json = await uploadRes.json();
    const uploadedPath = json?.data?.imageUrl;
    if (!uploadedPath) {
      throw new Error("Upload server response missing data.imageUrl");
    }

    imageCache.set(cacheKey, uploadedPath);
    return uploadedPath;
  } catch (err) {
    console.warn(`  [Image Warning] Could not upload "${url}" (${err.message}). Keeping original URL.`);
    imageCache.set(cacheKey, url);
    return url;
  }
}

async function generateUnique8DigitKey(checkFn) {
  for (let i = 0; i < 20; i++) {
    const key = Math.floor(10000000 + Math.random() * 90000000).toString();
    const exists = await checkFn(key);
    if (!exists) return key;
  }
  throw new Error("Could not generate unique 8-digit deviceKey");
}

async function provisionTenantDb(slug) {
  const dbName = `tenant_${slug.replace(/[^a-zA-Z0-9]/g, "_")}_db`;
  const tenantUser = process.env.TENANT_DB_USER || "Serbranddb";
  const tenantPass = encodeURIComponent(process.env.TENANT_DB_PASSWORD || "AjhsGkidrsksnkoaaehbisywa");
  const tenantHost = process.env.TENANT_DB_HOST || "localhost";
  const tenantPort = process.env.TENANT_DB_PORT || "5432";
  const tenantDbUrl = `postgresql://${tenantUser}:${tenantPass}@${tenantHost}:${tenantPort}/${dbName}?schema=public`;

  const mainDbUrl = process.env.DATABASE_URL;
  const client = new Client({ connectionString: mainDbUrl });
  try {
    await client.connect();
    await client.query(`CREATE DATABASE "${dbName}" OWNER "${tenantUser}"`);
    await client.query(`GRANT ALL PRIVILEGES ON DATABASE "${dbName}" TO "${tenantUser}"`);
  } catch (err) {
    if (err.code !== "42P04") {
      throw new Error(`Failed creating DB ${dbName}: ${err.message}`);
    }
  } finally {
    await client.end().catch(() => {});
  }

  try {
    const parsedMain = new URL(mainDbUrl);
    const setupClient = new Client({
      connectionString: `postgresql://${parsedMain.username}:${parsedMain.password}@${tenantHost}:${tenantPort}/${dbName}`,
    });
    await setupClient.connect();
    await setupClient.query(`GRANT ALL ON SCHEMA public TO "${tenantUser}";`);
    await setupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${tenantUser}";`);
    await setupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${tenantUser}";`);
    await setupClient.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO "${tenantUser}";`);
    await setupClient.end().catch(() => {});
  } catch (grantErr) {
    console.warn(`  [DB Grant Warning] ${dbName}: ${grantErr.message}`);
  }

  console.log(`  Pushing tenant schema to ${dbName}...`);
  await execPromise(
    `npx prisma db push --schema=prisma/schema.tenant.prisma --accept-data-loss --skip-generate`,
    {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, TENANT_DATABASE_URL: tenantDbUrl },
    }
  );

  return tenantDbUrl;
}

// ─── Main Seeder ────────────────────────────────────────────────────────────
async function run() {
  if (!fs.existsSync(EXCEL_PATH)) {
    throw new Error(`Excel file not found: ${EXCEL_PATH}`);
  }

  console.log(`\nReading workbook: ${EXCEL_PATH}`);
  console.log(`Mode: ${DRY_RUN ? "DRY RUN (no DB/upload writes)" : "LIVE SEED"}`);
  console.log(`Image Mode: ${DIRECT_URLS ? "Direct URLs (no re-upload)" : `Upload to ${UPLOAD_BASE_URL}/api/upload`}\n`);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(EXCEL_PATH);

  const tenants = readSheetRows(wb, "Tenants");
  const locationGroups = readSheetRows(wb, "LocationGroups");
  const branches = readSheetRows(wb, "Branches");
  const orderTypes = readSheetRows(wb, "OrderTypes");
  const staff = readSheetRows(wb, "Staff");
  const staffSchedules = readSheetRows(wb, "StaffSchedules");
  const menuCategories = readSheetRows(wb, "MenuCategories");
  const menuItems = readSheetRows(wb, "MenuItems");
  const posDevices = readSheetRows(wb, "PosDevices");
  const pagerDevices = readSheetRows(wb, "PagerDevices");
  const qrCashiers = readSheetRows(wb, "QrCashiers");
  const qrTables = readSheetRows(wb, "QrTables");
  const loyaltyConfigs = readSheetRows(wb, "LoyaltyConfig");
  const loyaltyTiersRows = readSheetRows(wb, "LoyaltyTiers");
  const stampProgramRows = readSheetRows(wb, "StampPrograms");

  // Validate basic structure
  if (tenants.length === 0) {
    throw new Error("Tenants sheet is empty.");
  }
  for (const t of tenants) {
    if (!t.name || !t.slug) {
      throw new Error(`Tenant row missing required 'name' or 'slug': ${JSON.stringify(t)}`);
    }
  }
  for (const s of staff) {
    if (s.role && !VALID_ROLES.has(s.role)) {
      throw new Error(`Invalid staff role "${s.role}" for ${s.email || s.name}. Valid: ${[...VALID_ROLES].join(", ")}`);
    }
  }

  console.log("Workbook summary:");
  console.log(`  Tenants:         ${tenants.length}`);
  console.log(`  LocationGroups:  ${locationGroups.length}`);
  console.log(`  Branches:        ${branches.length}`);
  console.log(`  OrderTypes:      ${orderTypes.length}`);
  console.log(`  Staff:           ${staff.length}`);
  console.log(`  StaffSchedules:  ${staffSchedules.length}`);
  console.log(`  MenuCategories:  ${menuCategories.length}`);
  console.log(`  MenuItems:       ${menuItems.length}`);
  console.log(`  PosDevices:      ${posDevices.length}`);
  console.log(`  PagerDevices:    ${pagerDevices.length}`);
  console.log(`  QrCashiers:      ${qrCashiers.length}`);
  console.log(`  QrTables:        ${qrTables.length}`);
  console.log(`  LoyaltyConfig:   ${loyaltyConfigs.length}`);
  console.log(`  LoyaltyTiers:    ${loyaltyTiersRows.length}`);
  console.log(`  StampPrograms:   ${stampProgramRows.length}\n`);

  if (DRY_RUN) {
    console.log("Dry run validation passed! No changes were written.");
    return;
  }

  // 1. Upsert TenantCategories in Main DB
  const uniqueCategories = [...new Set(tenants.map((t) => t.category).filter(Boolean))];
  for (const catName of uniqueCategories) {
    await mainPrisma.tenantCategory.upsert({
      where: { name: catName },
      update: {},
      create: { name: catName },
    });
  }

  // 2. Process each Tenant
  for (const t of tenants) {
    const slug = t.slug.toLowerCase().trim();
    console.log(`\n━━━ Seeding Tenant: ${t.name} (${slug}) [${t.category || "Uncategorized"}] ━━━`);

    const logoUrl = await resolveAndUploadImage(t.logoUrl, "logos");
    const bannerUrl = await resolveAndUploadImage(t.bannerUrl, "logos");
    const defaultBranchCover = await resolveAndUploadImage(t.branchCoverUrl, "branches");

    let tenant = await mainPrisma.tenant.findUnique({ where: { slug } });
    let tenantDbUrl;

    if (!tenant) {
      tenantDbUrl = await provisionTenantDb(slug);
      tenant = await mainPrisma.tenant.create({
        data: {
          name: t.name,
          nameAr: t.nameAr || null,
          slug,
          dbUrl: tenantDbUrl,
          category: t.category || null,
          logoUrl,
          bannerUrl,
          primaryColor: t.primaryColor || "#6366f1",
          accentColor: t.accentColor || "#f59e0b",
          contactEmail: t.contactEmail || null,
          phone: t.phone || null,
          city: t.city || null,
          country: t.country || null,
          timezone: t.timezone || "Asia/Riyadh",
          currency: t.currency || "SAR",
          vatPercentage: toNum(t.vatPercentage, 15.0),
          subAppServi: toBool(t.subAppServi, true),
          subPos: toBool(t.subPos, true),
          posQuantity: toNum(t.posQuantity, 2),
          subQrTable: toBool(t.subQrTable, true),
          qrTableQuantity: toNum(t.qrTableQuantity, 10),
          subQrCashier: toBool(t.subQrCashier, true),
          qrCashierQuantity: toNum(t.qrCashierQuantity, 5),
          branchLimit: toNum(t.branchLimit, 5),
          isActive: true,
        },
      });
    } else {
      tenantDbUrl = tenant.dbUrl;
      tenant = await mainPrisma.tenant.update({
        where: { id: tenant.id },
        data: {
          name: t.name,
          nameAr: t.nameAr || tenant.nameAr,
          category: t.category || tenant.category,
          logoUrl: logoUrl || tenant.logoUrl,
          bannerUrl: bannerUrl || tenant.bannerUrl,
          primaryColor: t.primaryColor || tenant.primaryColor,
          accentColor: t.accentColor || tenant.accentColor,
        },
      });
    }

    // Safely sync subPager / pagerQuantity if present in schema
    await mainPrisma
      .$executeRawUnsafe(
        `UPDATE "Tenant" SET "subPager" = $1, "pagerQuantity" = $2 WHERE "id" = $3`,
        toBool(t.subPager, true),
        toNum(t.pagerQuantity, 5),
        tenant.id
      )
      .catch(() => null);

    const sep = tenantDbUrl.includes("?") ? "&" : "?";
    const tenantDb = new TenantPrismaClient({
      datasources: { db: { url: `${tenantDbUrl}${sep}connection_limit=2` } },
    });
    try {

    // Seed default order types only if empty AND not provided in OrderTypes sheet
    const hasExcelOrderTypes = orderTypes.some((ot) => ot.tenantSlug === slug);
    const otCount = await tenantDb.customOrderType.count();
    if (otCount === 0 && !hasExcelOrderTypes) {
      await tenantDb.customOrderType.createMany({
        data: [
          { name: "Dine In", isActive: true },
          { name: "Takeaway", isActive: true },
          { name: "Delivery", isActive: true },
          { name: "Deliver to Car", isActive: true },
          { name: "Scheduled", isActive: true },
        ],
      });
    }

    // Create/Update Brand Admin from Tenants sheet
    if (t.adminEmail && t.adminPassword) {
      const hashedPassword = await bcrypt.hash(t.adminPassword, 10);
      const existingAdmin = await tenantDb.user.findUnique({ where: { email: t.adminEmail } });
      if (!existingAdmin) {
        await tenantDb.user.create({
          data: {
            email: t.adminEmail,
            password: hashedPassword,
            name: `${t.name} Admin`,
            role: "BRAND_MANAGER",
            isActive: true,
          },
        });
      }
    }

    // 2a. Location Groups
    const tGroups = locationGroups.filter((g) => g.tenantSlug === slug);
    const groupMap = new Map();
    for (const g of tGroups) {
      let group = await tenantDb.locationGroup.findFirst({ where: { name: g.name } });
      if (!group) {
        group = await tenantDb.locationGroup.create({
          data: { name: g.name, nameAr: g.nameAr || null, locations: [] },
        });
      } else {
        group = await tenantDb.locationGroup.update({
          where: { id: group.id },
          data: { nameAr: g.nameAr || group.nameAr },
        });
      }
      groupMap.set(g.name, group);
    }

    // 2b. Branches
    const tBranches = branches.filter((b) => b.tenantSlug === slug);
    const branchMap = new Map();
    const groupBranchIds = new Map();

    for (const b of tBranches) {
      const coverImg = (await resolveAndUploadImage(b.imageUrl, "branches")) || defaultBranchCover;
      const group = b.locationGroupName ? groupMap.get(b.locationGroupName) : null;

      let branch = await tenantDb.branch.findFirst({ where: { name: b.name } });
      const branchPayload = {
        name: b.name,
        nameAr: b.nameAr || null,
        locationGroupId: group ? group.id : null,
        city: b.city || t.city || null,
        address: b.address || null,
        country: t.country || null,
        phone: b.phone || null,
        email: b.email || null,
        openingTime: b.openingTime || "08:00 AM",
        closingTime: b.closingTime || "11:00 PM",
        hours: b.hours || "10am - 11pm",
        lat: toNum(b.lat, null),
        lng: toNum(b.lng, null),
        imageUrl: coverImg,
        isOpen: toBool(b.isOpen, true),
        posEnabled: toBool(b.posEnabled, true),
        pagerEnabled: toBool(b.pagerEnabled, true),
        qrEnabled: toBool(b.qrEnabled, true),
        tablesEnabled: toBool(b.tablesEnabled, true),
        appServiEnabled: toBool(t.subAppServi, true),
      };

      if (!branch) {
        branch = await tenantDb.branch.create({ data: branchPayload });
      } else {
        branch = await tenantDb.branch.update({ where: { id: branch.id }, data: branchPayload });
      }

      branchMap.set(b.name, branch);
      if (group) {
        if (!groupBranchIds.has(group.id)) groupBranchIds.set(group.id, []);
        groupBranchIds.get(group.id).push(branch.id);
      }
    }

    // Sync LocationGroup.locations JSON array
    for (const [groupId, bIds] of groupBranchIds.entries()) {
      await tenantDb.locationGroup.update({
        where: { id: groupId },
        data: { locations: bIds },
      });
    }

    // 2b-2. Order Types (CustomOrderType)
    const tOrderTypes = orderTypes.filter((ot) => ot.tenantSlug === slug);
    const orderTypeMap = new Map();
    const allBranchIdsForOt = [...branchMap.values()].map((b) => b.id);
    for (const ot of tOrderTypes) {
      let targetBranchIds = [];
      if (!ot.branchNames || ot.branchNames.toUpperCase() === "ALL") {
        targetBranchIds = allBranchIdsForOt;
      } else {
        targetBranchIds = ot.branchNames
          .split(",")
          .map((n) => branchMap.get(n.trim())?.id)
          .filter(Boolean);
      }

      let existingOt = await tenantDb.customOrderType.findFirst({
        where: { name: { equals: ot.name, mode: "insensitive" } },
      });

      const otData = {
        name: ot.name,
        nameAr: ot.nameAr || null,
        description: ot.description || null,
        descriptionAr: ot.descriptionAr || null,
        isActive: toBool(ot.isActive, true),
        branches: { set: targetBranchIds.map((id) => ({ id })) },
      };

      if (!existingOt) {
        existingOt = await tenantDb.customOrderType.create({
          data: {
            name: ot.name,
            nameAr: ot.nameAr || null,
            description: ot.description || null,
            descriptionAr: ot.descriptionAr || null,
            isActive: toBool(ot.isActive, true),
            branches: { connect: targetBranchIds.map((id) => ({ id })) },
          },
        });
      } else {
        existingOt = await tenantDb.customOrderType.update({
          where: { id: existingOt.id },
          data: otData,
        });
      }
      orderTypeMap.set(existingOt.name.toLowerCase().trim(), existingOt);
    }

    // Include any pre-existing CustomOrderTypes in orderTypeMap
    const existingOts = await tenantDb.customOrderType.findMany();
    for (const ot of existingOts) {
      const k = ot.name.toLowerCase().trim();
      if (!orderTypeMap.has(k)) orderTypeMap.set(k, ot);
    }

    // 2c. Staff
    const tStaff = staff.filter((s) => s.tenantSlug === slug);
    const staffByEmail = new Map();
    for (const s of tStaff) {
      const branch = s.branchName ? branchMap.get(s.branchName) : null;
      const hashedPassword = s.password ? await bcrypt.hash(s.password, 10) : null;
      const avatarUrl = await resolveAndUploadImage(s.avatarUrl, "avatars");
      const bufferTime = toNum(s.bufferTime, 0);

      let userRecord = s.email
        ? await tenantDb.user.findUnique({ where: { email: s.email } })
        : s.phone
        ? await tenantDb.user.findUnique({ where: { phone: s.phone } })
        : null;

      if (!userRecord) {
        userRecord = await tenantDb.user.create({
          data: {
            name: s.name,
            nameAr: s.nameAr || null,
            designationAr: s.designationAr || null,
            email: s.email || null,
            phone: s.phone || null,
            password: hashedPassword,
            pinCode: s.pinCode || null,
            role: s.role || "CASHIER",
            bufferTime,
            avatarUrl,
            isActive: toBool(s.isActive, true),
            branchId: branch ? branch.id : null,
          },
        });
      } else {
        userRecord = await tenantDb.user.update({
          where: { id: userRecord.id },
          data: {
            name: s.name || userRecord.name,
            nameAr: s.nameAr || userRecord.nameAr,
            designationAr: s.designationAr || userRecord.designationAr,
            pinCode: s.pinCode || userRecord.pinCode,
            role: s.role || userRecord.role,
            bufferTime,
            avatarUrl: avatarUrl || userRecord.avatarUrl,
            branchId: branch ? branch.id : userRecord.branchId,
          },
        });
      }
      if (userRecord.email) {
        staffByEmail.set(userRecord.email.toLowerCase().trim(), { user: userRecord, row: s });
      }
    }

    // 2d. Menu Categories
    const tMenuCats = menuCategories.filter((c) => c.tenantSlug === slug);
    const catMap = new Map();
    for (const c of tMenuCats) {
      const img = await resolveAndUploadImage(c.imageUrl, "menus");
      let cat = await tenantDb.menuCategory.findFirst({ where: { name: c.name } });
      if (!cat) {
        cat = await tenantDb.menuCategory.create({
          data: {
            name: c.name,
            nameAr: c.nameAr || null,
            order: toNum(c.order, 0),
            imageUrl: img,
          },
        });
      } else {
        cat = await tenantDb.menuCategory.update({
          where: { id: cat.id },
          data: {
            nameAr: c.nameAr || cat.nameAr,
            order: toNum(c.order, cat.order),
            imageUrl: img || cat.imageUrl,
          },
        });
      }
      catMap.set(c.name, cat);
    }

    // 2e. Menu Items
    const tItems = menuItems.filter((i) => i.tenantSlug === slug);
    const allBranchIds = [...branchMap.values()].map((b) => b.id);
    const itemMap = new Map();
    for (const item of tItems) {
      const cat = catMap.get(item.categoryName);
      if (!cat) {
        console.warn(`  [MenuItem Skipped] Category "${item.categoryName}" not found for "${item.name}"`);
        continue;
      }

      let targetBranchIds = [];
      if (!item.branchNames || item.branchNames.toUpperCase() === "ALL") {
        targetBranchIds = allBranchIds;
      } else {
        targetBranchIds = item.branchNames
          .split(",")
          .map((n) => branchMap.get(n.trim())?.id)
          .filter(Boolean);
      }

      let modifiers = [];
      if (item.modifiersJson) {
        try {
          modifiers = JSON.parse(item.modifiersJson);
        } catch {
          console.warn(`  [MenuItem Warning] Invalid modifiersJson for "${item.name}", defaulting to []`);
        }
      }

      const imageUrl = await resolveAndUploadImage(item.imageUrl, "menus");
      const existingItem = await tenantDb.menuItem.findFirst({
        where: { name: item.name, categoryId: cat.id },
      });

      let targetOrderTypeIds = [];
      if (item.orderTypeNames) {
        if (item.orderTypeNames.trim().toUpperCase() === "ALL") {
          targetOrderTypeIds = [...orderTypeMap.values()].map((o) => o.id);
        } else {
          targetOrderTypeIds = item.orderTypeNames
            .split(",")
            .map((n) => orderTypeMap.get(n.trim().toLowerCase())?.id)
            .filter(Boolean);
        }
      }

      const itemPayload = {
        name: item.name,
        nameAr: item.nameAr || null,
        description: item.description || null,
        descriptionAr: item.descriptionAr || null,
        price: toNum(item.price, 0),
        prepTime: toNum(item.prepTime, 15),
        isAvailable: toBool(item.isAvailable, true),
        isChefPick: toBool(item.isChefPick, false),
        imageUrl,
        modifiers,
        branchId: targetBranchIds[0] || null,
        branchIds: targetBranchIds,
        customOrderTypeIds: targetOrderTypeIds,
        categoryId: cat.id,
      };

      let savedItem;
      if (!existingItem) {
        savedItem = await tenantDb.menuItem.create({ data: itemPayload });
      } else {
        savedItem = await tenantDb.menuItem.update({ where: { id: existingItem.id }, data: itemPayload });
      }
      itemMap.set(savedItem.name.toLowerCase().trim(), savedItem);
    }

    // Ensure itemMap also includes any existing MenuItems in tenantDb
    const allTenantItems = await tenantDb.menuItem.findMany({ select: { id: true, name: true } });
    for (const mi of allTenantItems) {
      const k = mi.name.toLowerCase().trim();
      if (!itemMap.has(k)) itemMap.set(k, mi);
    }

    // 2e-2. Staff Specialties & Schedules (with bufferTime & breaks)
    const DAY_NAME_MAP = {
      sun: 0, sunday: 0,
      mon: 1, monday: 1,
      tue: 2, tuesday: 2,
      wed: 3, wednesday: 3,
      thu: 4, thursday: 4,
      fri: 5, friday: 5,
      sat: 6, saturday: 6,
    };
    const parseDaysOfWeek = (raw) => {
      const s = unwrapCell(raw);
      if (!s) return [];
      return s
        .split(",")
        .map((part) => {
          const clean = part.trim().toLowerCase();
          if (/^[0-6]$/.test(clean)) return Number(clean);
          return DAY_NAME_MAP[clean] ?? null;
        })
        .filter((d) => d !== null);
    };

    for (const { user: staffUser, row: sRow } of staffByEmail.values()) {
      if (sRow.specialtyItemNames) {
        const specResolved =
          sRow.specialtyItemNames.trim().toUpperCase() === "ALL"
            ? [...itemMap.values()]
            : sRow.specialtyItemNames
                .split(",")
                .map((n) => itemMap.get(n.trim().toLowerCase()))
                .filter(Boolean);
        if (specResolved.length > 0) {
          await tenantDb.user.update({
            where: { id: staffUser.id },
            data: { specialties: { set: specResolved.map((i) => ({ id: i.id })) } },
          });
        }
      }
    }

    const tSchedules = staffSchedules.filter((sc) => sc.tenantSlug === slug);
    const schedulesByUserId = new Map();
    for (const sc of tSchedules) {
      const emailKey = (sc.staffEmail || "").toLowerCase().trim();
      let staffEntry = staffByEmail.get(emailKey)?.user;
      if (!staffEntry && emailKey) {
        staffEntry = await tenantDb.user.findUnique({ where: { email: emailKey } });
      }
      if (!staffEntry) {
        console.warn(`  [StaffSchedule Skipped] Staff "${sc.staffEmail}" not found`);
        continue;
      }
      const days = parseDaysOfWeek(sc.dayOfWeek);
      if (!schedulesByUserId.has(staffEntry.id)) schedulesByUserId.set(staffEntry.id, []);
      for (const dayOfWeek of days) {
        schedulesByUserId.get(staffEntry.id).push({
          userId: staffEntry.id,
          dayOfWeek,
          startTime: sc.startTime || "09:00",
          endTime: sc.endTime || "17:00",
          breakStartTime: sc.breakStartTime || null,
          breakEndTime: sc.breakEndTime || null,
          bufferTime: sc.bufferTime !== "" ? toNum(sc.bufferTime, staffEntry.bufferTime || 0) : (staffEntry.bufferTime || 0),
        });
      }
    }

    for (const [userId, schedRows] of schedulesByUserId.entries()) {
      await tenantDb.staffSchedule.deleteMany({ where: { userId } });
      if (schedRows.length > 0) {
        await tenantDb.staffSchedule.createMany({ data: schedRows, skipDuplicates: true });
      }
    }

    // 2f. POS Devices
    for (const p of posDevices.filter((x) => x.tenantSlug === slug)) {
      const branch = branchMap.get(p.branchName);
      if (!branch) continue;
      const exists = await tenantDb.posDevice.findFirst({ where: { name: p.name, branchId: branch.id } });
      if (!exists) {
        const deviceKey =
          p.deviceKey ||
          (await generateUnique8DigitKey(async (k) =>
            Boolean(await tenantDb.posDevice.findUnique({ where: { deviceKey: k } }))
          ));
        await tenantDb.posDevice.create({
          data: { name: p.name, nameAr: p.nameAr || null, deviceKey, branchId: branch.id, isActive: true },
        });
      }
    }

    // 2g. Pager Devices
    for (const pg of pagerDevices.filter((x) => x.tenantSlug === slug)) {
      const branch = branchMap.get(pg.branchName);
      if (!branch) continue;
      const exists = await tenantDb.pagerDevice.findFirst({ where: { name: pg.name, branchId: branch.id } });
      if (!exists) {
        const deviceKey =
          pg.deviceKey ||
          (await generateUnique8DigitKey(async (k) =>
            Boolean(await tenantDb.pagerDevice.findUnique({ where: { deviceKey: k } }))
          ));
        await tenantDb.pagerDevice.create({
          data: { name: pg.name, nameAr: pg.nameAr || null, deviceKey, branchId: branch.id, isActive: true },
        });
      }
    }

    // 2h. QR Cashiers
    for (const qc of qrCashiers.filter((x) => x.tenantSlug === slug)) {
      const branch = branchMap.get(qc.branchName);
      if (!branch) continue;
      const exists = await tenantDb.qrCashier.findFirst({ where: { name: qc.name, branchId: branch.id } });
      if (!exists) {
        const qrCode = qc.qrCode || `cashier_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        await tenantDb.qrCashier.create({
          data: { name: qc.name, qrCode, branchId: branch.id, isActive: true },
        });
      }
    }

    // 2i. QR Tables
    for (const tb of qrTables.filter((x) => x.tenantSlug === slug)) {
      const branch = branchMap.get(tb.branchName);
      if (!branch) continue;
      const exists = await tenantDb.table.findFirst({ where: { label: tb.label, branchId: branch.id } });
      if (!exists) {
        const qrCode = tb.qrCode || `tbl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        await tenantDb.table.create({
          data: {
            label: tb.label,
            labelAr: tb.labelAr || null,
            seats: toNum(tb.seats, 4),
            zone: tb.zone || "Main",
            zoneAr: tb.zoneAr || null,
            qrCode,
            status: "free",
            isActive: true,
            branchId: branch.id,
          },
        });
      }
    }

    // 2j. Loyalty Config (Points, Tiers & Associated Menu Items) & Stamp Programs
    const resolveItemNamesList = (rawNames) => {
      const s = unwrapCell(rawNames);
      if (!s) return { ids: [], names: [] };
      if (s.toUpperCase() === "ALL") {
        const all = [...itemMap.values()];
        return { ids: all.map((i) => i.id), names: all.map((i) => i.name) };
      }
      const matched = s
        .split(",")
        .map((n) => itemMap.get(n.trim().toLowerCase()))
        .filter(Boolean);
      return { ids: matched.map((i) => i.id), names: matched.map((i) => i.name) };
    };

    const lc = loyaltyConfigs.find((x) => x.tenantSlug === slug);
    const tTiers = loyaltyTiersRows.filter((x) => x.tenantSlug === slug);
    const tStamps = stampProgramRows.filter((x) => x.tenantSlug === slug);

    const tenantLoyaltyUpdate = {};

    if (lc) {
      const earnResolved = resolveItemNamesList(lc.earnEligibleItemNames);
      const itemPointsMap = {};
      if (lc.itemPointsRules) {
        const rulesStr = lc.itemPointsRules.trim();
        if (rulesStr.startsWith("{")) {
          try {
            const parsed = JSON.parse(rulesStr);
            for (const [k, v] of Object.entries(parsed)) {
              const found = itemMap.get(k.toLowerCase().trim());
              if (found) itemPointsMap[found.id] = Number(v) || 0;
            }
          } catch {}
        } else {
          for (const pair of rulesStr.split(",")) {
            const idx = pair.lastIndexOf(":");
            if (idx === -1) continue;
            const iName = pair.slice(0, idx).trim().toLowerCase();
            const pts = Number(pair.slice(idx + 1).trim());
            const found = itemMap.get(iName);
            if (found && Number.isFinite(pts)) {
              itemPointsMap[found.id] = pts;
            }
          }
        }
      }

      Object.assign(tenantLoyaltyUpdate, {
        subLoyalty: toBool(lc.subLoyalty, true),
        loyaltyEnabled: toBool(lc.loyaltyEnabled, true),
        loyaltyAddPoints: toBool(lc.loyaltyAddPoints, true),
        loyaltyRedeemPoints: toBool(lc.loyaltyRedeemPoints, true),
        loyaltyEarnMode: lc.loyaltyEarnMode || "spend",
        loyaltyEarnRate: toNum(lc.loyaltyEarnRate, 1.0),
        loyaltyRedeemRate: toNum(lc.loyaltyRedeemRate, 100.0),
        loyaltyEligibleItemIds: earnResolved.ids,
        loyaltyEligibleItemNames: earnResolved.names,
        loyaltyItemPoints: itemPointsMap,
      });

      const redeemResolved = resolveItemNamesList(lc.redeemEligibleItemNames);
      await mainPrisma
        .$executeRawUnsafe(
          `UPDATE "Tenant" SET "loyaltyRedeemEligibleItemIds" = $1::jsonb, "loyaltyRedeemEligibleItemNames" = $2::jsonb WHERE id = $3`,
          JSON.stringify(redeemResolved.ids),
          JSON.stringify(redeemResolved.names),
          tenant.id
        )
        .catch(() => null);
    }

    if (tTiers.length > 0) {
      tenantLoyaltyUpdate.loyaltyTiers = tTiers
        .map((tr, idx) => ({
          id: tr.id || tr.name.toLowerCase().replace(/\s+/g, "_"),
          name: tr.name,
          level: toNum(tr.level, idx + 1),
          icon: tr.icon || "⭐",
          minOrders: toNum(tr.minOrders, 0),
          minPurchaseValue: toNum(tr.minPurchaseValue, 0),
          dailyCap: tr.dailyCap === "" ? null : toNum(tr.dailyCap, 0),
          dailyCapType: tr.dailyCapType || "capped",
          status: tr.status || "active",
        }))
        .sort((a, b) => a.level - b.level);
    }

    if (tStamps.length > 0) {
      const subStampsFlag = tStamps.some((sp) => toBool(sp.subStamps, true));
      tenantLoyaltyUpdate.subStamps = subStampsFlag;
      tenantLoyaltyUpdate.stampPrograms = tStamps.map((sp, idx) => {
        const stampEligible = resolveItemNamesList(sp.eligibleItemNames);
        const rewardItem = sp.rewardItemName
          ? itemMap.get(sp.rewardItemName.toLowerCase().trim())
          : null;
        return {
          id: `stamp_${slug}_${idx + 1}`,
          enabled: toBool(sp.enabled, true),
          nameEn: sp.nameEn || "Stamp Card",
          nameAr: sp.nameAr || "",
          requiredStamps: toNum(sp.requiredStamps, 6),
          rewardTextEn: sp.rewardTextEn || "Free Reward",
          rewardTextAr: sp.rewardTextAr || "",
          cardBgColor: sp.cardBgColor || "#7F1D1D",
          cardTextColor: sp.cardTextColor || "#FFFFFF",
          eligibleItemIds: stampEligible.ids,
          eligibleItemNames: stampEligible.names,
          rewardItemId: rewardItem ? rewardItem.id : null,
          rewardItemName: rewardItem ? rewardItem.name : sp.rewardItemName || "",
          expiryDays: toNum(sp.expiryDays, 30),
          updatedAt: new Date().toISOString(),
        };
      });
    }

    if (Object.keys(tenantLoyaltyUpdate).length > 0) {
      await mainPrisma.tenant.update({
        where: { id: tenant.id },
        data: tenantLoyaltyUpdate,
      });
    }

    console.log(`  Done seeding ${t.name}: ${branchMap.size} branches, ${tStaff.length} staff, ${tItems.length} menu items.`);
    } finally {
      await tenantDb.$disconnect().catch(() => {});
    }
  }

  console.log("\nAll demo tenants seeded successfully!");
}

run()
  .catch((err) => {
    console.error("\n[Seed Error]", err);
    process.exit(1);
  })
  .finally(async () => {
    await mainPrisma.$disconnect().catch(() => {});
  });
