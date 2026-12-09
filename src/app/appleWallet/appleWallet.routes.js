const { Router } = require("express");
const mainPrisma = require("../../config/prisma");
const appleWalletService = require("../../services/appleWallet.service");

const router = Router();

/**
 * 1. Register a device to receive push notifications for a pass
 * POST /v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber
 */
router.post(
  "/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber",
  async (req, res, next) => {
    try {
      const { deviceLibraryIdentifier, passTypeIdentifier, serialNumber } = req.params;
      if (!appleWalletService.verifyPassAuthToken(serialNumber, req.headers.authorization)) {
        return res.status(401).send();
      }

      const pushToken = req.body?.pushToken;
      if (!pushToken) {
        return res.status(400).json({ error: "pushToken is required" });
      }

      const existing = await mainPrisma.appleWalletRegistration.findUnique({
        where: {
          deviceLibraryIdentifier_passTypeIdentifier_serialNumber: {
            deviceLibraryIdentifier,
            passTypeIdentifier,
            serialNumber,
          },
        },
      });

      if (existing) {
        await mainPrisma.appleWalletRegistration.update({
          where: { id: existing.id },
          data: { pushToken },
        });
        return res.status(200).send();
      }

      await mainPrisma.appleWalletRegistration.create({
        data: {
          deviceLibraryIdentifier,
          passTypeIdentifier,
          serialNumber,
          pushToken,
        },
      });
      return res.status(201).send();
    } catch (err) {
      next(err);
    }
  }
);

/**
 * 2. Unregister a device
 * DELETE /v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber
 */
router.delete(
  "/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber",
  async (req, res, next) => {
    try {
      const { deviceLibraryIdentifier, passTypeIdentifier, serialNumber } = req.params;
      if (!appleWalletService.verifyPassAuthToken(serialNumber, req.headers.authorization)) {
        return res.status(401).send();
      }

      await mainPrisma.appleWalletRegistration.deleteMany({
        where: {
          deviceLibraryIdentifier,
          passTypeIdentifier,
          serialNumber,
        },
      });
      return res.status(200).send();
    } catch (err) {
      next(err);
    }
  }
);

/**
 * 3. Get serial numbers for passes associated with a device
 * GET /v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier
 */
router.get(
  "/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier",
  async (req, res, next) => {
    try {
      const { deviceLibraryIdentifier, passTypeIdentifier } = req.params;
      const passesUpdatedSince = req.query.passesUpdatedSince;

      const where = {
        deviceLibraryIdentifier,
        passTypeIdentifier,
      };

      if (passesUpdatedSince) {
        const ms = Number(passesUpdatedSince);
        const sinceDate = Number.isFinite(ms) ? new Date(ms) : new Date(passesUpdatedSince);
        if (!Number.isNaN(sinceDate.getTime())) {
          where.updatedAt = { gt: sinceDate };
        }
      }

      const regs = await mainPrisma.appleWalletRegistration.findMany({
        where,
        select: { serialNumber: true },
      });

      if (!regs || regs.length === 0) {
        return res.status(204).send();
      }

      return res.status(200).json({
        serialNumbers: regs.map((r) => r.serialNumber),
        lastUpdated: String(Date.now()),
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * 4. Get the latest version of a pass
 * GET /v1/passes/:passTypeIdentifier/:serialNumber
 */
router.get("/v1/passes/:passTypeIdentifier/:serialNumber", async (req, res, next) => {
  try {
    const { serialNumber } = req.params;
    if (!appleWalletService.verifyPassAuthToken(serialNumber, req.headers.authorization)) {
      return res.status(401).send();
    }

    const parts = String(serialNumber).split("_");
    const passKind = parts[0];
    if ((passKind !== "stamp" && passKind !== "points") || parts.length < 3) {
      return res.status(404).send();
    }
    const customerId = parts[1];
    const tenantId = parts.slice(2).join("_");

    const { buffer } =
      passKind === "points"
        ? await appleWalletService.generateCustomerPointsPass({ customerId, tenantId })
        : await appleWalletService.generateCustomerStampPass({ customerId, tenantId });

    res.setHeader("Content-Type", "application/vnd.apple.pkpass");
    res.setHeader("Last-Modified", new Date().toUTCString());
    res.setHeader("Content-Length", buffer.length);
    return res.status(200).send(buffer);
  } catch (err) {
    next(err);
  }
});

/**
 * 5. Receive Apple Wallet device logs
 * POST /v1/log
 */
router.post("/v1/log", (req, res) => {
  if (Array.isArray(req.body?.logs)) {
    console.warn("[APPLE WALLET DEVICE LOG]", req.body.logs);
  }
  res.status(200).send();
});

module.exports = router;
