const fs = require("fs");
const http2 = require("http2");
const jwt = require("jsonwebtoken");

const tokenStore = new Map(); // orderId -> { pushToken, userId, updatedAt }
let cachedJwt = null;
let cachedJwtIssuedAt = 0;

const API_STEPS = {
  TAKEAWAY: [
    { code: "PENDING", title: "Placed", sub: "We sent your order to the branch" },
    { code: "ACCEPTED", title: "Accepted", sub: "The branch confirmed your order" },
    { code: "PREPARING", title: "Preparing", sub: "Your order is being prepared" },
    { code: "READY", title: "Ready for pickup", sub: "Show your order number at the counter" },
    { code: "COMPLETED", title: "Picked up", sub: "Enjoy!" },
  ],
  DELIVER_TO_CAR: [
    { code: "PENDING", title: "Placed", sub: "We sent your order to the branch" },
    { code: "ACCEPTED", title: "Accepted", sub: "The branch confirmed your order" },
    { code: "PREPARING", title: "Preparing", sub: "Your order is being prepared" },
    { code: "READY", title: "Ready at car", sub: "Tap I'm here when you park" },
    { code: "COMPLETED", title: "Delivered", sub: "Enjoy your order!" },
  ],
  DINE_IN: [
    { code: "PENDING", title: "Placed", sub: "Your order went to the branch" },
    { code: "ACCEPTED", title: "Sent to kitchen", sub: "The kitchen has your order" },
    { code: "PREPARING", title: "Preparing", sub: "Your food is being prepared" },
    { code: "READY", title: "Serving", sub: "On its way to your table" },
    { code: "COMPLETED", title: "Served", sub: "Enjoy your meal!" },
  ],
  DELIVERY: [
    { code: "PENDING", title: "Placed", sub: "We sent your booking" },
    { code: "ACCEPTED", title: "Confirmed", sub: "Your specialist confirmed" },
    { code: "PREPARING", title: "Preparing", sub: "Your order is being prepared" },
    { code: "READY", title: "On the way", sub: "Heading to your location" },
    { code: "COMPLETED", title: "Delivered", sub: "Thanks for ordering" },
  ],
  SCHEDULED: [
    { code: "PENDING", title: "Booked", sub: "We sent your booking to the branch" },
    { code: "ACCEPTED", title: "Confirmed", sub: "The branch confirmed your booking" },
    { code: "PREPARING", title: "Checked in", sub: "Show your QR at reception" },
    { code: "READY", title: "In session", sub: "Enjoy your session" },
    { code: "COMPLETED", title: "Completed", sub: "Thanks for visiting" },
  ],
};

function getPrivateKey() {
  const rawP8 = process.env.APNS_KEY_P8 || process.env.APNS_KEY_CONTENT;
  if (rawP8) {
    if (rawP8.includes("BEGIN PRIVATE KEY")) {
      return rawP8.replace(/\\n/g, "\n");
    }
    if (fs.existsSync(rawP8)) {
      return fs.readFileSync(rawP8, "utf8");
    }
    return Buffer.from(rawP8, "base64").toString("utf8");
  }
  if (process.env.APNS_KEY_BASE64) {
    return Buffer.from(process.env.APNS_KEY_BASE64, "base64").toString("utf8");
  }
  if (process.env.APNS_KEY_PATH && fs.existsSync(process.env.APNS_KEY_PATH)) {
    return fs.readFileSync(process.env.APNS_KEY_PATH, "utf8");
  }
  return null;
}

function getApnsJwt() {
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const privateKey = getPrivateKey();

  if (!keyId || !teamId || !privateKey) {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  // Apple allows reusing the provider token for up to 60 minutes; refresh every 45 min
  if (cachedJwt && now - cachedJwtIssuedAt < 2700) {
    return cachedJwt;
  }

  cachedJwt = jwt.sign({ iss: teamId, iat: now }, privateKey, {
    algorithm: "ES256",
    header: { alg: "ES256", kid: keyId },
  });
  cachedJwtIssuedAt = now;
  return cachedJwt;
}

function buildContentState(order) {
  const type = (order.type || "TAKEAWAY").toUpperCase();
  const status = (order.status || "PENDING").toUpperCase();
  const steps = API_STEPS[type] || API_STEPS.TAKEAWAY;
  const idx = Math.max(
    0,
    steps.findIndex((s) => s.code === status)
  );
  const currentStep = steps[idx] || steps[0];

  return {
    stepIndex: idx,
    stepCount: steps.length,
    stepTitle: status === "CANCELLED" ? "Cancelled" : currentStep.title,
    stepSub: status === "CANCELLED" ? "This order was cancelled" : currentStep.sub,
    etaMinutes: status === "READY" || status === "COMPLETED" ? 0 : null,
    statusCode: status,
  };
}

function registerToken(orderId, pushToken, userId = null) {
  if (!orderId || !pushToken) return false;
  tokenStore.set(String(orderId), {
    pushToken: String(pushToken).trim(),
    userId,
    updatedAt: Date.now(),
  });
  return true;
}

async function sendOrderUpdate(order) {
  if (!order || !order.id) return { sent: false, reason: "missing_order" };
  const entry = tokenStore.get(String(order.id));
  if (!entry || !entry.pushToken) {
    return { sent: false, reason: "no_token" };
  }

  const authToken = getApnsJwt();
  if (!authToken) {
    return { sent: false, reason: "apns_not_configured" };
  }

  const configuredBundle = process.env.APNS_BUNDLE_ID;
  const bundleId =
    process.env.APNS_LIVE_ACTIVITY_BUNDLE_ID ||
    (configuredBundle && !configuredBundle.endsWith(".Clip") ? configuredBundle : "POINT.SERVI.APP");
  const isProd =
    process.env.APNS_SANDBOX !== undefined
      ? process.env.APNS_SANDBOX !== "true"
      : process.env.APNS_PRODUCTION !== "false";
  const host = isProd ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";

  const upperStatus = (order.status || "").toUpperCase();
  const isEnd = upperStatus === "COMPLETED" || upperStatus === "CANCELLED";
  const nowSec = Math.floor(Date.now() / 1000);

  const contentState = buildContentState(order);
  const soundName = upperStatus === "READY" ? "servi-ready.caf" : "default";

  const payload = JSON.stringify({
    aps: {
      timestamp: nowSec,
      event: isEnd ? "end" : "update",
      ...(isEnd ? { "dismissal-date": nowSec + 30 } : {}),
      "content-state": contentState,
      alert: {
        title: order.orderNumber ? `Order #${order.orderNumber}` : "Order Update",
        body: contentState.stepSub
          ? `${contentState.stepTitle} — ${contentState.stepSub}`
          : contentState.stepTitle,
        sound: soundName,
      },
    },
  });

  if (isEnd) {
    tokenStore.delete(String(order.id));
  }

  return new Promise((resolve) => {
    const client = http2.connect(host);
    client.on("error", (err) => {
      console.warn("[APNs LiveActivity] HTTP/2 connection error:", err.message);
      resolve({ sent: false, reason: err.message });
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${entry.pushToken}`,
      authorization: `bearer ${authToken}`,
      "apns-topic": `${bundleId}.push-type.liveactivity`,
      "apns-push-type": "liveactivity",
      "apns-priority": "10",
      "content-type": "application/json",
    });

    let body = "";
    let statusCode = 0;

    req.on("response", (headers) => {
      statusCode = headers[":status"];
    });
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      client.close();
      if (statusCode === 200) {
        resolve({ sent: true });
      } else {
        console.warn(`[APNs LiveActivity] APNs rejected (${statusCode}):`, body);
        if (statusCode === 410) {
          tokenStore.delete(String(order.id));
        }
        resolve({ sent: false, statusCode, body });
      }
    });
    req.on("error", (err) => {
      client.close();
      console.warn("[APNs LiveActivity] Request error:", err.message);
      resolve({ sent: false, reason: err.message });
    });

    req.write(payload);
    req.end();
  });
}

module.exports = {
  registerToken,
  sendOrderUpdate,
};
