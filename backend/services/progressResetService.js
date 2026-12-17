const TeachingSession = require("../models/TeachingSession");
const Conversation = require("../models/Conversation");
const LearningProgress = require("../models/LearningProgress");
const LearningSession = require("../models/LearningSession");
const LearningMemory = require("../models/LearningMemory");

/**
 * LearningMemory fields reset when clearing a user's progress. Account,
 * current level, and projects are intentionally kept.
 * Mirrors backend/scripts/resetLearningProgress.js.
 */
/**
 * LearningMemory fields reset when clearing a user's progress. Account,
 * current level, and projects are intentionally kept.
 * Mirrors backend/scripts/resetLearningProgress.js.
 */
const LEARNING_MEMORY_RESET = {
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
  // Weak / strong topics + review queue
  weakTopics: [],
  weakTopicsDetailed: [],
  topicsNeedingReview: [],
  strongTopics: [],
  repeatedMistakes: [],
  // Learning events
  learningEvents: [],
};

/**
 * Delete one user's learning progress (teaching sessions, teaching chats,
 * lesson/practice progress) and reset their LearningMemory learning fields.
 * Keeps the account, general /voxcode chats, interviews, level, and projects.
 */
async function resetUserProgress(userId) {
  const [ts, tc, lp, ls, lm] = await Promise.all([
    TeachingSession.deleteMany({ user: userId }),
    Conversation.deleteMany({ userId, kind: "teaching" }),
    LearningProgress.deleteMany({ user: userId }),
    LearningSession.deleteMany({ user: userId }),
    LearningMemory.updateOne({ user: userId }, { $set: LEARNING_MEMORY_RESET }),
  ]);
  return {
    teachingSessions: ts.deletedCount,
    teachingChats: tc.deletedCount,
    lessonProgress: lp.deletedCount,
    practiceSessions: ls.deletedCount,
    memoryReset: lm.modifiedCount,
  };
}

/**
 * Same as resetUserProgress but for ALL users at once.
 */
async function resetAllProgress() {
  const [ts, tc, lp, ls, lm] = await Promise.all([
    TeachingSession.deleteMany({}),
    Conversation.deleteMany({ kind: "teaching" }),
    LearningProgress.deleteMany({}),
    LearningSession.deleteMany({}),
    LearningMemory.updateMany({}, { $set: LEARNING_MEMORY_RESET }),
  ]);
  return {
    teachingSessions: ts.deletedCount,
    teachingChats: tc.deletedCount,
    lessonProgress: lp.deletedCount,
    practiceSessions: ls.deletedCount,
    memoryReset: lm.modifiedCount,
  };
}

module.exports = { resetUserProgress, resetAllProgress, LEARNING_MEMORY_RESET };
