import { automationRuntime } from "./automation-runtime.js";
import { planProductionInbox } from "./production-inbox-planner.js";
import { prepareStagingActionOutbox } from "./staging-action-outbox.js";
import { processStagingFollowPostbacks } from "./staging-follow-postback-processor.js";
import { executeStagingActions } from "./staging-action-executor.js";
import { reconcileStagingStates } from "./staging-reconciliation.js";
import { scheduleQualifyingFollowups, deliverDueFollowups } from "./followup-engine.js";

async function measureStage(stage, run) {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    console.info("Production Instagram runner stage timing", {
      stage, elapsedMs: Date.now() - startedAt
    });
  }
}

export async function runTargetedPostbackFollowupDrain({
  env, MongoClient, fetchImpl = fetch,
  schedule = scheduleQualifyingFollowups, deliver = deliverDueFollowups
}) {
  const followupScheduling = await measureStage("followup_scheduling", () =>
    schedule({ env, MongoClient, limit: 20 }));
  const followupDelivery = env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true"
    ? await measureStage("followup_delivery", () =>
      deliver({ env, MongoClient, fetchImpl, limit: 5 }))
    : { skipped: "disabled" };
  return { followupScheduling, followupDelivery };
}

export async function drainProductionAutomation({ env, MongoClient, fetchImpl = fetch, runReconciliation = true, postbackIds = [] }) {
  if (env?.TRIGGERDM_RUNTIME !== "production" || env.ENABLE_PRODUCTION_AUTOMATION !== "true")
    return { skipped: "disabled" };
  automationRuntime(env);
  const cutoff = env.PRODUCTION_AUTOMATIC_SEND_NOT_BEFORE;
  if (typeof cutoff !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(cutoff) || !Number.isFinite(Date.parse(cutoff)))
    throw new Error("INVALID_PRODUCTION_AUTOMATION_CUTOFF");
  if (!runReconciliation && postbackIds.length) {
    for (const postbackId of postbackIds.slice(0, 5)) {
      let followInboxId;
      await measureStage("targeted_follow_verification", () => processStagingFollowPostbacks({
        env, MongoClient, fetchImpl, limit: 1, postbackId,
        onUnlock: inboxId => { followInboxId = inboxId; }
      }));
      if (followInboxId && env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true") {
        await measureStage("targeted_follow_execution", () => executeStagingActions({
          env, MongoClient, fetchImpl, receivedNotBefore: new Date(cutoff), limit: 1, followInboxId
        }));
      }
    }
    // Webhook-triggered postbacks take this fast path. A welcome CTA is also a
    // postback, so without this drain it would wait for the next cron tick (or
    // longer when the scheduled MongoDB drain is unavailable). Run durable
    // follow-up scheduling only after Follow Gate postbacks have been handled,
    // so a verified recipient can be released in this same invocation.
    const followups = await runTargetedPostbackFollowupDrain({ env, MongoClient, fetchImpl });
    return { targetedPostbacks: postbackIds.length, ...followups };
  }
  const reconciliation = runReconciliation
    ? await measureStage("reconciliation", () => reconcileStagingStates({ env, MongoClient }))
    : { skipped: "scheduled_only" };
  const followupScheduling = await measureStage("followup_scheduling", () =>
    scheduleQualifyingFollowups({ env, MongoClient, limit: 20 }));
  const followupDelivery = env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true"
    ? await measureStage("followup_delivery", () => deliverDueFollowups({ env, MongoClient, fetchImpl, limit: 5 }))
    : { skipped: "disabled" };
  const planned = await measureStage("comment_planning", () => planProductionInbox({ env, MongoClient, claimNextPost: true }));
  const prepared = await measureStage("outbox_preparation", () => prepareStagingActionOutbox({ env, MongoClient }));
  const postbacks = await measureStage("follow_verification", () => processStagingFollowPostbacks({ env, MongoClient, fetchImpl }));
  const execution = env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true"
    ? await measureStage("action_execution", () =>
      executeStagingActions({ env, MongoClient, fetchImpl, receivedNotBefore: new Date(cutoff) }))
    : { skipped: "disabled" };
  return { reconciliation, planned, prepared, postbacks, followupScheduling, followupDelivery, execution };
}
