const service = require("../../web/admin/notifications/adminNotifications.service");
const notificationEngine = require("../../services/notificationEngine.service");
const notificationHooks = require("../../services/notificationHooks.service");

let intervalId = null;
let lastLifecycleRunAt = 0;

function runAll() {
  const tasks = [
    service.processDueScheduledNotifications().catch((e) => {
      console.error("❌ [Scheduled Notifications Worker] Broadcast check error:", e.message);
    }),
    notificationEngine.processDueScheduledSends().catch((e) => {
      console.error("❌ [Scheduled Notifications Worker] Rule scheduler error:", e.message);
    }),
  ];

  // Run Tier 2 lifecycle checks (birthday, anniversary, inactivity) once per hour
  if (Date.now() - lastLifecycleRunAt >= 60 * 60 * 1000) {
    lastLifecycleRunAt = Date.now();
    tasks.push(
      notificationHooks.runDailyLifecycleNotifications().catch((e) => {
        console.error("❌ [Scheduled Notifications Worker] Lifecycle check error:", e.message);
      })
    );
  }

  return Promise.all(tasks);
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

