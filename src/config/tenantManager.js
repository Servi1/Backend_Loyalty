const { PrismaClient } = require("@prisma/client-tenant");

// Cache to store PrismaClient instances per database URL
const tenantClients = new Map();

/**
 * Get or create a PrismaClient instance for a specific tenant database URL.
 * 
 * @param {string} dbUrl - The PostgreSQL connection string for the tenant DB.
 * @returns {PrismaClient} - The PrismaClient connected to the tenant DB.
 */
const MAX_CACHED_CLIENTS = Number(process.env.TENANT_MAX_CACHED_CLIENTS || 25);
const DEFAULT_CONNECTION_LIMIT = Number(process.env.TENANT_CONNECTION_LIMIT || 2);

const withConnectionLimit = (dbUrl) => {
  if (/connection_limit=/i.test(dbUrl)) return dbUrl;
  const sep = dbUrl.includes("?") ? "&" : "?";
  return `${dbUrl}${sep}connection_limit=${DEFAULT_CONNECTION_LIMIT}&pool_timeout=15`;
};

const getTenantClient = (dbUrl) => {
  if (!dbUrl) {
    throw new Error("A database URL is required to get a tenant client");
  }

  // Check if we already have an active client for this URL (refresh LRU order)
  if (tenantClients.has(dbUrl)) {
    const existing = tenantClients.get(dbUrl);
    tenantClients.delete(dbUrl);
    tenantClients.set(dbUrl, existing);
    return existing;
  }

  // Evict least-recently-used client if cache exceeds cap to prevent Postgres P2037
  if (tenantClients.size >= MAX_CACHED_CLIENTS) {
    const oldestKey = tenantClients.keys().next().value;
    const oldestClient = tenantClients.get(oldestKey);
    tenantClients.delete(oldestKey);
    if (oldestClient && typeof oldestClient.$disconnect === "function") {
      oldestClient.$disconnect().catch(() => {});
    }
  }

  // If not, instantiate a new client pointing to the specific tenant DB
  const client = new PrismaClient({
    datasources: {
      db: {
        url: withConnectionLimit(dbUrl),
      },
    },
  });

  // Automatically patch schema for newly added tenant columns
  ensureTenantColumns(client).catch((err) => {
    console.warn(`[Tenant DB Schema Patch] Warning updating schema for ${dbUrl.slice(-15)}:`, err.message);
  });

  // Store it in the cache
  tenantClients.set(dbUrl, client);

  return client;
};

/**
 * Safely ensures newly defined tenant columns exist on existing tenant databases.
 */
async function ensureTenantColumns(client) {
  try {
    const patches = [
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "rating" INTEGER;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "comment" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "staffRating" INTEGER;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "staffComment" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaXml" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaQrCode" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaHash" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaIcv" INTEGER;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaPih" TEXT;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaReported" BOOLEAN DEFAULT false;',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaReportedAt" TIMESTAMP(3);',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaStatus" TEXT DEFAULT \'PENDING\';',
      'ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "zatcaError" TEXT;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "googleMapsUrl" TEXT;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "rating" DOUBLE PRECISION DEFAULT 4.8;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "ratingCount" INTEGER DEFAULT 0;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "bioAr" TEXT;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "receiptAdditionalTextAr" TEXT;',
      'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "rating" DOUBLE PRECISION DEFAULT 5.0;',
      'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "ratingCount" INTEGER DEFAULT 0;',
      'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "designationAr" TEXT;',
      'ALTER TABLE "CustomRole" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "CustomRole" ADD COLUMN IF NOT EXISTS "descriptionAr" TEXT;',
      'ALTER TABLE "Table" ADD COLUMN IF NOT EXISTS "labelAr" TEXT;',
      'ALTER TABLE "Table" ADD COLUMN IF NOT EXISTS "zoneAr" TEXT;',
      'ALTER TABLE "MenuCategory" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "MenuCategory" ADD COLUMN IF NOT EXISTS "imageUrl" TEXT;',
      'ALTER TABLE "MenuCategory" ADD COLUMN IF NOT EXISTS "iconUrl" TEXT;',
      'ALTER TABLE "InventoryItem" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "InventoryItem" ADD COLUMN IF NOT EXISTS "unitAr" TEXT;',
      'ALTER TABLE "PosDevice" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "KdsDevice" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "targetTier" TEXT DEFAULT \'all\';',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "maxCustomerCount" INTEGER;',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "customerCount" INTEGER DEFAULT 0;',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "specificCustomers" JSONB DEFAULT \'[]\';',
      'ALTER TABLE "Discount" ADD COLUMN IF NOT EXISTS "applicableFeatures" JSONB DEFAULT \'["servi_app", "qr_table", "qr_cashier", "pos"]\';',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "titleAr" TEXT;',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "termsAr" TEXT;',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "targetTier" TEXT DEFAULT \'all\';',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "maxCustomerCount" INTEGER;',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "customerCount" INTEGER DEFAULT 0;',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "specificCustomers" JSONB DEFAULT \'[]\';',
      'ALTER TABLE "Coupon" ADD COLUMN IF NOT EXISTS "applicableFeatures" JSONB DEFAULT \'["servi_app", "qr_table", "qr_cashier", "pos"]\';',
      'ALTER TABLE "CustomPaymentType" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "LocationGroup" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "ProductRequest" ADD COLUMN IF NOT EXISTS "detailsAr" TEXT;',
      'ALTER TABLE "ProductRequest" ADD COLUMN IF NOT EXISTS "reasonAr" TEXT;',
      'ALTER TABLE "CustomOrderType" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "CustomOrderType" ADD COLUMN IF NOT EXISTS "descriptionAr" TEXT;',
      'ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "descriptionAr" TEXT;',
      'ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "branchId" TEXT;',
      'ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "branchIds" JSONB DEFAULT \'[]\';',
      'ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "unavailableBranchIds" JSONB DEFAULT \'[]\';',
      'ALTER TABLE "QrCashier" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT \'free\';',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "addressAr" TEXT;',
      'ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "prepExtraTime" INTEGER DEFAULT 0;',
      `CREATE TABLE IF NOT EXISTS "CdsDevice" (
        "id" TEXT PRIMARY KEY,
        "name" TEXT NOT NULL,
        "nameAr" TEXT,
        "deviceKey" TEXT UNIQUE NOT NULL,
        "isActive" BOOLEAN DEFAULT true,
        "isOnline" BOOLEAN DEFAULT false,
        "lastSeenAt" TIMESTAMP(3),
        "branchId" TEXT NOT NULL,
        "expiresAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP
      );`,
      'ALTER TABLE "CdsDevice" ADD COLUMN IF NOT EXISTS "nameAr" TEXT;',
      'ALTER TABLE "PosDevice" ADD COLUMN IF NOT EXISTS "isOnline" BOOLEAN NOT NULL DEFAULT false;',
      'ALTER TABLE "PosDevice" ADD COLUMN IF NOT EXISTS "lastSeenAt" TIMESTAMP(3);',
      'ALTER TABLE "KdsDevice" ADD COLUMN IF NOT EXISTS "isOnline" BOOLEAN NOT NULL DEFAULT false;',
      'ALTER TABLE "KdsDevice" ADD COLUMN IF NOT EXISTS "lastSeenAt" TIMESTAMP(3);',
      'ALTER TABLE "CdsDevice" ADD COLUMN IF NOT EXISTS "isOnline" BOOLEAN NOT NULL DEFAULT false;',
      'ALTER TABLE "CdsDevice" ADD COLUMN IF NOT EXISTS "lastSeenAt" TIMESTAMP(3);',
      'ALTER TABLE "StaffSchedule" ADD COLUMN IF NOT EXISTS "breakStartTime" TEXT;',
      'ALTER TABLE "StaffSchedule" ADD COLUMN IF NOT EXISTS "breakEndTime" TEXT;',
      'ALTER TABLE "StaffSchedule" ADD COLUMN IF NOT EXISTS "bufferTime" INTEGER DEFAULT 0;',
      'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "bufferTime" INTEGER DEFAULT 0;'
    ];
    for (const patch of patches) {
      await client.$executeRawUnsafe(patch).catch(() => null);
    }
  } catch (e) {
    // Ignore migration warning if tenant DB is unavailable
  }
}

/**
 * Disconnect and remove a client from the cache (useful for cleanup or when a tenant is deleted).
 */
const removeTenantClient = async (dbUrl) => {
  if (tenantClients.has(dbUrl)) {
    const client = tenantClients.get(dbUrl);
    await client.$disconnect();
    tenantClients.delete(dbUrl);
  }
};

module.exports = {
  getTenantClient,
  removeTenantClient,
};
