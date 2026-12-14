const service = require("../../web/admin/notifications/adminNotifications.service");
const notificationEngine = require("../../services/notificationEngine.service");

let intervalId = null;

function runAll() {
  return Promise.all([
    service.processDueScheduledNotifications().catch((e) => {
      console.error("❌ [Scheduled Notifications Worker] Broadcast check error:", e.message);
    }),
    notificationEngine.processDueScheduledSends().catch((e) => {
      console.error("❌ [Scheduled Notifications Worker] Rule scheduler error:", e.message);
    }),
  ]);
}

function start() {
  console.log("⏰ [Scheduled Notifications Worker] Started (checking for due notifications every 30 seconds).");
  runAll();
  intervalId = setInterval(runAll, 30 * 1000);
}

function stop() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

module.exports = {
  start,
  stop,
};

