/**
 * VoxCode Summarizing AI service — compresses older chat history into a running
 * summary using its OWN multi-model failover architecture (a copy of the
 * Main AI's system, fully isolated).
 *
 * The summarizer has its own pool (summarizeModelManager): own numbered
 * env vars (SUMMARIZE_MODEL_N_*), own keys, own sleep/backoff state file.
 * It never touches the AI_MODEL_* pool — and the Main AI never touches
 * SUMMARIZE_* credentials. A model sleeping for the Main AI does not sleep
 * for the summarizer, and vice versa.
 *
 * Never blocks the Main AI chat path — runs asynchronously, fire-and-forget;
 * on total failure it returns the existing summary unchanged.
 *
 * Configuration (from .env, never committed):
 *   SUMMARIZE_ENABLED  — "true" to enable summarization
 *   SUMMARIZE_MODEL_N_PROVIDER / _NAME / _API_KEY / _BASE_URL / _PRIORITY
 *                        (N = 1..20 — same slot layout as AI_MODEL_*)
 *   Fallback when no numbered slots exist:
 *   SUMMARIZE_API_URL, SUMMARIZE_API_KEY, SUMMARIZE_MODEL
 */

const {
  summarizeModelManager,
} = require("./summarizeModelManager");
const {
  categorizeError,
  isRetryable,
  normalizeBaseUrl,
} = require("./modelManager");

// Maximum characters to send to the summarizer per block (keeps cost/latency low).
const MAX_BLOCK_CHARS = 12000;
// Reasoning models (e.g. kimi-k3.1-pro, glm-5.3-flash) can take well over
// 30s for a real 12k-char block. Summarization is fire-and-forget and never
// blocks the Main AI, so a generous timeout is free — only the summary
// itself arrives later.
const REQUEST_TIMEOUT_MS = 180000; // 3 minutes

/**
 * Check if the summarizer feature flag is enabled.
 */
function isSummarizerEnabled() {
  return process.env.SUMMARIZE_ENABLED === "true";
}

/**
 * Build the summarizer prompt from a block of exchanges + existing summary.
 */
function buildSummarizePrompt(messages, existingSummary = "") {
  const transcript = messages
    .map((m) => {
      const role = m.role === "user" ? "Student" : "VoxCode";
      const content = (m.content || "").trim();
      return content ? `[${role}]: ${content}` : "";
    })
    .filter(Boolean)
    .join("\n");

  const blockText = transcript.slice(0, MAX_BLOCK_CHARS);

  return `You are a conversation summarizer. Your job is to compress a block of chat exchanges into a concise running summary.

Previous running summary (may be empty):
"${existingSummary}"

New exchanges to incorporate:
${blockText}

Instructions:
- Produce a single updated running summary that merges the previous summary with the new exchanges.
- Keep it concise (under 800 words). Preserve: key coding concepts discussed, decisions made, code snippets mentioned (by language/topic, not full source), unresolved questions, and the student's current level/goals.
- Do NOT include greetings, pleasantries, or meta-commentary.
- Output ONLY the summary text, no markdown fences, no labels like "Summary:".`;
}

/**
 * Call a single pool model once (OpenAI-compatible endpoint).
 * Returns the raw text content from the model's response.
 */
async function callSummarizeModel(model, prompt) {
  const provider = (model.provider || "").toLowerCase();

  let baseUrl;
  const extraHeaders = {};

  if (provider === "openrouter") {
    baseUrl = model.baseUrl || "https://openrouter.ai/api/v1";
    extraHeaders["HTTP-Referer"] = process.env.FRONTEND_URL || "http://localhost:5173";
  } else if (provider === "openai") {
    baseUrl = model.baseUrl || "https://api.openai.com/v1";
  } else {
    baseUrl = model.baseUrl;
    if (!baseUrl) {
      const err = new Error(
        "No base URL for the selected summarizer model — set SUMMARIZE_MODEL_x_BASE_URL."
      );
      err.code = "AI_NOT_CONFIGURED";
      throw err;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${model.apiKey}`,
        ...extraHeaders,
      },
      body: JSON.stringify({
        model: model.name,
        temperature: 0.3,
        max_tokens: 1200,
        messages: [
          { role: "system", content: "You are a helpful conversation summarizer." },
          { role: "user", content: prompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Summarizer API error ${res.status}: ${body.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    return data?.choices?.[0]?.message?.content || "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a block of exchanges + existing summary to the summarizing AI with
 * multi-model failover — the same loop as the Main AI's generateResponse(),
 * but running against the summarizer's own isolated pool.
 *
 * @param {Array} messages — message objects (role, content, at) to summarize
 * @param {string} existingSummary — previously saved running summary (may be empty)
 * @returns {Promise<string>} — new combined summary, or existingSummary on total failure
 */
async function summarizeExchangeBlock(messages, existingSummary = "") {
  if (!isSummarizerEnabled()) {
    // Feature disabled — summarization is a no-op.
    return existingSummary;
  }

  summarizeModelManager.init();

  if (summarizeModelManager.size === 0) {
    console.error(
      "[Summarizer] No summarizer models configured (SUMMARIZE_MODEL_N_* or SUMMARIZE_API_URL/KEY/MODEL) — skipping."
    );
    return existingSummary;
  }

  const prompt = buildSummarizePrompt(messages, existingSummary);

  // Failover loop — try each available model once per summarization.
  for (let attempt = 0; attempt < summarizeModelManager.size; attempt++) {
    const model = summarizeModelManager.select();

    if (!model) break; // no more available models (all sleeping/parked)

    try {
      const summary = await callSummarizeModel(model, prompt);

      // Success — release model back to the summarizer pool.
      summarizeModelManager.release(model.id);

      const trimmed = summary.trim();
      return trimmed || existingSummary;
    } catch (err) {
      const category = categorizeError(err);
      summarizeModelManager.recordFailure(model.id, category, err);

      // With a single model, don't loop pointlessly — surface the result.
      if (summarizeModelManager.size === 1) {
        if (!isRetryable(category)) break;
      }
      // Otherwise keep trying the remaining summarizer models.
    }
  }

  // All models exhausted — return existing summary unchanged (never block).
  console.error("[Summarizer] All summarizer models temporarily unavailable.");
  return existingSummary;
}

/**
 * Build a compact transcript string from message objects (for logging/debug).
 */
function buildTranscript(messages) {
  return messages
    .map((m) => {
      const role = m.role === "user" ? "Student" : "VoxCode";
      const content = (m.content || "").trim();
      return content ? `[${role}]: ${content}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

module.exports = {
  isSummarizerEnabled,
  summarizeExchangeBlock,
  buildTranscript,
};
