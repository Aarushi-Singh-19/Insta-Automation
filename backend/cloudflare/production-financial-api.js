import { verifySessionJwt, getTriggerDmUserId } from "./session-jwt.js";
import { cors } from "./upstream-proxy.js";
import {
  createStagingSubscription, stagingPaymentHistory, reconcileStagingSubscription,
  processStagingRazorpayWebhook, recoverStagingBilling,
} from "./staging-razorpay.js";
import { payoutRequests } from "./staging-referrals.js";

function financialEnv(env) {
  return {
    ...env,
    RAZORPAY_KEY_ID: env.PRODUCTION_RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: env.PRODUCTION_RAZORPAY_KEY_SECRET,
    RAZORPAY_MONTHLY_PLAN_ID: env.PRODUCTION_RAZORPAY_MONTHLY_PLAN_ID,
    RAZORPAY_WEBHOOK_SECRET: env.PRODUCTION_RAZORPAY_WEBHOOK_SECRET,
    ADMIN_EMAIL: env.PRODUCTION_ADMIN_EMAIL,
  };
}

export function recoverProductionBilling({ env, MongoClient }) {
  return recoverStagingBilling({ env: financialEnv(env), MongoClient });
}

export async function handleProductionFinancialApi({ request, env, MongoClient, fetchImpl = fetch }) {
  if (env?.TRIGGERDM_RUNTIME !== "production") return null;
  const path = new URL(request.url).pathname.replace(/^\/api(?=\/)/, "");
  const routes = {
    "/billing/create-subscription": ["POST", createStagingSubscription],
    "/billing/history": ["GET", async args => ({ status: 200, data: await stagingPaymentHistory(args) })],
    "/billing/reconcile": ["POST", reconcileStagingSubscription],
    "/billing/razorpay-webhook": ["POST", processStagingRazorpayWebhook],
    "/referrals/payouts/admin/requests": ["GET", payoutRequests],
  };
  const payoutId = /^\/referrals\/payouts\/admin\/requests\/([a-f0-9]{24})$/i.exec(path)?.[1];
  const route = payoutId ? ["PATCH", payoutRequests] : routes[path];
  if (path === "/referrals/summary" || path === "/referrals/payouts/requests") return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!route) return null;
  const [methods, handle] = route;
  const method = request.method;
  const origin = request.headers.get("Origin");
  const allowed = ["https://triggerdm.in", "https://www.triggerdm.in"].includes(origin) ? cors(origin) : {};
  const headers = { ...allowed, "Cache-Control": "no-store" };
  const json = (body, status) => Response.json(body, { status, headers });
  const webhook = handle === processStagingRazorpayWebhook;
  if (method === "OPTIONS" && !webhook) {
    return new Response(null, { status: allowed["Access-Control-Allow-Origin"] ? 204 : 403, headers });
  }
  if (!methods.split(" ").includes(method)) return json({ message: "Method not allowed" }, 405);

  let userId;
  if (!webhook) {
    const secret = env.PRODUCTION_JWT_SECRET;
    if (env.ENABLE_PRODUCTION_AUTH !== "true" || typeof secret !== "string" ||
        secret.length < 32 || secret === env.STAGING_JWT_SECRET) return json({ message: "Service unavailable" }, 503);
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get("Authorization") || "")?.[1];
    try {
      userId = getTriggerDmUserId(await verifySessionJwt(token, secret));
    } catch {
      return json({ message: "Unauthorized" }, 401);
    }
  }
  let body;
  if (!webhook && (method === "POST" || method === "PATCH")) {
    const raw = await request.text();
    if (raw.length > 4096) return json({ message: "Payload too large" }, 413);
    try { body = JSON.parse(raw); }
    catch { return json({ message: "Invalid request body" }, 400); }
  }
  try {
    const result = await handle({ env: financialEnv(env), MongoClient, fetchImpl, request, userId,
      method, body, admin: path.includes("/admin/"), payoutId });
    return json(result.data, result.status);
  } catch (error) {
    // Keep production webhook failures diagnosable without logging payloads,
    // signatures, credentials, payment IDs, or customer data.
    console.error("Production financial webhook handler failed", {
      category: error?.name || "Error",
      code: error?.code ?? null,
      codeName: error?.codeName ?? null,
      status: Number.isInteger(error?.status) ? error.status : null,
      // TypeErrors before the webhook's internal processing boundary are
      // otherwise indistinguishable. Their runtime message contains no request
      // payload or credentials; cap it and never log stack/local variables.
      reason: typeof error?.message === "string"
        ? error.message.replace(/[\\r\\n\\t]/g, " ").slice(0, 160)
        : "NO_ERROR_MESSAGE"
    });
    return json({ success: false, message: "Financial service unavailable" }, 503);
  }
}
