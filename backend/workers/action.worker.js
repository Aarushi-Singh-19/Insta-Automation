const path = require("path");

require("dotenv").config({
  path: path.join(__dirname, "../.env"),
});

const connection = require("../config/redis");
const connectDB = require("../config/db");


const { Worker } = require("bullmq");
const actionQueue = require("../queues/action.queue");

const {
  getUserSubscriptionAccess,
} = require("../services/subscriptionAccess.service");

const MetricsService = require("../services/metrics.service");
const ActionService = require("../services/action.service");

const FailedJob = require("../models/failedJob.model");
const ActionLog = require("../models/EventLog");
const InstagramAccount = require("../models/InstagramAccount.js");
const FollowUpDelivery = require("../models/FollowUpDelivery");
const Automation = require("../models/Automation");
const Campaign = require("../models/campaign.model");

const { classifyError } = require("../utils/errorClassifier");

console.log("🚀 Worker starting...");

console.log(
  "Redis URL loaded:",
  process.env.REDIS_URL ? "YES" : "NO"
);

// Metric mapping
const metricMap = {
  reply: "repliesSent",
  send_dm: "dmsSent",
};

const startWorker = async () => {
  await connectDB();

  console.log("✅ MongoDB connected for Worker");

  console.log("WORKER LISTENING ON:", "action-queue");

  const worker = new Worker(
    "action-queue",
    async (job) => {
      console.log("🔥 JOB PICKED:", job.id);

      console.log("JOB DATA RECEIVED:");
      console.log(job.data);

      const {
        action,
        actions,
        campaignId,
        commentId,
        ruleId,
        userId,
        isGateResume,
      } = job.data;

      let followUpDelivery = null;
      if (job.name === "process-follow-up-dm") {
        followUpDelivery = await FollowUpDelivery.findOne({ _id: job.data.followUpDeliveryId, status: "scheduled" });
        if (!followUpDelivery || String(followUpDelivery.recipientId) !== String(job.data.recipientId) ||
            String(followUpDelivery.instagramBusinessId) !== String(job.data.instagramBusinessId)) {
          return { success: false, skipped: true, reason: "FOLLOW_UP_NOT_ELIGIBLE" };
        }
        const [automation, campaign] = await Promise.all([
          Automation.findOne({ _id: followUpDelivery.automationId, user: userId, status: "active", followUpEnabled: true }),
          Campaign.findOne({ _id: followUpDelivery.campaignId, userId, status: "active" }),
        ]);
        const initialDmAgeMs = Date.now() - new Date(followUpDelivery.initialDmSentAt).getTime();
        if (!automation || !campaign || initialDmAgeMs < 0 || initialDmAgeMs >= 24 * 60 * 60 * 1000 ||
            !automation.followUpMessage?.trim() || automation.followUpMessage.trim() !== followUpDelivery.message) {
          await FollowUpDelivery.updateOne({ _id: followUpDelivery._id, status: "scheduled" }, { $set: { status: "cancelled" } });
          return { success: false, skipped: true, reason: "FOLLOW_UP_WINDOW_OR_AUTOMATION_INVALID" };
        }
      }

      console.log("WORKER USER ID:", userId);
      console.log("WORKER USER ID TYPE:", typeof userId);

      // =========================
// SUBSCRIPTION ACCESS CHECK
// =========================
const { user, hasAccess } =
  await getUserSubscriptionAccess(userId);

if (!user || !hasAccess) {
  console.log(
    "⛔ JOB BLOCKED — SUBSCRIPTION ACCESS DENIED:",
    {
      jobId: job.id,
      userId,
      commentId,
    }
  );

  return {
    success: false,
    blocked: true,
    reason: "SUBSCRIPTION_REQUIRED",
  };
}

      /*
       * ==========================================================
       * NORMAL JOB
       * ==========================================================
       *
       * Existing jobs contain:
       *
       * action: { type: "reply" | "send_dm", ... }
       *
       * We leave this behavior unchanged.
       *
       * ==========================================================
       *
       * FOLLOW GATE RESUME JOB
       * ==========================================================
       *
       * Resume jobs contain:
       *
       * actions: [
       *   reply,
       *   send_dm
       * ]
       *
       * These actions are executed sequentially inside ONE
       * BullMQ job.
       */

      const actionsToProcess =
        job.name === "process-gate-resume"
          ? Array.isArray(actions)
            ? actions
            : []
          : action
          ? [action]
          : [];

      if (actionsToProcess.length === 0) {
        throw new Error("NO_ACTIONS_TO_PROCESS");
      }

      console.log(
        "📦 ACTIONS TO PROCESS:",
        actionsToProcess.length
      );

      /*
       * Process each action sequentially.
       *
       * This preserves the order created by ActionBuilder:
       *
       * 1. reply
       * 2. send_dm
       */
      for (const currentAction of actionsToProcess) {
        const currentLogQuery = {
          eventId: commentId,
          actionType: currentAction.type,
        };

        try {
          // BullMQ retries a failed follow-up with the same deterministic event ID.
          // Re-queue its failed action log so the retry can claim it again.
          if (job.name === "process-follow-up-dm") {
            await ActionLog.updateOne(
              { ...currentLogQuery, status: "failed" },
              { $set: { status: "queued", updatedAt: new Date() } }
            );
          }
          console.log(
            "⚡ Executing action:",
            currentAction
          );

          // =========================
          // 1. ATOMIC IDEMPOTENCY CLAIM
          // =========================

          let claimedLog;

          try {
            claimedLog = await ActionLog.findOneAndUpdate(
              {
                ...currentLogQuery,
                status: "queued",
              },
              {
                $set: {
                  status: "processing",
                  updatedAt: new Date(),
                },

                $setOnInsert: {
                  eventId: commentId,
                  campaignId,
                  ruleId,
                  userId,
                  actionType: currentAction.type,
                  recipientId: job.data.recipientId || currentAction.recipientId || undefined,
                  instagramBusinessId: job.data.instagramBusinessId || undefined,
                  automationId: job.data.automationId || undefined,
                  metricsUpdated: false,
                  createdAt: new Date(),
                },
              },
              {
                upsert: true,
                new: true,
              }
            );
          } catch (err) {
            if (err.code === 11000) {
              console.log(
                `🔁 Duplicate action prevented: ${commentId} / ${currentAction.type}`
              );

              continue;
            }

            throw err;
          }

          if (claimedLog.status !== "processing") {
            console.log(
              `🔁 Action already handled: ${commentId} / ${currentAction.type}`
            );

            continue;
          }

          console.log(
            `🔒 Action claimed: ${commentId} / ${currentAction.type}`
          );

          // =========================
          // 2. GET INSTAGRAM ACCOUNT
          // =========================

          let igAccount;

          try {
            console.log(
              "LOOKING UP INSTAGRAM ACCOUNT",
              {
                userId,
                status: "active",
              }
            );

            igAccount = await InstagramAccount.findOne({
              userId,
              status: "active",
            });

            console.log(
              "LOOKUP RESULT:",
              igAccount
                ? {
                    id: igAccount._id,
                    instagramBusinessId:
                      igAccount.instagramBusinessId,
                    username: igAccount.username,
                    status: igAccount.status,
                  }
                : null
            );
          } catch (err) {
            console.error(
              "IG lookup failed:",
              err.message
            );

            throw new Error("IG_DB_ERROR");
          }

          if (!igAccount) {
            throw new Error(
              "NO_INSTAGRAM_ACCOUNT_CONNECTED"
            );
          }

          console.log(
            "📸 IG ACCOUNT FOUND:",
            {
              igId: igAccount.instagramBusinessId,
              username: igAccount.username,
            }
          );

          // FINAL LOOP SAFETY GUARD: discard already-queued actions triggered
          // by comments authored by the connected business account itself.
          const normalizeInstagramUsername = (value) =>
            String(value || "").replace(/^@/, "").trim().toLowerCase();
          const jobCommentUsername = normalizeInstagramUsername(job.data.username);
          const connectedUsername = normalizeInstagramUsername(igAccount.username);
          const jobCommentAuthorId = String(job.data.recipientId || "");
          const connectedBusinessId = String(igAccount.instagramBusinessId || "");

          if (
            (jobCommentUsername && connectedUsername &&
              jobCommentUsername === connectedUsername) ||
            (jobCommentAuthorId && connectedBusinessId &&
              jobCommentAuthorId === connectedBusinessId)
          ) {
            console.warn("🛑 SELF-TRIGGER LOOP GUARD: skipping queued action", {
              jobId: job.id,
              commentId,
              matchedBy: jobCommentAuthorId === connectedBusinessId &&
                jobCommentAuthorId ? "instagram-id" : "username",
            });

            await ActionLog.updateOne(
              { ...currentLogQuery, status: "processing" },
              {
                $set: {
                  status: "success",
                  error: "Skipped self-authored comment to prevent reply loop",
                  updatedAt: new Date(),
                },
              }
            );
            continue;
          }

          // =========================
          // 3. EXECUTE ACTION
          // =========================

          const result =
            await ActionService.execute(
              currentAction,
              {
                campaignId,
                commentId,
                ruleId,
                userId,
                instagramAccount: igAccount,
                isSimulation:
                  job.data.isSimulation,
                isGateResume,
              }
            );

          console.log(
            `✅ Action executed for event ${commentId}: ${currentAction.type}`
          );

          // =========================
          // 4. MARK ACTION SUCCESS
          // =========================

          await ActionLog.updateOne(
            {
              ...currentLogQuery,
              status: "processing",
            },
            {
              $set: {
                status: "success",
                updatedAt: new Date(),
              },
            }
          );
          if (job.name === "process-follow-up-dm" && followUpDelivery) {
            await FollowUpDelivery.updateOne({ _id: followUpDelivery._id, status: "scheduled" }, { $set: { status: "sent" } });
          }

          try {
            // Schedule the optional follow-up immediately after the initial
            // comment-triggered DM succeeds. A recipient reply is NOT required.
            if (
              currentAction.type === "send_dm" &&
              job.name !== "process-follow-up-dm" &&
              !job.data.isSimulation &&
              job.data.automationId &&
              job.data.recipientId &&
              igAccount?.instagramBusinessId
            ) {
              const [automation, activeCampaign] = await Promise.all([
                Automation.findOne({
                  _id: job.data.automationId,
                  user: userId,
                  status: "active",
                  followUpEnabled: true,
                }),
                Campaign.findOne({ _id: campaignId, userId, status: "active" }),
              ]);
              if (automation?.followUpMessage?.trim() && activeCampaign) {
                const initialDmSentAt = new Date();
                const delayMinutes = [1, 15, 30].includes(Number(automation.followUpDelayMinutes))
                  ? Number(automation.followUpDelayMinutes)
                  : 15;
                const dueAt = new Date(initialDmSentAt.getTime() + delayMinutes * 60 * 1000);
                const delivery = await FollowUpDelivery.findOneAndUpdate(
                  { automationId: automation._id, recipientId: String(job.data.recipientId) },
                  {
                    $setOnInsert: {
                      automationId: automation._id,
                      campaignId: activeCampaign._id,
                      userId: String(userId),
                      recipientId: String(job.data.recipientId),
                      instagramBusinessId: String(igAccount.instagramBusinessId),
                      sourceDmEventId: String(commentId),
                      initialDmSentAt,
                      dueAt,
                      message: automation.followUpMessage.trim(),
                      status: "scheduled",
                    },
                  },
                  { upsert: true, new: true, setDefaultsOnInsert: true }
                );
                if (delivery.status === "scheduled" && !delivery.jobId) {
                  const followUpJob = await actionQueue.add(
                    "process-follow-up-dm",
                    {
                      followUpDeliveryId: String(delivery._id),
                      userId: String(userId),
                      campaignId: String(activeCampaign._id),
                      automationId: String(automation._id),
                      recipientId: String(job.data.recipientId),
                      instagramBusinessId: String(igAccount.instagramBusinessId),
                      action: {
                        type: "send_dm",
                        recipientId: String(job.data.recipientId),
                        message: delivery.message,
                        username: job.data.username || "there",
                      },
                      commentId: `followup:${delivery._id}`,
                      isGateResume: true,
                    },
                    {
                      jobId: `followup-${delivery._id}`,
                      delay: Math.max(0, dueAt.getTime() - Date.now()),
                      attempts: 3,
                      backoff: { type: "exponential", delay: 5000 },
                      removeOnComplete: 1000,
                      removeOnFail: 5000,
                    }
                  );
                  await FollowUpDelivery.updateOne(
                    { _id: delivery._id, jobId: { $exists: false } },
                    { $set: { jobId: String(followUpJob.id) } }
                  );
                  console.log("FOLLOW-UP DM SCHEDULED AFTER INITIAL DM", {
                    deliveryId: String(delivery._id),
                    dueAt: dueAt.toISOString(),
                    delayMinutes,
                  });
                }
              }
            }
          } catch (followUpScheduleError) {
            // The initial DM has already succeeded. Never retry it because an optional
            // follow-up could not be queued; keep the failure visible in worker logs.
            console.error("FOLLOW-UP DM SCHEDULING FAILED:", followUpScheduleError.message);
          }

          console.log(
            `✅ Action permanently marked SUCCESS: ${commentId} / ${currentAction.type}`
          );

          // =========================
          // 5. UPDATE METRICS
          // =========================

          try {
            const log =
              await ActionLog.findOne({
                ...currentLogQuery,
                status: "success",
                metricsUpdated: {
                  $ne: true,
                },
              });

            if (log) {
              const metricField =
                metricMap[currentAction.type];

              if (metricField) {
                await MetricsService.increment(
                  campaignId,
                  metricField
                );
              }

              await MetricsService.increment(
                campaignId,
                "commentsProcessed"
              );

              await ActionLog.updateOne(
                {
                  ...currentLogQuery,
                  status: "success",
                },
                {
                  $set: {
                    metricsUpdated: true,
                  },
                }
              );
            }
          } catch (metricError) {
            console.error(
              "⚠️ Metrics update failed after successful action:",
              metricError.message
            );
          }

        } catch (error) {
          console.log(
            "❌ Action failed:",
            error.message
          );

          const errorType =
            classifyError(error);

          const isRetryable =
            errorType !== "DUPLICATE_ACTION" &&
            errorType !== "AUTH_ERROR";

          // =========================
          // 6. MARK FAILED
          // =========================

          await ActionLog.updateOne(
            {
              ...currentLogQuery,
              status: "processing",
            },
            {
              $set: {
                status: "failed",
                error: error.message,
                errorType,
                updatedAt: new Date(),
              },
            }
          );

          // =========================
          // 7. STORE FAILED JOB
          // =========================

          await FailedJob.create({
            jobId: job.id,
            campaignId,
            ruleId,
            userId,
            actionType:
              currentAction.type,
            payload: job.data,
            errorMessage:
              error.message,
            errorType,
            isRetryable,
            stack: error.stack,
            attemptsMade:
              job.attemptsMade,
          });

          // =========================
          // 8. ERROR METRIC
          // =========================

          await MetricsService.increment(
            campaignId,
            "errors"
          );

          if (!isRetryable) {
            console.log(
              "⛔ Non-retryable error"
            );

            return {
              failed: true,
              errorType,
            };
          }

          /*
           * Throwing here causes BullMQ to retry
           * the entire job.
           *
           * On retry, already-successful actions
           * are protected by ActionLog idempotency,
           * while the failed action can continue.
           */
          throw error;
        }
      }

      console.log(
        `🎯 All actions completed for job ${job.id}`
      );

      return {
        success: true,
        actionsProcessed:
          actionsToProcess.length,
      };
    },
    {
      connection,
    }
  );

  worker.on("completed", (job) => {
    console.log(
      "🎯 Completed:",
      job.id,
      job.name
    );
  });

  worker.on("failed", (job, err) => {
    console.log(
      "💥 Failed:",
      job?.id,
      job?.name,
      err.message
    );
  });

  console.log(
    "✅ Worker ready and waiting for jobs..."
  );
};

startWorker().catch((err) => {
  console.error(
    "❌ Worker startup failed"
  );

  console.error(err);

  process.exit(1);
});

module.exports = {};