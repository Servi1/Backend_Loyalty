const express = require("express");
const router = express.Router();
const ctrl = require("./support.controller");
const { authenticate, authorize } = require("../../../middlewares/authMiddleware");
const upload = require("../../../middlewares/uploadMiddleware");
const ApiError = require("../../../utils/ApiError");

// All routes require authentication and Super Admin authorization
router.use(authenticate);
router.use(authorize("SUPER_ADMIN"));

const handleSupportUpload = (req, res, next) => {
  req.uploadDir = "support";
  upload.supportUpload.single("file")(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE" || err.message?.includes("LIMIT_FILE_SIZE")) {
        return next(new ApiError(400, "File size should be under 10 MB"));
      }
      return next(err);
    }
    next();
  });
};

router.post("/upload", handleSupportUpload, ctrl.uploadAttachment);
router.delete("/tickets/clear-all", ctrl.clearAllTickets);
router.post("/tickets/clear-all", ctrl.clearAllTickets);
router.get("/tickets", ctrl.getTickets);
router.get("/tickets/:ticketId", ctrl.getTicketById);
router.post("/tickets/:ticketId/messages", ctrl.sendAdminMessage);
router.patch("/tickets/:ticketId/status", ctrl.updateTicketStatus);
router.post("/tickets/start", ctrl.startChatWithCustomer);
router.get("/customers", ctrl.getRegisteredCustomers);

module.exports = router;
