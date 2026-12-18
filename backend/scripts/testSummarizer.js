/**
 * Summarizer model test — runs a REAL summarization request against the
 * configured SUMMARIZE_MODEL_* pool and reports pass/fail.
 *
 * Usage:  node scripts/testSummarizer.js   (from backend/)
 *
 * Never prints API keys or .env contents. Errors are redacted against
 * any configured key before display.
 */
require("dotenv").config();

const { summarizeModelManager } = require("../services/summarizeModelManager");
const { summarizeExchangeBlock, isSummarizerEnabled } = require("../services/summarizeService");

// Collect configured keys so we can redact them from any error output.
const KEYS = [];
for (let i = 1; i <= 20; i++) {
  const k = (process.env[`SUMMARIZE_MODEL_${i}_API_KEY`] || "").trim();
  if (k) KEYS.push(k);
}
const legacyKey = (process.env.SUMMARIZE_API_KEY || "").trim();
if (legacyKey) KEYS.push(legacyKey);

function redact(text) {
  let out = String(text || "");
  for (const k of KEYS) out = out.split(k).join("[redacted]");
  return out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
}

async function main() {
  console.log("=== Summarizer Model Test ===\n");

  // 1. Feature flag
  const enabled = isSummarizerEnabled();
  console.log(`1. SUMMARIZE_ENABLED: ${enabled ? "true" : "false"} ${enabled ? "OK" : "<-- FAIL: set SUMMARIZE_ENABLED=true"}`);
  if (!enabled) {
    console.log("\nRESULT: DISABLED — enable it and rerun.");
    process.exit(1);
  }

  // 2. Pool configuration
  summarizeModelManager.init();
  const models = summarizeModelManager.getStatus({ includeDetails: true });
  console.log(`\n2. Pool: ${models.length} model(s) configured`);
  if (!models.length) {
    console.log("   No models found. Configure SUMMARIZE_MODEL_1_NAME/_API_KEY/_BASE_URL");
    console.log("   (or legacy SUMMARIZE_API_URL/_KEY/_MODEL) and rerun.");
    console.log("\nRESULT: NOT CONFIGURED.");
    process.exit(1);
  }
  for (const m of models) {
    console.log(`   - ${m.id}: name=${m.name || "(default)"} provider=${m.provider || "(none)"} priority=${m.priority} status=${m.status}`);
  }

  // 3. Real summarization request
  const testBlock = [
    { role: "user", content: "Hi, I'm learning JavaScript." },
    { role: "assistant", content: "Great! Let's start with variables and functions." },
    { role: "user", content: "What is a closure?" },
    { role: "assistant", content: "A closure is a function that remembers its outer scope." },
  ];

  console.log("\n3. Sending test block to the summarizer (real API call)...");
  const started = Date.now();
  let result;
  try {
    result = await summarizeExchangeBlock(testBlock, "");
  } catch (err) {
    console.log(`   THREW: ${redact(err.message)}`);
    console.log("\nRESULT: FAIL (unexpected throw).");
    process.exit(1);
  }
  const elapsed = Date.now() - started;

  // 4. Verdict
  const after = summarizeModelManager.getStatus({ includeDetails: true });
  console.log(`\n   Response time: ${elapsed}ms`);
  console.log(`   Pool state after call:`);
  for (const m of after) {
    console.log(`     - ${m.id}: status=${m.status}${m.lastError ? ` lastError=${m.lastError}` : ""}${m.retryInMs ? ` retryIn=${Math.round(m.retryInMs / 1000)}s` : ""}`);
  }

  if (result && result.trim()) {
    console.log(`\n   Summary produced (${result.length} chars):`);
    console.log(`   "${redact(result.slice(0, 300))}${result.length > 300 ? "..." : ""}"`);
    console.log("\nRESULT: PASS — summarizer model(s) working.");
    process.exit(0);
  } else {
    console.log("\n   Empty summary returned — a model call failed (see pool state above).");
    console.log("\nRESULT: FAIL — check model name/base URL/key (see lastError).");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unexpected error:", redact(err.message));
  process.exit(1);
});
