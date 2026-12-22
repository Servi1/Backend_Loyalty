const http2 = require("http2");
const crypto = require("crypto");

let cachedToken = null;
let cachedTokenTime = 0;

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  return buf
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function getApnsJwt(teamId, keyId, p8Key) {
  const now = Math.floor(Date.now() / 1000);
  // Apple allows APNs tokens up to 60 minutes; refresh every 50 minutes
  if (cachedToken && now - cachedTokenTime < 50 * 60) {
    return cachedToken;
  }

  const header = base64UrlEncode(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = base64UrlEncode(JSON.stringify({ iss: teamId, iat: now }));
  const unsigned = `${header}.${claims}`;

  const normalizedKey = p8Key.includes("\\n") ? p8Key.replace(/\\n/g, "\n") : p8Key;
  const sign = crypto.createSign("SHA256");
  sign.update(unsigned);
  sign.end();
  // APNs requires IEEE P1363 raw (r || s) 64-byte signature format
  const signature = sign.sign({ key: normalizedKey, dsaEncoding: "ieee-p1363" });

  cachedToken = `${unsigned}.${base64UrlEncode(signature)}`;
  cachedTokenTime = now;
  return cachedToken;
}

/**
 * Sends a high-priority APNs push notification to an iOS device or App Clip.
 * Requires env vars: APNS_KEY_P8, APNS_KEY_ID, APNS_TEAM_ID
 * Optional env vars: APNS_BUNDLE_ID (default: POINT.SERVI.APP.Clip), APNS_SANDBOX ("true" | "false"), APNS_PAGER_SOUND
 */
async function sendApnsPush(deviceToken, { title, body, sound, data = {}, bundleId } = {}) {
  const cleanToken = String(deviceToken || "").replace(/[<>\s]/g, "");
  if (!cleanToken) {
    return { sent: false, reason: "Missing device token" };
  }

  const p8Key = process.env.APNS_KEY_P8;
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const topic = bundleId || process.env.APNS_BUNDLE_ID || "POINT.SERVI.APP.Clip";

  if (!p8Key || !keyId || !teamId) {
    return { sent: false, reason: "APNs credentials not configured" };
  }

  const isSandbox = String(process.env.APNS_SANDBOX || "").toLowerCase() === "true";
  const host = isSandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  const jwt = getApnsJwt(teamId, keyId, p8Key);

  const payload = JSON.stringify({
    aps: {
      alert: {
        title: title || "Your Order is Ready!",
        body: body || "Please collect your order from the counter.",
      },
      sound: sound || process.env.APNS_PAGER_SOUND || "default",
      badge: 1,
      "interruption-level": "time-sensitive",
    },
    ...data,
  });

  return new Promise((resolve) => {
    const client = http2.connect(host);
    client.on("error", (err) => {
      resolve({ sent: false, reason: err.message });
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${cleanToken}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });

    let responseData = "";
    let statusCode = 0;

    req.on("response", (headers) => {
      statusCode = Number(headers[":status"] || 0);
    });
    req.on("data", (chunk) => {
      responseData += chunk.toString();
    });
    req.on("end", () => {
      client.close();
      if (statusCode >= 200 && statusCode < 300) {
        resolve({ sent: true, statusCode });
      } else {
        resolve({ sent: false, statusCode, reason: responseData || `APNs HTTP ${statusCode}` });
      }
    });
    req.on("error", (err) => {
      client.close();
      resolve({ sent: false, reason: err.message });
    });

    req.write(payload);
    req.end();
  });
}

async function sendPagerReadyPush(deviceToken, { orderNumber, brandName, branchName, ticketId, pagerId, pushPlatform } = {}) {
  const title = brandName ? `${brandName} — Order Ready!` : "Order Ready!";
  const orderLabel = orderNumber ? `Order #${orderNumber}` : "Your order";
  const where = branchName ? ` at ${branchName}` : "";
  const body = `${orderLabel} is ready for pickup${where}.`;
  const platform = String(pushPlatform || "ios_app_clip").toLowerCase();

  if (platform === "android" || platform === "fcm") {
    try {
      const firebaseConfig = require("../config/firebase");
      if (!firebaseConfig.firebaseInitialized) {
        return { sent: false, reason: "Firebase not initialized" };
      }
      await firebaseConfig.admin.messaging().send({
        token: deviceToken,
        notification: { title, body },
        data: {
          type: "PAGER_READY",
          opensScreen: "Pager",
          ticketId: String(ticketId || ""),
          pagerId: String(pagerId || ""),
          orderNumber: String(orderNumber || ""),
        },
        android: {
          priority: "high",
          notification: {
            channelId: "pager",
            sound: "servi_ready",
            priority: "max",
            defaultVibrateTimings: false,
            vibrateTimingsMillis: [0, 400, 180, 400, 180, 700],
          },
        },
      });
      return { sent: true, channel: "fcm" };
    } catch (err) {
      return { sent: false, reason: err.message };
    }
  }

  const bundleId =
    platform === "ios_app"
      ? "POINT.SERVI.APP"
      : process.env.APNS_BUNDLE_ID || "POINT.SERVI.APP.Clip";

  return sendApnsPush(deviceToken, {
    title,
    body,
    sound: process.env.APNS_PAGER_SOUND || "servi-ready.caf",
    bundleId,
    data: {
      type: "PAGER_READY",
      ticketId,
      pagerId,
      orderNumber: orderNumber || null,
    },
  });
}

module.exports = {
  sendApnsPush,
  sendPagerReadyPush,
};
