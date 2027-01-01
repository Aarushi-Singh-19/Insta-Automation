import { ObjectId } from "mongodb";
import { automationRuntime } from "./automation-runtime.js";
import { sendInstagramDM } from "./instagram-graph.js";

const oid = value => /^[a-f0-9]{24}$/i.test(String(value || "")) ? new ObjectId(String(value)) : null;
const digits = value => /^\d+$/.test(String(value ?? ""));
const toDate = value => {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return new Date(n < 1e12 ? n * 1000 : n);
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};
function usagePeriod(user, now) {
  if (user?.subscriptionStatus === "trial") {
    const start = toDate(user.trialStartDate), end = toDate(user.trialEndDate);
    if (!start || !end || start > now || end <= now) return null;
    return { period: "trial", key: "trial:" + String(user.trialStartDate), limit: 500 };
  }
  const start = toDate(user?.subscriptionCurrentStart), end = toDate(user?.subscriptionCurrentEnd || user?.planEndDate);
  if (!start || !end || start > now || end <= now || user?.subscriptionStatus !== "active") return null;
  return { period: "billing", key: "billing:" + start.toISOString(), limit: 100000 };
}
function productionCutoff(env) {
  if (env?.TRIGGERDM_RUNTIME !== "production") return null;
  const value = env?.PRODUCTION_AUTOMATIC_SEND_NOT_BEFORE;
  const date = typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}
function interactionDate(event, receivedAt) {
  return toDate(event?.timestamp) || toDate(event?.messageTimestamp) || receivedAt || new Date();
}
export function isFollowupWindowOpen({ interactionAt, now = new Date() }) {
  const start = toDate(interactionAt);
  return Boolean(start && now instanceof Date && Number.isFinite(now.getTime()) &&
    now >= start && now.getTime() < start.getTime() + 24 * 3600000);
}
export function buildFollowupSchedule({ messages, interactionAt }) {
  const start = toDate(interactionAt);
  if (!start || !Array.isArray(messages)) return [];
  const rows = messages.slice(0, 5).map((item, sequence) => ({
    sequence, message: typeof item?.message === "string" ? item.message.trim() : "",
    buttons: Array.isArray(item?.buttons) ? item.buttons.slice(0, 3).map(button => ({
      title: typeof button?.title === "string" ? button.title.trim().slice(0, 20) : "",
      url: typeof button?.url === "string" ? button.url.trim() : ""
    })).filter(button => button.title && /^https:\/\//i.test(button.url)) : [],
    delayMinutes: item?.delayMinutes,
    dueAt: new Date(start.getTime() + Number(item?.delayMinutes) * 60000),
    windowExpiresAt: new Date(start.getTime() + 24 * 3600000)
  }));
  if (rows.some((item, index) => !item.message || !Number.isInteger(item.delayMinutes) ||
      item.delayMinutes < 1 || item.delayMinutes >= 1440 || item.dueAt >= item.windowExpiresAt ||
      (index > 0 && item.delayMinutes <= rows[index - 1].delayMinutes))) return [];
  return rows.map(({ delayMinutes, ...item }) => item);
}
export function isQualifyingFollowupPostback(event) {
  const payload = event?.postback?.payload;
  return typeof payload === "string" && /^TRIGGERDM:FOLLOWUP:\d+:\d+$/.test(payload);
}
export function isRetryableWelcomeCtaOutboxStatus(status) {
  return status === "executing" || status === "awaiting_authorization";
}
export function followupRetryDelay(status, attempts) {
  if (status !== 429 || !Number.isInteger(attempts) || attempts < 1 || attempts >= 3) return null;
  return attempts === 1 ? 60000 : 300000;
}
export function followGateAllowsFollowup({ gate, outboxStatus }) {
  return !(gate?.gateType === "FOLLOW" && gate?.status === "enabled") ||
    outboxStatus === "completed";
}

// Process only inbound messages and the dedicated welcome CTA. Follow Gate
// postbacks have a different payload and are never treated as CTA interactions.
export async function scheduleQualifyingFollowups({ env, MongoClient, limit = 20, now = new Date() }) {
  const { uri, dbName, prefix } = automationRuntime(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  const summary = { inspected: 0, scheduled: 0, ignored: 0, cancelled: 0 };
  try {
    await client.connect();
    const db = client.db(dbName), inbox = db.collection(prefix + "_webhook_inbox");
    for (let i = 0; i < limit; i++) {
      const claimed = await inbox.findOneAndUpdate(
        { $or: [
          { kind: "message", status: "pending" },
          { kind: "message", status: "processing_followup", processingStartedAt: { $lt: new Date(now.getTime() - 120000) } },
          { kind: "postback", "event.postback.payload": /^TRIGGERDM:FOLLOWUP:/, status: { $in: ["pending", "waiting_follow", "waiting_automation"] } },
          { kind: "postback", "event.postback.payload": /^TRIGGERDM:FOLLOWUP:/, status: "processing_followup",
            processingStartedAt: { $lt: new Date(now.getTime() - 120000) } },
          { kind: "message", status: "waiting_follow" }
        ] },
        { $set: { status: "processing_followup", processingStartedAt: now } },
        { sort: { receivedAt: 1, _id: 1 }, returnDocument: "after" });
      const eventRow = claimed?.value ?? claimed;
      if (!eventRow?._id) break;
      summary.inspected++;
      const event = eventRow.event || {};
      const senderId = String(event.senderId || "");
      const accountId = String(event.entryId || "");
      const isMessage = eventRow.kind === "message";
      const isCta = eventRow.kind === "postback" && isQualifyingFollowupPostback(event);
      if (!digits(senderId) || !digits(accountId) || String(event.recipientId || "") !== accountId || (!isMessage && !isCta)) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "ignored", outcome: "NOT_A_FOLLOWUP_INTERACTION", updatedAt: now } });
        summary.ignored++; continue;
      }
      if (isCta) {
        const match = /^TRIGGERDM:FOLLOWUP:(\d+):(\d+)$/.exec(event.postback.payload);
        if (!match || match[1] !== accountId) {
          await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
            { $set: { status: "ignored", outcome: "INVALID_FOLLOWUP_CTA", updatedAt: now } });
          summary.ignored++; continue;
        }
      }
      const source = isCta
        ? await inbox.findOne({ kind: "comment", _id: "comment:" + accountId + ":" + event.postback.payload.split(":").at(-1), status: "planned" })
        : await inbox.findOne({ kind: "comment", "event.entryId": accountId,
            "event.recipientId": senderId, status: "planned" }, { sort: { receivedAt: -1 } });
      if (!source || String(source.event?.recipientId || "") !== senderId) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "ignored", outcome: "NO_MATCHING_COMMENT_CONVERSATION", updatedAt: now } });
        summary.ignored++; continue;
      }
      const outbox = await db.collection(prefix + "_action_outbox").findOne({ _id: source._id });
      // The creator can tap the welcome CTA as soon as Instagram displays it,
      // while the original comment executor is still finalizing its outbox row.
      // Do not lose that valid click: leave it durable and retry after the
      // original send transitions from executing to completed.
      if (isCta && isRetryableWelcomeCtaOutboxStatus(outbox?.status)) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "waiting_automation", outcome: "ORIGINAL_AUTOMATION_STILL_COMPLETING", updatedAt: now } });
        summary.ignored++;
        continue;
      }
      const campaignId = oid(outbox?.plan?.campaignId);
      if (!outbox || !["completed", "awaiting_follow"].includes(outbox.status) || !campaignId) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "ignored", outcome: "ORIGINAL_AUTOMATION_NOT_COMPLETED", updatedAt: now } });
        summary.ignored++; continue;
      }
      const campaign = await db.collection("campaigns").findOne({ _id: campaignId, status: "active" });
      const sequence = campaign?.settings?.followUpMessages;
      const followupsEnabled = campaign?.settings?.followUpEnabled === true &&
        Array.isArray(sequence) && sequence.length > 0;
      const welcomeCtaEnabled = isCta && campaign?.settings?.welcomeMessageEnabled === true &&
        typeof campaign?.settings?.dmMessage === "string" && campaign.settings.dmMessage.trim();
      if (!campaign || (!followupsEnabled && !welcomeCtaEnabled)) {
        await inbox.updateOne({ _id: eventRow._id, status: "ignored" },
          { $set: { outcome: "FOLLOWUPS_DISABLED", updatedAt: now } });
        summary.ignored++; continue;
      }
      if (campaign.gate?.gateType === "FOLLOW" && campaign.gate?.status === "enabled") {
        const gate = await db.collection(prefix + "_follow_gate_sessions").findOne({
          _id: "follow:" + String(source._id), status: "VERIFIED", recipientId: senderId
        });
        if (!gate) {
          // Preserve the qualifying interaction until Follow Gate verification completes.
          await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
            { $set: { status: "waiting_follow", outcome: "FOLLOW_GATE_NOT_VERIFIED", updatedAt: now } });
          summary.ignored++; continue;
        }
      }
      if (productionCutoff(env) && (!eventRow.receivedAt || eventRow.receivedAt < productionCutoff(env))) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "ignored", outcome: "BEFORE_PRODUCTION_SEND_CUTOFF", updatedAt: now } });
        summary.ignored++; continue;
      }
      const interactedAt = interactionDate(event, eventRow.receivedAt);
      // Timers belong to the account/recipient conversation, not one comment.
      const conversationId = accountId + ":" + senderId;
      const conversationState = db.collection(prefix + "_followup_conversations");
      let state;
      try {
        const claimedState = await conversationState.findOneAndUpdate({
          _id: conversationId,
          $or: [{ lastInteractionAt: { $lt: interactedAt } }, { lastInteractionAt: { $exists: false } }]
        }, { $set: { lastInteractionAt: interactedAt, lastInteractionInboxId: String(eventRow._id),
          updatedAt: now } }, { upsert: true, returnDocument: "after" });
        state = claimedState?.value ?? claimedState;
      } catch (error) {
        if (error?.code !== 11000) throw error;
        state = await conversationState.findOne({ _id: conversationId });
      }
      if (state?.lastInteractionInboxId !== String(eventRow._id)) {
        await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
          { $set: { status: "ignored", outcome: "SUPERSEDED_BY_NEWER_INTERACTION", updatedAt: now } });
        summary.ignored++; continue;
      }
      const safeSequence = followupsEnabled
        ? buildFollowupSchedule({ messages: sequence, interactionAt: interactedAt })
        : [];
      if (followupsEnabled && !safeSequence.length && !welcomeCtaEnabled) {
        await inbox.updateOne({ _id: eventRow._id, status: "ignored" },
          { $set: { outcome: "NO_VALID_FOLLOWUPS", updatedAt: now } });
        summary.ignored++; continue;
      }
      const followups = db.collection(prefix + "_followups");
      // Cancel only older schedules. Replaying this same webhook must not cancel
      // messages already inserted for the same interaction, and a delayed older
      // worker must never cancel schedules created by a newer interaction.
      const prior = await followups.updateMany({ accountId, recipientId: senderId,
        status: "pending", kind: { $ne: "welcome_cta" },
        $or: [
          { interactionAt: { $lt: interactedAt } },
          { interactionAt: { $exists: false }, interactionInboxId: { $ne: String(eventRow._id) } }
        ] },
        { $set: { status: "cancelled", cancelledAt: now, cancelReason: "NEW_QUALIFYING_INTERACTION" } });
      summary.cancelled += prior.modifiedCount || 0;
      let scheduled = 0;
      if (welcomeCtaEnabled) {
        const welcomeId = "welcome-cta:" + String(source._id);
        const result = await followups.updateOne({ _id: welcomeId }, { $setOnInsert: {
          _id: welcomeId, kind: "welcome_cta", conversationId,
          sourceInboxId: String(source._id), interactionInboxId: String(eventRow._id),
          campaignId: campaign._id, userId: campaign.userId, accountId, recipientId: senderId,
          sequence: -1, interactionAt: interactedAt, message: campaign.settings.dmMessage,
          buttons: Array.isArray(campaign.settings.dmButtons) ? campaign.settings.dmButtons : [],
          dueAt: now, windowExpiresAt: new Date(interactedAt.getTime() + 24 * 3600000),
          status: "pending", createdAt: now
        } }, { upsert: true });
        scheduled += result.upsertedCount || 0;
      }
      for (const item of safeSequence) {
        const index = item.sequence, dueAt = item.dueAt;
        const id = "followup:" + String(source._id) + ":" + String(eventRow._id) + ":" + index;
        const result = await followups.updateOne({ _id: id }, { $setOnInsert: {
          _id: id, conversationId, sourceInboxId: String(source._id),
          interactionInboxId: String(eventRow._id), campaignId: campaign._id,
          userId: campaign.userId, accountId, recipientId: senderId,
          sequence: index, interactionAt: interactedAt, message: item.message, buttons: item.buttons || [], dueAt, windowExpiresAt: item.windowExpiresAt,
          status: "pending", createdAt: now
        } }, { upsert: true });
        scheduled += result.upsertedCount || 0;
      }
      const latestState = await conversationState.findOne({ _id: conversationId });
      if (latestState?.lastInteractionInboxId !== String(eventRow._id)) {
        const cancelled = await followups.updateMany({
          accountId, recipientId: senderId, interactionInboxId: String(eventRow._id), status: "pending"
        }, { $set: { status: "cancelled", cancelReason: "NEWER_INTERACTION", cancelledAt: now } });
        summary.cancelled += cancelled.modifiedCount || 0;
      }
      await inbox.updateOne({ _id: eventRow._id, status: "processing_followup" },
        { $set: { status: "processed", outcome: "FOLLOWUPS_SCHEDULED", scheduledCount: scheduled, updatedAt: now } });
      summary.scheduled += scheduled;
    }
    return summary;
  } finally { await client.close(); }
}

// Recover abandoned claims after Worker termination. Claims without a send record
// can be safely released; claims with an unresolved provider request go to review.
export async function recoverStaleFollowupClaims({ db, prefix, now = new Date(), limit = 20 }) {
  const followups = db.collection(prefix + "_followups");
  const sends = db.collection(prefix + "_action_sends");
  const staleBefore = new Date(now.getTime() - 120000);
  const stale = await followups.find({ status: "sending", sendingStartedAt: { $lt: staleBefore } })
    .sort({ sendingStartedAt: 1, _id: 1 }).limit(limit).toArray();
  const summary = { inspected: stale.length, released: 0, reconciled: 0, needsReview: 0 };
  for (const item of stale) {
    const send = await sends.findOne({ _id: String(item._id) });
    if (send?.status === "sent" && send.providerId) {
      await followups.updateOne({ _id: item._id, status: "sending" },
        { $set: { status: "sent", providerId: send.providerId, sentAt: send.completedAt || now },
          $unset: { sendingStartedAt: "" } });
      summary.reconciled++;
    } else if (send?.status === "retryable") {
      await followups.updateOne({ _id: item._id, status: "sending" },
        { $set: { status: "pending", dueAt: send.nextAttemptAt || now, updatedAt: now },
          $unset: { sendingStartedAt: "" } });
      summary.released++;
    } else if (send?.status === "sending") {
      await sends.updateOne({ _id: String(item._id), status: "sending" },
        { $set: { status: "needs_review", outcome: "WORKER_RESTART_DURING_PROVIDER_REQUEST", updatedAt: now } });
      await followups.updateOne({ _id: item._id, status: "sending" },
        { $set: { status: "needs_review", outcome: "PROVIDER_RESULT_UNCERTAIN", updatedAt: now },
          $unset: { sendingStartedAt: "" } });
      summary.needsReview++;
    } else {
      await followups.updateOne({ _id: item._id, status: "sending" },
        { $set: { status: "pending", updatedAt: now }, $unset: { sendingStartedAt: "" } });
      summary.released++;
    }
  }
  return summary;
}

// Due-message sender. Explicit HTTP 429 rejections are retried with bounded
// backoff; ambiguous provider outcomes are never blindly resent. All existing
// account, subscription, quota and ownership guards remain in force.
export async function deliverDueFollowups({ env, MongoClient, fetchImpl = fetch, limit = 5, now = new Date() }) {
  const { uri, dbName, production, prefix } = automationRuntime(env);
  // The welcome CTA's details DM is part of the already-enabled comment
  // automation flow, not an optional timed follow-up. Keep timed sequences
  // behind their own flag, but allow CTA replies under the existing Instagram
  // send gate. Staging remains fully opt-in and account-scoped.
  // Production timed follow-ups are controlled per campaign by
  // settings.followUpEnabled; do not require a separate Worker variable.
  // Staging remains explicitly opt-in.
  const timedFollowupsEnabled = production
    ? true
    : env.ENABLE_STAGING_BACKGROUND_SEND === "true";
  if (production) {
    if (env.ENABLE_PRODUCTION_INSTAGRAM_SEND !== "true") return { skipped: "disabled" };
  } else if (env.ENABLE_STAGING_BACKGROUND_SEND !== "true" ||
      env.ENABLE_STAGING_INSTAGRAM_SEND !== "true" ||
      env.ENABLE_STAGING_EXCLUSIVE_SEND_OWNERSHIP !== "true" ||
      !digits(env.STAGING_SEND_INSTAGRAM_BUSINESS_ID)) return { skipped: "disabled" };
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("INVALID_LIMIT");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  const summary = { inspected: 0, sent: 0, blocked: 0, uncertain: 0, expired: 0 };
  try {
    await client.connect();
    const db = client.db(dbName), followups = db.collection(prefix + "_followups");
    summary.recovery = await recoverStaleFollowupClaims({ db, prefix, now, limit: 20 });
    for (let i = 0; i < limit; i++) {
      const claimed = await followups.findOneAndUpdate(
        { status: "pending", dueAt: { $lte: now },
          ...(!timedFollowupsEnabled ? { kind: "welcome_cta" } : {}) },
        { $set: { status: "sending", sendingStartedAt: now } },
        { sort: { dueAt: 1, _id: 1 }, returnDocument: "after" });
      const item = claimed?.value ?? claimed;
      if (!item?._id) break;
      summary.inspected++;
      const interactionRow = await db.collection(prefix + "_webhook_inbox").findOne(
        { _id: item.interactionInboxId }, { projection: { receivedAt: 1 } });
      const cutoff = productionCutoff(env);
      if (cutoff && (!interactionRow?.receivedAt || interactionRow.receivedAt < cutoff)) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "blocked", outcome: "BEFORE_PRODUCTION_SEND_CUTOFF", updatedAt: now } });
        summary.blocked++; continue;
      }
      const latestState = item.kind === "welcome_cta" ? null :
        await db.collection(prefix + "_followup_conversations").findOne({ _id: item.conversationId });
      if (item.kind !== "welcome_cta" && latestState?.lastInteractionInboxId !== item.interactionInboxId) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "cancelled", cancelReason: "NEWER_INTERACTION", updatedAt: now } });
        summary.blocked++; continue;
      }
      // Enforce strict sequence order. Ambiguous/blocked earlier messages hold later ones.
      if (item.kind !== "welcome_cta") {
        const earlier = await followups.findOne({ conversationId: item.conversationId,
          sequence: { $lt: item.sequence },
          status: { $in: ["pending", "sending", "needs_review", "blocked"] } },
          { projection: { _id: 1 } });
        if (earlier) {
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "pending", updatedAt: now }, $unset: { sendingStartedAt: "" } });
          break;
        }
      }
      const newerInteraction = item.kind === "welcome_cta" ? null :
        await db.collection(prefix + "_webhook_inbox").findOne({
          $and: [
            { $or: [{ kind: "message" }, { kind: "postback", "event.postback.payload": /^TRIGGERDM:FOLLOWUP:/ }] },
            { $or: [{ status: "pending" }, { status: "processed" }, { status: "processing_followup" },
              { status: "waiting_follow" }, { status: "waiting_automation" }] }
          ],
          "event.entryId": item.accountId, "event.senderId": item.recipientId,
          receivedAt: { $gt: interactionRow?.receivedAt || item.createdAt }
        }, { projection: { _id: 1 } });
      if (newerInteraction) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "cancelled", cancelReason: "NEWER_INTERACTION", updatedAt: now } });
        summary.blocked++; continue;
      }
      if (!(item.windowExpiresAt instanceof Date) || now >= item.windowExpiresAt) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "expired", outcome: "MESSAGING_WINDOW_EXPIRED", updatedAt: now } });
        summary.expired++; continue;
      }
      const campaign = await db.collection("campaigns").findOne({ _id: item.campaignId, userId: item.userId, status: "active" });
      const account = await db.collection("instagramaccounts").findOne({ instagramBusinessId: item.accountId,
        userId: item.userId, status: "active" });
      const user = await db.collection("users").findOne({ _id: item.userId });
      // Older and native campaigns may not carry automationId. The active
      // campaign, owner, Instagram account and subscription checks below are
      // the authoritative send guards; only validate the linked automation
      // when the campaign actually references one.
      const automation = campaign?.automationId
        ? await db.collection("automations").findOne({ _id: campaign.automationId, user: item.userId, status: "active" })
        : undefined;
      const isWelcomeCta = item.kind === "welcome_cta";
      const configuredFollowup = isWelcomeCta ? null : campaign?.settings?.followUpMessages?.[item.sequence];
      const configuredMessage = isWelcomeCta ? campaign?.settings?.dmMessage : configuredFollowup?.message;
      const configuredButtons = isWelcomeCta
        ? (campaign?.settings?.dmButtons || []) : (configuredFollowup?.buttons || []);
      if (!campaign || (isWelcomeCta
            ? campaign.settings?.welcomeMessageEnabled !== true
            : campaign.settings?.followUpEnabled !== true || !configuredFollowup) ||
          configuredMessage !== item.message ||
          JSON.stringify(configuredButtons) !== JSON.stringify(item.buttons || []) ||
          !account || !user ||
          (campaign.automationId && !automation) || !digits(item.recipientId) || (production
            ? !account.pageAccessToken && !account.accessToken
            : String(account.instagramBusinessId) !== String(env.STAGING_SEND_INSTAGRAM_BUSINESS_ID))) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "blocked", outcome: "CURRENT_AUTOMATION_CONTEXT_UNAVAILABLE", updatedAt: now } });
        summary.blocked++; continue;
      }
      if (campaign.gate?.gateType === "FOLLOW" && campaign.gate?.status === "enabled") {
        const gate = await db.collection(prefix + "_follow_gate_sessions").findOne({
          _id: "follow:" + item.sourceInboxId, status: "VERIFIED", recipientId: item.recipientId
        });
        if (!gate) {
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "blocked", outcome: "FOLLOW_GATE_NOT_VERIFIED", updatedAt: now } });
          summary.blocked++; continue;
        }
      }
      const period = usagePeriod(user, now);
      if (!period) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "blocked", outcome: "SUBSCRIPTION_UNAVAILABLE", updatedAt: now } });
        summary.blocked++; continue;
      }
      const sendId = String(item._id), sends = db.collection(prefix + "_action_sends");
      const existingSend = await sends.findOne({ _id: sendId });
      if (existingSend?.status === "sent" && existingSend.providerId) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "sent", providerId: existingSend.providerId,
            sentAt: existingSend.completedAt || now }, $unset: { sendingStartedAt: "" } });
        summary.sent++; continue;
      }
      if (existingSend && existingSend.status !== "retryable") {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "needs_review", outcome: "EXISTING_SEND_CLAIM_UNRESOLVED", updatedAt: now } });
        summary.uncertain++; continue;
      }
      const reusingReservation = existingSend?.status === "retryable" && Boolean(existingSend.quotaId);
      const quotaId = String(user._id) + ":" + period.key, quotas = db.collection(prefix + "_dm_quotas");
      if (!production) await quotas.updateOne({ _id: quotaId }, { $setOnInsert: {
        userId: user._id, period: period.period, limit: period.limit, baselineSent: 0,
        reserved: 0, baselineVerified: true, baselineSource: "fresh-start-owner-approved", createdAt: now
      } }, { upsert: true });
      const counter = await quotas.findOne({ _id: quotaId });
      if (!counter || counter.baselineVerified !== true || counter.period !== period.period ||
          counter.limit !== period.limit || !Number.isSafeInteger(counter.baselineSent) ||
          !Number.isSafeInteger(counter.reserved) ||
          (!reusingReservation && counter.baselineSent + counter.reserved >= period.limit) ||
          (production && !["fresh-start-owner-approved", "render-reconciliation", "period-started-after-cutover"].includes(counter.baselineSource))) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "blocked", outcome: "QUOTA_COUNTER_UNVERIFIED", updatedAt: now } });
        summary.blocked++; continue;
      }
      if (reusingReservation && String(existingSend.quotaId) !== quotaId) {
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "blocked", outcome: "RETRY_QUOTA_PERIOD_CHANGED", updatedAt: now } });
        summary.blocked++; continue;
      }
      if (reusingReservation) {
        const resumed = await sends.updateOne({ _id: sendId, status: "retryable" },
          { $set: { status: "sending", startedAt: now }, $inc: { attemptCount: 1 } });
        if (resumed.modifiedCount !== 1) {
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "needs_review", outcome: "RETRY_CLAIM_CONFLICT", updatedAt: now } });
          summary.uncertain++; continue;
        }
      } else {
        if (counter.baselineSent + counter.reserved >= period.limit) {
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "blocked", outcome: "QUOTA_EXHAUSTED", updatedAt: now } });
          summary.blocked++; continue;
        }
        const reservation = await quotas.updateOne({ _id: quotaId, baselineVerified: true,
          baselineSent: counter.baselineSent, reserved: counter.reserved,
          $expr: { $lt: [{ $add: ["$baselineSent", "$reserved"] }, "$limit"] } },
          { $inc: { reserved: 1 } });
        if (reservation.modifiedCount !== 1) {
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "blocked", outcome: "QUOTA_EXHAUSTED", updatedAt: now } });
          summary.blocked++; continue;
        }
        try {
          await sends.insertOne({ _id: sendId, outboxId: item.sourceInboxId, kind: "followup",
            status: "sending", quotaId, attemptCount: 1, startedAt: now });
        } catch (error) {
          await quotas.updateOne({ _id: quotaId }, { $inc: { reserved: -1 } });
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: error?.code === 11000 ? "needs_review" : "blocked",
              outcome: "SEND_CLAIM_CONFLICT", updatedAt: now } });
          summary.uncertain++; continue;
        }
      }
      try {
        const result = await sendInstagramDM({
          accessToken: account.pageAccessToken || account.accessToken,
          instagramBusinessId: account.instagramBusinessId, recipientId: item.recipientId,
          message: item.message, buttons: item.buttons || [], fetchImpl
        });
        const completedAt = new Date();
        await db.collection(prefix + "_action_sends").updateOne({ _id: sendId, status: "sending" },
          { $set: { status: "sent", providerId: result.messageId, completedAt } });
        await followups.updateOne({ _id: item._id, status: "sending" },
          { $set: { status: "sent", providerId: result.messageId, sentAt: completedAt } });
        await db.collection("campaigns").updateOne({ _id: campaign._id, userId: user._id },
          { $inc: { "metrics.dmsSent": 1 } });
        summary.sent++;
      } catch (error) {
        const send = await sends.findOne({ _id: sendId });
        const attempts = Number(send?.attemptCount) || 1;
        // Retry only an explicit HTTP 429 rejection. Network errors, timeouts,
        // 5xx and malformed responses have ambiguous outcomes and are not resent.
        const retryDelay = followupRetryDelay(error?.status, attempts);
        if (retryDelay !== null) {
          const nextAttemptAt = new Date(now.getTime() + retryDelay);
          await sends.updateOne({ _id: sendId, status: "sending" },
            { $set: { status: "retryable", nextAttemptAt, errorCode: "HTTP_429", updatedAt: now } });
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "pending", dueAt: nextAttemptAt, attemptCount: attempts,
              outcome: "RATE_LIMIT_RETRY_SCHEDULED", updatedAt: now },
              $unset: { sendingStartedAt: "" } });
        } else {
          await sends.updateOne({ _id: sendId, status: "sending" },
            { $set: { status: "needs_review", errorCode: error?.status === 429 ?
              "HTTP_429_RETRY_EXHAUSTED" : String(error?.message || "UNKNOWN").slice(0, 80) } });
          await followups.updateOne({ _id: item._id, status: "sending" },
            { $set: { status: "needs_review", outcome: error?.status === 429 ?
              "RATE_LIMIT_RETRY_EXHAUSTED" : "PROVIDER_RESULT_UNCERTAIN" } });
          summary.uncertain++;
        }
      }
    }
    return summary;
  } finally { await client.close(); }
}
