import { validateProductionMongoConfig } from "./production-mongodb.js";
import { reverseRefund } from "./staging-referrals.js";
import { ObjectId } from "mongodb";
import { validateStagingMongoConfig } from "./staging-mongodb.js";
import { verifyHmacSha256 } from "./webhook-security.js";

// Native staging billing. Deliberately refuses production DBs and unconfigured
// credentials. Razorpay API verification is mandatory before granting access.
export function billingConfig(env) {
  const production = env?.TRIGGERDM_RUNTIME === "production";
  const db = production ? validateProductionMongoConfig(env) : validateStagingMongoConfig(env);
  if (production && (!/^rzp_live_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || "") ||
      env.ENABLE_PRODUCTION_FINANCIAL_OWNERSHIP !== "true")) throw new Error("PRODUCTION_BILLING_DISABLED");
  if ((production ? env.ENABLE_PRODUCTION_RAZORPAY : env?.ENABLE_STAGING_RAZORPAY) !== "true") throw new Error("BILLING_DISABLED");
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET ||
      !env.RAZORPAY_MONTHLY_PLAN_ID || !env.RAZORPAY_WEBHOOK_SECRET)
    throw new Error("BILLING_NOT_CONFIGURED");
  return db;
}
export async function razorpayApi(env, method, path, { fetchImpl = fetch, body } = {}) {
  const auth = btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET);
  const response = await fetchImpl("https://api.razorpay.com/v1/" + path, {
    method, headers: { Authorization: "Basic " + auth, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) {
    // Never log credentials, request headers, response bodies, or customer data.
    const safeEndpoint = path.split("?")[0].split("/").map(segment => /^(sub|pay|rfnd|inv)_[A-Za-z0-9]+$/.test(segment) ? ":id" : segment).join("/");
    console.error("Staging Razorpay API failed", {
      method, endpoint: safeEndpoint, status: response.status
    });
    const error = new Error("RAZORPAY_API_UNAVAILABLE");
    error.status = response.status;
    throw error;
  }
  return response.json();
}
const subscriptionResponse = s => ({ success: true, subscription: {
  id: s.id, planId: s.plan_id, status: s.status, startAt: s.start_at
} });
export async function createStagingSubscription({ env, MongoClient, userId, fetchImpl = fetch }) {
  const { uri, dbName } = billingConfig(env);
  if (!/^[a-f0-9]{24}$/i.test(userId)) return { status: 401, data: { success: false, message: "Unauthorized" } };
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    const users = client.db(dbName).collection("users");
    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) return { status: 404, data: { success: false, message: "User not found" } };
    if (["active", "cancelled"].includes(user.subscriptionStatus) && user.planEndDate &&
        new Date(user.planEndDate).getTime() > Date.now())
      return { status: 400, data: { success: false, message: "Subscription already active" } };
    if (user.razorpaySubscriptionId) {
      let existing;
      try {
        existing = await razorpayApi(env, "GET", "subscriptions/" +
          encodeURIComponent(user.razorpaySubscriptionId), { fetchImpl });
      } catch (error) {
        // Razorpay returns 400 for an unknown subscription ID in this account
        // (and 404 in some API responses). This lookup is a GET with no body, so
        // these statuses mean the stored ID cannot identify a usable subscription.
        // Clear only this user's exact stale ID; never clear on auth/server failures.
        if (![400, 404].includes(error?.status)) throw error;
        const cleared = await users.updateOne(
          { _id: user._id, razorpaySubscriptionId: user.razorpaySubscriptionId },
          { $unset: { razorpaySubscriptionId: "" } }
        );
        if (cleared.modifiedCount !== 1) return { status: 409, data: {
          success: false, message: "Billing record changed; refresh and try again."
        } };
        user.razorpaySubscriptionId = null;
      }
      if (existing && existing.plan_id !== env.RAZORPAY_MONTHLY_PLAN_ID) {
        // Never reuse a subscription from a previous pricing plan. A "created"
        // subscription has not been authorized; detach only this exact stale
        // pointer so checkout can create a subscription for the configured plan.
        // Authenticated/pending/active subscriptions may involve customer action
        // or payment, so fail closed rather than creating a second subscription.
        if (existing.status !== "created") {
          return { status: 409, data: { success: false,
            message: "A subscription on the previous plan is still processing. Please contact support before starting another checkout." } };
        }
        const cleared = await users.updateOne(
          { _id: user._id, razorpaySubscriptionId: user.razorpaySubscriptionId },
          { $unset: { razorpaySubscriptionId: "" } }
        );
        if (cleared.modifiedCount !== 1) return { status: 409, data: {
          success: false, message: "Billing record changed; refresh and try again."
        } };
        user.razorpaySubscriptionId = null;
      } else if (existing && env.TRIGGERDM_RUNTIME === "production" && existing.status === "active") {
        return { status: 409, data: { success: false, message: "Your subscription is active in Razorpay. Contact support if Billing has not updated." } };
      } else if (existing && ["created", "authenticated", "pending"].includes(existing.status)) {
        return { status: 200, data: subscriptionResponse(existing) };
      }
    }
    const production = env.TRIGGERDM_RUNTIME === "production";
    const creationClaim = production ? crypto.randomUUID() : null;
    if (creationClaim) {
      const claim = await users.updateOne({
        _id: user._id, razorpaySubscriptionId: user.razorpaySubscriptionId ?? null,
        cloudflareSubscriptionCreation: { $exists: false },
      }, { $set: { cloudflareSubscriptionCreation: { id: creationClaim, startedAt: new Date() } } });
      if (claim.modifiedCount !== 1) return { status: 409, data: { success: false,
        message: "Subscription creation already pending" } };
    }
    // If Razorpay's response is lost, preserve the claim for reconciliation.
    const subscription = await razorpayApi(env, "POST", "subscriptions", { fetchImpl,
      body: { plan_id: env.RAZORPAY_MONTHLY_PLAN_ID, total_count: 120,
        quantity: 1, customer_notify: true, notes: { userId, email: user.email, ...(creationClaim ? { creationClaim } : {}) } } });
    if (!subscription?.id || subscription.plan_id !== env.RAZORPAY_MONTHLY_PLAN_ID) throw new Error("INVALID_RAZORPAY_RESPONSE");
    // Compare-and-swap prevents overwriting a concurrent subscription ID.
    const saved = await users.updateOne({ _id: user._id,
      razorpaySubscriptionId: user.razorpaySubscriptionId ?? null,
      ...(creationClaim ? { "cloudflareSubscriptionCreation.id": creationClaim } : {}) },
      { $set: { razorpaySubscriptionId: subscription.id },
        ...(creationClaim ? { $unset: { cloudflareSubscriptionCreation: "" } } : {}) });
    if (saved.modifiedCount !== 1) throw new Error("SUBSCRIPTION_CONCURRENT_CREATION");
    return { status: 200, data: subscriptionResponse(subscription) };
  } finally { await client.close(); }
}
export async function stagingPaymentHistory({ env, MongoClient, userId }) {
  const { uri, dbName } = billingConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    const payments = await client.db(dbName).collection("payments")
      .find({ userId: new ObjectId(userId) }).sort({ createdAt: -1 }).limit(100).toArray();
    return { success: true, payments };
  } finally { await client.close(); }
}
function dateFromEpoch(seconds) {
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}
export function subscriptionUpdate(type, subscription) {
  const fields = {};
  if (type === "subscription.activated" || type === "subscription.charged") {
    fields.subscriptionStatus = "active";
    fields.currentPlan = "starter";
    if (subscription.current_start) fields.subscriptionCurrentStart = dateFromEpoch(subscription.current_start);
    if (subscription.current_end) {
      fields.subscriptionCurrentEnd = dateFromEpoch(subscription.current_end);
      fields.planEndDate = fields.subscriptionCurrentEnd;
    }
  } else if (type === "subscription.pending" || type === "payment.failed") {
    fields.subscriptionStatus = "past_due";
  } else if (["subscription.halted", "subscription.cancelled", "subscription.completed"].includes(type)) {
    fields.subscriptionStatus = type === "subscription.halted" ? "halted" :
      type === "subscription.cancelled" ? "cancelled" : "expired";
    if (type !== "subscription.cancelled" && subscription.current_end) {
      fields.subscriptionCurrentEnd = dateFromEpoch(subscription.current_end);
      fields.planEndDate = fields.subscriptionCurrentEnd;
    }
  }
  return fields;
}
async function verifyCaptured(env, payment, subscriptionId, fetchImpl) {
  if (!payment?.id || payment.status !== "captured" || !Number.isFinite(payment.amount) ||
      payment.amount < 0 || !payment.currency) throw new Error("INVALID_CAPTURED_PAYMENT");
  const verified = await razorpayApi(env, "GET", "payments/" + encodeURIComponent(payment.id), { fetchImpl });
  if (verified.id !== payment.id || verified.status !== "captured" ||
      verified.amount !== payment.amount || verified.currency !== payment.currency)
    throw new Error("PAYMENT_VERIFICATION_MISMATCH");
  let verifiedSubscription = verified.subscription_id;
  if (!verifiedSubscription && verified.invoice_id) {
    const invoice = await razorpayApi(env, "GET", "invoices/" +
      encodeURIComponent(verified.invoice_id), { fetchImpl });
    if (invoice.id !== verified.invoice_id || invoice.payment_id !== payment.id ||
        invoice.status !== "paid" || invoice.amount !== payment.amount ||
        invoice.currency !== payment.currency || !invoice.subscription_id)
      throw new Error("INVOICE_VERIFICATION_MISMATCH");
    verifiedSubscription = invoice.subscription_id;
  }
  if (!verifiedSubscription || (subscriptionId && verifiedSubscription !== subscriptionId))
    throw new Error("SUBSCRIPTION_VERIFICATION_MISMATCH");
  return { payment: verified, subscriptionId: verifiedSubscription };
}
export async function processStagingRazorpayWebhook({ request, env, MongoClient, fetchImpl = fetch }) {
  const { uri, dbName } = billingConfig(env);
  const raw = await request.text();
  if (raw.length > 256000) return { status: 413, data: { success: false } };
  if (!await verifyHmacSha256(raw, request.headers.get("x-razorpay-signature"),
      env.RAZORPAY_WEBHOOK_SECRET)) return { status: 403, data: { success: false, message: "Invalid signature" } };
  let event;
  try { event = JSON.parse(raw); } catch { return { status: 400, data: { success: false } }; }
  const eventId = request.headers.get("x-razorpay-event-id") || event.id;
  const type = event.event;
  if (!eventId || typeof eventId !== "string" || eventId.length > 200 || !type)
    return { status: 400, data: { success: false } };
  let subscription = event.payload?.subscription?.entity;
  const payment = event.payload?.payment?.entity;
  const refund = event.payload?.refund?.entity;
  const supported = new Set(["subscription.authenticated", "subscription.activated",
    "subscription.charged", "subscription.pending", "subscription.halted",
    "subscription.cancelled", "subscription.completed", "payment.captured", "payment.failed", "refund.processed"]);
  if (!supported.has(type)) return { status: 503, data: { success: false, message: "Event type not migrated" } };
  if (type.startsWith("subscription.") && !subscription?.id)
    return { status: 400, data: { success: false, message: "Missing subscription" } };
  let captured;
  try {
    if (type === "subscription.charged" || type === "payment.captured")
      captured = await verifyCaptured(env, payment, subscription?.id, fetchImpl);
    const verifiedSubscriptionId = subscription?.id || captured?.subscriptionId;
    if (env.TRIGGERDM_RUNTIME === "production" && verifiedSubscriptionId) {
      const verifiedSubscription = await razorpayApi(env, "GET",
        "subscriptions/" + encodeURIComponent(verifiedSubscriptionId), { fetchImpl });
      if (verifiedSubscription.id !== verifiedSubscriptionId ||
          verifiedSubscription.plan_id !== env.RAZORPAY_MONTHLY_PLAN_ID)
        throw new Error("SUBSCRIPTION_VERIFICATION_MISMATCH");
      subscription = verifiedSubscription;
      if (type === "subscription.charged" &&
          (captured.payment.amount !== 9900 || captured.payment.currency !== "INR"))
        throw new Error("UNEXPECTED_PAYMENT_AMOUNT");
    }
  } catch (error) {
    console.error("Razorpay webhook payment verification failed", {
      category: error?.name || "Error",
      code: error?.code ?? null,
      codeName: error?.codeName ?? null,
      status: Number.isInteger(error?.status) ? error.status : null,
      reason: typeof error?.message === "string" &&
        /^[A-Z0-9_]{3,80}$/.test(error.message) ? error.message : "UNCLASSIFIED_FAILURE"
    });
    return { status: 503, data: { success: false, message: "Payment verification failed" } };
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  let claimed = false;
  let stage = "connect";
  try {
    await client.connect();
    const db = client.db(dbName);
    stage = "ensure-indexes";
    // Historical staging records may already contain duplicate event IDs.
    // An existing unique eventId index is sufficient; do not rebuild it here.
    // Failures in other collection indexes are still surfaced and never
    // silently acknowledged as successful payment processing.
    // Enforce database idempotency even when Mongoose has never initialized indexes.
    // Legacy records may not contain these IDs. Full unique indexes reject
    // multiple missing values and can make every signed webhook fail with 503.
    await Promise.all([
      db.collection("webhookevents").createIndex({ eventId: 1 }, { unique: true }),
      db.collection("payments").createIndex({ razorpayPaymentId: 1 }, {
        unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } },
        name: "razorpayPaymentId_unique_string"
      }),
      db.collection("referralearnings").createIndex({ razorpayPaymentId: 1 }, {
        unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } },
        name: "razorpayPaymentId_unique_string"
      }),
      db.collection("referralrefundrecords").createIndex({ razorpayRefundId: 1 }, {
        unique: true, partialFilterExpression: { razorpayRefundId: { $type: "string" } },
        name: "razorpayRefundId_unique_string"
      })
    ]);
    stage = "find-subscription-owner";
    const users = db.collection("users");
    const events = db.collection("webhookevents");
    const subscriptionId = subscription?.id || captured?.subscriptionId || payment?.subscription_id;
    const user = subscriptionId ? await users.findOne({ razorpaySubscriptionId: subscriptionId }) : null;
    if (!user && type !== "subscription.authenticated" && type !== "refund.processed")
      return { status: 503, data: { success: false, message: "Subscription owner not found" } };
    const now = new Date();
    stage = "claim-event";
    const claim = await events.findOneAndUpdate(
      { eventId, $or: [{ status: "failed" }, { status: "processing", lockedUntil: { $lte: now } }] },
      { $set: { status: "processing", lockedUntil: new Date(now.getTime() + 120000),
        eventType: type, lastError: null }, $inc: { attempts: 1 } }, { returnDocument: "after" });
    if (!claim) {
      const existing = await events.findOne({ eventId });
      if (existing?.status === "processed") return { status: 200, data: { success: true, duplicate: true } };
      if (existing) return { status: 503, data: { success: false, message: "Event processing; retry" } };
      try {
        stage = "insert-event";
        await events.insertOne({ eventId, eventType: type, status: "processing",
          attempts: 1, lockedUntil: new Date(now.getTime() + 120000), createdAt: now });
      } catch (e) {
        if (e.code === 11000) return { status: 503, data: { success: false, message: "Concurrent event; retry" } };
        throw e;
      }
    }
    claimed = true;
    // Transaction commits payment, subscription, commission/refund and webhook ack together.
    stage = "transaction";
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        if (type === "refund.processed") {
          if (!refund?.id || !refund.payment_id || !Number.isFinite(refund.amount) || refund.amount <= 0)
            throw new Error("INVALID_REFUND");
          // Verify refund belongs to the configured Razorpay Test Mode account.
          const verifiedRefund = await razorpayApi(env, "GET", "refunds/" + encodeURIComponent(refund.id), { fetchImpl });
          if (verifiedRefund?.id !== refund.id || verifiedRefund.payment_id !== refund.payment_id ||
              verifiedRefund.amount !== refund.amount || verifiedRefund.status !== "processed")
            throw new Error("REFUND_VERIFICATION_MISMATCH");
          await reverseRefund(db, session, verifiedRefund);
        }
        if (user) {
          // A verified payment.captured event can be the only successful
          // payment event delivered for an invoice-backed subscription. The
          // Razorpay subscription was fetched and plan-verified above, so map
          // its authoritative status just like subscription.activated.
          // subscription.authenticated remains non-entitling.
          const currentEvent = env.TRIGGERDM_RUNTIME === "production" && subscription && type !== "subscription.authenticated"
            ? {
              active: "subscription.activated", pending: "subscription.pending",
              halted: "subscription.halted", cancelled: "subscription.cancelled",
              completed: "subscription.completed", expired: "subscription.completed",
            }[subscription.status]
            : type;
          const update = subscriptionUpdate(env.TRIGGERDM_RUNTIME === "production" && type === "payment.failed"
            ? undefined : currentEvent, subscription || { id: subscriptionId });
          if (Object.keys(update).length) {
            await users.updateOne({ _id: user._id, razorpaySubscriptionId: subscriptionId },
              { $set: update }, { session });
          }
          if (captured || type === "payment.failed") {
            const p = captured?.payment || payment;
            if (p?.id && Number.isFinite(p.amount) && p.amount >= 0) {
              await db.collection("payments").updateOne({ razorpayPaymentId: p.id },
                { $setOnInsert: { userId: user._id, razorpayPaymentId: p.id,
                  razorpaySubscriptionId: subscriptionId, amount: p.amount / 100,
                  currency: p.currency || "INR", status: captured ? "captured" : "failed",
                  eventType: type, paidAt: captured ? dateFromEpoch(p.created_at) : null,
                  createdAt: now, updatedAt: now } }, { upsert: true, session });
            }
          }
        }
        await events.updateOne({ eventId, status: "processing" },
          { $set: { status: "processed", processedAt: new Date(), lockedUntil: null } }, { session });
      });
    } finally { await session.endSession(); }
    return { status: 200, data: { success: true } };
  } catch (error) {
    if (claimed) await client.db(dbName).collection("webhookevents").updateOne(
      { eventId, status: "processing" }, { $set: { status: "failed",
        lockedUntil: null, lastError: String(error.message || error).slice(0, 200) } }).catch(() => {});
    console.error("Staging Razorpay webhook processing failed", { stage, code: error?.code ?? null, codeName: error?.codeName ?? null, category: error?.name ?? "Error", index: typeof error?.index === "string" ? error.index.slice(0, 100) : null, keyFields: error?.keyPattern ? Object.keys(error.keyPattern).slice(0, 5) : [] });
    return { status: 503, data: { success: false, message: "Webhook processing failed" } };
  } finally { await client.close(); }
}

/**
 * Explicit, authenticated, staging-only repair for missed Razorpay webhooks.
 * Never trusts client-supplied subscription IDs, amounts, or payment states.
 * No fabricated webhook acknowledgements; safe to retry.
 */
export async function reconcileStagingSubscription({ env, MongoClient, userId, fetchImpl = fetch }) {
  const { uri, dbName } = billingConfig(env);
  if (!/^[a-f0-9]{24}$/i.test(userId)) return { status: 401, data: { success: false } };
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    const db = client.db(dbName);
    const user = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    if (!user?.razorpaySubscriptionId) return { status: 404, data: { success: false, message: "No subscription" } };
    const subscriptionId = user.razorpaySubscriptionId;
    const subscription = await razorpayApi(env, "GET", "subscriptions/" + encodeURIComponent(subscriptionId), { fetchImpl });
    if (subscription.id !== subscriptionId || subscription.plan_id !== env.RAZORPAY_MONTHLY_PLAN_ID)
      throw new Error("SUBSCRIPTION_VERIFICATION_MISMATCH");
    if (subscription.status !== "active" || !subscription.current_end ||
        !subscription.current_start || subscription.current_end <= subscription.current_start)
      return { status: 409, data: { success: false, message: "Subscription has no verified active paid period", razorpayStatus: subscription.status } };
    // Razorpay does not expose GET /subscriptions/:id/payments.
    // List payments using the supported payments endpoint, paging without
    // silently omitting older captured charges.
    const verified = [];
    const seen = new Set();
    const count = 100;
    for (let skip = 0; ; skip += count) {
      const response = await razorpayApi(env, "GET", "payments?count=" + count + "&skip=" + skip, { fetchImpl });
      if (!Array.isArray(response.items)) throw new Error("INVALID_PAYMENTS_RESPONSE");
      for (const candidate of response.items) {
        if (candidate.status !== "captured" || candidate.amount !== 9900 ||
            candidate.currency !== "INR" || !candidate.id || seen.has(candidate.id)) continue;
        seen.add(candidate.id);
        // Razorpay's payment listing may omit subscription_id for invoice-backed
        // subscription charges. Resolve the invoice using Razorpay's authenticated
        // API before deciding whether the payment belongs to this subscription.
        if (candidate.subscription_id && candidate.subscription_id !== subscriptionId) continue;
        if (!candidate.subscription_id) {
          if (!candidate.invoice_id) continue;
          const invoice = await razorpayApi(env, "GET", "invoices/" +
            encodeURIComponent(candidate.invoice_id), { fetchImpl });
          if (invoice.id !== candidate.invoice_id || invoice.subscription_id !== subscriptionId ||
              invoice.payment_id !== candidate.id || invoice.status !== "paid" ||
              invoice.amount !== candidate.amount || invoice.currency !== candidate.currency) continue;
        }
        const payment = await verifyCaptured(env, candidate, subscriptionId, fetchImpl);
        if (payment.subscriptionId !== subscriptionId) throw new Error("SUBSCRIPTION_PAYMENT_MISMATCH");
        if (payment.payment.amount !== 9900 || payment.payment.currency !== "INR")
          throw new Error("UNEXPECTED_PAYMENT_AMOUNT");
        verified.push(payment.payment);
      }
      if (response.items.length < count) break;
      if (skip >= 9900) throw new Error("PAYMENT_HISTORY_TOO_LARGE");
    }
    if (!verified.length) return { status: 409, data: { success: false, message: "No verified captured payment for subscription" } };
    // Existing legacy rows may lack razorpayPaymentId. A full unique index
    // treats missing values as null and can fail on a second legacy row.
    // Partial unique indexes protect real IDs without rejecting legacy rows.
    let stage = "indexes";
    try {
      await db.collection("payments").createIndex(
        { razorpayPaymentId: 1 }, { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } }, name: "razorpayPaymentId_unique_string" });
      await db.collection("referralearnings").createIndex(
        { razorpayPaymentId: 1 }, { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } }, name: "razorpayPaymentId_unique_string" });
    } catch (error) {
      console.error("Staging billing reconciliation Mongo failure", { stage, code: error.code ?? null, codeName: error.codeName ?? null });
      throw error;
    }
    const session = client.startSession();
    try {
      stage = "transaction";
      await session.withTransaction(async () => {
        await db.collection("users").updateOne(
          { _id: user._id, razorpaySubscriptionId: subscriptionId },
          { $set: subscriptionUpdate("subscription.activated", subscription) }, { session });
        for (const payment of verified) {
          await db.collection("payments").updateOne({ razorpayPaymentId: payment.id },
            { $setOnInsert: { userId: user._id, razorpayPaymentId: payment.id,
              razorpaySubscriptionId: subscriptionId, amount: payment.amount / 100,
              currency: payment.currency, status: "captured", eventType: "reconciliation",
              paidAt: dateFromEpoch(payment.created_at), createdAt: new Date(), updatedAt: new Date() } },
            { upsert: true, session });
        }
      });
    } catch (error) {
      console.error("Staging billing reconciliation Mongo failure", { stage, code: error.code ?? null, codeName: error.codeName ?? null });
      throw error;
    } finally { await session.endSession(); }
    return { status: 200, data: { success: true, subscriptionStatus: "active",
      capturedPaymentsVerified: verified.length, referralReconciled: Boolean(user.referredBy) } };
  } finally { await client.close(); }
}

/**
 * Bounded staging-only safety net for a missed or failed Razorpay webhook.
 * Runs from the existing Worker cron; verifies Razorpay payment and subscription
 * before any state change, and reuses the idempotent reconciliation transaction.
 * Does not require a user session or a manual browser command.
 */
export async function recoverStagingBilling({ env, MongoClient, fetchImpl = fetch }) {
  if ((env?.TRIGGERDM_RUNTIME === "production" ? env.ENABLE_PRODUCTION_RAZORPAY : env?.ENABLE_STAGING_RAZORPAY) !== "true") return { skipped: true };
  const { uri, dbName } = billingConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    const users = client.db(dbName).collection("users");
    const production = env.TRIGGERDM_RUNTIME === "production";
    const recoverable = { subscriptionStatus: { $in: ["trial", "expired", "past_due", "halted", "cancelled"] } };
    const candidates = await users.find({
      razorpaySubscriptionId: { $type: "string" },
      ...(production ? { $or: [recoverable,
        { subscriptionStatus: "active", $or: [{ planEndDate: null }, { planEndDate: { $lte: new Date() } }] }],
        } : recoverable),
    }).sort(production ? { cloudflareBillingCheckedAt: 1, _id: 1 } : { _id: -1 })
      .limit(3).project({ _id: 1 }).toArray();
    let recovered = 0;
    let pending = 0;
    for (const candidate of candidates) {
      try {
        if (production) await users.updateOne({ _id: candidate._id },
          { $set: { cloudflareBillingCheckedAt: new Date() } });
        const result = await reconcileStagingSubscription({
          env, MongoClient, userId: String(candidate._id), fetchImpl
        });
        if (result.status === 200) recovered++;
        else pending++;
      } catch (error) {
        pending++;
        console.error("Staging automatic billing recovery failed", {
          category: error?.name || "Error",
          code: error?.code ?? null
        });
      }
    }
    return { checked: candidates.length, recovered, pending };
  } finally {
    await client.close();
  }
}
