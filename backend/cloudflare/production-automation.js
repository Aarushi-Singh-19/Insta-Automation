import { automationRuntime } from "./automation-runtime.js";
import { planProductionInbox } from "./production-inbox-planner.js";
import { prepareStagingActionOutbox } from "./staging-action-outbox.js";
import { processStagingFollowPostbacks } from "./staging-follow-postback-processor.js";
import { executeStagingActions } from "./staging-action-executor.js";
import { reconcileStagingStates } from "./staging-reconciliation.js";
import { scheduleQualifyingFollowups, deliverDueFollowups, isQualifyingFollowupPostback } from "./followup-engine.js";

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

export function shouldUseTargetedFollowPostbackDrain({ comments = [], postbacks = [] } = {}) {
  return comments.length === 0 && postbacks.length > 0 &&
    !postbacks.some(isQualifyingFollowupPostback);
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
    return { targetedPostbacks: postbackIds.length };
  }
  // Follow-up work is deliberately isolated from the rest of the automation
  // drain. A transient MongoDB failure while scanning new interactions must
  // never prevent delivery of follow-ups that were already durably scheduled.
  // Likewise, a follow-up failure must not abort comment planning or the
  // existing welcome/Follow Gate executor.
  const runFollowupStage = async (stage, run) => {
    try {
      return await measureStage(stage, run);
    } catch (error) {
      console.error("Production follow-up stage failed", {
        stage,
        errorName: error?.name || "Error",
        errorCode: error?.code ?? null,
        errorMessage: String(error?.message || "UNKNOWN").slice(0, 120)
      });
      return { failed: true, stage };
    }
  };
  const followupScheduling = await runFollowupStage("followup_scheduling", () =>
    scheduleQualifyingFollowups({ env, MongoClient, limit: 20 }));
  const followupDelivery = env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true"
    ? await runFollowupStage("followup_delivery", () =>
      deliverDueFollowups({ env, MongoClient, fetchImpl, limit: 5 }))
    : { skipped: "disabled" };
  const reconciliation = runReconciliation
    ? await measureStage("reconciliation", () => reconcileStagingStates({ env, MongoClient }))
    : { skipped: "scheduled_only" };
  const planned = await measureStage("comment_planning", () => planProductionInbox({ env, MongoClient, claimNextPost: true }));
  const prepared = await measureStage("outbox_preparation", () => prepareStagingActionOutbox({ env, MongoClient }));
  const postbacks = await measureStage("follow_verification", () => processStagingFollowPostbacks({ env, MongoClient, fetchImpl }));
  const execution = env.ENABLE_PRODUCTION_INSTAGRAM_SEND === "true"
    ? await measureStage("action_execution", () =>
      executeStagingActions({ env, MongoClient, fetchImpl, receivedNotBefore: new Date(cutoff) }))
    : { skipped: "disabled" };
  return { reconciliation, planned, prepared, postbacks, followupScheduling, followupDelivery, execution };
}
