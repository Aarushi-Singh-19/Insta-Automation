import test from "node:test";
import assert from "node:assert/strict";
import { buildFollowupSchedule, isFollowupWindowOpen, isQualifyingFollowupPostback, isRetryableWelcomeCtaOutboxStatus, followGateAllowsFollowup, deliverDueFollowups } from "./followup-engine.js";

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
