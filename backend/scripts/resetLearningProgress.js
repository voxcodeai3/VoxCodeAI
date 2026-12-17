/**
 * RESET LEARNING PROGRESS (destructive — cannot be undone).
 *
 * Removes ALL users' learning/teaching progress so everyone starts fresh with
 * the new curriculum-driven teaching engine. Confirmed scope: "All learning
 * progress".
 *
 * DELETES:
 *   - TeachingSession            (all teaching sessions)
 *   - Conversation kind=teaching (teaching chat history; general /voxcode chats are KEPT)
 *   - LearningProgress           (lesson/course progress records)
 *   - LearningSession            (legacy practice/quiz sessions; interviews live in
 *                                 InterviewSession and are NOT touched)
 *   - LearningMemory             (resets learning fields: position, completed topics,
 *                                 quiz/exercise results, per-path assessments,
 *                                 weak/strong topics, learning events, sessions)
 *
 * KEEPS:
 *   - User accounts
 *   - General /voxcode conversations (kind=chat)
 *   - Curriculum (LearningPath / Stage / Topic / Lesson / Course)
 *   - InterviewSession, initial assessment results, current level, projects
 *
 * Usage: node backend/scripts/resetLearningProgress.js
 * Targets the database configured by MONGO_URI in your .env.
 */
require("dotenv").config();
const path = require("path");
const mongoose = require("mongoose");

// Load .env from the working directory; if MONGO_URI still isn't set, try the
// two conventional locations. dotenv reads the file at runtime (we never print
// or log its contents).
if (!process.env.MONGO_URI) {
  const candidates = [
    path.join(__dirname, "..", ".env"), // backend/.env
    path.join(__dirname, "..", "..", ".env"), // project root .env
  ];
  for (const p of candidates) {
    // eslint-disable-next-line global-require
    require("dotenv").config({ path: p });
    if (process.env.MONGO_URI) break;
  }
}

const TeachingSession = require("../models/TeachingSession");
const Conversation = require("../models/Conversation");
const LearningProgress = require("../models/LearningProgress");
const LearningSession = require("../models/LearningSession");
const LearningMemory = require("../models/LearningMemory");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!MONGO_URI) {
  console.error(
    "MONGO_URI not found. Make sure .env is configured, or run this script from the directory containing .env.",
  );
  process.exit(1);
}

async function reset() {
  console.log("Connecting to MongoDB...");
  await mongoose.connect(MONGO_URI);
  console.log(`Connected to database: "${mongoose.connection.name}"\n`);
  console.log("This will PERMANENTLY delete all users' learning progress.\n");

  const [ts, tc, lp, ls, lm] = await Promise.all([
    TeachingSession.countDocuments({}),
    Conversation.countDocuments({ kind: "teaching" }),
    LearningProgress.countDocuments({}),
    LearningSession.countDocuments({}),
    LearningMemory.countDocuments({}),
  ]);
  console.log("Found:");
  console.log(`  TeachingSession:            ${ts}`);
  console.log(`  Conversation (teaching):    ${tc}`);
  console.log(`  LearningProgress:           ${lp}`);
  console.log(`  LearningSession (legacy):   ${ls}`);
  console.log(`  LearningMemory docs:        ${lm}\n`);

  const r1 = await TeachingSession.deleteMany({});
  console.log(`Deleted ${r1.deletedCount} TeachingSession docs.`);

  const r2 = await Conversation.deleteMany({ kind: "teaching" });
  console.log(`Deleted ${r2.deletedCount} teaching Conversations (general /voxcode chats untouched).`);

  const r3 = await LearningProgress.deleteMany({});
  console.log(`Deleted ${r3.deletedCount} LearningProgress docs.`);

  const r4 = await LearningSession.deleteMany({});
  console.log(`Deleted ${r4.deletedCount} LearningSession docs (interviews untouched).`);

  const resetFields = {
    // Current position + active session
    activeLearningPath: null,
    currentStage: null,
    currentLesson: null,
    currentTopic: null,
    activeLearningGoal: null,
    currentExercise: {
      exerciseId: null,
      lessonId: null,
      topicId: null,
      stageId: null,
      learningPathId: null,
      projectId: null,
      filePath: null,
      status: "in_progress",
    },
    learningSession: null,
    lastLearningSession: null,
    conversationSummary: "",
    // Completed
    completedLessons: [],
    completedStages: [],
    completedTopics: [],
    completedExercises: [],
    // Results
    quizResults: [],
    exerciseResults: [],
    // Per-path assessments
    learningAssessments: [],
    // Weak / strong topics + review queue
    weakTopics: [],
    weakTopicsDetailed: [],
    topicsNeedingReview: [],
    strongTopics: [],
    repeatedMistakes: [],
    // Learning events
    learningEvents: [],
  };
  const r5 = await LearningMemory.updateMany({}, { $set: resetFields });
  console.log(`Reset learning progress on ${r5.modifiedCount} LearningMemory docs.`);

  console.log(
    "\nDone. KEPT: user accounts, general /voxcode chats, curriculum (paths/stages/topics/lessons), interviews, initial assessment + level, and projects.",
  );
  await mongoose.disconnect();
}

reset().catch((err) => {
  console.error("Reset failed:", err.message);
  process.exit(1);
});
