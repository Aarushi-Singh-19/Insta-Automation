const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  automationId: { type: mongoose.Schema.Types.ObjectId, ref: "Automation", required: true },
  campaignId: { type: mongoose.Schema.Types.ObjectId, ref: "Campaign", required: true },
  userId: { type: String, required: true },
  recipientId: { type: String, required: true },
  instagramBusinessId: { type: String, required: true },
  sourceDmEventId: { type: String, required: true },
  initialDmSentAt: { type: Date, required: true },
  replyMessageId: { type: String, default: null },
  lastReplyAt: { type: Date, default: null },
  windowStartedAt: { type: Date, required: true },
  dueAt: { type: Date, required: true },
  message: { type: String, required: true, maxlength: 1000 },
  status: { type: String, enum: ["scheduled", "processing", "sent", "cancelled", "failed"], default: "scheduled" },
  jobId: String,
}, { timestamps: true });
schema.index({ automationId: 1, recipientId: 1 }, { unique: true });
module.exports = mongoose.models.FollowUpDelivery || mongoose.model("FollowUpDelivery", schema);
