const router = require("express").Router();
const {
  chat,
  getConversation,
  clearConversation,
  getModelStatus,
  getConversationMessage,
  summarizePending,
  getSummarizerStatus,
} = require("../controllers/aiController");
const authMiddleware = require("../middleware/authMiddleware");

// All AI endpoints require an authenticated user (JWT Bearer token).
router.post("/chat", authMiddleware, chat);
router.get("/conversation", authMiddleware, getConversation);
router.delete("/conversation", authMiddleware, clearConversation);
router.get("/models", authMiddleware, getModelStatus);

// On-demand specific message fetch (Requirement C — highest priority).
router.get(
  "/conversations/:id/message",
  authMiddleware,
  getConversationMessage
);
// Frontend flushes browser queue when summarizer is free (Requirement B).
router.post(
  "/conversations/:id/summarize-pending",
  authMiddleware,
  summarizePending
);
// Frontend checks summarizer busy state.
router.get(
  "/conversations/:id/summarizer-status",
  authMiddleware,
  getSummarizerStatus
);

module.exports = router;
