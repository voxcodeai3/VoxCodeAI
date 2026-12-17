const LearningMemory = require("../models/LearningMemory");
const LearningProgress = require("../models/LearningProgress");
const Stage = require("../models/Stage");
const Topic = require("../models/Topic");
const { Lesson } = require("../models/Course");
const LearningPath = require("../models/LearningPath");
const mongoose = require("mongoose");

exports.getMemory = async (req, res) => {
  try {
    const userId = req.user.id;
    const mem = await LearningMemory.findOrCreate(userId);
    await mem.populate("activeLearningPath currentStage currentLesson");
    res.json(mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to load learning memory" });
  }
};

exports.getResume = async (req, res) => {
  try {
    const userId = req.user.id;
    const mem = await LearningMemory.findOne({ user: userId }).populate("activeLearningPath currentStage currentLesson");
    if (!mem || !mem.currentLesson) {
      return res.json({ hasProgress: false, message: "No progress yet" });
    }
    // Enrich lesson with stage/path
    let lesson = null;
    let stage = null;
    let path = null;
    if (mem.currentLesson) {
      lesson = await Lesson.findById(mem.currentLesson).lean();
      if (lesson?.topic) {
        const topic = await Topic.findById(lesson.topic).lean();
        if (topic?.stage) {
          stage = await Stage.findById(topic.stage).lean();
          if (stage?.learningPath) path = await LearningPath.findById(stage.learningPath).lean();
        }
      }
    }
    const completedIds = (mem.completedLessons || []).map((id) => id.toString());
    const completedCount = new Set(completedIds).size;

    // Compute progress over the active path's published lessons.
    let totalLessons = 0;
    let progressPercent = 0;
    const activePathId = mem.activeLearningPath?._id || mem.activeLearningPath;
    if (activePathId) {
      const pathStages = await Stage.find({ learningPath: activePathId }).select("_id").lean();
      const stageIds = pathStages.map((s) => s._id);
      if (stageIds.length > 0) {
        const pathTopics = await Topic.find({ stage: { $in: stageIds } }).select("_id").lean();
        const topicIds = pathTopics.map((t) => t._id);
        if (topicIds.length > 0) {
          const pathLessons = await Lesson.find({ topic: { $in: topicIds } }).select("_id").lean();
          const pathLessonIds = new Set(pathLessons.map((l) => l._id.toString()));
          totalLessons = pathLessonIds.size;
          const completedInPath = completedIds.filter((id) => pathLessonIds.has(id)).length;
          progressPercent = totalLessons > 0
            ? Math.min(100, Math.round((completedInPath / totalLessons) * 100))
            : 0;
        }
      }
    }

    res.json({
      hasProgress: true,
      currentLesson: lesson,
      currentStage: stage,
      learningPath: path,
      activeLearningPath: mem.activeLearningPath,
      progressPercent,
      completedLessons: completedCount,
    });
  } catch (err) {
    res.status(500).json({ message: "Failed to load resume" });
  }
};

exports.updateProgress = async (req, res) => {
  try {
    const userId = req.user.id;
    const { lessonId, stageId, pathId, status } = req.body;
    if (!lessonId || !mongoose.Types.ObjectId.isValid(lessonId)) return res.status(400).json({ message: "lessonId required" });
    if (!["not_started","in_progress","completed"].includes(status)) return res.status(400).json({ message: "Invalid status" });

    const lesson = await Lesson.findById(lessonId);
    if (!lesson) return res.status(404).json({ message: "Lesson not found" });

    if (stageId !== undefined && stageId !== null && stageId !== "" && !mongoose.Types.ObjectId.isValid(stageId)) {
      return res.status(400).json({ message: "Invalid stageId" });
    }
    if (pathId !== undefined && pathId !== null && pathId !== "" && !mongoose.Types.ObjectId.isValid(pathId)) {
      return res.status(400).json({ message: "Invalid pathId" });
    }

    let derivedStageId = null;
    let derivedPathId = null;
    if (lesson.topic) {
      const lessonTopic = await Topic.findById(lesson.topic).lean();
      if (lessonTopic?.stage) {
        derivedStageId = lessonTopic.stage;
        const lessonStage = await Stage.findById(lessonTopic.stage).lean();
        if (lessonStage?.learningPath) derivedPathId = lessonStage.learningPath;
      }
    }
    if (stageId && derivedStageId && stageId.toString() !== derivedStageId.toString()) {
      return res.status(400).json({ message: "stageId does not contain this lesson" });
    }
    if (pathId && derivedPathId && pathId.toString() !== derivedPathId.toString()) {
      return res.status(400).json({ message: "pathId does not contain this lesson" });
    }

    const mem = await LearningMemory.findOrCreate(userId);
    mem.currentLesson = lessonId;
    if (stageId) mem.currentStage = stageId;
    else if (derivedStageId) mem.currentStage = derivedStageId;
    if (pathId) mem.activeLearningPath = pathId;
    else if (derivedPathId) mem.activeLearningPath = derivedPathId;

    if (status === "completed" && !mem.completedLessons.find(id => id.toString() === lessonId)) {
      mem.completedLessons.push(lessonId);
    }
    if (status === "completed" && mem.currentStage) {
      // check if stage complete (all lessons in stage completed)
      const stageTopics = await Topic.find({ stage: mem.currentStage }).select("_id");
      const topicIds = stageTopics.map(t => t._id);
      const stageLessons = await Lesson.find({ topic: { $in: topicIds } }).select("_id");
      const allIds = stageLessons.map(l => l._id.toString());
      const done = allIds.every(id => mem.completedLessons.map(c=>c.toString()).includes(id));
      if (done && !mem.completedStages.find(id => id.toString() === mem.currentStage.toString())) {
        mem.completedStages.push(mem.currentStage);
      }
    }
    mem.lastActivity = new Date();
    mem.lastOpenedAt = new Date();
    await mem.save();
    res.json(mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to update progress" });
  }
};

exports.addWeakTopic = async (req, res) => {
  try {
    const userId = req.user.id;
    const { topic } = req.body;
    if (!topic || typeof topic !== "string") return res.status(400).json({ message: "topic required" });
    const mem = await LearningMemory.findOrCreate(userId);
    if (!mem.weakTopics.includes(topic)) {
      mem.weakTopics = [...mem.weakTopics, topic].slice(-20);
      await mem.save();
    }
    res.json(mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to save weak topic" });
  }
};

exports.saveExercise = async (req, res) => {
  try {
    const userId = req.user.id;
    const { lessonId, exerciseId, passed, score, topic } = req.body;
    if (lessonId !== undefined && lessonId !== null && lessonId !== "") {
      if (!mongoose.Types.ObjectId.isValid(lessonId)) return res.status(400).json({ message: "Invalid lessonId" });
    }
    let normalizedScore = 0;
    if (score !== undefined && score !== null) {
      if (typeof score !== "number" || !Number.isFinite(score)) {
        return res.status(400).json({ message: "score must be a number" });
      }
      normalizedScore = score;
    }
    const mem = await LearningMemory.findOrCreate(userId);
    mem.exerciseResults.push({ exerciseId: exerciseId || `ex-${Date.now()}`, lessonId, topic, passed: !!passed, score: normalizedScore });
    mem.lastActivity = new Date();
    await mem.save();
    // Centralized weak/strong tracking (Step 7)
    try {
      const { recordWeakSignal, recordSuccess } = require("../services/memoryUpdateService");
      if (!passed && topic) {
        await recordWeakSignal(userId, { topicName: topic, reason: "Exercise not passed" });
      } else if (passed && topic) {
        await recordSuccess(userId, { topicName: topic });
      }
    } catch {}
    const updated = await LearningMemory.findOne({ user: userId });
    res.json(updated || mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to save exercise" });
  }
};

exports.saveQuiz = async (req, res) => {
  try {
    const userId = req.user.id;
    const { lessonId, topic, score, passed } = req.body;
    const mem = await LearningMemory.findOrCreate(userId);
    mem.quizResults.push({ lessonId, topic, score: score || 0, passed: !!passed, attempts: 1 });
    mem.lastActivity = new Date();
    await mem.save();
    // Centralized weak/strong tracking (Step 7)
    try {
      const { recordWeakSignal, recordSuccess } = require("../services/memoryUpdateService");
      if (!passed && topic) {
        await recordWeakSignal(userId, { topicName: topic, reason: "Quiz not passed" });
      } else if (passed && topic) {
        await recordSuccess(userId, { topicName: topic });
      }
    } catch {}
    const updated = await LearningMemory.findOne({ user: userId });
    res.json(updated || mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to save quiz" });
  }
};

exports.saveProjectProgress = async (req, res) => {
  try {
    const userId = req.user.id;
    const { projectId, title, status, completedTasks, totalTasks } = req.body;
    if (status !== undefined && !["not_started", "in_progress", "completed"].includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }
    for (const [label, value] of [["completedTasks", completedTasks], ["totalTasks", totalTasks]]) {
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        return res.status(400).json({ message: `${label} must be a non-negative number` });
      }
    }
    if (projectId !== undefined && projectId !== null && projectId !== "") {
      if (!mongoose.Types.ObjectId.isValid(projectId)) {
        return res.status(400).json({ message: "Invalid projectId" });
      }
      const Project = require("../models/Project");
      const ownProject = await Project.findOne({ _id: projectId, user: userId }).lean();
      if (!ownProject) {
        return res.status(404).json({ message: "Project not found" });
      }
    }
    const mem = await LearningMemory.findOrCreate(userId);
    const idx = mem.projectProgress.findIndex(p => (p.projectId && projectId && p.projectId.toString() === projectId) || p.title === title);
    if (idx >= 0) {
      if (status) mem.projectProgress[idx].status = status;
      if (completedTasks !== undefined) mem.projectProgress[idx].completedTasks = completedTasks;
      if (totalTasks !== undefined) mem.projectProgress[idx].totalTasks = totalTasks;
      mem.projectProgress[idx].lastActivity = new Date();
    } else {
      mem.projectProgress.push({ projectId, title, status: status || "in_progress", completedTasks: completedTasks || 0, totalTasks: totalTasks || 0 });
    }
    mem.lastActivity = new Date();
    await mem.save();
    res.json(mem);
  } catch (err) {
    res.status(500).json({ message: "Failed to save project progress" });
  }
};

exports.getWeakTopics = async (req, res) => {
  try {
    const mem = await LearningMemory.findOne({ user: req.user.id }).select("weakTopics");
    res.json({ weakTopics: mem?.weakTopics || [] });
  } catch (err) {
    res.status(500).json({ message: "Failed to load weak topics" });
  }
};
