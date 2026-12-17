/**
 * Idempotent migration: separate teaching chat history from general /voxcode
 * chat history, and give each learning path one dedicated conversation.
 *
 * What it does:
 *  1. Unlinks teaching sessions whose conversationId points at a missing or
 *     general-chat conversation (legacy fallback bug) — the general chat is
 *     left untouched.
 *  2. Marks conversations created for teaching ("Teaching: ..." titles) with
 *     kind="teaching" (+ learningPath when resolvable) so they stop appearing
 *     in the general chat history list.
 *  3. For every teaching session, resolves a single dedicated conversation per
 *     (user, learningPath) — the one with the most messages wins — creates it
 *     when missing, and points all sessions of that path at it.
 *
 * Safe to run repeatedly. Usage: node backend/scripts/migrateTeachingConversations.js
 */
require("dotenv").config();
const mongoose = require("mongoose");

const Conversation = require("../models/Conversation");
const TeachingSession = require("../models/TeachingSession");
const LearningPath = require("../models/LearningPath");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;

if (!MONGO_URI) {
  console.error(
    "MONGO_URI not found in environment. Make sure .env is configured.",
  );
  process.exit(1);
}

async function migrate() {
  console.log("Connecting to MongoDB...");
  await mongoose.connect(MONGO_URI);
  console.log("Connected.\n");

  // ── Step 1: fix session links that point at missing/general conversations ──
  const linkedSessions = await TeachingSession.find({
    conversationId: { $ne: null },
  });
  let unlinked = 0;
  for (const session of linkedSessions) {
    const convo = await Conversation.findById(session.conversationId);
    if (!convo) {
      // Linked conversation was deleted — drop the stale link.
      await TeachingSession.updateOne(
        { _id: session._id },
        { $set: { conversationId: null } },
      );
      unlinked++;
      continue;
    }
    if (!convo.title.startsWith("Teaching: ")) {
      // Legacy fallback bug: session was linked to a general chat conversation.
      // Clear the link (never mark a general chat as teaching) — step 3 will
      // resolve a proper per-path conversation.
      await TeachingSession.updateOne(
        { _id: session._id },
        { $set: { conversationId: null } },
      );
      unlinked++;
    }
  }
  console.log(`Step 1: unlinked ${unlinked} stale/general session links.`);

  // ── Step 2: mark legacy teaching conversations ─────────────────────────────
  const legacyTeaching = await Conversation.find({
    title: /^Teaching: /,
    kind: { $ne: "teaching" },
  });
  let marked = 0;
  for (const convo of legacyTeaching) {
    // Try to resolve the learning path from a session that referenced it.
    const ref = await TeachingSession.findOne({ conversationId: convo._id });
    await Conversation.updateOne(
      { _id: convo._id },
      {
        $set: {
          kind: "teaching",
          ...(ref && ref.learningPath ? { learningPath: ref.learningPath } : {}),
        },
      },
    );
    marked++;
  }
  console.log(`Step 2: marked ${marked} legacy "Teaching: ..." conversations.`);

  // ── Step 3: one dedicated conversation per (user, learningPath) ────────────
  const sessions = await TeachingSession.find({}).select("user learningPath");
  const groups = new Map();
  for (const s of sessions) {
    if (!s.learningPath) continue;
    const key = `${s.user}:${s.learningPath}`;
    if (!groups.has(key)) groups.set(key, { userId: s.user, learningPath: s.learningPath, sessionIds: [] });
    groups.get(key).sessionIds.push(s._id);
  }

  const pathTitleCache = new Map();
  let created = 0;
  let repointed = 0;
  let disowned = 0;
  for (const { userId, learningPath, sessionIds } of groups.values()) {
    let pathTitle = pathTitleCache.get(learningPath.toString());
    if (pathTitle === undefined) {
      const path = await LearningPath.findById(learningPath).select("title").lean();
      pathTitle = path?.title || "your learning path";
      pathTitleCache.set(learningPath.toString(), pathTitle);
    }

    // Winner = existing teaching conversation for this path with most messages.
    const candidates = await Conversation.find({
      userId,
      kind: "teaching",
      learningPath,
    });
    let winner = null;
    for (const c of candidates) {
      if (!winner || c.messages.length > winner.messages.length) winner = c;
    }
    if (!winner) {
      winner = await Conversation.create({
        userId,
        kind: "teaching",
        learningPath,
        title: `Learning: ${pathTitle}`,
        messages: [],
      });
      created++;
    } else if (!winner.title.startsWith("Learning: ")) {
      await Conversation.updateOne(
        { _id: winner._id },
        { $set: { title: `Learning: ${pathTitle}`.slice(0, 80) } },
      );
    }

    // Disown extra legacy conversations for this path so the runtime resolver
    // always lands on the single winner. Data is preserved (kind stays
    // "teaching", so they stay out of the general chat list) but they can no
    // longer be adopted as a path's history.
    for (const c of candidates) {
      if (c._id.toString() === winner._id.toString()) continue;
      if (c.learningPath) {
        await Conversation.updateOne(
          { _id: c._id },
          { $set: { learningPath: null } },
        );
        disowned++;
      }
    }

    // Point every session of this path at the dedicated conversation.
    const res = await TeachingSession.updateMany(
      { _id: { $in: sessionIds } },
      { $set: { conversationId: winner._id } },
    );
    repointed += res.modifiedCount;
  }
  console.log(
    `Step 3: ${created} new path conversations created, ${repointed} sessions repointed, ${disowned} extra legacy conversations disowned.`,
  );

  console.log("\nMigration complete.");
  await mongoose.disconnect();
}

migrate().catch((err) => {
  console.error("Teaching conversation migration failed:", err);
  process.exit(1);
});
