import { validateProductionMongoConfig } from "./production-mongodb.js";
import { ObjectId } from "mongodb";
import { validateStagingMongoConfig } from "./staging-mongodb.js";

const oid = id => /^[0-9a-f]{24}$/i.test(String(id || "")) ? new ObjectId(String(id)) : null;
const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const failure = (status, message) => ({ status, data: { success: false, message } });
const normalizeUpiId = value => typeof value === "string" ? value.trim().toLowerCase() : "";
export const isValidReferralUpiId = value => /^[a-z0-9._-]{2,256}@[a-z0-9.-]{2,64}$/i.test(normalizeUpiId(value));
const success = (data, status = 200) => ({ status, data: { success: true, ...data } });
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const formatInr = value => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(Number(value) || 0);

async function deliverPayoutEmailOutbox({ db, env, fetchImpl = fetch, limit = 10 }) {
  const outbox = db.collection("referralpayoutemailoutbox");
  const pending = await outbox.find({ status: "pending" }).sort({ createdAt: 1 }).limit(limit).toArray();
  for (const message of pending) {
    try {
      const owner = await db.collection("users").findOne({ _id: message.referrerId }, { projection: { email: 1, name: 1 } });
      const to = String(owner?.email || "").trim();
      const apiKey = env?.PRODUCTION_RESEND_API_KEY || env?.RESEND_API_KEY;
      const from = env?.PRODUCTION_EMAIL_FROM || env?.EMAIL_FROM;
      if (!to || !apiKey || !from) continue;
      const amount = formatInr(message.amount);
      const payoutId = String(message.payoutId || "");
      const details = [
        ["Amount", amount],
        ["UPI ID", message.upiId || "Not provided"],
        ...(message.transferReference ? [["Transfer reference", message.transferReference]] : []),
        ["Payout request", payoutId],
      ].map(([label, value]) => `<tr><td style="padding:8px 12px;color:#6b7280">${escapeHtml(label)}</td><td style="padding:8px 12px;font-weight:600">${escapeHtml(value)}</td></tr>`).join("");
      const content = message.event === "approved"
        ? { subject: "Your TriggerDM referral payout was approved", heading: "Payout approved", intro: "Your referral payout request has been approved. The bank/UPI transfer is still pending; we will email you again once it is marked as paid." }
        : message.event === "rejected"
          ? { subject: "Update on your TriggerDM referral payout", heading: "Payout request not approved", intro: "Your referral payout request was rejected. The reserved referral earnings have been released back to your eligible balance." }
          : { subject: "Your TriggerDM referral payout is complete", heading: "Payout marked as paid", intro: "Your referral payout has been marked as paid by the TriggerDM team. Please check the UPI account shown below." };
      const note = message.event === "rejected" && message.adminNote
        ? `<p><strong>Reason:</strong> ${escapeHtml(message.adminNote)}</p>`
        : "";
      const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1f2937"><h1 style="color:#7c3aed">${content.heading}</h1><p>Hi ${escapeHtml(owner?.name || "there")},</p><p>${content.intro}</p><table style="border-collapse:collapse;width:100%;background:#f9fafb">${details}</table>${note}<p style="margin-top:24px">You can review your referral activity in your <a href="https://triggerdm.in/dashboard">TriggerDM dashboard</a>.</p><p>— The TriggerDM team</p></div>`;
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `triggerdm-referral-payout-${message._id}`,
        },
        body: JSON.stringify({ from, to: [to], subject: content.subject, html }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        console.error("Referral payout email provider rejected message", response.status);
        continue;
      }
      await outbox.updateOne({ _id: message._id, status: "pending" }, { $set: { status: "sent", sentAt: new Date(), recipient: to } });
    } catch (error) {
      // Notification delivery is deliberately isolated from the committed payout transaction.
      console.error("Referral payout email delivery failed", error?.name || "Error");
    }
  }
}
export function referralsEnabled(env) {
  return env?.TRIGGERDM_RUNTIME === "production"
    ? env.ENABLE_PRODUCTION_REFERRALS === "true" && env.ENABLE_PRODUCTION_FINANCIAL_OWNERSHIP === "true"
    : env?.ENABLE_STAGING_REFERRALS === "true";
}
export function referralConfig(env) {
  if (!referralsEnabled(env)) throw new Error("REFERRALS_DISABLED");
  return env?.TRIGGERDM_RUNTIME === "production" ? validateProductionMongoConfig(env) : validateStagingMongoConfig(env);
}
export async function withReferralDb({ env, MongoClient }, fn) {
  const { uri, dbName } = referralConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 3 });
  try { await client.connect(); return await fn(client.db(dbName), client); }
  finally { await client.close(); }
}
export async function referralSummary({ env, MongoClient, userId }) {
  return withReferralDb({ env, MongoClient }, async db => {
    const id = oid(userId);
    if (!id) return failure(401, "Unauthorized");
    const users = db.collection("users");
    let user = await users.findOne({ _id: id }, { projection: { referralCode: 1 } });
    if (!user) return failure(404, "User not found");
    if (!user.referralCode) {
      for (let i = 0; i < 5; i++) {
        const bytes = crypto.getRandomValues(new Uint8Array(5));
        const code = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
        try {
          await users.updateOne({ _id: id, $or: [{ referralCode: { $exists: false } }, { referralCode: null }, { referralCode: "" }] }, { $set: { referralCode: code } });
          user = await users.findOne({ _id: id }, { projection: { referralCode: 1 } });
          if (user?.referralCode) break;
        } catch (e) { if (e.code !== 11000) throw e; }
      }
    }
    if (!user?.referralCode) return failure(503, "Referral code unavailable");
    const [referredUsers, earnings, rejectedRequests] = await Promise.all([
      users.find({ referredBy: id }, { projection: { name: 1, createdAt: 1, subscriptionStatus: 1, currentPlan: 1, planEndDate: 1 } }).sort({ createdAt: -1 }).toArray(),
      db.collection("referralearnings").find({ referrerId: id }).sort({ createdAt: -1 }).toArray(),
      db.collection("referralpayoutrequests").find(
        { referrerId: id, status: "rejected", earningIds: { $exists: true, $ne: [] } },
        { projection: { earningIds: 1 } }
      ).toArray()
    ]);
    const now = Date.now();
    const referrals = referredUsers.map(({ _id, name, createdAt, subscriptionStatus, currentPlan, planEndDate }) => ({
      id: _id,
      name: name || "TriggerDM user",
      joinedAt: createdAt,
      subscriptionStatus: subscriptionStatus === "cancelled" && new Date(planEndDate).getTime() > now
        ? "active"
        : subscriptionStatus,
      currentPlan,
    }));
    const sum = states => round(earnings.filter(e => states.includes(e.status)).reduce((n,e) => n + Number(e.commissionAmount || 0),0));
    const rejectedEarningIds = new Set(rejectedRequests.flatMap(request => request.earningIds || []).map(String));
    const eligibleEarnings = earnings.filter(e => e.status === "eligible");
    const retryableBalance = round(eligibleEarnings
      .filter(e => rejectedEarningIds.has(String(e._id)))
      .reduce((n, e) => n + Number(e.commissionAmount || 0), 0));
    const eligibleBalance = round(eligibleEarnings
      .filter(e => !rejectedEarningIds.has(String(e._id)))
      .reduce((n, e) => n + Number(e.commissionAmount || 0), 0));
    return success({ referralCode: user.referralCode, referralLink: "https://triggerdm.in/signup?ref=" + encodeURIComponent(user.referralCode),
      commissionRate: 20, subscriptionPrice: 199, commissionPerPayment: 39.8,
      totalReferrals: referrals.length, payingReferrals: referrals.filter(u => u.subscriptionStatus === "active").length,
      totalEarned: sum(["paid"]), eligibleBalance, retryableBalance, pendingBalance: sum(["requested"]),
      canRequestPayout: eligibleBalance > 0,
      referrals,
      earnings: earnings.map(e => ({ id: e._id, grossAmount: e.grossAmount, commissionAmount: e.commissionAmount, status: e.status, createdAt: e.createdAt, paidAt: e.paidAt })) });
  });
}
export async function payoutRequests({ env, MongoClient, userId, method, body, admin = false, payoutId = null, fetchImpl = fetch }) {
  return withReferralDb({ env, MongoClient }, async (db, client) => {
    const id = oid(userId);
    if (!id) return failure(401, "Unauthorized");
    const requests = db.collection("referralpayoutrequests");
    const earnings = db.collection("referralearnings");
    if (admin) {
      const actor = await db.collection("users").findOne({ _id: id }, { projection: { email: 1 } });
      if (!env.ADMIN_EMAIL || String(actor?.email || "").trim().toLowerCase() !== String(env.ADMIN_EMAIL).trim().toLowerCase()) return failure(403, "Forbidden");
    }
    if (method === "GET") {
      // Retry previously queued notifications whenever the payout dashboard is opened.
      await deliverPayoutEmailOutbox({ db, env, fetchImpl, limit: 10 });
      const docs = await requests.find(admin ? {} : { referrerId: id }).sort({ requestedAt: -1 }).toArray();
      if (admin) {
        const owners = await db.collection("users").find({ _id: { $in: docs.map(d => d.referrerId) } }, { projection: { name: 1, email: 1 } }).toArray();
        const byId = new Map(owners.map(u => [String(u._id), u]));
        return success({ requests: docs.map(d => ({ ...d, referrerId: byId.get(String(d.referrerId)) || d.referrerId })) });
      }
      return success({ requests: docs });
    }
    const session = client.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        if (!admin && method === "POST") {
          const upiId = normalizeUpiId(body?.upiId);
          if (!isValidReferralUpiId(upiId)) { result = failure(400, "Enter a valid UPI ID before requesting a payout."); return; }
          const retryPayoutId = oid(body?.retryPayoutId);
          let earningIds = [];
          let amount = 0;
          if (body?.retryPayoutId && !retryPayoutId) { result = failure(400, "Invalid rejected payout reference."); return; }
          if (retryPayoutId) {
            const rejected = await requests.findOne({ _id: retryPayoutId, referrerId: id, status: "rejected" }, { session });
            if (!rejected || !Array.isArray(rejected.earningIds) || !rejected.earningIds.length) {
              result = failure(404, "Rejected payout request cannot be retried."); return;
            }
            earningIds = rejected.earningIds;
            const available = await earnings.find({ _id: { $in: earningIds }, referrerId: id, status: "eligible", commissionAmount: { $gt: 0 } }, { session }).toArray();
            amount = round(available.reduce((n,e) => n + Number(e.commissionAmount || 0), 0));
            if (available.length !== earningIds.length || amount !== round(Number(rejected.amount || 0))) {
              result = failure(409, "The original rejected earnings are no longer fully available to request."); return;
            }
          } else {
            const rejected = await requests.find({ referrerId: id, status: "rejected", earningIds: { $exists: true, $ne: [] } }, { projection: { earningIds: 1 }, session }).toArray();
            const previouslyRejectedIds = rejected.flatMap(request => request.earningIds || []);
            const available = await earnings.find({
              referrerId: id, status: "eligible", commissionAmount: { $gt: 0 },
              ...(previouslyRejectedIds.length ? { _id: { $nin: previouslyRejectedIds } } : {}),
            }, { session }).toArray();
            earningIds = available.map(e => e._id);
            amount = round(available.reduce((n,e) => n + Number(e.commissionAmount || 0), 0));
          }
          if (amount <= 0 || !earningIds.length) { result = failure(400, retryPayoutId ? "No eligible earnings remain in this rejected request." : "No new eligible earnings are available. Retry a rejected request separately from its history."); return; }
          const conflict = await requests.findOne({ referrerId: id, status: { $in: ["requested", "approved"] }, earningIds: { $in: earningIds } }, { session });
          if (conflict) { result = failure(409, "Some earnings are already reserved in another active payout request."); return; }
          const reserved = await earnings.updateMany({ _id: { $in: earningIds }, referrerId: id, status: "eligible", commissionAmount: { $gt: 0 } }, { $set: { status: "requested", updatedAt: new Date() } }, { session });
          if (reserved.modifiedCount !== earningIds.length) throw new Error("RESERVATION_CONFLICT");
          const doc = { _id: new ObjectId(), referrerId: id, earningIds, amount, currency: "INR", upiId, status: "requested", requestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), ...(retryPayoutId ? { retryOf: retryPayoutId } : {}) };
          await requests.insertOne(doc, { session });
          result = success({ request: doc }, 201);
          return;
        }
        if (!admin && method === "PATCH" && oid(payoutId)) {
          const upiId = normalizeUpiId(body?.upiId);
          if (!isValidReferralUpiId(upiId)) { result = failure(400, "Enter a valid UPI ID."); return; }
          const payout = await requests.findOne({ _id: oid(payoutId), referrerId: id }, { session });
          if (!payout) { result = failure(404, "Payout request not found."); return; }
          if (payout.status !== "requested") { result = failure(409, "UPI details can only be added while the request is awaiting review."); return; }
          await requests.updateOne({ _id: payout._id, referrerId: id, status: "requested" }, { $set: { upiId, upiUpdatedAt: new Date(), updatedAt: new Date() } }, { session });
          result = success({ request: { ...payout, upiId } });
          return;
        }
        if (!admin || method !== "PATCH" || !oid(payoutId)) { result = failure(400, "Invalid request"); return; }
        const payout = await requests.findOne({ _id: oid(payoutId) }, { session });
        if (!payout) { result = failure(404, "Payout request not found"); return; }
        const action = body?.action;
        if (!["approve", "reject", "paid"].includes(action)) { result = failure(400, "Invalid action"); return; }
        if ((action === "approve" && payout.status !== "requested") ||
            (action === "reject" && !["requested", "approved"].includes(payout.status)) ||
            (action === "paid" && payout.status !== "approved")) { result = failure(409, "Invalid payout status transition"); return; }
        const now = new Date();
        const changes = { updatedAt: now, reviewedAt: now, reviewedBy: id };
        if (action === "approve") changes.status = "approved";
        if (action === "reject") {
          changes.status = "rejected";
          changes.adminNote = typeof body?.note === "string" ? body.note.trim().slice(0,500) : null;
          await earnings.updateMany({ _id: { $in: payout.earningIds }, referrerId: payout.referrerId, status: "requested" }, { $set: { status: "eligible", updatedAt: now } }, { session });
        }
        if (action === "paid") {
          const reference = String(body?.transferReference || "").trim().slice(0,160);
          if (!reference) { result = failure(400, "Confirmed transfer reference required"); return; }
          const reserved = await earnings.find({ _id: { $in: payout.earningIds }, referrerId: payout.referrerId, status: "requested" }, { session }).toArray();
          if (reserved.length !== payout.earningIds.length || round(reserved.reduce((n,e) => n + e.commissionAmount,0)) !== payout.amount) {
            result = failure(409, "Reserved earnings changed; reconcile before paying"); return;
          }
          const marked = await earnings.updateMany({ _id: { $in: payout.earningIds }, referrerId: payout.referrerId, status: "requested" }, { $set: { status: "paid", paidAt: now, updatedAt: now } }, { session });
          if (marked.modifiedCount !== payout.earningIds.length) throw new Error("PAYOUT_CONFLICT");
          Object.assign(changes, { status: "paid", completedAt: now, transferReference: reference });
        }
        await requests.updateOne({ _id: payout._id, status: payout.status }, { $set: changes }, { session });
        await db.collection("referralpayoutemailoutbox").updateOne(
          { _id: `${String(payout._id)}:${action}` },
          { $setOnInsert: {
            _id: `${String(payout._id)}:${action}`,
            referrerId: payout.referrerId,
            payoutId: String(payout._id),
            event: action === "paid" ? "paid" : action === "reject" ? "rejected" : "approved",
            amount: payout.amount,
            currency: payout.currency || "INR",
            upiId: payout.upiId || null,
            adminNote: changes.adminNote || null,
            transferReference: changes.transferReference || null,
            status: "pending",
            createdAt: now,
          } },
          { upsert: true, session }
        );
        result = success({ request: { ...payout, ...changes } });
      });
      // The payout transaction has committed before any email provider call.
      // Pending outbox rows remain retryable if Resend is unavailable.
      if (result?.data?.success) await deliverPayoutEmailOutbox({ db, env, fetchImpl, limit: 10 });
      return result;
    } catch { return failure(503, "Payout operation could not be completed safely"); }
    finally { await session.endSession(); }
  });
}
export async function recordCommission(db, session, user, payment, { includeRefunds = false } = {}) {
  if (!user?.referredBy) return;
  if (!payment?.id || payment.status !== "captured" || payment.currency !== "INR" || payment.amount !== 19900) return;
  const earnings = db.collection("referralearnings");
  const referrerId = oid(user.referredBy);
  if (!referrerId) throw new Error("INVALID_REFERRER");
  const now = new Date();
  const doc = { _id: new ObjectId(), referrerId, referredUserId: user._id, razorpayPaymentId: payment.id,
    grossAmount: 199, commissionRate: 20, commissionAmount: 39.8, originalCommissionAmount: 39.8,
    recoveryApplied: 0, recoveryAppliedReversedAmount: 0, refundedAmount: 0, commissionReversedAmount: 0,
    recoveryDue: 0, currency: "INR", status: "eligible", createdAt: now, updatedAt: now };
  if (includeRefunds) {
    const refunds = await db.collection("referralrefundrecords").aggregate([
      { $match: { razorpayPaymentId: payment.id } },
      { $group: { _id: null, amount: { $sum: "$amount" } } },
    ], { session }).toArray();
    doc.refundedAmount = Math.min(doc.grossAmount, Math.max(0, round(refunds[0]?.amount || 0)));
    doc.commissionReversedAmount = round(doc.refundedAmount / doc.grossAmount * doc.originalCommissionAmount);
    doc.commissionAmount = round(doc.originalCommissionAmount - doc.commissionReversedAmount);
    if (!doc.commissionAmount) doc.status = "reversed";
  }
  const inserted = await earnings.updateOne({ razorpayPaymentId: payment.id }, { $setOnInsert: doc }, { upsert: true, session });
  if (!inserted.upsertedCount || !doc.commissionAmount) return;
  let remaining = doc.commissionAmount, applied = 0;
  const sources = await earnings.find({ referrerId, _id: { $ne: doc._id }, recoveryDue: { $gt: 0 } }, { session }).sort({ createdAt: 1, _id: 1 }).toArray();
  for (const source of sources) {
    if (remaining <= 0) break;
    const offset = round(Math.min(remaining, source.recoveryDue));
    const updated = await earnings.updateOne({ _id: source._id, recoveryDue: source.recoveryDue }, { $inc: { recoveryDue: -offset }, $set: { updatedAt: now } }, { session });
    if (updated.modifiedCount !== 1) throw new Error("RECOVERY_CONFLICT");
    remaining = round(remaining - offset); applied = round(applied + offset);
  }
  await earnings.updateOne({ _id: doc._id }, { $set: { commissionAmount: remaining, recoveryApplied: applied, updatedAt: now } }, { session });
}
export async function reverseRefund(db, session, refund) {
  if (!refund?.id || !refund.payment_id || !Number.isFinite(refund.amount) || refund.amount <= 0) throw new Error("INVALID_REFUND");
  const records = db.collection("referralrefundrecords");
  if (await records.findOne({ razorpayRefundId: refund.id }, { session })) return;
  const earnings = db.collection("referralearnings");
  const earning = await earnings.findOne({ razorpayPaymentId: refund.payment_id }, { session });
  if (!earning) {
    // Non-referral payment refunds have no commission to reverse.
    const payment = await db.collection("payments").findOne({ razorpayPaymentId: refund.payment_id }, { session });
    if (!payment) throw new Error("REFUND_PAYMENT_UNKNOWN");
    await records.insertOne({ razorpayRefundId: refund.id, razorpayPaymentId: refund.payment_id, amount: refund.amount / 100, commissionReversal: 0, processedAt: new Date() }, { session });
    return;
  }
  const gross = Number(earning.grossAmount), original = Number(earning.originalCommissionAmount ?? earning.commissionAmount);
  if (!(gross > 0) || !(original >= 0)) throw new Error("INVALID_EARNING");
  const refunded = Math.min(gross, round(Number(earning.refundedAmount || 0) + refund.amount / 100));
  const target = Math.min(original, round(refunded / gross * original));
  const delta = Math.max(0, round(target - Number(earning.commissionReversedAmount || 0)));
  const applied = Number(earning.recoveryApplied || 0);
  const restore = Math.min(applied, round(refunded / gross * applied));
  const restoreDelta = Math.max(0, round(restore - Number(earning.recoveryAppliedReversedAmount || 0)));
  const updates = { refundedAmount: refunded, commissionReversedAmount: target, recoveryAppliedReversedAmount: restore, updatedAt: new Date() };
  if (earning.status === "paid") updates.recoveryDue = round(Number(earning.recoveryDue || 0) + delta);
  else {
    updates.recoveryDue = round(Number(earning.recoveryDue || 0) + restoreDelta);
    updates.commissionAmount = Math.max(0, round(Number(earning.commissionAmount || 0) - delta + restoreDelta));
    if (!updates.commissionAmount && earning.status === "eligible") updates.status = "reversed";
  }
  await records.insertOne({ razorpayRefundId: refund.id, razorpayPaymentId: refund.payment_id, amount: refund.amount / 100, commissionReversal: delta, processedAt: new Date() }, { session });
  await earnings.updateOne({ _id: earning._id }, { $set: updates }, { session });
}
