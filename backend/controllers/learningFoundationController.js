const Technology = require("../models/Technology");
const LearningPath = require("../models/LearningPath");
const Stage = require("../models/Stage");
const Topic = require("../models/Topic");
const { VISIBLE_PATH_SLUGS } = require("../config/pathVisibility");

const CATEGORIES = [
  { id: "programming_languages", slug: "programming_languages", name: "Programming Languages", description: "Core languages for every developer" },
  { id: "frontend", slug: "frontend", name: "Frontend Development", description: "Build interfaces users love" },
  { id: "backend", slug: "backend", name: "Backend Development", description: "Servers, APIs and data" },
  { id: "fullstack", slug: "fullstack", name: "Full Stack Development", description: "End-to-end web stacks" },
  { id: "mobile", slug: "mobile", name: "Mobile Development", description: "iOS, Android and cross-platform" },
  { id: "databases", slug: "databases", name: "Databases", description: "SQL and NoSQL data" },
  { id: "tools", slug: "tools", name: "Developer Tools", description: "Git, Docker and essentials" },
];

const CATEGORY_SET = new Set(CATEGORIES.map(c => c.slug));

exports.getCategories = async (req, res) => {
  try {
    res.json(CATEGORIES);
  } catch (err) {
    res.status(500).json({ message: "Failed to load categories" });
  }
};

exports.getTechnologies = async (req, res) => {
  try {
    const { type, category, active } = req.query;
    if ([type, category, active].some((v) => v !== undefined && typeof v !== "string")) {
      return res.status(400).json({ message: "Invalid query parameter" });
    }
    const q = {};
    if (type) q.type = type;
    if (category) q.category = category;
    if (active !== undefined) q.active = active === "true";
    const techs = await Technology.find(q).sort({ name: 1 });
    res.json(techs);
  } catch (err) {
    res.status(500).json({ message: "Failed to load technologies" });
  }
};

exports.getTechnologyBySlug = async (req, res) => {
  try {
    const tech = await Technology.findOne({ slug: req.params.slug });
    if (!tech) return res.status(404).json({ message: "Technology not found" });
    res.json(tech);
  } catch (err) {
    res.status(500).json({ message: "Failed to load technology" });
  }
};

exports.getPaths = async (req, res) => {
  try {
    const { category, technology, difficulty, active } = req.query;
    if ([category, technology, difficulty, active].some((v) => v !== undefined && typeof v !== "string")) {
      return res.status(400).json({ message: "Invalid query parameter" });
    }
    const q = {};
    if (category) {
      if (!CATEGORY_SET.has(category)) return res.status(400).json({ message: "Invalid category" });
      q.category = category;
    }
    if (technology) q.technologies = technology;
    if (difficulty) q.difficulty = difficulty;
    if (active !== undefined) q.active = active === "true";
    // default to published only
    q.status = "published";
    // Only the allowlisted paths are user-visible (first release). Other
    // published paths stay in the database but are hidden from the picker.
    q.slug = { $in: VISIBLE_PATH_SLUGS };
    const paths = await LearningPath.find(q).populate("technologies").populate("prerequisites").sort({ order: 1, title: 1 });

    // Curriculum counts — course-only paths have no Stage/Topic docs, so the
    // teaching roadmap would render empty for them. Clients use hasCurriculum
    // to hide such paths from the path picker.
    const pathIds = paths.map((p) => p._id);
    const stages = await Stage.find({ learningPath: { $in: pathIds }, status: "published" }).select("_id learningPath").lean();
    const stageToPath = new Map(stages.map((s) => [String(s._id), String(s.learningPath)]));
    const topics = await Topic.find({ stage: { $in: stages.map((s) => s._id) }, status: "published" }).select("stage").lean();

    const stageCountByPath = {};
    for (const s of stages) {
      const k = String(s.learningPath);
      stageCountByPath[k] = (stageCountByPath[k] || 0) + 1;
    }
    const topicCountByPath = {};
    for (const t of topics) {
      const k = stageToPath.get(String(t.stage));
      if (k) topicCountByPath[k] = (topicCountByPath[k] || 0) + 1;
    }

    res.json(
      paths.map((p) => {
        const obj = p.toObject();
        const id = String(p._id);
        obj.stageCount = stageCountByPath[id] || 0;
        obj.topicCount = topicCountByPath[id] || 0;
        obj.hasCurriculum = obj.topicCount > 0;
        return obj;
      })
    );
  } catch (err) {
    res.status(500).json({ message: "Failed to load learning paths" });
  }
};

exports.getPathById = async (req, res) => {
  try {
    const path = await LearningPath.findOne({
      _id: req.params.pathId,
      status: "published",
      active: { $ne: false },
      // Hidden paths are not accessible directly.
      slug: { $in: VISIBLE_PATH_SLUGS },
    }).populate("technologies").populate("prerequisites");
    if (!path) return res.status(404).json({ message: "Learning path not found" });
    const stages = await Stage.find({ learningPath: path._id, status: "published" }).sort({ order: 1 });
    res.json({ ...path.toObject(), stages });
  } catch (err) {
    if (err.kind === "ObjectId") return res.status(400).json({ message: "Invalid path id" });
    res.status(500).json({ message: "Failed to load learning path" });
  }
};

exports.getPathStages = async (req, res) => {
  try {
    const path = await LearningPath.findById(req.params.pathId);
    if (!path) return res.status(404).json({ message: "Learning path not found" });
    const stages = await Stage.find({ learningPath: req.params.pathId, status: "published" }).sort({ order: 1 });
    res.json(stages);
  } catch (err) {
    if (err.kind === "ObjectId") return res.status(400).json({ message: "Invalid path id" });
    res.status(500).json({ message: "Failed to load stages" });
  }
};

exports.getStageTopics = async (req, res) => {
  try {
    const stage = await Stage.findById(req.params.stageId);
    if (!stage) return res.status(404).json({ message: "Stage not found" });
    const topics = await Topic.find({ stage: req.params.stageId, status: "published" }).sort({ order: 1 }).populate("technologies");
    res.json(topics);
  } catch (err) {
    if (err.kind === "ObjectId") return res.status(400).json({ message: "Invalid stage id" });
    res.status(500).json({ message: "Failed to load topics" });
  }
};
