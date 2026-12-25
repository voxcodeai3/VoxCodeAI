const mongoose = require("mongoose");
const Conversation = require("../models/Conversation");
const LearnerProfile = require("../models/LearnerProfile");
const LearningMemory = require("../models/LearningMemory");
const User = require("../models/User");
const {
  generateResponse,
  generateQuestion,
  evaluateAnswer,
} = require("../services/aiService");
const { modelManager } = require("../services/modelManager");
const {
  extractSignals,
  updateProfile: updateLearnerProfile,
  buildLearnerContext,
  buildConversationSummary,
} = require("../services/memoryService");
const {
  buildLearningContext,
  contextToPrompt,
} = require("../services/ai/contextBuilder");
const { summarizeExchangeBlock } = require("../services/summarizeService");

const MAX_MESSAGE_LENGTH = 4000;
// Number of recent messages sent to the AI as context. Intentionally smaller
// than Conversation.MAX_STORED_MESSAGES (the storage/retrieval cap) — this is
// the prompt window, not the history limit.
const HISTORY_WINDOW = 12;

// Raw window size: last 2 exchanges = 4 verbatim messages sent to Main AI.
const RAW_WINDOW_MESSAGES = 4;

// Summarization trigger: every 10 exchanges = 20 messages since last summary.
const SUMMARIZE_BLOCK_MESSAGES = 20;

// In-memory summarizer state per conversation (never blocks Main AI).
// Key: conversationId (string) → { status: 'idle'|'summarizing', pendingRange: {start, end} | null }
const summaryStateMap = new Map();
// Temp cache for on-demand history fetch (Requirement C — highest priority).
// Key: conversationId (string) → { summary, version, acquiredAt }
const summaryTempCache = new Map();

// Remove a conversation row that was just created but never received any
// messages (failed AI call). Otherwise empty shells pile up in history and
// get re-selected as the "latest" conversation.
async function discardIfEmpty(conversation, wasNew) {
  try {
    if (wasNew && conversation && (conversation.messages || []).length === 0) {
      await Conversation.findByIdAndDelete(conversation._id);
    }
  } catch {}
}

/**
 * POST /api/ai/chat
 * Body: { message, conversationId?, inputMode?, language?, level?, teachingMode? }
 * Response: { message, code, responseMode, conversationId, language }
 */
async function chat(req, res) {
  try {
    const userId = req.user.id;

    let {
      message,
      conversationId,
      inputMode = "text",
      language = "javascript",
      level = "beginner",
      teachingMode = "learn",
      codingContext,
      practiceMode,
      lessonId,
      projectId,
    } = req.body || {};

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ message: "Please include a message." });
    }
    message = message.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!["voice", "text"].includes(inputMode)) inputMode = "text";

    // Practice/quiz requests are stateless: they must never create or touch a
    // Conversation, otherwise question/evaluation shells pollute the user's
    // chat history and can even be picked up as the "latest" conversation.
    const isPractice =
      practiceMode === "generate" || practiceMode === "evaluate";

    let conversation = null;
    let wasNewConversation = false;
    if (!isPractice) {
      if (conversationId && mongoose.Types.ObjectId.isValid(conversationId)) {
        conversation = await Conversation.findOne({
          _id: conversationId,
          userId,
        });
      }

      if (!conversation) {
        conversation = await Conversation.create({
          userId,
          kind: "chat",
          language,
          level,
          teachingMode,
          title: Conversation.generateTitle(message),
        });
        wasNewConversation = true;
      } else {
        conversation.language = language || conversation.language;
        conversation.level = level || conversation.level;
        conversation.teachingMode = teachingMode || conversation.teachingMode;
      }
    }

    // Raw window: last 2 exchanges = 4 verbatim messages sent to Main AI.
    const rawWindow = conversation
      ? conversation.messages
          .slice(-RAW_WINDOW_MESSAGES)
          .map((m) => ({ role: m.role, content: m.content }))
      : [];

    // Running summary (may be empty or stale — Main AI uses last saved version).
    const runningSummary = conversation ? conversation.summary || "" : "";

    // Inject summary into learnerContext so Main AI sees compressed earlier history.
    const summaryContext = runningSummary
      ? `\n\n--- Conversation Summary (earlier history) ---\n${runningSummary}`
      : "";

    // Load learner profile and build context for personalized responses.
    const learnerProfile = await LearnerProfile.findOrCreate(userId);
    const learnerContextBase = buildLearnerContext(learnerProfile);

    // Persistent learning memory — MongoDB is source of truth, not AI
    const learningMemory = await LearningMemory.findOrCreate(userId);
    // Keep memory's current lesson in sync with what frontend is viewing
    if (lessonId && mongoose.Types.ObjectId.isValid(lessonId)) {
      learningMemory.currentLesson = lessonId;
      learningMemory.lastActivity = new Date();
      learningMemory.lastOpenedAt = new Date();
      // Best-effort: also set currentStage/currentPath if we can resolve
      try {
        const { Lesson } = require("../models/Course");
        const Topic = require("../models/Topic");
        const Stage = require("../models/Stage");
        const l = await Lesson.findById(lessonId).lean();
        if (l?.topic) {
          const t = await Topic.findById(l.topic).lean();
          if (t?.stage) {
            learningMemory.currentStage = t.stage;
            const st = await Stage.findById(t.stage).lean();
            if (st?.learningPath)
              learningMemory.activeLearningPath = st.learningPath;
          }
        }
      } catch {}
      await learningMemory.save();
    } else {
      // touch lastOpenedAt even without lesson
      learningMemory.lastOpenedAt = new Date();
      await learningMemory.save().catch(() => {});
    }

    // Build compact, model-independent learning context (3 layers)
    let learningContextObj = null;
    let learningContext = "";
    try {
      learningContextObj = await buildLearningContext(userId, {
        lessonId: lessonId || learningMemory.currentLesson,
        projectId: projectId || codingContext?.projectId,
        question: message,
      });
      learningContext = contextToPrompt(learningContextObj);
      console.log(
        `AI request: user=${userId} lesson=${learningContextObj.currentLesson?.title || "none"} stage=${learningContextObj.currentStage?.title || "none"} path=${learningContextObj.learningPath?.title || "none"} modelPending`,
      );
    } catch (e) {
      console.log(
        "Learning context build failed, continuing with base context:",
        e.message,
      );
    }
    const learnerContext = [learnerContextBase, learningContext, summaryContext]
      .filter(Boolean)
      .join("\n\n--- Learning Context ---\n");

    // Practice mode: generate question or evaluate code via dedicated functions.
    if (practiceMode === "generate") {
      try {
        const topic = codingContext?.topic || message;
        const difficulty = codingContext?.difficulty || "medium";
        const qType = codingContext?.type || "coding";
        const question = await generateQuestion({
          topic,
          language,
          difficulty,
          learnerContext,
          type: qType,
        });
        return res.json({
          message: question.question || question,
          code: null,
          responseMode: "text",
          conversationId: null,
          language,
          practice: { action: "question", question },
        });
      } catch (err) {
        console.error("Practice generate error:", err.message);
        return res
          .status(502)
          .json({ message: "Failed to generate question. Please try again." });
      }
    }

    if (practiceMode === "evaluate") {
      try {
        const questionText = codingContext?.question || "";
        const studentCode = codingContext?.code || message;
        const expectedConcepts = codingContext?.expectedConcepts || [];
        const evaluation = await evaluateAnswer({
          question: questionText,
          expectedAnswer: codingContext?.expectedAnswer || "",
          expectedConcepts,
          studentAnswer: studentCode,
          difficulty: codingContext?.difficulty || "medium",
          learnerContext,
        });
        return res.json({
          message: evaluation.feedback || "Evaluation complete.",
          code: null,
          responseMode: "text",
          conversationId: null,
          language,
          practice: { action: "evaluation", evaluation },
        });
      } catch (err) {
        console.error("Practice evaluate error:", err.message);
        return res
          .status(502)
          .json({ message: "Failed to evaluate answer. Please try again." });
      }
    }

    // Extract learning signals from the user's message and update profile.
    const signals = extractSignals(message);
    if (signals) {
      updateLearnerProfile(learnerProfile, signals);
    }

    // Build coding context block for the AI prompt.
    let codingContextBlock = "";
    if (codingContext && typeof codingContext === "object") {
      const parts = [];
      if (codingContext.activeFile) {
        parts.push(`Active file: ${codingContext.activeFile}`);
      }
      if (codingContext.language) {
        parts.push(`File language: ${codingContext.language}`);
      }
      if (codingContext.selectedCode) {
        parts.push(
          `Selected code:\n\`\`\`\n${codingContext.selectedCode}\n\`\`\``,
        );
      }
      if (codingContext.currentCode) {
        parts.push(
          `Current file content:\n\`\`\`\n${codingContext.currentCode}\n\`\`\``,
        );
      }
      if (codingContext.projectFiles?.length) {
        parts.push(`Project files: ${codingContext.projectFiles.join(", ")}`);
      }
      if (codingContext.error) {
        parts.push(`Error message: ${codingContext.error}`);
      }
      if (parts.length) {
        codingContextBlock = `\n\nCODING WORKSPACE:\n${parts.join("\n")}`;
      }
    }

    let result;
    try {
      result = await generateResponse({
        history: rawWindow,
        message,
        language: conversation.language,
        level: conversation.level,
        teachingMode: conversation.teachingMode,
        learnerContext,
        codingContext: codingContextBlock,
      });
    } catch (error) {
      if (error.code === "AI_NOT_CONFIGURED") {
        await discardIfEmpty(conversation, wasNewConversation);
        return res.status(503).json({
          code: "AI_NOT_CONFIGURED",
          message:
            "The AI engine isn't configured on the server yet. Please add your provider API key to the backend environment.",
        });
      }
      if (error.code === "ALL_MODELS_UNAVAILABLE") {
        await discardIfEmpty(conversation, wasNewConversation);
        return res.status(503).json({
          code: "ALL_MODELS_UNAVAILABLE",
          message:
            "All AI models are temporarily unavailable. Please try again later.",
        });
      }
      console.error("AI generation failed:", error.message);
      await discardIfEmpty(conversation, wasNewConversation);
      return res.status(502).json({
        message:
          "I had trouble reaching the AI engine. Please try again in a moment.",
      });
    }

    // ── Requirement C: On-demand specific history fetch (highest priority) ──
    // If Main AI requests a specific earlier exchange via [FETCH: exchange N],
    // defer the background summarizer, fetch that exchange, and let Main AI
    // re-answer with the referenced context injected.
    let fetchPerformed = false;
    if (conversation && typeof result.reply === "string") {
      const fetchMatch = result.reply.match(/\[FETCH:\s*exchange\s*(\d+)\]/i);
      if (fetchMatch) {
        const exchangeIndex = parseInt(fetchMatch[1], 10);
        const msgIdx = exchangeIndex * 2; // each exchange = 2 messages
        const fetched = conversation.messages.slice(msgIdx, msgIdx + 2);

        if (fetched.length > 0) {
          fetchPerformed = true;
          const convoId = conversation._id.toString();

          // Defer background summarizer while on-demand fetch is in progress.
          summaryStateMap.set(convoId, { status: "summarizing", pendingRange: null });

          // Store current summary in temp cache (Requirement C).
          summaryTempCache.set(convoId, {
            summary: conversation.summary || "",
            version: conversation.summaryVersion || 0,
            acquiredAt: Date.now(),
          });

          const fetchedText = fetched
            .map((m) => `${m.role}: ${m.content}`)
            .join("\n");

          const followUp = await generateResponse({
            history: [...rawWindow, { role: "user", content: message }],
            message:
              `Here is the requested earlier exchange (exchange ${exchangeIndex}):\n${fetchedText}\n\nContinue your answer to the student using this referenced context. Do not reference the fetch mechanism itself.`,
            language: conversation.language,
            level: conversation.level,
            teachingMode: conversation.teachingMode,
            learnerContext:
              learnerContext +
              `\n\n--- Referenced Exchange (exchange ${exchangeIndex}) ---\n${fetchedText}`,
            codingContext: codingContextBlock,
          });

          result.reply = followUp.reply;
          result.code = followUp.code ?? result.code;
          result.responseMode = followUp.responseMode ?? result.responseMode;

          // Clear temp cache after new summary would be applied.
          summaryTempCache.delete(convoId);
        }
      }
    }

    conversation.messages.push({
      role: "user",
      content: message,
      inputMode,
      modality: result.responseMode,
    });
    conversation.messages.push({
      role: "assistant",
      content: result.reply,
      code: result.code,
      modality: result.responseMode,
    });

    // Hard cap stored history per conversation to control document size.
    const maxStored = Conversation.MAX_STORED_MESSAGES;
    if (conversation.messages.length > maxStored) {
      conversation.messages = conversation.messages.slice(-maxStored);
    }

    await conversation.save();

    // ── Background summarization (Requirement 2 & 5) ─────────────────────
    // Every 10 exchanges (20 messages) since last summary, trigger the
    // summarizing AI asynchronously. Never blocks the Main AI response.
    const convoId = conversation._id.toString();
    const messagesSinceSummary =
      conversation.messages.length - (conversation.summarizedUpTo || 0);
    let summarizerBusy = false;
    let pendingRange = null;

    if (messagesSinceSummary >= SUMMARIZE_BLOCK_MESSAGES) {
      const state = summaryStateMap.get(convoId);
      if (state && state.status === "summarizing") {
        // Summarizer is busy — queue on browser side (Requirement B).
        summarizerBusy = true;
        pendingRange = state.pendingRange || {
          start: conversation.summarizedUpTo || 0,
          end: conversation.messages.length,
        };
      } else {
        // Start summarization in background — fire and forget, never await.
        summaryStateMap.set(convoId, { status: "summarizing", pendingRange: null });
        runSummarization(convoId, userId).catch(() => {
          summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
        });
      }
    }

    // Track AI usage on the user document
    try {
      const usageField =
        inputMode === "voice" ? "aiUsage.voice" : "aiUsage.text";
      await User.findByIdAndUpdate(userId, {
        $inc: { "aiUsage.total": 1, [usageField]: 1 },
        $set: { "aiUsage.lastUsedAt": new Date(), lastUsedAt: new Date() },
      });
    } catch (e) {
      console.log("AI usage tracking failed (non-fatal):", e.message);
    }

    // Save learner profile updates (conservative — only changed if new signals were found).
    if (signals) {
      await learnerProfile.save();
    }

    // Update persistent learning memory (meaningful changes only, validated on backend)
    try {
      const mem = await LearningMemory.findOne({ user: userId });
      if (mem) {
        mem.lastActivity = new Date();
        await mem.save();
        // Track weak topics if question suggests struggle and current lesson exists
        // (centralized service, Step 7 — path-scoped, deduped, severity-tracked)
        const struggleHints = [
          "don't understand",
          "confused",
          "not working",
          "error",
          "failed",
          "struggling",
        ];
        const qLower = message.toLowerCase();
        const isStruggle = struggleHints.some((h) => qLower.includes(h));
        if (isStruggle && learningContextObj?.currentLesson?.title) {
          try {
            const {
              recordWeakSignal,
            } = require("../services/memoryUpdateService");
            await recordWeakSignal(userId, {
              learningPath:
                learningContextObj?.learningPath?._id ||
                learningContextObj?.learningPath?.id ||
                mem.activeLearningPath,
              topicName: learningContextObj.currentLesson.title,
              reason: "Struggle detected in AI chat",
            });
          } catch {}
        }
        // Conversation summarization for long threads (fresh copy — service may have saved)
        if (
          conversation.messages.length > 20 &&
          conversation.messages.length % 10 === 0
        ) {
          try {
            const summary = buildConversationSummary(conversation.messages);
            if (summary) {
              const fresh = await LearningMemory.findOne({ user: userId });
              if (fresh) {
                fresh.conversationSummary = summary.slice(0, 500);
                await fresh.save();
              }
            }
          } catch {}
        }
        console.log(`Learning memory updated for user=${userId}`);
      }
    } catch (e) {
      console.log("Memory update failed (non-fatal):", e.message);
    }
    console.log(
      `AI response generated via model, conversation=${conversation._id}`,
    );

    return res.json({
      message: result.reply,
      code: result.code ?? null,
      responseMode: result.responseMode,
      conversationId: conversation._id,
      language: conversation.language,
      summarizerBusy,
      pendingRange,
    });
  } catch (error) {
    console.error("chat error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * GET /api/ai/conversation
 * Returns the user's most recent conversation for continuity after reloads.
 */
async function getConversation(req, res) {
  try {
    const conversation = await Conversation.findLatestForUser(req.user.id);
    if (!conversation) {
      return res.json({ conversationId: null, messages: [] });
    }
    return res.json({
      conversationId: conversation._id,
      language: conversation.language,
      level: conversation.level,
      teachingMode: conversation.teachingMode,
      // Same window as GET /api/conversations/:id so both endpoints agree.
      messages: conversation.messages.slice(-Conversation.MAX_STORED_MESSAGES),
    });
  } catch (error) {
    console.error("getConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * DELETE /api/ai/conversation — start a fresh general chat.
 * Teaching conversations are dedicated per-learning-path history and must
 * NOT be deleted by this "clear chat" action.
 */
async function clearConversation(req, res) {
  try {
    await Conversation.deleteMany({
      userId: req.user.id,
      kind: { $ne: "teaching" },
    });
    return res.json({ message: "Conversation cleared." });
  } catch (error) {
    console.error("clearConversation error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * GET /api/ai/models — model pool status (no secrets exposed).
 */
function getModelStatus(req, res) {
  try {
    modelManager.init();
    return res.json({ models: modelManager.getStatus() });
  } catch (error) {
    console.error("getModelStatus error:", error.message);
    return res.status(500).json({
      message: "Something went wrong on our side. Please try again.",
    });
  }
}

/**
 * Background summarization — runs asynchronously, never blocks Main AI.
 * Reads latest conversation from DB to avoid race conditions.
 */
async function runSummarization(convoId, userId) {
  try {
    const convo = await Conversation.findById(convoId);
    if (!convo || (userId && String(convo.userId) !== String(userId))) {
      summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
      return;
    }

    const startIdx = convo.summarizedUpTo || 0;
    const endIdx = convo.messages.length;

    // If cap trimming removed older messages, reset summarizedUpTo.
    if (startIdx < convo.messages.length && endIdx - startIdx < SUMMARIZE_BLOCK_MESSAGES) {
      // Not enough new messages yet — but don't reset unless we must.
      if (endIdx - startIdx < SUMMARIZE_BLOCK_MESSAGES && startIdx > 0) {
        // Cap may have trimmed; adjust summarizedUpTo to oldest available.
        const adjustedStart = Math.max(0, convo.messages.length - SUMMARIZE_BLOCK_MESSAGES);
        if (adjustedStart !== startIdx) {
          await Conversation.findByIdAndUpdate(convoId, {
            $set: { summarizedUpTo: adjustedStart },
          });
        }
      }
      summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
      return;
    }

    const block = convo.messages.slice(startIdx, endIdx);
    const existingSummary = convo.summary || "";

    const newSummary = await summarizeExchangeBlock(block, existingSummary);

    const newVersion = (convo.summaryVersion || 0) + 1;

    await Conversation.findByIdAndUpdate(convoId, {
      $set: {
        summary: newSummary,
        summarizedUpTo: endIdx,
        summaryVersion: newVersion,
      },
    });

    // Clear temp cache so on-demand fetch picks up the new summary.
    summaryTempCache.delete(convoId);

    // Check for pending range queued while summarizer was busy.
    const state = summaryStateMap.get(convoId);
    if (state && state.pendingRange) {
      const { start: pStart, end: pEnd } = state.pendingRange;
      if (pEnd > (convo.summarizedUpTo || 0)) {
        // Still work to do — re-trigger with the pending range.
        summaryStateMap.set(convoId, { status: "summarizing", pendingRange: null });
        await runSummarization(convoId, userId);
        return;
      }
    }

    summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
  } catch (error) {
    console.error("Background summarization error:", error.message);
    summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
  }
}

/**
 * GET /api/conversations/:id/message?index=N
 * On-demand fetch of a specific exchange (Requirement C).
 * Returns the user+AI message pair at the given exchange index.
 */
async function getConversationMessage(req, res) {
  try {
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation id." });
    }
    const index = parseInt(req.query.index, 10);
    if (isNaN(index) || index < 0) {
      return res.status(400).json({ message: "Invalid message index." });
    }

    const conversation = await Conversation.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }

    const msgIdx = index * 2; // each exchange = 2 messages
    const fetched = conversation.messages.slice(msgIdx, msgIdx + 2);

    return res.json({
      exchange: index,
      messages: fetched.map((m) => ({
        role: m.role,
        content: m.content,
        at: m.at,
      })),
      summary: conversation.summary || "",
      summaryVersion: conversation.summaryVersion || 0,
    });
  } catch (error) {
    console.error("getConversationMessage error:", error.message);
    return res.status(500).json({ message: "Something went wrong on our side." });
  }
}

/**
 * POST /api/conversations/:id/summarize-pending
 * Frontend flushes browser queue when summarizer is free (Requirement B).
 */
async function summarizePending(req, res) {
  try {
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation id." });
    }

    const convoId = req.params.id;
    const convo = await Conversation.findOne({ _id: convoId, userId: req.user.id }).select("_id").lean();
    if (!convo) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    const state = summaryStateMap.get(convoId);

    if (!state || state.status !== "summarizing") {
      // Summarizer is free — mark as busy and start summarization.
      summaryStateMap.set(convoId, { status: "summarizing", pendingRange: null });
      const userId = req.user.id;
      runSummarization(convoId, userId).catch(() => {
        summaryStateMap.set(convoId, { status: "idle", pendingRange: null });
      });
      return res.json({ status: "started" });
    }

    // Still busy — accept the pending range for later processing.
    const { start, end } = req.body || {};
    if (start != null && end != null) {
      summaryStateMap.set(convoId, {
        status: "summarizing",
        pendingRange: { start, end },
      });
    }
    return res.json({ status: "queued" });
  } catch (error) {
    console.error("summarizePending error:", error.message);
    return res.status(500).json({ message: "Something went wrong on our side." });
  }
}

/**
 * GET /api/conversations/:id/summarizer-status
 * Frontend checks whether summarizer is busy before flushing queue.
 */
async function getSummarizerStatus(req, res) {
  try {
    const convoId = req.params.id;
    if (!convoId || !mongoose.Types.ObjectId.isValid(convoId)) {
      return res.status(400).json({ message: "Invalid conversation id." });
    }
    // Ownership check: status is only readable for the caller's own conversation.
    const exists = await Conversation.exists({ _id: convoId, userId: req.user.id });
    if (!exists) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    const state = summaryStateMap.get(convoId) || {
      status: "idle",
      pendingRange: null,
    };
    // Also report the summarizer's own isolated model pool (no secrets).
    const { summarizeModelManager } = require("../services/summarizeModelManager");
    summarizeModelManager.init();
    return res.json({
      status: state.status,
      pendingRange: state.pendingRange,
      enabled: process.env.SUMMARIZE_ENABLED === "true",
      models: summarizeModelManager.getStatus({ includeDetails: true }),
    });
  } catch (error) {
    console.error("getSummarizerStatus error:", error.message);
    return res.status(500).json({ message: "Something went wrong on our side." });
  }
}

module.exports = {
  chat,
  getConversation,
  clearConversation,
  getModelStatus,
  getConversationMessage,
  summarizePending,
  getSummarizerStatus,
};
