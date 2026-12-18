/**
 * VoxCode Summarizing AI service — compresses older chat history into a running
 * summary.
 *
 * FULLY SEPARATE from the Main AI: uses its own dedicated endpoint, API key
 * and model (SUMMARIZE_API_URL / SUMMARIZE_API_KEY / SUMMARIZE_MODEL).
 * It never touches the AI_MODEL_1..20 pool, its credentials, or its
 * failover/sleep state — and the Main AI never uses the summarizer's key.
 *
 * Runs asynchronously (fire-and-forget) from the chat path; on any failure
 * it returns the existing summary unchanged and never blocks the Main AI.
 *
 * Configuration (from .env, never committed):
 *   SUMMARIZE_ENABLED  — "true" to enable summarization
 *   SUMMARIZE_API_URL  — OpenAI-compatible BASE url, e.g. https://api.openai.com/v1
 *                        (the service appends /chat/completions)
 *   SUMMARIZE_API_KEY  — dedicated API key for the summarizing provider
 *   SUMMARIZE_MODEL    — model name, e.g. gpt-4o-mini
 */

const REQUEST_TIMEOUT_MS = 30000;
// Maximum characters to send to the summarizer per block (keeps cost/latency low).
const MAX_BLOCK_CHARS = 12000;
// Transient failures (network, 5xx, timeout) get one quick retry.
const MAX_ATTEMPTS = 2;

function normalizeBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

/**
 * Check if the summarizer feature flag is enabled.
 */
function isSummarizerEnabled() {
  return process.env.SUMMARIZE_ENABLED === "true";
}

/**
 * Read the dedicated summarizer configuration. Returns null when incomplete.
 */
function getSummarizerConfig() {
  const baseUrl = normalizeBaseUrl(process.env.SUMMARIZE_API_URL);
  const apiKey = (process.env.SUMMARIZE_API_KEY || "").trim();
  const model = (process.env.SUMMARIZE_MODEL || "").trim();

  if (!baseUrl || !apiKey || !model) return null;
  return { baseUrl, apiKey, model };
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
 * Call the dedicated summarizer endpoint once (OpenAI-compatible).
 * Returns the raw text content from the model's response.
 */
async function callSummarizeModel(config, prompt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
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
      // Auth / config errors are permanent — retrying is pointless.
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        err.permanent = true;
      }
      throw err;
    }

    const data = await res.json();
    return data?.choices?.[0]?.message?.content || "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a block of exchanges + existing summary to the dedicated summarizing AI.
 *
 * @param {Array} messages — message objects (role, content, at) to summarize
 * @param {string} existingSummary — previously saved running summary (may be empty)
 * @returns {Promise<string>} — new combined summary, or existingSummary on failure
 */
async function summarizeExchangeBlock(messages, existingSummary = "") {
  if (!isSummarizerEnabled()) {
    // Feature disabled — summarization is a no-op.
    return existingSummary;
  }

  const config = getSummarizerConfig();
  if (!config) {
    console.error(
      "[Summarizer] SUMMARIZE_API_URL / SUMMARIZE_API_KEY / SUMMARIZE_MODEL not fully configured — skipping."
    );
    return existingSummary;
  }

  const prompt = buildSummarizePrompt(messages, existingSummary);

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const summary = await callSummarizeModel(config, prompt);
      const trimmed = summary.trim();
      return trimmed || existingSummary;
    } catch (err) {
      lastError = err;
      if (err.permanent || attempt === MAX_ATTEMPTS) break;
      // Brief pause before the one retry (network hiccup / 5xx).
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // Failure — keep the old summary so chat is never affected.
  console.error(`[Summarizer] Failed: ${lastError?.message || "unknown error"}`);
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
