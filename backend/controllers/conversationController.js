const Conversation = require("../models/Conversation");
const mongoose = require("mongoose");

function hasValidId(id) {
  return id && mongoose.Types.ObjectId.isValid(id);
}

/**
 * POST /api/conversations
 * Create a new empty conversation.
 */
async function createConversation(req, res) {
  try {
    const { title } = req.body || {};
    if (title !== undefined && title !== null && typeof title !== "string") {
      return res.status(400).json({ message: "Title must be text." });
    }
    const conversation = await Conversation.create({
      userId: req.user.id,
      title: title || "New Conversation",
    });
    return res.status(201).json({
      id: conversation._id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    });
  } catch (error) {
    console.error("createConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * GET /api/conversations
 * List all GENERAL chat conversations for the authenticated user (newest
 * first). Teaching-session conversations are excluded — they have their own
 * dedicated history inside /learn, one per learning path.
 */
async function listConversations(req, res) {
  try {
    const conversations = await Conversation.findByUser(req.user.id, {
      kind: { $ne: "teaching" },
    });
    return res.json(
      conversations.map((c) => ({
        id: c._id,
        title: c.title,
        messageCount: c.messages.length,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
    );
  } catch (error) {
    console.error("listConversations error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * GET /api/conversations/:id
 * Get a single conversation with all messages. Verifies ownership.
 */
async function getConversation(req, res) {
  try {
    if (!hasValidId(req.params.id)) return res.status(400).json({ message: "Invalid conversation id." });
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    return res.json({
      id: conversation._id,
      title: conversation.title,
      language: conversation.language,
      level: conversation.level,
      teachingMode: conversation.teachingMode,
      messages: conversation.messages.slice(-Conversation.MAX_STORED_MESSAGES),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    });
  } catch (error) {
    console.error("getConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * PATCH /api/conversations/:id
 * Update a conversation's title. Verifies ownership.
 */
async function updateConversation(req, res) {
  try {
    if (!hasValidId(req.params.id)) return res.status(400).json({ message: "Invalid conversation id." });
    const { title } = req.body || {};
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ message: "Title is required." });
    }
    const conversation = await Conversation.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { title: title.trim().slice(0, 80) },
      { new: true }
    );
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    return res.json({
      id: conversation._id,
      title: conversation.title,
      updatedAt: conversation.updatedAt,
    });
  } catch (error) {
    console.error("updateConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * DELETE /api/conversations/:id
 * Delete a single conversation. Verifies ownership.
 */
async function deleteConversation(req, res) {
  try {
    if (!hasValidId(req.params.id)) return res.status(400).json({ message: "Invalid conversation id." });
    const conversation = await Conversation.findOneAndDelete({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    return res.json({ message: "Conversation deleted." });
  } catch (error) {
    console.error("deleteConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

module.exports = {
  createConversation,
  listConversations,
  getConversation,
  updateConversation,
  deleteConversation,
};
