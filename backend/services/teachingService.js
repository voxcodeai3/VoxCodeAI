const mongoose = require("mongoose");
const LearningMemory = require("../models/LearningMemory");
const TeachingSession = require("../models/TeachingSession");
const LearningPath = require("../models/LearningPath");
const Stage = require("../models/Stage");
const Topic = require("../models/Topic");
const { Lesson } = require("../models/Course");
const { buildLearningRoadmap, getPosition, getNextTopic } = require("./roadmapService");
const { generateResponse } = require("./aiService");
const Conversation = require("../models/Conversation");
const { isPathVisible } = require("../config/pathVisibility");

// ─── State machine ──────────────────────────────────────────────────
const TEACHING_STATES = [
  "teaching",
  "checking_understanding",
  "awaiting_answer",
  "reviewing",
  "ready_for_practice",
  "mini_quiz",
  "quiz_review",
  "completed",
  "paused",
];
const SUGGESTED_ACTIONS = [
  "continue_explanation",
  "answer_student",
  "ask_understanding",
  "ask_knowledge_check",
  "review_topic",
  "ready_for_practice",
  "practice_in_code",
  "complete_topic",
  "move_to_next_topic",
];

function nextState(current, evaluation) {
  // Simple deterministic transitions based on evaluation
  if (!evaluation) {
    if (current === "teaching") return "checking_understanding";
    if (current === "checking_understanding") return "awaiting_answer";
    if (current === "reviewing") return "checking_understanding";
    return current;
  }
  const result = evaluation.result;
  if (result === "correct") {
    if (current === "awaiting_answer" || current === "checking_understanding") return "ready_for_practice";
    if (current === "reviewing") return "checking_understanding";
    return "ready_for_practice";
  }
  if (result === "partially_correct") return "reviewing";
  if (result === "incorrect" || result === "unclear") return "reviewing";
  return "reviewing";
}

/**
 * Resolve the DEDICATED teaching Conversation for a user + learning path.
 * One conversation per path keeps each learning path's chat history separate
 * from /voxcode general chats and from other learning paths. Reuses the
 * existing path conversation when there is one, otherwise creates it.
 * Never links to a general chat conversation.
 */
async function resolvePathConversation(userId, learningPathId, pathTitle) {
  const existing = await Conversation.findTeachingForPath(
    userId,
    learningPathId,
  );
  if (existing) return existing;
  return Conversation.create({
    userId,
    kind: "teaching",
    learningPath: learningPathId,
    title: `Learning: ${pathTitle}`,
    messages: [],
  });
}

/**
 * Ensure a TeachingSession points at its path's dedicated Conversation.
 * Self-healing: re-points sessions whose link is missing or stale (legacy
 * per-topic conversations) to the single per-path history conversation.
 */
async function ensureConversationLink(session, userId, pathTitle) {
  const learningPathId = session.learningPath?._id || session.learningPath;
  const convo = await resolvePathConversation(
    userId,
    learningPathId,
    pathTitle || "your learning path",
  );
  if (!session.conversationId || String(session.conversationId) !== String(convo._id)) {
    session.conversationId = convo._id;
    await session.save();
  }
  return convo._id;
}

// ─── Teaching plan (curriculum-driven topic list + progress) ───────────────

/**
 * Build the session's teaching plan from the roadmap's flat topic list.
 * Topics before `startIndex` are completed, the one at `startIndex` is
 * current, the rest are pending.
 */
function ensurePlanShape(session) {
  if (!session.plan) session.plan = { topics: [], currentTopicIndex: 0 };
  if (!Array.isArray(session.plan.topics)) session.plan.topics = [];
  if (typeof session.plan.currentTopicIndex !== "number") {
    session.plan.currentTopicIndex = 0;
  }
  return session.plan;
}

function buildPlan(session, flatTopics, startIndex = 0) {
  const plan = ensurePlanShape(session);
  const topics = flatTopics.map((t, i) => ({
    index: i,
    heading: t.title,
    topicId: t.id,
    stageId: t.stageId,
    status: i < startIndex ? "completed" : i === startIndex ? "current" : "pending",
  }));
  plan.topics = topics;
  plan.currentTopicIndex = Math.min(startIndex, Math.max(topics.length - 1, 0));
  return plan;
}

/**
 * Ensure the session has a plan. Legacy sessions (created before the plan
 * field existed) get one built from the roadmap, anchored on their current
 * topic when it can be resolved.
 */
function ensurePlan(session, flatTopics) {
  if (session.plan?.topics?.length) return session.plan;
  let startIndex = 0;
  if (session.topic) {
    const idx = flatTopics.findIndex((t) => t.id.toString() === session.topic.toString());
    if (idx !== -1) startIndex = idx;
  }
  return buildPlan(session, flatTopics, startIndex);
}

/**
 * Load the roadmap and ensure the session has a plan. Legacy sessions
 * (created before the plan field existed) get one built + saved so clients
 * always receive the syllabus + progress. Returns the plan.
 */
async function ensureSessionPlanLoaded(session) {
  if (session.plan?.topics?.length) return session.plan;
  const roadmap = await buildLearningRoadmap(session.learningPath);
  const plan = ensurePlan(session, roadmap.flatTopics);
  syncCurrentTopic(session);
  await session.save();
  return plan;
}

/** Keep the session's top-level topic/stage fields in sync with the plan. */
function syncCurrentTopic(session) {
  const topics = session.plan?.topics || [];
  const cur = topics[session.plan.currentTopicIndex || 0];
  if (cur) {
    if (cur.topicId) session.topic = cur.topicId;
    if (cur.stageId) session.stage = cur.stageId;
  }
}

/** Normalise the AI's returned questions into the pendingQuestion shape. */
function normalizeQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const allowed = ["prediction", "multiple_choice", "difference", "recall", "explain", "other"];
  return rawQuestions
    .slice(0, 3)
    .map((q, i) => {
      const type = allowed.includes(q?.type) ? q.type : "other";
      return {
        // Pending question ids are always sequential 1..N so evaluations map
        // cleanly across re-asked / follow-up questions.
        id: i + 1,
        type,
        prompt: String(q?.prompt || q?.question || "").slice(0, 500),
        options: Array.isArray(q?.options) ? q.options.map((o) => String(o).slice(0, 120)) : null,
      };
    })
    .filter((q) => q.prompt);
}

function normalizeEvaluationResult(result) {
  const value = String(result || "").toLowerCase().trim().replace(/\s+/g, "_");
  if (value === "correct") return "correct";
  if (value === "partially_correct" || value === "partial") return "partially_correct";
  if (value === "unclear") return "unclear";
  return "incorrect";
}

/**
 * Reconcile the AI's evaluations with the pending questions. Every pending
 * question must receive an evaluation; unanswered/missing questions are
 * treated as incorrect so a student can never pass the gate by answering only
 * some of the check questions.
 */
function reconcileEvaluations(pendingQuestions, rawEvaluations) {
  const raw = Array.isArray(rawEvaluations)
    ? rawEvaluations.filter((e) => e && typeof e === "object")
    : [];
  const used = new Set();

  return pendingQuestions.map((q, index) => {
    let foundIndex = raw.findIndex(
      (e, i) =>
        !used.has(i) &&
        e.id !== undefined &&
        e.id !== null &&
        e.id !== "" &&
        String(e.id) === String(q.id),
    );

    // Only use a positional fallback when that evaluation has no id at all;
    // never let an evaluation for another question id be reused.
    if (foundIndex === -1) {
      const positional = raw[index];
      const hasId =
        positional &&
        positional.id !== undefined &&
        positional.id !== null &&
        positional.id !== "";
      if (positional && !hasId && !used.has(index)) foundIndex = index;
    }

    if (foundIndex === -1) {
      return {
        id: q.id,
        result: "incorrect",
        feedback: "You did not answer this question.",
        unanswered: true,
      };
    }

    used.add(foundIndex);
    const evaluation = raw[foundIndex];
    return {
      id: q.id,
      result: normalizeEvaluationResult(evaluation.result),
      feedback: String(evaluation.feedback || evaluation.explanation || "").trim(),
      ...(evaluation.unanswered === true ? { unanswered: true } : {}),
    };
  });
}

/**
 * Compact state object sent to the AI each step — keeps token usage low by
 * never resending the full conversation, only headings + the last two
 * exchanges.
 */
function getCompactState(session, conversation, currentIndex) {
  const topics = session.plan?.topics || [];
  const idx =
    typeof currentIndex === "number"
      ? currentIndex
      : session.plan?.currentTopicIndex || 0;
  const current = topics[idx];
  const previous = topics[idx - 1];
  const messages = conversation?.messages || [];
  // Last two exchanges = up to 4 messages (2 user + 2 AI).
  const lastTwoExchanges = messages.slice(-4).map((m) => ({
    role: m.role,
    content: (m.content || "").slice(0, 500),
  }));
  return {
    currentTopicIndex: idx,
    currentHeading: current?.heading || "",
    previousHeading: previous?.heading || "",
    allHeadings: topics.map((t) => t.heading),
    completedUpToIndex: idx - 1,
    lastTwoExchanges,
  };
}

function formatExchanges(exchanges) {
  if (!exchanges || !exchanges.length) return "(none)";
  return exchanges.map((m) => `${m.role}: ${m.content}`).join("\n");
}

function sessionSummary(session) {
  const idx = session.plan?.currentTopicIndex ?? 0;
  const current = session.plan?.topics?.[idx];
  return {
    id: session._id,
    teachingState: session.teachingState,
    status: session.status,
    interactionCount: session.interactionCount,
    checksPassed: session.checksPassed,
    conversationId: session.conversationId || null,
    currentTopicIndex: idx,
    totalTopics: session.plan?.topics?.length || 0,
    // Lets the client keep its header / roadmap highlight in sync with the
    // topic the AI is actually teaching, without an extra round-trip.
    currentTopicId: current?.topicId || null,
    currentTopicHeading: current?.heading || null,
  };
}

// ─── Compact prompt builders (evaluate / scoped Q&A) ────────────────

function buildEvaluatePrompt({ path, current, pendingQuestions, studentAnswer, compact, studentLevel }) {
  const questionIds = pendingQuestions.map((q) => q.id).join(", ");
  return `You are VoxCode, an expert AI coding teacher grading a student's answers.

## Context
- Path: ${path.title}
- Topic: "${current.heading}" (index ${compact.currentTopicIndex})
- Level: ${studentLevel}
- The ${pendingQuestions.length} check question(s) you asked (use these exact ids):
${pendingQuestions.map((q, i) => `${i + 1}. [id ${q.id}] [${q.type}] ${q.prompt}${q.options ? ` (options: ${q.options.join(", ")})` : ""}`).join("\n")}
- The student's message: """${studentAnswer}"""

## Recent conversation (last two exchanges)
${formatExchanges(compact.lastTwoExchanges)}

## Your job — UNDERSTANDING gate
First decide what the student's message is:
- **(A) An answer** to the check questions above, OR
- **(B) A new question** that is NOT an answer (e.g. "what is X?", "why does Y happen?").

If **(B) a question**: answer it briefly and STRICTLY using the current topic ("${current.heading}") and previously completed topics — never introduce a future topic. Then remind them you're still waiting for the check-question answers. Set handledAs:"question", understood:false, evaluations:[], questions:[] (the original questions stay pending), state:"awaiting_answer".

If **(A) an answer**:
1. You MUST return exactly one evaluation for EVERY pending question id: ${questionIds}. Set handledAs:"answer".
   The student may answer several questions in one message using the same numbering ("1. ... 2. ... 3. ..."). Map each answer to the matching question id and evaluate each question independently.
2. If the student did NOT answer a question, treat it as not known: mark it result:"incorrect", set "unanswered":true, and in "feedback" give the correct answer with a short explanation.
3. If the student's answer is wrong or only partially correct, mark result:"incorrect" or "partially_correct" and in "feedback" correct the mistake and explain why.
4. If the student's answer is correct, mark result:"correct" with a brief positive confirmation.
5. Set understood:true ONLY when EVERY pending question has result:"correct" (including a sound explanation in their own words). If ANY question is unanswered, wrong, partially correct, or unclear, set understood:false and state:"reviewing".
6. When understood is false: your "message" MUST give the per-question feedback/corrections first — including the correct answer and explanation for every unanswered or wrong question — then ask NEW check question(s) to verify the missed concept in "questions" (1-3 questions, each with id, type, prompt, options). NEVER say "ready for next" or move on when understood is false.
7. When understood is true: confirm briefly and say they are ready for the quiz. Do NOT teach the next topic. Set questions:[] and state:"ready_for_next".

## Response format
Respond as minified JSON on a single line. No markdown fences.
{"handledAs":"answer","evaluations":[{"id":1,"result":"correct|partially_correct|incorrect","unanswered":false,"feedback":"..."}],"understood":false,"message":"<per-question feedback + corrections + next check question>","questions":[{"id":1,"type":"recall","prompt":"...","options":null}],"state":"reviewing"}
(If all questions are correct: understood:true, state:"ready_for_next", questions:[]. If the message was a question: handledAs:"question", understood:false, evaluations:[], questions:[], state:"awaiting_answer".)`;
}

function buildScopedQaPrompt({ path, current, compact, studentQuestion, completedHeadings, studentLevel }) {
  return `You are VoxCode, an expert AI coding teacher. The student is mid-course and asks a free-form question.

## Course position
- Path: ${path.title}
- Current topic: "${current.heading}" (index ${compact.currentTopicIndex})
- Completed topics: ${completedHeadings.length ? completedHeadings.map((h, i) => `${i}. ${h}`).join(" | ") : "none yet"}
- Student level: ${studentLevel}

## Recent conversation (last two exchanges)
${formatExchanges(compact.lastTwoExchanges)}

## The student's question
"""${studentQuestion}"""

## Your job — SCOPED answer
Answer the student's question STRICTLY using the current topic ("${current.heading}") and previously completed topics. Do NOT teach or introduce any future / not-yet-taught topic.
- If the question is about a future topic, politely defer: "We'll cover that when we get there — let's focus on ${current.heading} for now."
- Keep it focused and helpful; use markdown for readability.

## Response format
Respond as minified JSON on a single line. No markdown fences.
{"message":"<your scoped answer>","state":"teaching"}`;
}

// Detect AI replies that prematurely tell the student they can move on. Used
// when the server-side gate has determined the answer is NOT yet complete.
function claimsReadyToAdvance(text) {
  const value = String(text || "");
  return (
    /\bready\s+(?:for|to)\s+(?:the\s+)?(?:next|quiz|move|continue|proceed)\b/i.test(value) ||
    /\bready\s+for\s+next\b/i.test(value) ||
    /\byou(?:['’]re|\s+are)?\s+ready\b/i.test(value) ||
    /\b(?:let'?s|we\s+can|you\s+can)\s+(?:move|go|proceed)\s+(?:on|ahead|to\s+the\s+next)\b/i.test(value) ||
    /\b(?:move|go)\s+on\s+to\s+the\s+next\s+(?:topic|question)\b/i.test(value)
  );
}

// Clean AI reply: strip any JSON wrapper artifacts so only clean text/markdown is stored
function cleanAiReply(text) {
  if (!text) return '';
  let content = String(text).trim();

  // If it looks like JSON, try to extract the message from known fields
  if (content.startsWith('{') || content.startsWith('[')) {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') {
        const messageFields = [
          'message', 'reply', 'content', 'text', 'answer', 'response', 'output',
        ];
        for (const field of messageFields) {
          if (parsed[field] && typeof parsed[field] === 'string' && parsed[field].trim()) {
            content = parsed[field].trim();
            break;
          }
        }
        // Fallback: use first string value
        if (content.startsWith('{') || content.startsWith('[')) {
          const values = Object.values(parsed);
          const firstString = values.find(v => typeof v === 'string' && v.trim());
          if (firstString) content = firstString.trim();
        }
      }
    } catch {
      // Not valid JSON — keep original
    }
  }

  content = content.trim();

  // Some models wrap the whole markdown lesson in a ```markdown fence. That
  // makes the UI render the entire reply as one raw code block (headings and
  // bold shown literally), so unwrap whole-reply markdown fences.
  const fenceMatch = content.match(/^```(?:markdown|md|text|plaintext)?[ \t]*\r?\n/i);
  if (fenceMatch) {
    const body = content.slice(fenceMatch[0].length);
    const label = fenceMatch[0].toLowerCase();
    const hasMarkdown = /^(?:#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|\*\*[^*]+\*\*|>\s|---)/m.test(body);
    if (label.includes("markdown") || label.includes("text") || hasMarkdown) {
      content = body.replace(/\r?\n?```[ \t]*$/, "").trim();
    }
  }

  return content;
}

// ─── New teaching flow (teach → answer → scoped Q&A) ────────────────────────

async function appendToConversation(conversation, role, content) {
  if (!conversation || !content) return;
  conversation.messages.push({ role, content, inputMode: "text", modality: "text" });
  const max = Conversation.MAX_STORED_MESSAGES;
  if (conversation.messages.length > max) conversation.messages = conversation.messages.slice(-max);
  await conversation.save();
}

async function getSessionWithPlan(userId, sessionId) {
  const session = await TeachingSession.findOne({ _id: sessionId, user: userId });
  if (!session) {
    const e = new Error("Teaching session not found");
    e.status = 404;
    throw e;
  }
  return session;
}

/**
 * Record plan-completed topics in LearningMemory and clear stale review flags
 * for them. The roadmap reads `completedTopics` + `getReviewList`; without
 * this, a topic passed via "Next" stayed uncompleted and kept its old amber
 * "Needs Review" icon even though the session plan marked it completed.
 */
function applyCompletedTopicsToMemory(mem, topicIds) {
  if (!mem) return;
  const ids = (topicIds || []).filter(Boolean);
  if (!ids.length) return;
  const completed = new Set(ids.map((id) => String(id)));
  const existing = new Set((mem.completedTopics || []).map((id) => String(id)));
  for (const id of ids) {
    if (!existing.has(String(id))) {
      mem.completedTopics = [...(mem.completedTopics || []), id];
      existing.add(String(id));
    }
  }
  if (Array.isArray(mem.topicsNeedingReview)) {
    mem.topicsNeedingReview = mem.topicsNeedingReview.filter(
      (id) => !completed.has(String(id)),
    );
  }
  if (Array.isArray(mem.weakTopicsDetailed)) {
    const now = new Date();
    for (const w of mem.weakTopicsDetailed) {
      if (w?.topicId && completed.has(String(w.topicId))) {
        w.lastReviewedAt = w.lastReviewedAt || now;
        w.severity = "low";
      }
    }
  }
}

/**
 * Keep LearningMemory.completedTopics in sync with the session plan when a
 * topic is passed via "Next". Without this, the roadmap reads memory and keeps
 * showing already-advanced topics as unfinished / needs-review even though the
 * session plan says they are completed.
 */
async function markPlanTopicsCompletedInMemory(userId, session, beforeIndex, nextTopic) {
  try {
    const topics = session.plan?.topics || [];
    const completedIds = topics
      .slice(0, Math.max(0, beforeIndex))
      .map((t) => t.topicId)
      .filter(Boolean);
    if (!completedIds.length && !nextTopic) return;
    const mem = await LearningMemory.findOrCreate(userId);
    applyCompletedTopicsToMemory(mem, completedIds);
    if (nextTopic?.topicId) mem.currentTopic = nextTopic.topicId;
    if (nextTopic?.stageId) mem.currentStage = nextTopic.stageId;
    mem.lastActivity = new Date();
    await mem.save();
  } catch (err) {
    console.error("markPlanTopicsCompletedInMemory failed:", err.message);
  }
}

async function updateMemoryAfterTurn(userId, session, teachingState) {
  try {
    const mem = await LearningMemory.findOne({ user: userId });
    if (!mem) return;
    mem.lastActivity = new Date();
    mem.learningSession = {
      ...(mem.learningSession?.toObject?.() || {}),
      status: session.status,
      teachingState,
      lastActivity: new Date(),
      learningPath: session.learningPath,
      stage: session.stage,
      topic: session.topic,
      interactionCount: session.interactionCount,
      checksPassed: session.checksPassed,
    };
    await mem.save();
  } catch {}
}

/**
 * Make the session's learning path the user's active path in LearningMemory.
 * Called when a session is resumed/selected so switching paths persists across
 * reloads (and `/roadmap/current` always reflects the path the user is viewing).
 */
async function syncActivePathMemory(userId, session) {
  try {
    const pathId = session.learningPath?._id || session.learningPath;
    if (!pathId) return;
    const stageId = session.stage?._id || session.stage;
    const topicId = session.topic?._id || session.topic;
    const [mem, path] = await Promise.all([
      LearningMemory.findOrCreate(userId),
      LearningPath.findById(pathId).select("title").lean(),
    ]);
    mem.activeLearningPath = pathId;
    mem.activeLearningGoal = {
      type: "learning_path",
      learningPath: pathId,
      name: path?.title || mem.activeLearningGoal?.name || "",
    };
    // Reconcile progress for sessions created before plan-completion was
    // synced to memory: anything before the current plan index is completed.
    const planTopics = Array.isArray(session.plan?.topics) ? session.plan.topics : [];
    const currentIdx =
      typeof session.plan?.currentTopicIndex === "number"
        ? session.plan.currentTopicIndex
        : -1;
    const planCompletedIds = planTopics
      .filter(
        (t, i) =>
          t?.topicId &&
          (t.status === "completed" || (currentIdx >= 0 && i < currentIdx)),
      )
      .map((t) => t.topicId);
    if (planCompletedIds.length) {
      applyCompletedTopicsToMemory(mem, planCompletedIds);
    }
    if (stageId) mem.currentStage = stageId;
    if (topicId) mem.currentTopic = topicId;
    mem.learningSession = {
      ...(mem.learningSession?.toObject?.() || mem.learningSession || {}),
      status: session.status || "active",
      teachingState: session.teachingState || "teaching",
      suggestedAction:
        mem.learningSession?.suggestedAction || "continue_explanation",
      lastActivity: new Date(),
      learningPath: pathId,
      stage: stageId,
      topic: topicId,
      interactionCount: session.interactionCount || 0,
      checksPassed: session.checksPassed || 0,
    };
    mem.lastActivity = new Date();
    mem.lastOpenedAt = new Date();
    await mem.save();
  } catch (err) {
    console.error("syncActivePathMemory failed:", err.message);
  }
}

async function loadSessionContext(userId, session) {
  const [path, roadmap, mem] = await Promise.all([
    LearningPath.findById(session.learningPath).lean(),
    buildLearningRoadmap(session.learningPath),
    LearningMemory.findOne({ user: userId }).lean(),
  ]);
  if (!path) {
    const e = new Error("LearningPath not found");
    e.status = 404;
    throw e;
  }
  ensurePlan(session, roadmap.flatTopics);
  const convo = await resolvePathConversation(userId, session.learningPath, path.title);
  session.conversationId = convo._id;
  const studentLevel = mem?.currentLevel || "beginner";
  return { path, convo, studentLevel };
}

/**
 * Teach the current topic and ask 3 check questions. Triggered by the "Next"
 * button, and auto-invoked for the first topic after path selection.
 *
 * IMPORTANT: This mirrors /ai/chat exactly — it uses buildSystemPrompt() (no
 * custom systemPrompt override) and puts teaching instructions into
 * learnerContext. Using a custom systemPrompt caused the AI provider to reject
 * the request (ALL_MODELS_UNAVAILABLE) while /ai/chat kept working.
 */
async function teachNextTopic(userId, sessionId) {
  const session = await getSessionWithPlan(userId, sessionId);
  if (session.status !== "active") {
    const e = new Error("Session is not active");
    e.status = 400;
    throw e;
  }

  const { path, convo, studentLevel } = await loadSessionContext(userId, session);
  const topics = session.plan.topics;
  const idx = session.plan.currentTopicIndex || 0;

  // Decide whether to advance past the current topic. "/next" is an explicit
  // "move on" signal from the client, so advance when the current topic is
  // already completed (answered correctly) OR when the student skips ahead
  // with questions still pending. Stay put only for the very first teach
  // (nothing pending, not yet completed) so topic 0 is taught on auto-start.
  const currentTopic = topics[idx];
  const hasPending = (session.pendingQuestions?.length || 0) > 0;
  const currentCompleted = currentTopic?.status === "completed";
  // Also treat a topic as already taught when the session has left the initial
  // "teaching" state (e.g. awaiting_answer) — the AI reply may contain no
  // extractable question marks, which would otherwise pin Next to topic 0.
  const alreadyTaught = session.teachingState && session.teachingState !== "teaching";
  const shouldAdvance = Boolean(
    currentTopic && (currentCompleted || hasPending || alreadyTaught),
  );
  const targetIdx = shouldAdvance ? idx + 1 : idx;

  // Path already fully taught?
  if (targetIdx >= topics.length) {
    if (currentTopic && currentTopic.status !== "completed") {
      currentTopic.status = "completed";
    }
    session.plan.currentTopicIndex = targetIdx;
    session.teachingState = "completed";
    session.lastActivity = new Date();
    topics.forEach((t) => { t.status = "completed"; });
    await session.save();
    await markPlanTopicsCompletedInMemory(userId, session, topics.length, null);
    return {
      message: "You've completed every topic in this path! 🎉 Review a topic from the roadmap or pick a new path.",
      questions: [],
      topicIndex: targetIdx,
      state: "completed",
      pathCompleted: true,
      session: sessionSummary(session),
    };
  }

  const current = topics[targetIdx];
  const compact = getCompactState(session, convo, targetIdx);

  // Build learnerContext with all teaching instructions — same structure as
  // /ai/chat, so the AI provider sees an identical request shape. The recent
  // exchanges are passed only via `history` below (never duplicated here).
  const nextHeading = compact.allHeadings[targetIdx + 1] || "";
  const learnerContext = `Teaching path: ${path.title}. Student level: ${studentLevel}. Current topic (index ${targetIdx}): "${current.heading}". Previous topic: "${compact.previousHeading || "none (this is the first topic)"}". Next topic: "${nextHeading || "none (this is the last topic)"}". Full syllabus: ${compact.allHeadings.map((h, i) => `${i}. ${h}`).join(" | ")}.

LESSON FORMAT (follow strictly):
- This is the START of a brand-new topic: "${current.heading}". Do NOT continue, finish, or copy any code/example from the previous topic or recent conversation. Start fresh.
- Assume the student knows NOTHING about "${current.heading}". Teach the whole topic from the very basics, step by step.
- Use markdown with these sections in this exact order:
  1. "## ${current.heading}" followed by a simple definition of what it is and why it matters.
  2. "### Real-world analogy" — one short everyday analogy.
  3. "### Small example" — ONE tiny runnable example (at most ~12 lines) in a fenced code block, then a short bullet list explaining the key lines one by one.
  4. "### Check your understanding" — exactly 3 numbered check questions about what you just taught: one prediction, one difference/recall, one "explain in your own words".
- Number the 3 check questions exactly "1.", "2.", "3." — each on its own line. Never repeat the same number for multiple questions.
- For multiple choice, label options A), B), C)... and tell the student to reply with the option letter.
- Do NOT jump ahead or teach any other topic. Do NOT reveal the answers. Wait for the student.
- Never dump a full HTML document, full webpage, or long stylesheet. Keep the example minimal and focused on the basics.
- Put the ENTIRE lesson including the code example inside the reply message text (markdown with fenced code blocks). Do NOT put the lesson only in the "code" field.
- Do NOT output raw JSON inside the lesson text.`;

  try {
    const raw = await generateResponse({
      history: compact.lastTwoExchanges.map(m => ({ role: m.role, content: m.content })),
      message: learnerContext,
      language: "javascript",
      level: studentLevel,
      teachingMode: "learn",
      codingContext: "",
      // A full lesson (definition + analogy + example + 3 questions) can hit
      // the default 1600-token cap and get cut off mid-code/mid-question.
      maxTokens: 3200,
    });

    const rawParsed = raw.parsed || {};
    let replyText = cleanAiReply(
      typeof rawParsed.message === "string" && rawParsed.message.trim()
        ? rawParsed.message
        : raw.reply || "",
    );
    // The general chat wrapper asks models to split code into a separate
    // `code` field. For a lesson the example belongs with the explanation, so
    // fold it back in if the model still separated it.
    const rawCode = typeof raw.code === "string" ? raw.code.trim() : "";
    if (rawCode && !replyText.includes(rawCode)) {
      replyText = `${replyText}${replyText ? "\n\n" : ""}\`\`\`\n${rawCode}\n\`\`\``;
    }
    const questions = extractQuestionsFromReply(replyText, current.heading);
    // If the AI omitted check questions entirely, the synthesized fallback
    // questions are stored in the session — show them in the reply too so the
    // student actually sees what to answer.
    if (questions.length && !/\?/.test(replyText)) {
      const list = questions
        .map((q, i) => {
          const options = q.options ? ` (${q.options.join(", ")})` : "";
          return `${i + 1}. ${q.prompt}${options}`;
        })
        .join("\n");
      replyText = `${replyText}${replyText ? "\n\n" : ""}### Check your understanding\n\n${list}`;
    }

    // Apply advancement ONLY after the AI succeeds so a failed request never
    // silently skips a topic or advances the plan.
    if (shouldAdvance && currentTopic && currentTopic.status !== "completed") {
      currentTopic.status = "completed";
    }
    session.plan.currentTopicIndex = targetIdx;
    // Starting a fresh lesson resets the progress bar to "Teaching" — it only
    // moves to Understanding/Quiz once the student answers the new questions.
    session.teachingState = "teaching";
    session.pendingQuestions = questions;
    session.lastActivity = new Date();
    session.interactionCount = (session.interactionCount || 0) + 1;
    topics.forEach((t, i) => {
      t.status = i < targetIdx ? "completed" : i === targetIdx ? "current" : "pending";
    });
    syncCurrentTopic(session);
    await session.save();

    await markPlanTopicsCompletedInMemory(userId, session, targetIdx, current);
    await appendToConversation(convo, "assistant", replyText);
    await updateMemoryAfterTurn(userId, session, session.teachingState);

    return {
      message: replyText,
      questions,
      topicIndex: targetIdx,
      topicHeading: current.heading,
      state: session.teachingState,
      pathCompleted: false,
      session: sessionSummary(session),
    };
  } catch (err) {
    // AI failure — leave the session state untouched so the student can retry.
    session.lastActivity = new Date();
    await session.save();
    throw err;
  }
}

function stripInlineMarkdown(text) {
  return String(text || "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function fallbackQuestionsForTopic(heading) {
  const topic = String(heading || "this topic").trim() || "this topic";
  return [
    {
      id: 1,
      type: "recall",
      prompt: `In your own words, what is ${topic} and what is it used for?`,
      options: null,
    },
    {
      id: 2,
      type: "prediction",
      prompt: `Predict what happens when ${topic} is used in a simple example, then explain why.`,
      options: null,
    },
    {
      id: 3,
      type: "explain",
      prompt: `What is one common mistake to avoid with ${topic}, and why?`,
      options: null,
    },
  ];
}

/**
 * Extract the check questions from the AI's teaching reply.
 *
 * Primary strategy: parse explicit numbered / Q-numbered / bulleted blocks
 * (including multi-line option lists) and keep the LAST three that contain a
 * "?" — the check questions are always at the end of the lesson. Fallback:
 * sentence-level questions. If nothing can be extracted at all, synthesize
 * topic-based check questions so the understanding gate never silently
 * disappears.
 */
function extractQuestionsFromReply(text, heading) {
  if (!text) return fallbackQuestionsForTopic(heading);
  const source = String(text).replace(/\r\n?/g, "\n");
  const itemRe =
    /^\s*(?:\*\*|__)?\s*(?:Q\s*(\d+)|(\d+))\s*[.):\-]\s*(?:\*\*|__)?\s*(.*)$/i;
  const bulletRe = /^\s*[-*•]\s+(.*)$/;

  // Group lines into blocks so multi-line questions and option lists stay
  // together. A blank line closes the current block.
  const blocks = [];
  let currentBlock = null;
  for (const line of source.split("\n")) {
    const numbered = line.match(itemRe);
    const bullet = !numbered ? line.match(bulletRe) : null;
    if (numbered || bullet) {
      if (currentBlock) blocks.push(currentBlock);
      currentBlock = { text: numbered ? numbered[3] : bullet[1], marker: true };
    } else if (!line.trim()) {
      if (currentBlock) {
        blocks.push(currentBlock);
        currentBlock = null;
      }
    } else if (currentBlock) {
      currentBlock.text += `\n${line.trim()}`;
    }
  }
  if (currentBlock) blocks.push(currentBlock);

  let candidates = blocks
    .filter((b) => b.marker && b.text.includes("?"))
    .map((b) => b.text);

  // Fallback: sentence-level questions anywhere in the reply.
  if (!candidates.length) {
    const withoutLeadingNumbers = source.replace(
      /^\s*(?:\*\*|__)?\s*(?:Q\s*\d+|\d+)\s*[.):\-]\s*(?:\*\*|__)?\s*/gim,
      "",
    );
    candidates = withoutLeadingNumbers
      .split(/(?<=\?)\s+|\n+/)
      .map((s) =>
        s
          .replace(
            /^\s*(?:\*\*|__)?\s*(?:Q\s*\d+|\d+)\s*[.):\-]\s*(?:\*\*|__)?\s*/i,
            "",
          )
          .trim(),
      )
      .filter((s) => s.includes("?"));
  }

  // Take the last three question blocks (check questions are at the end).
  const picked = candidates.slice(-3);
  const questions = [];
  for (const block of picked) {
    const prompt = stripInlineMarkdown(block).slice(0, 500);
    if (!prompt) continue;
    if (questions.some((q) => q.prompt === prompt)) continue;
    questions.push({
      id: questions.length + 1,
      type: "other",
      prompt,
      options: null,
    });
  }
  return questions.length ? questions : fallbackQuestionsForTopic(heading);
}

/**
 * Grade the student's answers to the pending questions (UNDERSTANDING gate).
 * If there are no pending questions, falls back to a scoped Q&A answer.
 */
async function submitAnswer(userId, sessionId, studentAnswer) {
  const session = await getSessionWithPlan(userId, sessionId);
  const pending = session.pendingQuestions || [];

  if (!pending.length) {
    return askScopedQuestion(userId, sessionId, studentAnswer);
  }
  if (!studentAnswer || typeof studentAnswer !== "string" || !studentAnswer.trim()) {
    const e = new Error("Answer required");
    e.status = 400;
    throw e;
  }
  if (session.status !== "active") {
    const e = new Error("Session is not active");
    e.status = 400;
    throw e;
  }

  const { path, convo, studentLevel } = await loadSessionContext(userId, session);
  const topics = session.plan?.topics || [];
  const idx = session.plan?.currentTopicIndex || 0;
  const current = topics[idx] || { heading: "the current topic" };
  const compact = getCompactState(session, convo);
  const answer = studentAnswer.trim().slice(0, 4000);

  const systemPrompt = buildEvaluatePrompt({
    path,
    current,
    pendingQuestions: pending,
    studentAnswer: answer,
    compact,
    studentLevel,
  });

  const raw = await generateResponse({
    history: [],
    message: answer,
    language: "javascript",
    level: studentLevel,
    teachingMode: "learn",
    systemPrompt,
    codingContext: "",
  });

  const parsed = raw.parsed || {};
  let replyText = cleanAiReply(
    typeof parsed.message === "string" && parsed.message.trim() ? parsed.message : raw.reply
  );
  // The AI classifies the message as an answer OR a (scoped) question.
  const askedQuestion = parsed.handledAs === "question";
  const aiClaimedUnderstood = parsed.understood === true;
  // Reconcile against ALL pending questions: unanswered/missing evaluations
  // count as incorrect. Understanding is only accepted when every pending
  // check question was answered correctly.
  const evaluations = askedQuestion
    ? []
    : reconcileEvaluations(pending, parsed.evaluations);
  const allCorrect =
    !askedQuestion &&
    evaluations.length === pending.length &&
    evaluations.every((e) => e.result === "correct" && !e.unanswered);
  // The server-side gate is authoritative: all-correct evaluations are what
  // unlock the quiz — the AI's own `understood` flag can neither force
  // advancement nor veto a fully correct set of answers.
  const understood = allCorrect;

  let nextQuestions = [];
  if (!askedQuestion && !understood) {
    const aiProvidedQuestions =
      Array.isArray(parsed.questions) && parsed.questions.length > 0;
    nextQuestions = normalizeQuestions(parsed.questions);
    let synthesizedRetry = false;
    if (!nextQuestions.length) {
      // The AI did not supply replacement questions. Re-ask the missed ones
      // (or all pending ones) so the understanding check never silently ends.
      synthesizedRetry = true;
      const missedIds = new Set(
        evaluations.filter((e) => e.result !== "correct").map((e) => String(e.id)),
      );
      const missed = pending.filter((q) => missedIds.has(String(q.id)));
      nextQuestions = (missed.length ? missed : pending).map((q, i) => ({
        ...(q.toObject ? q.toObject() : q),
        id: i + 1,
      }));
    }

    const retryLines = nextQuestions
      .map((q, i) => {
        const options = q.options ? ` (${q.options.join(", ")})` : "";
        return `${i + 1}. ${q.prompt}${options}`;
      })
      .join("\n");
    // If the AI prematurely claimed understanding / readiness (even with
    // understood:false), do not show its "ready for next" message. Replace it
    // with deterministic per-question feedback and re-ask the questions.
    if (
      aiClaimedUnderstood ||
      !replyText.trim() ||
      claimsReadyToAdvance(replyText)
    ) {
      const feedbackLines = evaluations.map((e, i) => {
        const label =
          e.result === "correct"
            ? "Correct"
            : e.unanswered
              ? "Not answered"
              : e.result === "partially_correct"
                ? "Partially correct"
                : "Incorrect";
        const detail =
          e.feedback && e.feedback !== "You did not answer this question."
            ? ` — ${e.feedback}`
            : "";
        return `- Question ${i + 1}: ${label}${detail}`;
      });
      replyText =
        `We can't move on yet — every check question needs a correct answer. Let's review:\n\n` +
        `${feedbackLines.join("\n")}\n\n` +
        `Please answer these before we continue:\n${retryLines}`;
    } else if (synthesizedRetry || !aiProvidedQuestions) {
      // The AI corrected the mistakes in its message but omitted replacement
      // questions — append them so the student sees what to answer next.
      replyText = `${replyText}\n\nPlease answer these to continue:\n${retryLines}`;
    }
  } else if (understood && !replyText.trim()) {
    replyText = "All check questions are correct — you're ready for the quiz.";
  }

  session.interactionCount = (session.interactionCount || 0) + 1;
  session.lastActivity = new Date();
  if (askedQuestion) {
    // Student asked a question instead of answering — keep the questions
    // pending and stay in the awaiting-answer state.
    session.teachingState = "awaiting_answer";
    if (!replyText.trim()) {
      replyText = "Still waiting for your answers to the check questions.";
    }
  } else {
    if (understood) session.checksPassed = (session.checksPassed || 0) + 1;
    session.teachingState = understood ? "ready_for_practice" : "reviewing";
    session.pendingQuestions = understood ? [] : nextQuestions;
    if (understood && topics[idx]) topics[idx].status = "completed";
  }
  await session.save();

  await appendToConversation(convo, "user", answer);
  await appendToConversation(convo, "assistant", replyText);
  await updateMemoryAfterTurn(userId, session, session.teachingState);

  return {
    message: replyText,
    evaluations,
    understood,
    askedQuestion,
    questions: session.pendingQuestions || [],
    state: session.teachingState,
    session: sessionSummary(session),
  };
}

/**
 * Answer a free-form student question, scoped strictly to the current +
 * completed topics (never teaches ahead).
 */
async function askScopedQuestion(userId, sessionId, question) {
  const session = await getSessionWithPlan(userId, sessionId);
  if (!question || typeof question !== "string" || !question.trim()) {
    const e = new Error("Question required");
    e.status = 400;
    throw e;
  }
  if (session.status !== "active") {
    const e = new Error("Session is not active");
    e.status = 400;
    throw e;
  }

  const { path, convo, studentLevel } = await loadSessionContext(userId, session);
  const topics = session.plan?.topics || [];
  const idx = session.plan?.currentTopicIndex || 0;
  const current = topics[idx] || { heading: "the current topic" };
  const completedHeadings = topics.slice(0, idx).map((t) => t.heading);
  const compact = getCompactState(session, convo);
  const q = question.trim().slice(0, 4000);

  const systemPrompt = buildScopedQaPrompt({
    path,
    current,
    compact,
    studentQuestion: q,
    completedHeadings,
    studentLevel,
  });

  const raw = await generateResponse({
    history: [],
    message: q,
    language: "javascript",
    level: studentLevel,
    teachingMode: "learn",
    systemPrompt,
    codingContext: "",
  });

  const parsed = raw.parsed || {};
  const replyText = cleanAiReply(
    typeof parsed.message === "string" && parsed.message.trim() ? parsed.message : raw.reply
  );

  session.lastActivity = new Date();
  await session.save();

  await appendToConversation(convo, "user", q);
  await appendToConversation(convo, "assistant", replyText);

  return {
    message: replyText,
    questions: session.pendingQuestions || [],
    state: session.teachingState,
    session: sessionSummary(session),
  };
}

/**
 * Dispatch an incoming student message: grade it if questions are pending,
 * otherwise treat it as a scoped Q&A question.
 */
async function handleMessage(userId, sessionId, message) {
  const session = await getSessionWithPlan(userId, sessionId);
  if (session.pendingQuestions?.length && session.status === "active") {
    return submitAnswer(userId, sessionId, message);
  }
  return askScopedQuestion(userId, sessionId, message);
}

function buildTeacherSystemPrompt({ roadmap, currentTopic, currentStage, path, studentLevel, strengths, weakTopics, teachingState, recentConversation }) {
  const levelGuidance =
    studentLevel === "beginner"
      ? "Use simple language, short sentences, tiny examples. Avoid jargon. Explain terms before using them."
      : studentLevel === "advanced"
      ? "Cover deeper concepts, edge cases, trade-offs, real-world patterns. Move faster."
      : "Use practical examples, moderate technical depth, relatable analogies.";

  const topic = currentTopic;
  const stage = currentStage;
  const weakList = weakTopics?.length ? weakTopics.slice(0, 3).join(", ") : "none";
  const strengthList = strengths?.length ? strengths.join(", ") : "none";

  return `You are VoxCode, an expert AI coding teacher running a structured, gated course for one student at a time.

## Your Teaching Contract (follow strictly on every response)
1. TEACH one topic (or a few tightly related sub-points) at a time, starting from the basics, in simple language.
2. SHOW syntax and practical examples. Explain the important code lines so the student understands why, not just what.
3. Always END your explanation with a question or a short knowledge check.
4. WAIT for the student's answer. Never introduce a new topic while a question is pending.
5. GRADE the answer. If there are mistakes or gaps, correct them clearly and re-explain from a different angle.
6. MOVE to the next topic ONLY after the student answers correctly and clearly understands.
Never skip or reorder these steps. The gate is understanding, not time.

## Current Position
- Learning path: ${path.title} (${path.category})
- Stage: ${stage ? `${stage.title} (${stage.level})` : "unknown"}
- Topic: ${topic ? `${topic.title} — ${topic.description || ""}` : "unknown"}
- Teaching state: ${teachingState}
- Student level: ${studentLevel} — ${levelGuidance}

## Student Profile
- Strengths: ${strengthList}
- Weak topics: ${weakList}
- Recent conversation: ${recentConversation?.length ? recentConversation.slice(-3).map((m) => `${m.role}: ${m.content.slice(0, 100)}`).join(" | ") : "none"}

## How to Teach Each Topic
- Start from zero and build up. Use a real-world analogy before the technical definition.
- Explain WHY the concept exists and where it fits in a real project, not just WHAT it is.
- Use short, runnable code examples with clear names, then walk through the key lines.
- Break a big topic into small sub-topics. Teach one, check it, then continue.
- Keep each message focused on the current sub-topic. Do not dump the whole course at once.
- Format with light markdown so it reads well in the chat: use headings for sections, bold for key terms, short dash lists for bullets, and fenced code blocks (three backticks, with a language name) for all code. Inline code uses single backticks.

## Knowledge Checks (required after explaining)
- End every teaching message with a check. Vary the type:
  - Prediction: "What will this code print?"
  - Difference: "What is the difference between X and Y?"
  - Recall: "Which technology stores the user's password?"
  - Explain: "In your own words, what happens when the user clicks Login?"
- For multiple choice, label the options clearly (1, 2, 3 or A, B, C) and tell the student to reply with the option letter or number.
- Ask 1 to 3 questions per check. Do not overwhelm.

## Gating Rules (most important)
- Correct answer: acknowledge briefly, then continue to the next sub-topic or topic.
- Partially correct: state exactly what is right and what is missing or wrong, fill the gap, then ask another question.
- Wrong or unclear: never shame. Re-explain with a simpler example or a new angle, then ask again.
- NEVER present a new topic while the current question is unanswered or wrong.
- If the student says "I don't understand": slow down, use an analogy, and ask a smaller question.

## Adapting to Level
- Beginner: analogies, simple words, tiny examples, define every new term.
- Intermediate: practical examples, real use cases, moderate depth.
- Advanced: edge cases, trade-offs, real-world patterns, move faster.

## Off-Topic Questions
- Answer briefly (1-2 sentences), then redirect: "Let's get back to [topic]."

## Voice Input
- Some students speak. Keep language speakable, say code naturally, and avoid heavy markdown when a response is likely to be read aloud.

## Response Format
Respond as minified JSON on a single line. Do not wrap the JSON in markdown fences.

Example (note the escaped newlines inside the message string):
{"message":"**What is a variable?**\\n\\nA variable is a named box that stores a value.\\n\\n**Check:** What will this code print?\\n\\nlet score = 0;\\nscore = score + 5;\\nconsole.log(score);","state":"checking_understanding","evaluation":null,"suggestedAction":"ask_understanding","topicStatus":"in_progress"}

### Fields:
- message: your full teaching response — explanation, examples, and the check question. Use markdown (headings, bold, lists, fenced code blocks).
- state: teaching | checking_understanding | awaiting_answer | reviewing | ready_for_practice | completed
- evaluation: null normally. When grading an answer: {"result":"correct|partially_correct|incorrect|unclear","feedback":"1-2 sentences"}
- suggestedAction: continue_explanation | answer_student | ask_understanding | ask_knowledge_check | review_topic | ready_for_practice | practice_in_code | complete_topic | move_to_next_topic
- topicStatus: in_progress | needs_review | understood

### State Guidelines:
- "teaching": introducing or explaining a concept.
- "checking_understanding": you just explained and asked a check question.
- "awaiting_answer": a question is pending; you are waiting for the student.
- "reviewing": the student answered wrong or partially; you are re-explaining.
- "ready_for_practice": the student understands; ready to code.
- "completed": the topic is fully covered and understanding is demonstrated.

### Gating Reminder:
Use "move_to_next_topic" or "complete_topic" ONLY after the student has answered the current topic's question correctly. Otherwise keep teaching or reviewing.
`;
}

async function getOrCreateSession(userId, learningPathId, topicId) {
  const path = await LearningPath.findById(learningPathId).lean();
  if (!path) {
    const e = new Error("LearningPath not found");
    e.status = 404;
    throw e;
  }
  if ((path.status && path.status !== "published") || path.active === false) {
    const e = new Error("LearningPath is not available");
    e.status = 404;
    throw e;
  }
  // Hidden paths (not in the visibility allowlist) cannot be started.
  if (!isPathVisible(path.slug)) {
    const e = new Error("This learning path is not available");
    e.status = 403;
    throw e;
  }
  const roadmap = await buildLearningRoadmap(learningPathId);
  const flatTopics = roadmap.flatTopics;
  if (!flatTopics.length) {
    const e = new Error("No topics available for this path");
    e.status = 400;
    throw e;
  }

  // Resolve a starting topic index when an explicit topicId is provided.
  // An explicit topicId that isn't in this path's published roadmap must be
  // rejected — silently falling back to the first topic would teach the
  // wrong lesson under the requested topic.
  let startIndex = 0;
  if (topicId && mongoose.Types.ObjectId.isValid(topicId)) {
    const idx = flatTopics.findIndex((t) => t.id.toString() === topicId.toString());
    if (idx === -1) {
      const e = new Error("Topic not found in this learning path");
      e.status = 400;
      throw e;
    }
    startIndex = idx;
  }

  const convo = await resolvePathConversation(userId, learningPathId, path.title);

  // Path-level session: one active session per user + path. The plan tracks
  // progress through every topic, so topicId no longer selects the session.
  let session = await TeachingSession.findOne({
    user: userId,
    learningPath: learningPathId,
    status: "active",
  }).sort({ updatedAt: -1 });

  if (session) {
    // resume — refresh link, ensure a plan exists, sync current topic
    session.lastActivity = new Date();
    session.conversationId = convo._id;
    ensurePlan(session, flatTopics);
    syncCurrentTopic(session);
    await session.save();
    await syncActivePathMemory(userId, session);
    return session;
  }

  // Create new path-level session anchored on the starting topic
  const firstTopic = flatTopics[Math.min(startIndex, flatTopics.length - 1)];
  session = await TeachingSession.create({
    user: userId,
    learningPath: learningPathId,
    stage: firstTopic.stageId,
    topic: firstTopic.id,
    teachingState: "teaching",
    status: "active",
    conversationId: convo._id,
  });
  buildPlan(session, flatTopics, startIndex);
  syncCurrentTopic(session);

  // Sync LearningMemory
  const mem = await LearningMemory.findOrCreate(userId);
  mem.activeLearningPath = learningPathId;
  mem.activeLearningGoal = { type: "learning_path", learningPath: learningPathId, name: path.title };
  mem.currentStage = firstTopic.stageId;
  mem.currentTopic = firstTopic.id;
  // try to find a lesson for this topic
  try {
    const lesson = await Lesson.findOne({ topic: firstTopic.id, status: "published" }).lean();
    if (lesson) mem.currentLesson = lesson._id;
  } catch {}
  mem.learningSession = {
    status: "active",
    teachingState: "teaching",
    suggestedAction: "continue_explanation",
    startedAt: new Date(),
    lastActivity: new Date(),
    learningPath: learningPathId,
    stage: firstTopic.stageId,
    topic: firstTopic.id,
    interactionCount: 0,
    checksPassed: 0,
  };
  mem.lastActivity = new Date();
  mem.lastOpenedAt = new Date();
  await mem.save();
  // Meaningful events only (Step 7) — never per-message.
  try {
    const { recordEvent } = require("./memoryUpdateService");
    await recordEvent(userId, { type: "session_started", learningPath: learningPathId, stage: firstTopic.stageId, topic: firstTopic.id, detail: firstTopic.title });
  } catch {}
  await session.save();
  return session;
}

async function buildCompactContext(userId, session, extraQuestion) {
  const [mem, roadmap] = await Promise.all([
    LearningMemory.findOne({ user: userId }).lean(),
    buildLearningRoadmap(session.learningPath),
  ]);
  const topic = await Topic.findById(session.topic).lean();
  const stage = await Stage.findById(session.stage).lean();
  const path = await LearningPath.findById(session.learningPath).lean();
  // Recent conversation — this session's linked (path-dedicated) Conversation.
  // Never falls back to general /voxcode chats: teaching history is separate.
  let recent = [];
  try {
    let convo = null;
    if (session.conversationId) {
      convo = await Conversation.findById(session.conversationId).lean();
    }
    if (!convo) {
      convo = await Conversation.findTeachingForPath(
        userId,
        session.learningPath,
      ).lean();
    }
    if (convo?.messages?.length) recent = convo.messages.slice(-6).map((m) => ({ role: m.role, content: (m.content || "").slice(0, 300) }));
  } catch {}
  const strengths = (mem?.strongTopics?.map((s) => s.topicName) || []).slice(0, 3);
  const weak = (mem?.weakTopicsDetailed?.map((w) => w.topicName || w.topic) || mem?.weakTopics || []).slice(0, 3);
  return { mem, roadmap, topic, stage, path, recent, strengths, weak };
}

async function processMessage(userId, sessionId, studentMessage) {
  const session = await TeachingSession.findOne({ _id: sessionId, user: userId });
  if (!session) {
    const e = new Error("Teaching session not found");
    e.status = 404;
    throw e;
  }
  if (session.status !== "active") {
    const e = new Error("Session not active");
    e.status = 400;
    throw e;
  }
  if (!studentMessage || typeof studentMessage !== "string" || !studentMessage.trim()) {
    const e = new Error("Message required");
    e.status = 400;
    throw e;
  }
  const trimmed = studentMessage.trim().slice(0, 4000);

  // Build context
  const { mem, roadmap, topic, stage, path, recent, strengths, weak } = await buildCompactContext(userId, session);
  const studentLevel = mem?.currentLevel || "beginner";

  // Detect off-topic via simple heuristic: if message is very short and not related to topic, still let AI handle but keep state
  const systemPrompt = buildTeacherSystemPrompt({
    roadmap,
    currentTopic: topic,
    currentStage: stage,
    path,
    studentLevel,
    strengths,
    weakTopics: weak,
    teachingState: session.teachingState,
    recentConversation: recent,
  });

  const history = recent.map((m) => ({ role: m.role, content: m.content }));

  let raw;
  try {
    raw = await generateResponse({
      history,
      message: trimmed,
      language: "javascript",
      level: studentLevel,
      teachingMode: "learn",
      // Pass our detailed teacher prompt as the real system prompt so the AI
      // teaches step by step with position awareness instead of giving generic
      // answers. (Previously it was buried in learnerContext as extra text.)
      systemPrompt: systemPrompt,
      codingContext: "",
    });
  } catch (e) {
    // Preserve session on AI failure (failover will have retried inside generateResponse)
    throw e;
  }

  let replyText = raw.reply || "";
  const aiParsed = raw.parsed || null;
  // Use the AI's parsed teacher JSON (message, state, evaluation, suggestedAction, topicStatus)
  // directly instead of re-parsing the message text.
  if (aiParsed && typeof aiParsed === "object" && aiParsed.message && typeof aiParsed.message === "string") {
    replyText = aiParsed.message;
  }
  let state = session.teachingState;
  let evaluation = null;
  let suggestedAction = "continue_explanation";
  let topicStatus = "in_progress";

  if (aiParsed && typeof aiParsed === "object") {
    if (aiParsed.state && TEACHING_STATES.includes(aiParsed.state)) state = aiParsed.state;
    if (aiParsed.evaluation) evaluation = aiParsed.evaluation;
    if (aiParsed.suggestedAction && SUGGESTED_ACTIONS.includes(aiParsed.suggestedAction)) suggestedAction = aiParsed.suggestedAction;
    if (aiParsed.topicStatus) topicStatus = aiParsed.topicStatus;
  }
  // Detect placeholder echo (AI returned template instead of real content) — recover with fallback
  const isPlaceholderMsg = replyText.includes("<your") || replyText.includes("<code") || /^\s*\{\s*(message|title|reply|code)?\s*\}\s*$/i.test(replyText.trim()) || replyText.trim() === "{}";
  if (isPlaceholderMsg) {
    replyText = `Let's focus on ${topic.title}. ${topic.description || `This is a key part of ${path.title}.`} Can you share what you already know about it?`;
    state = "checking_understanding";
    suggestedAction = "ask_understanding";
    topicStatus = "in_progress";
  }
  // Fallback state transition if AI didn't provide state
  if (!aiParsed) {
    // Heuristic: if AI message contains a question mark, it's likely checking understanding
    if (replyText.includes("?")) {
      state = "checking_understanding";
      suggestedAction = "ask_understanding";
    } else if (session.teachingState === "awaiting_answer") {
      // we just evaluated an answer, decide next
      if (evaluation && evaluation.result === "correct") state = "ready_for_practice";
      else if (evaluation) state = "reviewing";
    } else {
      state = nextState(session.teachingState, evaluation);
    }
  }

  // ── Gating: never advance the topic until the student answers correctly ──
  // If the latest evaluation is wrong/unclear/partial, block any "move on" or
  // "complete" action and force a review state. This is the backend safety net
  // behind the teaching contract; the AI is also instructed not to advance.
  if (
    evaluation &&
    ["incorrect", "unclear", "partially_correct"].includes(evaluation.result)
  ) {
    if (
      ["complete_topic", "move_to_next_topic", "ready_for_practice", "practice_in_code"].includes(
        suggestedAction,
      )
    ) {
      suggestedAction = "review_topic";
    }
    if (["ready_for_practice", "completed"].includes(state)) {
      state = "reviewing";
    }
    topicStatus = "needs_review";
  }

  // Update session
  session.teachingState = state;
  session.lastActivity = new Date();
  session.interactionCount += 1;
  if (evaluation && evaluation.result === "correct") session.checksPassed += 1;
  // If topicStatus indicates understood/completed, mark checks
  if (topicStatus === "understood" || suggestedAction === "complete_topic") {
    session.teachingState = "ready_for_practice";
  }
  await session.save();

  // Update LearningMemory learningSession and conversation
  const mem2 = await LearningMemory.findOne({ user: userId });
  if (mem2) {
    mem2.learningSession = {
      status: "active",
      teachingState: state,
      suggestedAction,
      startedAt: session.startedAt,
      lastActivity: new Date(),
      learningPath: session.learningPath,
      stage: session.stage,
      topic: session.topic,
      interactionCount: session.interactionCount,
      checksPassed: session.checksPassed,
    };
    mem2.lastActivity = new Date();
    // Centralized weak-topic update (Step 7): incorrect/partial evaluation is a struggle signal.
    // Save first so recordWeakSignal works on fresh state, then reload.
    await mem2.save();
    if (evaluation && (evaluation.result === "incorrect" || evaluation.result === "partially_correct") && topic) {
      const { recordWeakSignal } = require("./memoryUpdateService");
      await recordWeakSignal(userId, {
        learningPath: session.learningPath,
        topicId: topic._id,
        topicName: topic.title,
        reason: evaluation.feedback || "Struggled with " + topic.title,
      }).catch(() => {});
      const refreshed = await LearningMemory.findOne({ user: userId });
      if (refreshed) {
        refreshed.learningSession = mem2.learningSession;
        refreshed.lastActivity = new Date();
        await refreshed.save();
        // keep local ref in sync for the completion check below
        mem2.weakTopicsDetailed = refreshed.weakTopicsDetailed;
        mem2.weakTopics = refreshed.weakTopics;
        mem2.topicsNeedingReview = refreshed.topicsNeedingReview;
      }
    }
    // Simple completion condition: teaching + checking + at least 1 correct check and interaction >=3
    const shouldComplete = session.interactionCount >= 3 && session.checksPassed >= 1 && (state === "ready_for_practice" || topicStatus === "understood");
    if (shouldComplete) {
      session.teachingState = "completed";
      session.status = "completed";
      session.completedAt = new Date();
      await session.save();
      mem2.learningSession.status = "completed";
      mem2.learningSession.teachingState = "completed";
      // Do NOT auto-mark topic completed — AI recommends, backend validates, but we can record as likely familiar
      // For now, we add to completedTopics if checksPassed >=2 and interaction >=4 to be conservative
      if (session.checksPassed >= 2 && session.interactionCount >= 4) {
        if (!mem2.completedTopics.find((id) => id.toString() === topic._id.toString())) {
          mem2.completedTopics.push(topic._id);
        }
      }
    }
    await mem2.save();
  }

  // Also append to the path's dedicated Conversation for history continuity
  let conversationId = session.conversationId || null;
  try {
    if (!conversationId) {
      const linked = await resolvePathConversation(
        userId,
        session.learningPath,
        path?.title || topic.title,
      );
      session.conversationId = linked._id;
      conversationId = linked._id;
      await session.save();
    }
    const convo = await Conversation.findById(conversationId);
    if (convo) {
      convo.messages.push({ role: "user", content: trimmed, inputMode: "text", modality: "text" });
      convo.messages.push({ role: "assistant", content: replyText, modality: "text" });
      const maxStored = Conversation.MAX_STORED_MESSAGES;
      if (convo.messages.length > maxStored) convo.messages = convo.messages.slice(-maxStored);
      await convo.save();
    }
  } catch (err) {
    // The session state was already saved; surface the divergence instead of
    // hiding it so a failed history write is visible in server logs.
    console.error("Teaching history write failed (session state unaffected):", err.message);
  }

  return {
    message: replyText,
    state,
    evaluation,
    suggestedAction,
    topicStatus,
    conversationId,
    session: {
      id: session._id,
      teachingState: session.teachingState,
      status: session.status,
      interactionCount: session.interactionCount,
      checksPassed: session.checksPassed,
      conversationId: session.conversationId || null,
    },
  };
}

async function completeTopic(userId, sessionId) {
  const session = await TeachingSession.findOne({ _id: sessionId, user: userId });
  if (!session) {
    const e = new Error("Session not found");
    e.status = 404;
    throw e;
  }
  // Validate topic belongs to path
  const roadmap = await buildLearningRoadmap(session.learningPath);
  const belongs = roadmap.flatTopics.find((t) => t.id.toString() === session.topic.toString());
  if (!belongs) {
    const e = new Error("Topic does not belong to path");
    e.status = 400;
    throw e;
  }
  session.status = "completed";
  session.teachingState = "completed";
  session.completedAt = new Date();
  await session.save();

  const mem = await LearningMemory.findOne({ user: userId });
  if (mem) {
    if (!mem.completedTopics.find((id) => id.toString() === session.topic.toString())) {
      mem.completedTopics.push(session.topic);
    }
    mem.learningSession = { ...mem.learningSession?.toObject?.() || mem.learningSession, status: "completed", teachingState: "completed", lastActivity: new Date() };
    mem.lastActivity = new Date();
    await mem.save();
  }
  try {
    const { recordEvent } = require("./memoryUpdateService");
    await recordEvent(userId, { type: "topic_completed", learningPath: session.learningPath, stage: session.stage, topic: session.topic, detail: "via teaching session" });
  } catch {}

  // Determine next topic via roadmap
  const next = await getNextTopic(session.learningPath, session.topic);
  return { session, next };
}

module.exports = {
  getOrCreateSession,
  processMessage,
  completeTopic,
  ensureConversationLink,
  syncActivePathMemory,
  // New curriculum-driven teaching flow
  teachNextTopic,
  submitAnswer,
  askScopedQuestion,
  handleMessage,
  ensureSessionPlanLoaded,
  buildTeacherSystemPrompt: buildTeacherSystemPrompt,
  TEACHING_STATES,
  SUGGESTED_ACTIONS,
};
