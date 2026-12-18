const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true },
    code: { type: String, default: null },
    inputMode: { type: String, enum: ["voice", "text"], default: "text" },
    modality: { type: String, enum: ["text", "voice", "text_voice"], default: "text" },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const TITLE_MAX_LENGTH = 80;

// Hard cap on stored messages per conversation (document size control).
// Every writer/reader of conversation.messages should use this constant so
// storage and retrieval limits stay consistent.
const MAX_STORED_MESSAGES = 200;

const conversationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    // Separates general /voxcode console chats from teaching-session history
    // so the two never mix. Legacy documents (no kind) are treated as "chat"
    // by every query, which filters with { kind: { $ne: "teaching" } }.
    kind: {
      type: String,
      enum: ["chat", "teaching"],
      default: "chat",
      index: true,
    },
    // For kind="teaching": the learning path this conversation belongs to.
    // Each user gets one dedicated conversation per learning path.
    learningPath: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LearningPath",
      index: true,
    },
    title: {
      type: String,
      default: "New Conversation",
      trim: true,
      maxlength: TITLE_MAX_LENGTH,
    },
    language: { type: String, default: "javascript", lowercase: true, trim: true },
    level: { type: String, default: "beginner", trim: true },
    teachingMode: { type: String, default: "learn", trim: true },
    messages: { type: [messageSchema], default: [] },
    // Running compressed history produced by the summarizing AI.
    summary: { type: String, default: "" },
    // Message index up to which messages have been compressed into `summary`.
    summarizedUpTo: { type: Number, default: 0 },
    // Incremented each time the summarizer commits a new summary.
    summaryVersion: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false }
);

// Latest GENERAL chat conversation (teaching conversations excluded) — used
// for /voxcode console continuity after reloads.
conversationSchema.statics.findLatestForUser = function (userId) {
  return this.findOne({ userId, kind: { $ne: "teaching" } }).sort({
    updatedAt: -1,
  });
};

// All conversations for a user (newest first). Pass an optional extra filter,
// e.g. { kind: { $ne: "teaching" } } to list only general chats.
conversationSchema.statics.findByUser = function (userId, filter = {}) {
  return this.find({ userId, ...filter }).sort({ updatedAt: -1 });
};

// The dedicated teaching conversation for one user + learning path, or null.
conversationSchema.statics.findTeachingForPath = function (
  userId,
  learningPathId,
) {
  return this.findOne({
    userId,
    kind: "teaching",
    learningPath: learningPathId,
  }).sort({ updatedAt: -1 });
};

/**
 * Generate a short title from the first user message.
 * Takes the first ~60 words, truncates at a word boundary.
 */
conversationSchema.statics.generateTitle = function (content) {
  if (!content || typeof content !== "string") return "New Conversation";
  const cleaned = content
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`]+`/g, "")
    .replace(/[#!*\-_>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New Conversation";
  const words = cleaned.split(" ").slice(0, 10);
  let title = words.join(" ");
  if (title.length > TITLE_MAX_LENGTH) {
    title = title.slice(0, TITLE_MAX_LENGTH).replace(/\s+\S*$/, "");
  }
  return title || "New Conversation";
};

const Conversation = mongoose.model("Conversation", conversationSchema);
Conversation.MAX_STORED_MESSAGES = MAX_STORED_MESSAGES;

module.exports = Conversation;
