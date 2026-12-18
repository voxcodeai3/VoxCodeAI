/**
 * VoxCode Summarizing AI service — compresses older chat history into a running
 * summary using the same multi-model failover architecture as the Main AI.
 *
 * Reuses the shared modelManager so a model sleeping for the Main AI is also
 * sleeping for the summarizer (consistent 1-hour sleep across the app).
 * Never blocks the Main AI chat path — runs asynchronously, fire-and-forget.
 *
 * Configuration (from .env, never committed):
 *   SUMMARIZE_ENABLED — "true" to enable summarization
 *   SUMMARIZE_MODEL   — optional model-name override for the selected pool
 *                       model (falls back to the pool model's own name)
 *
 * Reuses the shared AI_MODEL_1..5 pool for credentials and failover —
 * no separate summarizer API URL/key variables exist.
 */

const {
  modelManager,
  categorizeError,
  isRetryable,
  normalizeBaseUrl,
} = require("./modelManager");

const DEFAULT_MODELS = {
  compatible: "gpt-4o-mini",
};

const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

// Maximum characters to send to the summarizer per block (keeps cost/latency low).
const MAX_BLOCK_CHARS = 12000;
const REQUEST_TIMEOUT_MS = 30000;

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
 * Call a single model for summarization (OpenAI-compatible endpoint).
 * Returns the raw text content from the model's response.
 */
async function callSummarizeModel(model, prompt) {
  const provider = (model.provider || "").toLowerCase();

  let baseUrl;
  const extraHeaders = {};

  if (provider === "openrouter") {
    baseUrl = model.baseUrl || DEFAULT_BASE_URLS.openrouter;
    extraHeaders["HTTP-Referer"] = process.env.FRONTEND_URL || "http://localhost:5173";
  } else if (provider === "openai") {
    baseUrl = model.baseUrl || DEFAULT_BASE_URLS.openai;
  } else {
    baseUrl = model.baseUrl;
    if (!baseUrl) {
      const err = new Error(
        "No base URL for the selected model — set AI_MODEL_x_BASE_URL for the 'compatible' provider."
      );
      err.code = "AI_NOT_CONFIGURED";
      throw err;
    }
  }

  const modelName = process.env.SUMMARIZE_MODEL || model.name || DEFAULT_MODELS.compatible;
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
        model: modelName,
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
 * multi-model failover (same architecture as Main AI).
 *
 * If a model is rate-limited it is put to sleep with exponential backoff
 * (1 minute → 1 hour cap). Auth/config errors park the model. All other
 * failures fail over to the next available model.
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

  modelManager.init();

  if (modelManager.size === 0) {
    // No models configured — summarization is unavailable but non-fatal.
    return existingSummary;
  }

  const prompt = buildSummarizePrompt(messages, existingSummary);
  const attempted = new Set();

  // Failover loop — try each available model once per summarization.
  for (let attempt = 0; attempt < modelManager.size; attempt++) {
    const model = modelManager.select();

    if (!model) break; // no more available models

    attempted.add(model.id);

    try {
      const summary = await callSummarizeModel(model, prompt);

      // Success — release model back to pool.
      modelManager.release(model.id);

      const trimmed = summary.trim();
      return trimmed || existingSummary;
    } catch (err) {
      const category = categorizeError(err);
      modelManager.recordFailure(model.id, category, err);

      // With a single model, surface the real config problem instead of
      // silently returning a stale summary.
      if (modelManager.size === 1) {
        if (category === "AUTH_ERROR" || category === "CONFIG_ERROR") {
          return existingSummary;
        }
        if (!isRetryable(category)) return existingSummary;
      }
      // Otherwise keep trying the remaining models.
    }
  }

  // All models exhausted — return existing summary unchanged (never block).
  console.error("[Summarizer] All models temporarily unavailable for summarization.");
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
