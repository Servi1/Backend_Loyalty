const fs = require("fs");
const http2 = require("http2");
const jwt = require("jsonwebtoken");

const tokenStore = new Map(); // id (orderId or ticketId) -> { pushToken, userId, updatedAt, buzzCount, lastStatus, customerActed }
let cachedJwt = null;
let cachedJwtIssuedAt = 0;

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

function formatOrderStub(orderNumber) {
  const clean = String(orderNumber || "").replace(/^#/, "").trim();
  if (!clean) return "—";
  if (clean.length > 6 && clean.includes("-")) {
    const idx = clean.indexOf("-");
    return `${clean.slice(0, idx + 1)}\n${clean.slice(idx + 1)}`;
  }
  return clean;
}

function formatPlateStub(plate) {
  const clean = String(plate || "").trim();
  if (!clean) return "—";
  const match = clean.match(/^([A-Za-z\u0600-\u06FF\s]+?)[\s-]+(\d+)$/);
  if (match) {
    return `${match[1].trim()}\n${match[2].trim()}`;
  }
  return clean;
}

function mapApiService(rawType) {
  switch (String(rawType || "").toUpperCase()) {
    case "DELIVER_TO_CAR":
    case "CAR_PICKUP":
      return "car";
    case "DINE_IN":
      return "table";
    case "DELIVERY":
    case "HOME_SERVICE":
      return "home";
    case "SCHEDULED":
    case "IN_BRANCH":
      return "appointment";
    default:
      return "cashier";
  }
}

function buildOrderContentState(order, entry) {
  const status = String(order.status || "PENDING").toUpperCase();
  const service = mapApiService(order.type);
  const customerActed = Boolean(entry?.customerActed);

  const isFinalStage = status === "READY" || status === "COMPLETED";
  const isCancelled = status === "CANCELLED";
  const isAccepted = status === "PENDING" || status === "ACCEPTED" || status === "HALTED";
  const stage = isFinalStage || isCancelled ? "final" : isAccepted ? "accepted" : "inProgress";

  const stepsTotal = service === "car" || service === "cashier" || service === "table" ? 4 : 3;
  let stepsDone = 1;
  let progress = 0.25;
  if (status === "ACCEPTED") {
    stepsDone = 1;
    progress = 0.3;
  } else if (status === "PREPARING") {
    stepsDone = Math.min(stepsTotal - 1, customerActed ? 3 : 2);
    progress = customerActed ? 0.78 : 0.6;
  } else if (isFinalStage || isCancelled) {
    stepsDone = stepsTotal;
    progress = 1.0;
  }

  let stubValue = formatOrderStub(order.orderNumber);
  let stubNote = order.orderNumber ? `#${String(order.orderNumber).replace(/^#/, "")}` : null;

  if (service === "table") {
    const tableNo = order.tableNumber || order.table?.tableNumber || order.table?.number;
    stubValue = tableNo ? String(tableNo) : formatOrderStub(order.orderNumber);
    stubNote = null;
  } else if (service === "car") {
    const car = order.carDetails || order.selectedCar;
    if (car && typeof car === "object") {
      const plate = car.plate || car.plateNumber || car.licensePlate || "";
      stubValue = plate ? formatPlateStub(plate) : formatOrderStub(order.orderNumber);
      const details = [car.color, car.spot ? `Spot ${car.spot}` : null, car.model]
        .filter(Boolean)
        .slice(0, 2)
        .join(" · ");
      stubNote = details || null;
    }
  } else if (service === "home" || service === "appointment") {
    if (isFinalStage && service === "appointment" && order.staffName) {
      stubValue = String(order.staffName);
      stubNote = null;
    } else if (order.selectedSlot) {
      stubValue = String(order.selectedSlot).slice(0, 8);
      stubNote = order.selectedSlotDate || null;
    }
  }

  // Status-only mode: minutesLeft = 0 shows the service icon cleanly inside the ring.
  const etaRaw = Number(order.etaMinutes);
  const minutesLeft = !isFinalStage && !isCancelled && Number.isFinite(etaRaw) && etaRaw > 0
    ? Math.round(etaRaw)
    : 0;

  return {
    stage,
    minutesLeft,
    progress,
    stepsDone,
    stepsTotal,
    stubValue,
    stubNote,
    title: isCancelled ? "Order cancelled" : null,
    customerActed,
    buzzCount: 0,
  };
}

function buildPagerContentState(ticket, buzzCount) {
  const status = String(ticket.status || "WAITING").toUpperCase();
  const isReady = status === "READY" || status === "READY_FOR_PICKUP";
  const isCollected = status === "COLLECTED" || status === "COMPLETED";
  const isCancelled = status === "CANCELLED" || status === "CANCELED";
  const isPreparing = status === "PREPARING" || Boolean(ticket.orderNumber);

  let stage = "accepted";
  let stepsDone = 1;
  let progress = 0.25;
  if (isReady || isCollected || isCancelled) {
    stage = "final";
    stepsDone = 3;
    progress = 1.0;
  } else if (isPreparing) {
    stage = "inProgress";
    stepsDone = 2;
    progress = 0.6;
  }

  return {
    stage,
    minutesLeft: 0,
    progress,
    stepsDone,
    stepsTotal: 3,
    stubValue: ticket.orderNumber ? formatOrderStub(ticket.orderNumber) : "—",
    stubNote: isCancelled || isCollected ? "" : null,
    title: isCancelled ? "Order cancelled" : isCollected ? "Order collected" : null,
    customerActed: false,
    buzzCount,
  };
}

function orderAlertText(order) {
  const status = String(order.status || "").toUpperCase();
  const title = order.orderNumber ? `Order #${order.orderNumber}` : "Order Update";
  const bodies = {
    ACCEPTED: "Order accepted",
    PREPARING: "Preparing your order",
    READY: "Your order is ready!",
    COMPLETED: "Order completed",
    CANCELLED: "Order cancelled",
  };
  return { title, body: bodies[status] || "Order status updated" };
}

function pagerAlertText(ticket, isReNotify) {
  const status = String(ticket.status || "").toUpperCase();
  const ref = ticket.orderNumber ? ` #${String(ticket.orderNumber).replace(/^#/, "")}` : "";
  if (status === "READY" || isReNotify) {
    return {
      title: isReNotify ? "Your order is waiting" : "Order ready!",
      body: `Collect your order${ref} now`,
    };
  }
  if (status === "PREPARING") {
    return { title: "Order update", body: `Preparing your order${ref}` };
  }
  if (status === "CANCELLED") {
    return { title: "Order update", body: `Your order${ref} was cancelled` };
  }
  return { title: "Order update", body: `Order collected${ref}` };
}

function sendApnsPayload({ id, pushToken, contentState, isEnd, alertTitle, alertBody, dismissAfterSec = 300 }) {
  const authToken = getApnsJwt();
  if (!authToken) {
    return Promise.resolve({ sent: false, reason: "apns_not_configured" });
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

  const nowSec = Math.floor(Date.now() / 1000);
  // Unified default/preparing sound across all Live Activity statuses (orders + pager).
  const payload = JSON.stringify({
    aps: {
      timestamp: nowSec,
      event: isEnd ? "end" : "update",
      ...(isEnd ? { "dismissal-date": nowSec + dismissAfterSec } : {}),
      "content-state": contentState,
      ...(alertTitle && alertBody
        ? {
            alert: {
              title: alertTitle,
              body: alertBody,
              sound: "default",
            },
          }
        : {}),
    },
  });

  if (isEnd) {
    tokenStore.delete(String(id));
  }

  return new Promise((resolve) => {
    const client = http2.connect(host);
    client.on("error", (err) => {
      console.warn("[APNs LiveActivity] HTTP/2 connection error:", err.message);
      resolve({ sent: false, reason: err.message });
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${pushToken}`,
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
          tokenStore.delete(String(id));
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

function registerToken(orderId, pushToken, userId = null) {
  if (!orderId || !pushToken) return false;
  const key = String(orderId);
  const prev = tokenStore.get(key) || {};
  tokenStore.set(key, {
    ...prev,
    pushToken: String(pushToken).trim(),
    userId,
    updatedAt: Date.now(),
  });
  return true;
}

function registerPagerToken(ticketId, pushToken) {
  if (!ticketId || !pushToken) return false;
  const key = String(ticketId);
  const prev = tokenStore.get(key) || {};
  tokenStore.set(key, {
    ...prev,
    pushToken: String(pushToken).trim(),
    userId: null,
    updatedAt: Date.now(),
    buzzCount: prev.buzzCount || 0,
    lastStatus: prev.lastStatus || "",
  });
  return true;
}

function markCustomerActed(orderId) {
  if (!orderId) return;
  const key = String(orderId);
  const prev = tokenStore.get(key);
  if (prev) {
    tokenStore.set(key, { ...prev, customerActed: true, updatedAt: Date.now() });
  }
}

async function sendOrderUpdate(order) {
  if (!order || !order.id) return { sent: false, reason: "missing_order" };
  const key = String(order.id);
  const entry = tokenStore.get(key);
  if (!entry || !entry.pushToken) {
    return { sent: false, reason: "no_token" };
  }

  const upperStatus = String(order.status || "").toUpperCase();
  const isEnd = upperStatus === "COMPLETED" || upperStatus === "CANCELLED";
  const contentState = buildOrderContentState(order, entry);
  const { title, body } = orderAlertText(order);

  entry.lastStatus = upperStatus;

  return sendApnsPayload({
    id: key,
    pushToken: entry.pushToken,
    contentState,
    isEnd,
    alertTitle: title,
    alertBody: body,
    dismissAfterSec: upperStatus === "CANCELLED" ? 15 : 300,
  });
}

async function sendPagerUpdate(ticket, { isReNotify = false } = {}) {
  if (!ticket || !ticket.id) return { sent: false, reason: "missing_ticket" };
  const key = String(ticket.id);
  const entry = tokenStore.get(key);
  if (!entry || !entry.pushToken) {
    return { sent: false, reason: "no_token" };
  }

  const upperStatus = String(ticket.status || "").toUpperCase();
  const isEnd = upperStatus === "COLLECTED" || upperStatus === "COMPLETED" || upperStatus === "CANCELLED";
  const prevStatus = entry.lastStatus || "";

  let buzzCount = entry.buzzCount || 0;
  if ((upperStatus === "READY" && prevStatus !== "READY") || isReNotify) {
    buzzCount += 1;
  }
  entry.buzzCount = buzzCount;
  entry.lastStatus = upperStatus;

  const contentState = buildPagerContentState(ticket, buzzCount);
  const { title, body } = pagerAlertText(ticket, isReNotify);

  return sendApnsPayload({
    id: key,
    pushToken: entry.pushToken,
    contentState,
    isEnd,
    alertTitle: title,
    alertBody: body,
    dismissAfterSec: upperStatus === "CANCELLED" ? 15 : 300,
  });
}

module.exports = {
  registerToken,
  registerPagerToken,
  markCustomerActed,
  sendOrderUpdate,
  sendPagerUpdate,
};
