const LearningMemory = require("../models/LearningMemory");
const TeachingSession = require("../models/TeachingSession");
const LearningPath = require("../models/LearningPath");
const Stage = require("../models/Stage");
const Topic = require("../models/Topic");
const { Lesson } = require("../models/Course");
const { buildLearningRoadmap, getPosition, getNextTopic } = require("./roadmapService");
const { generateResponse } = require("./aiService");
const Conversation = require("../models/Conversation");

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

function buildTeacherSystemPrompt({ roadmap, currentTopic, currentStage, path, studentLevel, strengths, weakTopics, teachingState, recentConversation, assessment }) {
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
  const assessmentInfo = assessment?.completed
    ? `Initial level: ${assessment.level || "unknown"}. Strengths: ${assessment.strengths?.join(", ") || "none"}.`
    : "";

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
${assessmentInfo}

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
  let topic = null;
  let stage = null;
  if (topicId) {
    topic = await Topic.findById(topicId).lean();
    if (!topic) {
      const e = new Error("Topic not found");
      e.status = 404;
      throw e;
    }
    stage = await Stage.findById(topic.stage).lean();
    if (!stage || !stage.learningPath || stage.learningPath.toString() !== learningPathId.toString()) {
      const e = new Error("Topic does not belong to this learning path");
      e.status = 400;
      throw e;
    }
    if ((topic.status && topic.status !== "published") || (stage.status && stage.status !== "published")) {
      const e = new Error("Topic is not available in published roadmap");
      e.status = 400;
      throw e;
    }
    const roadmap = await buildLearningRoadmap(learningPathId);
    if (!roadmap.flatTopics.some((t) => t.id.toString() === topic._id.toString())) {
      const e = new Error("Topic is not available in published roadmap");
      e.status = 400;
      throw e;
    }
  } else {
    // No topic provided — use student's current or roadmap first
    const mem = await LearningMemory.findOne({ user: userId }).lean();
    if (mem?.currentTopic) {
      topic = await Topic.findById(mem.currentTopic).lean();
      if (topic) stage = await Stage.findById(topic.stage).lean();
    }
    if (!topic) {
      const roadmap = await buildLearningRoadmap(learningPathId);
      if (roadmap.flatTopics.length > 0) {
        const first = roadmap.flatTopics[0];
        topic = await Topic.findById(first.id).lean();
        stage = await Stage.findById(topic.stage).lean();
      }
    }
  }
  if (!topic) {
    const e = new Error("No topic available for this path");
    e.status = 400;
    throw e;
  }
  if (!stage) stage = await Stage.findById(topic.stage).lean();

  // Find active session for this user+path+topic
  let session = await TeachingSession.findActive(userId, learningPathId, topic._id);
  if (session) {
    // resume — update lastActivity and (re)link to the path's dedicated
    // Conversation so all topics of this path share one history
    session.lastActivity = new Date();
    const convo = await resolvePathConversation(userId, learningPathId, path.title);
    session.conversationId = convo._id;
    await session.save();
    return session;
  }
  // Create new — link to the path's dedicated Conversation for history
  const convo = await resolvePathConversation(userId, learningPathId, path.title);
  session = await TeachingSession.create({
    user: userId,
    learningPath: learningPathId,
    stage: stage?._id,
    topic: topic._id,
    teachingState: "teaching",
    status: "active",
    conversationId: convo._id,
  });
  // Sync LearningMemory
  const mem = await LearningMemory.findOrCreate(userId);
  mem.activeLearningPath = learningPathId;
  mem.activeLearningGoal = { type: "learning_path", learningPath: learningPathId, name: path.title };
  mem.currentStage = stage?._id;
  mem.currentTopic = topic._id;
  // try to find a lesson for this topic
  try {
    const lesson = await Lesson.findOne({ topic: topic._id, status: "published" }).lean();
    if (lesson) mem.currentLesson = lesson._id;
  } catch {}
  mem.learningSession = {
    status: "active",
    teachingState: "teaching",
    suggestedAction: "continue_explanation",
    startedAt: new Date(),
    lastActivity: new Date(),
    learningPath: learningPathId,
    stage: stage?._id,
    topic: topic._id,
    interactionCount: 0,
    checksPassed: 0,
  };
  mem.lastActivity = new Date();
  mem.lastOpenedAt = new Date();
  await mem.save();
  // Meaningful events only (Step 7) — never per-message.
  try {
    const { recordEvent } = require("./memoryUpdateService");
    await recordEvent(userId, { type: "session_started", learningPath: learningPathId, stage: stage?._id, topic: topic._id, detail: topic.title });
    await recordEvent(userId, { type: "topic_started", learningPath: learningPathId, stage: stage?._id, topic: topic._id, detail: topic.title });
  } catch {}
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
  const strengths = (mem?.learningAssessments?.find((a) => a.learningPath?.toString() === session.learningPath.toString())?.strengths || []).slice(0, 3);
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
  const studentLevel = mem?.currentLevel || mem?.assessmentLevel || "beginner";

  // Extract assessment data for the current path
  const assessment = mem?.learningAssessments?.find(
    (a) => a.learningPath?.toString() === session.learningPath.toString()
  ) || null;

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
    assessment,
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
  buildTeacherSystemPrompt: buildTeacherSystemPrompt,
  TEACHING_STATES,
  SUGGESTED_ACTIONS,
};
