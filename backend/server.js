require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const PlatformSettings = require("./models/PlatformSettings");
const User = require("./models/User");
const authRoutes = require("./routes/authRoutes");
const aiRoutes = require("./routes/aiRoutes");
const conversationRoutes = require("./routes/conversationRoutes");
const learnerRoutes = require("./routes/learnerRoutes");
const learningRoutes = require("./routes/learningRoutes");
const interviewRoutes = require("./routes/interviewRoutes");
const analyticsRoutes = require("./routes/analyticsRoutes");
const projectRoutes = require("./routes/projectRoutes");
const versionRoutes = require("./routes/versionRoutes");
const learningPathRoutes = require("./routes/learningPathRoutes");
const recommendationRoutes = require("./routes/recommendationRoutes");
const learningDashboardRoutes = require("./routes/learningDashboardRoutes");
const learningSetupRoutes = require("./routes/learningSetupRoutes");
const learningFoundationRoutes = require("./routes/learningFoundationRoutes");
const learningMemoryRoutes = require("./routes/learningMemoryRoutes");
const adminRoutes = require("./routes/adminRoutes");
const platformRoutes = require("./routes/platformRoutes");
const aiLearningStateRoutes = require("./routes/aiLearningStateRoutes");
const roadmapRoutes = require("./routes/roadmapRoutes");
const teachingRoutes = require("./routes/teachingRoutes");
const miniQuizRoutes = require("./routes/miniQuizRoutes");
const practiceRoutes = require("./routes/practiceRoutes");
const progressRoutes = require("./routes/progressRoutes");
const ttsRoutes = require("./routes/ttsRoutes");

const app = express();

app.use(cors({
  origin: process.env.FRONTEND_URL || "http://localhost:5173",
  credentials: true
}));
app.use(express.json());

// Enforce platform-wide maintenance mode and AI teacher availability.
// Admin/platform endpoints remain reachable so admins can restore service.
//
// Maintenance mode must NEVER lock out admins:
//   - /auth/* stays reachable so admin sessions survive and admins can log in
//   - any request carrying a valid admin/super_admin token bypasses maintenance
//   - students (no admin token) get the 503 maintenance response
async function isAdminRequest(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  try {
    const decoded = jwt.verify(header.slice(7).trim(), process.env.JWT_SECRET);
    const userId = decoded.userId || decoded.id;
    if (!userId) return false;
    const user = await User.findById(userId).select("role");
    return !!user && (user.role === "admin" || user.role === "super_admin");
  } catch {
    return false;
  }
}

app.use("/api", async (req, res, next) => {
  try {
    if (req.path === "/test" || req.path.startsWith("/admin") || req.path.startsWith("/platform")) {
      return next();
    }
    // Auth endpoints must always work: without them an admin locked into
    // maintenance mode could never log back in to turn it off.
    if (req.path.startsWith("/auth")) {
      return next();
    }
    if (mongoose.connection.readyState !== 1) return next();

    const settings = await PlatformSettings.getSettings();
    if (settings.maintenanceMode) {
      if (await isAdminRequest(req)) return next();
      return res.status(503).json({
        message: "The platform is currently under maintenance. Please try again later.",
        code: "MAINTENANCE_MODE",
      });
    }
    if (req.path.startsWith("/ai") && settings.aiTeacherEnabled === false) {
      if (await isAdminRequest(req)) return next();
      return res.status(503).json({
        message: "AI teacher is currently disabled.",
        code: "AI_TEACHER_DISABLED",
      });
    }
    return next();
  } catch (err) {
    console.error("Platform enforcement error:", err.message);
    return next();
  }
});

app.get("/api/test", (req, res) => {
  res.json({ message: "VoxCode backend is running" });
});

app.use("/api/platform", platformRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/learning", aiLearningStateRoutes);
app.use("/api/learning", roadmapRoutes);
app.use("/api/learning/teaching", teachingRoutes);
app.use("/api/learning/quiz", miniQuizRoutes);
app.use("/api/learning/practice", practiceRoutes);
app.use("/api/learning/progress", progressRoutes);

// AI tutor routes (JWT protected)
app.use("/api/ai", aiRoutes);

// Conversation history routes (JWT protected)
app.use("/api/conversations", conversationRoutes);

// Learner profile routes (JWT protected)
app.use("/api/learner", learnerRoutes);

// Learning session routes (JWT protected)
app.use("/api/learning", learningRoutes);

// Interview session routes (JWT protected)
app.use("/api/interviews", interviewRoutes);

// Learning analytics routes (JWT protected)
app.use("/api/analytics", analyticsRoutes);

// Learning path routes (JWT protected)
app.use("/api/learning-paths", learningPathRoutes);

// Learning dashboard routes (JWT protected)
app.use("/api/learning-dashboard", learningDashboardRoutes);

// Recommendation routes (JWT protected)
app.use("/api/recommendations", recommendationRoutes);

// Learning setup routes (JWT protected)
app.use("/api/setup", learningSetupRoutes);

// Learning foundation routes (JWT protected) — Step 1 foundation
app.use("/api/learning", learningFoundationRoutes);

// Learning memory routes (JWT protected) — Step 5 persistent memory
app.use("/api/learning/memory", learningMemoryRoutes);

// Admin routes (JWT + admin role required)
app.use("/api/admin", adminRoutes);

// TTS routes (JWT protected) — configurable AI text-to-speech
app.use("/api/voice/tts", ttsRoutes);

// Project version routes (JWT protected) — must be before project routes
app.use("/api/projects", versionRoutes);

// Project management routes (JWT protected)
app.use("/api/projects", projectRoutes);

// Unknown API routes return JSON 404 instead of Express HTML.
app.use("/api", (req, res) => {
  res.status(404).json({ message: "API route not found." });
});

app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({ message: "Invalid JSON payload." });
  }
  if (err.type === "entity.too.large" || err.status === 413) {
    return res.status(413).json({ message: "Request payload too large." });
  }
  if (err.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({ message: "File too large. Maximum 5MB per file." });
  }
  if (err.code === "LIMIT_FILE_COUNT") {
    return res.status(400).json({ message: "Too many files. Maximum 500 files per import." });
  }
  if (err.code === "LIMIT_UNEXPECTED_FILE") {
    return res.status(400).json({ message: "Unexpected file field." });
  }
  console.error("Unhandled error:", err);
  res.status(500).json({ message: "Something went wrong on our side. Please try again." });
});

const PORT = process.env.PORT || 5000;
const MONGO_URI = process.env.MONGO_URI;
const MONGO_RETRY_MS = 10000;

// Root health endpoint for hosting platforms (Render port detection / health checks).
app.get("/", (req, res) => {
  const states = ["disconnected", "connected", "connecting", "disconnecting"];
  res.json({
    status: "ok",
    service: "VoxCode backend",
    db: states[mongoose.connection.readyState] || "unknown",
  });
});

async function connectWithRetry() {
  if (!MONGO_URI) {
    console.error("MONGO_URI is not set. Set it in the hosting dashboard environment variables.");
    setTimeout(connectWithRetry, MONGO_RETRY_MS);
    return;
  }
  try {
    await mongoose.connect(MONGO_URI);
    console.log("MongoDB connected successfully");
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    console.error(`Retrying in ${MONGO_RETRY_MS / 1000}s...`);
    setTimeout(connectWithRetry, MONGO_RETRY_MS);
  }
}

async function startServer() {
  // Bind the port FIRST so hosting platforms (Render, etc.) detect the
  // service even while the database is still connecting or retrying.
  app.listen(PORT, () => {
    console.log(`VoxCode backend running on port ${PORT}`);
  });
  await connectWithRetry();
}

startServer();