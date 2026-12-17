const mongoose = require("mongoose");

// One curriculum topic inside a session's teaching plan.
const planTopicSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true },
    heading: { type: String, required: true, trim: true },
    // Curriculum Topic this plan entry maps to (null for synthetic entries).
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", default: null },
    stageId: { type: mongoose.Schema.Types.ObjectId, ref: "Stage", default: null },
    status: {
      type: String,
      enum: ["pending", "current", "completed"],
      default: "pending",
    },
  },
  { _id: false },
);

// A knowledge-check question the AI asked and is awaiting an answer to.
const pendingQuestionSchema = new mongoose.Schema(
  {
    id: { type: Number, default: 0 },
    type: {
      type: String,
      enum: ["prediction", "multiple_choice", "difference", "recall", "explain", "other"],
      default: "other",
    },
    prompt: { type: String, default: "" },
    options: { type: [String], default: null },
  },
  { _id: false },
);

const teachingSessionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    learningPath: { type: mongoose.Schema.Types.ObjectId, ref: "LearningPath", required: true, index: true },
    stage: { type: mongoose.Schema.Types.ObjectId, ref: "Stage" },
    topic: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", required: true, index: true },
    teachingState: {
      type: String,
      enum: [
        "teaching",
        "checking_understanding",
        "awaiting_answer",
        "reviewing",
        "ready_for_practice",
        "mini_quiz",
        "quiz_review",
        "completed",
        "paused",
      ],
      default: "teaching",
    },
    status: { type: String, enum: ["active", "paused", "completed"], default: "active", index: true },
    startedAt: { type: Date, default: Date.now },
    lastActivity: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    // lightweight stats for completion condition
    interactionCount: { type: Number, default: 0 },
    checksPassed: { type: Number, default: 0 },
    // Links this teaching session to its Conversation record for history resume
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    // Curriculum-driven teaching plan: the ordered topic list for this path
    // plus how far the student has progressed. Built once from the roadmap.
    plan: {
      topics: { type: [planTopicSchema], default: [] },
      currentTopicIndex: { type: Number, default: 0 },
    },
    // The knowledge-check questions currently awaiting a student answer.
    pendingQuestions: { type: [pendingQuestionSchema], default: [] },
  },
  { timestamps: true, versionKey: false }
);

teachingSessionSchema.index({ user: 1, learningPath: 1, topic: 1, status: 1 });
teachingSessionSchema.statics.findActive = function (userId, pathId, topicId) {
  const q = { user: userId, status: "active" };
  if (pathId) q.learningPath = pathId;
  if (topicId) q.topic = topicId;
  return this.findOne(q).sort({ updatedAt: -1 });
};

module.exports = mongoose.model("TeachingSession", teachingSessionSchema);
