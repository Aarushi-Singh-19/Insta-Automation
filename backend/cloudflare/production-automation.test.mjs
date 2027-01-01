import test from "node:test";
import assert from "node:assert/strict";
import { shouldUseTargetedFollowPostbackDrain, runFollowupStages } from "./production-automation.js";

test("welcome CTA postbacks use the full follow-up drain", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [],
    postbacks: [{ postback: { payload: "TRIGGERDM:FOLLOWUP:123:456" } }]
  }), false);
});

test("Follow Gate postbacks retain the targeted verification path", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [],
    postbacks: [{ postback: { payload: "VERIFY:follow:comment:123:456" } }]
  }), true);
});

test("comment webhooks use the normal automation drain", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [{ eventId: "456" }],
    postbacks: [{ postback: { payload: "VERIFY:follow:comment:123:456" } }]
  }), false);
});

test("due follow-up delivery still runs when new-interaction scheduling fails", async () => {
  let delivered = false;
  const errors = [];
  const result = await runFollowupStages({
    schedule: async () => { throw Object.assign(new Error("Atlas temporarily unavailable"), { code: "ETIMEDOUT" }); },
    deliver: async () => { delivered = true; return { sent: 1 }; },
    logger: { error: (...args) => errors.push(args) }
  });
  assert.equal(delivered, true);
  assert.deepEqual(result.scheduling, { failed: true, stage: "followup_scheduling" });
  assert.deepEqual(result.delivery, { sent: 1 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1].errorCode, "ETIMEDOUT");
});

test("follow-up delivery remains disabled when production Instagram sending is disabled", async () => {
  let delivered = false;
  const result = await runFollowupStages({
    schedule: async () => ({ scheduled: 0 }),
    deliver: async () => { delivered = true; },
    sendEnabled: false,
    logger: { error() {} }
  });
  assert.equal(delivered, false);
  assert.deepEqual(result.delivery, { skipped: "disabled" });
});
