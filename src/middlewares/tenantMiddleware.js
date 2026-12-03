const jwt = require("jsonwebtoken");
const config = require("../config");
const ApiError = require("../utils/ApiError");
const mainPrisma = require("../config/prisma");
const { getTenantClient } = require("../config/tenantManager");

/**
 * Extract tenantId from request (header, params, or query), look up the tenant 
 * in the main database, and attach their specific PrismaClient to req.tenantDb.
 */
const extractTenant = async (req, _res, next) => {
  try {
    const tenantId =
      req.params.tenantId || req.headers["x-tenant-id"] || req.query.tenantId;

    console.log(`[DEBUG extractTenant] tenantId: "${tenantId}"`);

    if (!tenantId || tenantId === "all" || tenantId === "null" || tenantId === "undefined") {
      return next();
    }

    // Lookup the tenant in the main registry by either ID or Slug
    const tenant = await mainPrisma.tenant.findFirst({
      where: {
        OR: [
          { id: tenantId },
          { slug: tenantId }
        ]
      },
    });

    if (!tenant) {
      return next(new ApiError(404, "Tenant not found"));
    }

    // Safely hydrate subscriptionPaused and loyalty redeem settings via raw SQL in case Prisma client predates schema patch
    let subscriptionPaused = Boolean(tenant.subscriptionPaused);
    try {
      const extraRows = await mainPrisma.$queryRawUnsafe(
        'SELECT "subscriptionPaused", "loyaltyRedeemEligibleItemIds", "loyaltyRedeemEligibleItemNames" FROM "Tenant" WHERE "id" = $1 LIMIT 1',
        tenant.id
      );
      if (Array.isArray(extraRows) && extraRows[0]) {
        if (extraRows[0].subscriptionPaused !== undefined) {
          subscriptionPaused = Boolean(extraRows[0].subscriptionPaused);
        }
        tenant.loyaltyRedeemEligibleItemIds = extraRows[0].loyaltyRedeemEligibleItemIds || null;
        tenant.loyaltyRedeemEligibleItemNames = extraRows[0].loyaltyRedeemEligibleItemNames || null;
      }
    } catch {
      // Ignore if column doesn't exist yet
    }
    tenant.subscriptionPaused = subscriptionPaused;

    // Account Status check (allow Super Admin routes even if tenant is inactive)
    let isSuperAdmin = Boolean(
      req.admin ||
      (req.user?.role &&
        (String(req.user.role).toUpperCase() === "SUPER_ADMIN" ||
         String(req.user.role).startsWith("admin-role-")))
    );

    // extractTenant often runs before authenticate() on /tenant/:tenantId routes,
    // so check the Bearer token here before blocking an inactive tenant for a Super Admin.
    if (!tenant.isActive && !isSuperAdmin) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        try {
          const token = authHeader.split(" ")[1];
          const decoded = jwt.verify(token, config.jwt.secret);
          if (decoded?.type === "super_admin" && decoded?.sub) {
            const admin = await mainPrisma.superAdmin.findUnique({ where: { id: decoded.sub } });
            if (admin) {
              isSuperAdmin = true;
            }
          }
        } catch {
          // Invalid/expired token will be handled by authenticate()
        }
      }
    }

    if (!tenant.isActive && !isSuperAdmin) {
      return next(new ApiError(403, "Account inactive. Your brand account has been deactivated by administration. Please contact support."));
    }

    // Attach the tenant ID and the specific database client to the request
    req.tenantId = tenant.id;
    req.tenant = tenant;
    req.tenantDb = getTenantClient(tenant.dbUrl);
    next();
  } catch (error) {
    next(new ApiError(500, "Error connecting to tenant database"));
  }
};

module.exports = { extractTenant };
