const mongoose = require("mongoose");

const campaignSchema = new mongoose.Schema(
  {

    
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    name: {
      type: String,
      required: true,
      trim: true,
    },

    triggerType: {
  type: String,
  enum: ["any-post", "specific-post", "next-post"],
  default: "any-post",
},

    instagramMediaId: {
  type: String,
  default: "",
},

    instagramMediaUrl: {
      type: String,
      default: "",
      trim: true,
    },

    // Keeps the execution configuration associated with the automation that
    // created this campaign. Existing campaigns continue to work without it.
    automationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Automation",
      required: false,
    },

    instagramAccountId: {
      type: String,
      required: false,
    },

    // =========================
    // FIX: SUPPORT MULTIPLE POSTS
    // =========================
    postIds: [
      {
        type: String,
        required: true,
      },
    ],

    status: {
      type: String,
      enum: ["draft", "active", "paused", "completed"],
      default: "draft",
    },

    ruleIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Rule",
      },
    ],

    settings: {
      enableDM: { type: Boolean, default: true },
      enableReply: { type: Boolean, default: true },
      dmMessage: { type: String, default: "" },
      dmButtons: { type: [{ title: { type: String, trim: true, maxlength: 20 }, url: { type: String, trim: true } }], default: [] },
      followUpEnabled: { type: Boolean, default: false },
      followUpDelayMinutes: { type: Number, enum: [1, 15, 30], default: 15 },
      followUpMessage: { type: String, default: "", maxlength: 1000 },
      minDelaySeconds: { type: Number, default: 10 },
      maxDelaySeconds: { type: Number, default: 40 },
    },


    gate: {
  gateType: {
    type: String,
    enum: ["NONE", "FOLLOW"],
    default: "NONE",
  },

  status: {
    type: String,
    enum: ["enabled", "disabled"],
    default: "disabled",
  },

  openingMessage: {
    type: String,
    default: "",
  },

  buttonText: {
    type: String,
    default: "I'm Following",
  },
},

    metrics: {
      commentsProcessed: { type: Number, default: 0 },
      repliesSent: { type: Number, default: 0 },
      dmsSent: { type: Number, default: 0 },
      errors: { type: Number, default: 0 },
    },
  },
  { timestamps: true }
);



// =========================
// BACKWARD COMPATIBILITY
// =========================
campaignSchema.virtual("primaryPostId").get(function () {
  return this.postIds?.[0] || null;
});

module.exports = mongoose.model("Campaign", campaignSchema);
