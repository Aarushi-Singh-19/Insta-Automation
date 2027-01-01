import test from "node:test";
import assert from "node:assert/strict";
import { runTargetedPostbackFollowupDrain } from "./production-automation.js";

test("targeted webhook postbacks run follow-up scheduling and due delivery", async () => {
  const calls = [];
  const env = { ENABLE_PRODUCTION_INSTAGRAM_SEND: "true" };
  const MongoClient = class {};
  const fetchImpl = async () => {};
  const result = await runTargetedPostbackFollowupDrain({
    env, MongoClient, fetchImpl,
    schedule: async args => { calls.push(["schedule", args.limit]); return { scheduled: 1 }; },
    deliver: async args => { calls.push(["deliver", args.limit]); return { sent: 1 }; }
  });
  assert.deepEqual(calls, [["schedule", 20], ["deliver", 5]]);
  assert.deepEqual(result, {
    followupScheduling: { scheduled: 1 },
    followupDelivery: { sent: 1 }
  });
});

test("targeted webhook postbacks schedule follow-ups but do not deliver when production sending is disabled", async () => {
  const calls = [];
  const result = await runTargetedPostbackFollowupDrain({
    env: { ENABLE_PRODUCTION_INSTAGRAM_SEND: "false" },
    MongoClient: class {},
    schedule: async () => { calls.push("schedule"); return { scheduled: 0 }; },
    deliver: async () => { calls.push("deliver"); return { sent: 0 }; }
  });
  assert.deepEqual(calls, ["schedule"]);
  assert.deepEqual(result, {
    followupScheduling: { scheduled: 0 },
    followupDelivery: { skipped: "disabled" }
  });
});
