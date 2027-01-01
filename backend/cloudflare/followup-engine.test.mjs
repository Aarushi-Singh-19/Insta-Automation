import test from "node:test";
import assert from "node:assert/strict";
import { buildFollowupSchedule, isFollowupWindowOpen, isQualifyingFollowupPostback, isRetryableWelcomeCtaOutboxStatus, followGateAllowsFollowup, followupRetryDelay, deliverDueFollowups, scheduleQualifyingFollowups, recoverStaleFollowupClaims } from "./followup-engine.js";

const start = new Date("2026-12-29T10:00:00.000Z");

test("schedules up to five increasing messages from the qualifying interaction", () => {
  const rows = buildFollowupSchedule({ interactionAt: start, messages: [
    { delayMinutes: 5, message: "First reminder" },
    { delayMinutes: 30, message: "Second reminder" },
    { delayMinutes: 90, message: "Third reminder" },
    { delayMinutes: 180, message: "Fourth reminder" },
    { delayMinutes: 600, message: "Fifth reminder" },
    { delayMinutes: 700, message: "Ignored sixth reminder" }
  ] });
  assert.equal(rows.length, 5);
  assert.equal(rows[0].dueAt.toISOString(), "2026-12-29T10:05:00.000Z");
  assert.equal(rows[4].dueAt.toISOString(), "2026-12-29T20:00:00.000Z");
  assert.equal(rows[0].windowExpiresAt.toISOString(), "2026-12-30T10:00:00.000Z");
});

test("rejects invalid delays and blank follow-up messages", () => {
  const rows = buildFollowupSchedule({ interactionAt: start, messages: [
    { delayMinutes: 0, message: "Too early" },
    { delayMinutes: 1440, message: "Outside window" },
    { delayMinutes: 10, message: " " },
    { delayMinutes: 15, message: "Valid" }
  ] });
  assert.deepEqual(rows, []);
});

test("enforces the 24-hour messaging window boundary", () => {
  assert.equal(isFollowupWindowOpen({ interactionAt: start, now: new Date("2026-12-29T23:59:59.999Z") }), true);
  assert.equal(isFollowupWindowOpen({ interactionAt: start, now: new Date("2026-12-30T10:00:00.000Z") }), false);
  assert.equal(isFollowupWindowOpen({ interactionAt: start, now: new Date("2026-12-29T09:59:59.999Z") }), false);
});

test("recognizes only the welcome follow-up CTA, never the Follow Gate postback", () => {
  assert.equal(isQualifyingFollowupPostback({ postback: { payload: "TRIGGERDM:FOLLOWUP:123:456" } }), true);
  assert.equal(isQualifyingFollowupPostback({ postback: { payload: "VERIFY:follow:comment:123:456" } }), false);
  assert.equal(isQualifyingFollowupPostback({ postback: { payload: "https://example.com" } }), false);
});

test("rejects non-increasing follow-up delays", () => {
  assert.deepEqual(buildFollowupSchedule({ interactionAt: start, messages: [
    { delayMinutes: 30, message: "First" },
    { delayMinutes: 15, message: "Second" }
  ] }), []);
});

test("does not connect to MongoDB or send when staging follow-up delivery is disabled", async () => {
  let connected = false;
  class MongoClient { async connect() { connected = true; } }
  const result = await deliverDueFollowups({
    env: { MONGODB_STAGING_DB: "triggerdm_staging",
      MONGODB_STAGING_URI: "mongodb://localhost:27017/triggerdm_staging" },
    MongoClient, fetchImpl: async () => { throw new Error("must not send"); }
  });
  assert.deepEqual(result, { skipped: "disabled" });
  assert.equal(connected, false);
});

test("Follow Gate permits follow-ups only after the original welcome DM is completed", () => {
  const gate = { gateType: "FOLLOW", status: "enabled" };
  assert.equal(followGateAllowsFollowup({ gate, outboxStatus: "awaiting_follow" }), false);
  assert.equal(followGateAllowsFollowup({ gate, outboxStatus: "executing" }), false);
  assert.equal(followGateAllowsFollowup({ gate, outboxStatus: "completed" }), true);
  assert.equal(followGateAllowsFollowup({ gate: { gateType: "NONE", status: "disabled" }, outboxStatus: "completed" }), true);
});

test("production welcome CTA delivery does not require the timed-followup feature flag", async () => {
  let dueFilter;
  class MongoClient {
    async connect() {}
    db(name) {
      assert.equal(name, "automationDB");
      return { collection(collectionName) {
        if (collectionName === "cloudflare_production_followups") return {
          find() { return { sort() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
          async findOneAndUpdate(filter) { dueFilter = filter; return null; }
        };
        if (collectionName === "cloudflare_production_action_sends") return {
          async findOne() { return null; }
        };
        throw new Error("unexpected collection: " + collectionName);
      } };
    }
    async close() {}
  }
  const result = await deliverDueFollowups({
    env: {
      TRIGGERDM_RUNTIME: "production",
      PRODUCTION_CUTOVER_APPROVED: "true",
      ENABLE_PRODUCTION_AUTOMATION: "true",
      ENABLE_PRODUCTION_EXCLUSIVE_SEND_OWNERSHIP: "true",
      ENABLE_PRODUCTION_INSTAGRAM_SEND: "true",
      ENABLE_PRODUCTION_FOLLOWUP_SEND: "false",
      MONGODB_PRODUCTION_DB: "automationDB",
      MONGODB_PRODUCTION_URI: "mongodb://user:password@localhost/automationDB"
    },
    MongoClient,
    fetchImpl: async () => { throw new Error("no due item should be sent"); }
  });
  assert.equal(result.inspected, 0);
  assert.deepEqual(dueFilter.kind, "welcome_cta");
  assert.equal(dueFilter.status, "pending");
});

// Regression: CTA clicks remain durable across the original outbox completion race.
test("does not discard a welcome CTA clicked while the original comment automation is finalizing", () => {
  assert.equal(isRetryableWelcomeCtaOutboxStatus("executing"), true);
  assert.equal(isRetryableWelcomeCtaOutboxStatus("awaiting_authorization"), true);
  assert.equal(isRetryableWelcomeCtaOutboxStatus("completed"), false);
  assert.equal(isRetryableWelcomeCtaOutboxStatus("needs_review"), false);
});


test("retries only explicit HTTP 429 responses with bounded backoff", () => {
  assert.equal(followupRetryDelay(429, 1), 60000);
  assert.equal(followupRetryDelay(429, 2), 300000);
  assert.equal(followupRetryDelay(429, 3), null);
  assert.equal(followupRetryDelay(500, 1), null);
  assert.equal(followupRetryDelay(undefined, 1), null);
});

test("stale follow-up claims recover safely without replaying uncertain provider sends", async () => {
  const now = new Date("2027-01-01T12:00:00.000Z");
  const stale = ["no-send", "uncertain", "confirmed"].map(_id => ({
    _id, status: "sending", sendingStartedAt: new Date(now.getTime() - 180000)
  }));
  const sendRows = new Map([
    ["uncertain", { _id: "uncertain", status: "sending" }],
    ["confirmed", { _id: "confirmed", status: "sent", providerId: "ig-message-1", completedAt: now }]
  ]);
  const followupUpdates = [];
  const sendUpdates = [];
  const db = { collection(name) {
    if (name === "cloudflare_staging_followups") return {
      find() { return { sort() { return this; }, limit() { return this; }, async toArray() { return stale; } }; },
      async updateOne(filter, update) { followupUpdates.push({ filter, update }); return { modifiedCount: 1 }; }
    };
    if (name === "cloudflare_staging_action_sends") return {
      async findOne({ _id }) { return sendRows.get(_id) || null; },
      async updateOne(filter, update) { sendUpdates.push({ filter, update }); return { modifiedCount: 1 }; }
    };
    throw new Error("unexpected collection " + name);
  } };
  const result = await recoverStaleFollowupClaims({ db, prefix: "cloudflare_staging", now });
  assert.deepEqual(result, { inspected: 3, released: 1, reconciled: 1, needsReview: 1 });
  const byId = Object.fromEntries(followupUpdates.map(row => [row.filter._id, row.update.$set.status]));
  assert.equal(byId["no-send"], "pending");
  assert.equal(byId.uncertain, "needs_review");
  assert.equal(byId.confirmed, "sent");
  assert.equal(sendUpdates.length, 1);
});

test("schedules recipient-scoped follow-ups and webhook replay does not cancel its own messages", async () => {
  const now = new Date("2027-01-01T12:00:00.000Z");
  const interactionAt = new Date(now.getTime() - 10000);
  const eventRow = {
    _id: "message:123:456", kind: "message", status: "pending",
    receivedAt: now,
    event: { entryId: "123", senderId: "456", recipientId: "123",
      messageId: "instagram-message-1", timestamp: interactionAt.getTime() }
  };
  const source = { _id: "comment:123:789", status: "planned",
    event: { entryId: "123", recipientId: "456" } };
  const campaign = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", userId: "bbbbbbbbbbbbbbbbbbbbbbbb",
    status: "active", settings: { followUpEnabled: true, followUpMessages: [
      { delayMinutes: 5, message: "First follow-up" },
      { delayMinutes: 15, message: "Second follow-up" }
    ] }, gate: { gateType: "NONE", status: "disabled" } };
  const conversation = { _id: "123:456", lastInteractionAt: interactionAt,
    lastInteractionInboxId: eventRow._id };
  const docs = new Map();
  const cancellationFilters = [];
  let claimAvailable = true;
  const collections = {
    cloudflare_staging_webhook_inbox: {
      async findOneAndUpdate(_filter, update) {
        if (!claimAvailable) return null;
        claimAvailable = false;
        Object.assign(eventRow, update.$set);
        return { value: { ...eventRow } };
      },
      async findOne(filter) {
        if (filter.kind === "comment") return source;
        return null;
      },
      async updateOne(_filter, update) { Object.assign(eventRow, update.$set); return { modifiedCount: 1 }; }
    },
    cloudflare_staging_action_outbox: { async findOne() {
      return { status: "completed", plan: { campaignId: campaign._id } };
    } },
    campaigns: { async findOne() { return campaign; } },
    cloudflare_staging_followup_conversations: {
      async findOneAndUpdate(_filter, update) {
        Object.assign(conversation, update.$set);
        return { value: { ...conversation } };
      },
      async findOne() { return { ...conversation }; }
    },
    cloudflare_staging_followups: {
      async updateMany(filter, update) {
        cancellationFilters.push(filter);
        let modifiedCount = 0;
        for (const doc of docs.values()) {
          const older = doc.interactionAt instanceof Date && doc.interactionAt < interactionAt;
          const legacyOlder = !doc.interactionAt && doc.interactionInboxId !== eventRow._id;
          if (doc.accountId === "123" && doc.recipientId === "456" &&
              doc.status === "pending" && doc.kind !== "welcome_cta" && (older || legacyOlder)) {
            Object.assign(doc, update.$set); modifiedCount++;
          }
        }
        return { modifiedCount };
      },
      async updateOne(filter, update) {
        if (docs.has(filter._id)) return { upsertedCount: 0 };
        docs.set(filter._id, { _id: filter._id, ...update.$setOnInsert });
        return { upsertedCount: 1 };
      },
      async findOne() { return null; }
    }
  };
  class MongoClient {
    async connect() {}
    db(name) {
      assert.equal(name, "triggerdm_staging");
      return { collection(collectionName) {
        assert.ok(collections[collectionName], "unexpected collection " + collectionName);
        return collections[collectionName];
      } };
    }
    async close() {}
  }
  const env = { MONGODB_STAGING_DB: "triggerdm_staging",
    MONGODB_STAGING_URI: "mongodb://localhost:27017/triggerdm_staging" };
  const first = await scheduleQualifyingFollowups({ env, MongoClient, now });
  assert.equal(first.scheduled, 2);
  assert.equal(docs.size, 2);
  assert.ok([...docs.values()].every(row => row.conversationId === "123:456"));
  assert.equal([...docs.values()][0].dueAt.getTime(), interactionAt.getTime() + 5 * 60000);
  assert.equal(cancellationFilters[0].accountId, "123");
  assert.equal(cancellationFilters[0].recipientId, "456");

  // Simulate Meta redelivering the same webhook after a partial worker failure.
  eventRow.status = "pending";
  claimAvailable = true;
  const replay = await scheduleQualifyingFollowups({ env, MongoClient, now });
  assert.equal(replay.scheduled, 0);
  assert.equal(docs.size, 2);
  assert.ok([...docs.values()].every(row => row.status === "pending"));
});
