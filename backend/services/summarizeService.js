/**
 * Summarizing AI service — compresses older chat history into a running summary.
 *
 * Runs asynchronously, completely independent of the Main AI chat path.
 * Never blocks the user-facing response.
 *
 * Configuration (from .env, never committed):
 *   SUMMARIZE_API_URL  — endpoint of the summarizing AI provider
 *   SUMMARIZE_API_KEY  — API key for that provider
 *   SUMMARIZE_MODEL    — model name to use
 *   SUMMARIZE_ENABLED  — "true" to enable summarization
 */

const SUMMARIZE_API_URL = process.env.SUMMARIZE_API_URL || "";
const SUMMARIZE_API_KEY = process.env.SUMMARIZE_API_KEY || "";
const SUMMARIZE_MODEL = process.env.SUMMARIZE_MODEL || "summarizer";
const SUMMARIZE_ENABLED = process.env.SUMMARIZE_ENABLED === "true";

// Maximum characters to send to the summarizer per block (keeps cost/latency low).
const MAX_BLOCK_CHARS = 12000;

/**
 * Check if the summarizer is configured and enabled.
 */
function isSummarizerConfigured() {
  return SUMMARIZE_ENABLED && Boolean(SUMMARIZE_API_URL) && Boolean(SUMMARIZE_API_KEY);
}

/**
 * Send a block of exchanges + existing summary to the summarizing AI.
 * Returns the new combined summary string.
 *
 * @param {Array} messages — message objects (role, content, at) to summarize
 * @param {string} existingSummary — previously saved running summary (may be empty)
 * @returns {Promise<string>}
 */
async function summarizeExchangeBlock(messages, existingSummary = "") {
  if (!isSummarizerConfigured()) {
    // Not configured — summarization is a no-op. Return existing summary unchanged.
    return existingSummary;
  }

  // Build the transcript text from messages.
  const transcript = messages
    .map((m) => {
      const role = m.role === "user" ? "Student" : "VoxCode";
      const content = (m.content || "").trim();
      return content ? `[${role}]: ${content}` : "";
    })
    .filter(Boolean)
    .join("\n");

  // Truncate if too long to protect cost/latency.
  const blockText = transcript.slice(0, MAX_BLOCK_CHARS);

  const prompt = `You are a conversation summarizer. Your job is to compress a block of chat exchanges into a concise running summary.

Previous running summary (may be empty):
"${existingSummary}"

New exchanges to incorporate:
${blockText}

Instructions:
- Produce a single updated running summary that merges the previous summary with the new exchanges.
- Keep it concise (under 800 words). Preserve: key coding concepts discussed, decisions made, code snippets mentioned (by language/topic, not full source), unresolved questions, and the student's current level/goals.
- Do NOT include greetings, pleasantries, or meta-commentary.
- Output ONLY the summary text, no markdown fences, no labels like "Summary:".`;

  try {
    const response = await fetch(SUMMARIZE_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SUMMARIZE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: SUMMARIZE_MODEL,
        messages: [
          { role: "system", content: "You are a helpful conversation summarizer." },
          { role: "user", content: prompt },
        ],
        temperature: 0.3,
        max_tokens: 1200,
      }),
      // 30 second timeout via AbortController
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      console.error(`Summarizer HTTP ${response.status}`);
      return existingSummary;
    }

    const data = await response.json();

    const summary =
      data?.choices?.[0]?.message?.content ||
      data?.summary ||
      data?.text ||
      "";

    return summary.trim() || existingSummary;
  } catch (error) {
    console.error("Summarizer error:", error.message);
    // On failure, return existing summary unchanged — never block the main path.
    return existingSummary;
  }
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
  isSummarizerConfigured,
  summarizeExchangeBlock,
  buildTranscript,
};
