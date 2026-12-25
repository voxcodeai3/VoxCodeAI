/**
 * VoxCode Model Manager — multi-model pool with failover and backoff.
 *
 * Reads model configuration from numbered env vars:
 *   AI_MODEL_N_PROVIDER, AI_MODEL_N_NAME, AI_MODEL_N_API_KEY,
 *   AI_MODEL_N_BASE_URL, AI_MODEL_N_PRIORITY   (N = 1, 2, 3, …)
 *
 * Falls back to legacy single-model vars when no numbered vars exist:
 *   AI_PROVIDER, AI_MODEL, AI_API_KEY, AI_BASE_URL
 *
 * Runtime state (backoff timers, last error) is persisted to disk so
 * rate-limited models stay asleep across server restarts.
 */

const fs = require("fs");
const path = require("path");

const SLEEP_DURATION_MS = 60 * 60 * 1000; // max backoff: 1 hour
const MIN_SLEEP_MS = 60 * 1000; // first rate-limit backoff: 1 minute
// A model parked as UNAVAILABLE (bad key, deprecated model, …) gets another
// chance after this long, so a topped-up account or fixed key recovers without
// a server restart.
const UNAVAILABLE_RETRY_MS = 15 * 60 * 1000;
const STATE_FILE = path.join(__dirname, "..", "model-state.json");

/* ── Normalized error categories ───────────────────────────────────────── */

const ERROR_CATEGORIES = {
  RATE_LIMITED: "RATE_LIMITED",
  TIMEOUT: "TIMEOUT",
  UNAVAILABLE: "UNAVAILABLE",
  SERVER_ERROR: "SERVER_ERROR",
  AUTH_ERROR: "AUTH_ERROR",
  INVALID_REQUEST: "INVALID_REQUEST",
  CONFIG_ERROR: "CONFIG_ERROR",
  UNKNOWN: "UNKNOWN",
};

/* ── Env var parsing ────────────────────────────────────────────────────── */

function parseNumberedModels() {
  const models = [];
  for (let i = 1; i <= 20; i++) {
    const provider = (process.env[`AI_MODEL_${i}_PROVIDER`] || "").trim();
    const name = (process.env[`AI_MODEL_${i}_NAME`] || "").trim();
    const apiKey = (process.env[`AI_MODEL_${i}_API_KEY`] || "").trim();
    const baseUrl = (process.env[`AI_MODEL_${i}_BASE_URL`] || "").trim();
    const priority = parseInt(process.env[`AI_MODEL_${i}_PRIORITY`], 10) || i;

    if (!apiKey) continue; // skip unconfigured slots

    models.push({
      id: `model-${i}`,
      provider: provider || null,
      name: name || null,
      apiKey,
      baseUrl: baseUrl || null,
      priority,
    });
  }
  return models;
}

function parseLegacyModel() {
  const provider = (process.env.AI_PROVIDER || "").trim().toLowerCase();
  const name = (process.env.AI_MODEL || "").trim();
  const apiKey = (process.env.AI_API_KEY || "").trim();
  const baseUrl = (process.env.AI_BASE_URL || "").trim();

  if (!apiKey) return null;

  return {
    id: "model-legacy",
    provider: provider || null,
    name: name || null,
    apiKey,
    baseUrl: baseUrl || null,
    priority: 1,
  };
}

/* ── Model Manager class ────────────────────────────────────────────────── */

class ModelManager {
  constructor() {
    /** @type {Map<string, object>} id → runtime model state */
    this.models = new Map();
    this.initialized = false;
  }

  /**
   * Load configuration from env vars and merge any persisted sleep state.
   * Safe to call multiple times (idempotent after first init).
   */
  init() {
    if (this.initialized) return;

    let configs = parseNumberedModels();
    if (!configs.length) {
      const legacy = parseLegacyModel();
      if (legacy) configs = [legacy];
    }

    // Load persisted state (sleep timers survive restarts).
    const persisted = this._loadState();

    for (const cfg of configs) {
      const saved = persisted[cfg.id];
      this.models.set(cfg.id, {
        ...cfg,
        status: "AVAILABLE",
        sleepStartedAt: saved?.sleepStartedAt || null,
        sleepUntil: saved?.sleepUntil || null,
        lastError: saved?.lastError || null,
        lastErrorMessage: saved?.lastErrorMessage || null,
        unavailableSince: null,
        lastUsedAt: null,
        consecutiveFailures: 0,
      });
      console.log(
        `[ModelManager] ${cfg.id}: provider=${cfg.provider || "(none)"} model=${cfg.name || "(default)"}`,
      );
    }

    // Restore sleeping models whose wake time hasn't passed yet.
    const now = Date.now();
    for (const [, m] of this.models) {
      if (m.sleepUntil && m.sleepUntil > now) {
        m.status = "SLEEPING";
      } else if (m.sleepUntil) {
        // Wake time already passed on restart — wake immediately.
        this._markHealthy(m);
      }
    }

    this.initialized = true;
    const count = this.models.size;
    if (count) {
      console.log(`[ModelManager] Loaded ${count} model(s).`);
    } else {
      console.log("[ModelManager] No AI models configured.");
    }
  }

  /** Number of configured models. */
  get size() {
    return this.models.size;
  }

  /**
   * Select the highest-priority usable model.
   * Sleeping/unavailable models are skipped. IN_USE models stay selectable so
   * concurrent requests (e.g. auto-start + a quick retry) do not fail with a
   * false "all models unavailable" just because one call is in flight.
   * `excludeIds` lets a failover loop pick the next distinct model instead of
   * retrying the model that just failed.
   * Returns null when no model is available.
   */
  select(excludeIds = null) {
    this._wakeExpiredModels();

    let best = null;
    for (const [, m] of this.models) {
      if (m.status === "SLEEPING" || m.status === "UNAVAILABLE") continue;
      if (excludeIds && typeof excludeIds.has === "function" && excludeIds.has(m.id)) continue;
      if (!best || m.priority < best.priority) best = m;
    }

    if (best) {
      best.status = "IN_USE";
      best.lastUsedAt = Date.now();
    }

    return best;
  }

  /**
   * Return a model to AVAILABLE after a successful response.
   * @param {string} modelId
   */
  release(modelId) {
    const m = this.models.get(modelId);
    if (!m) return;
    if (m.status === "IN_USE") {
      m.status = "AVAILABLE";
      m.consecutiveFailures = 0;
    }
    this._saveState();
  }

  /**
   * Record a failure using the policy that fits its category.
   * Rate limits back off, auth/config problems park the model, and transient
   * failures are retried before backing off.
   * @param {string} modelId
   * @param {string} category
   * @param {Error|string|null} error
   */
  recordFailure(modelId, category, error = null) {
    if (category === ERROR_CATEGORIES.RATE_LIMITED) {
      return this.markRateLimited(modelId, category, error);
    }
    if (
      category === ERROR_CATEGORIES.AUTH_ERROR ||
      category === ERROR_CATEGORIES.INVALID_REQUEST ||
      category === ERROR_CATEGORIES.CONFIG_ERROR
    ) {
      return this.markUnavailable(modelId, category, error);
    }
    return this.markError(modelId, category, error);
  }

  /**
   * Mark a model as rate-limited and put it to sleep with exponential backoff
   * (1 minute → 2 → 4 → 8 … capped at 1 hour). Short backoffs mean a
   * per-minute free-tier quota recovers quickly instead of an hour of downtime.
   * @param {string} modelId
   * @param {string} reason
   * @param {Error|string|null} error
   */
  markRateLimited(modelId, reason = "RATE_LIMITED", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.consecutiveFailures += 1;
    this._sleep(m, reason, error);
  }

  /**
   * Mark a model as unavailable (bad key, deprecated model, missing config).
   * It is retried automatically after UNAVAILABLE_RETRY_MS so a fixed key or
   * topped-up account recovers without a restart.
   * @param {string} modelId
   * @param {string} reason
   * @param {Error|string|null} error
   */
  markUnavailable(modelId, reason = "UNAVAILABLE", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.status = "UNAVAILABLE";
    m.lastError = reason;
    m.lastErrorMessage = this._describe(error, m.apiKey);
    m.unavailableSince = Date.now();
    m.consecutiveFailures += 1;

    console.log(`[AI] ${m.id} marked unavailable: ${reason}.`);
    this._saveState();
  }

  /**
   * Mark a model as temporarily errored — it stays AVAILABLE for retry
   * on the next request (unless it hits the failure threshold).
   * @param {string} modelId
   * @param {string} reason
   * @param {Error|string|null} error
   */
  markError(modelId, reason = "UNKNOWN", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.consecutiveFailures += 1;
    m.lastError = reason;
    m.lastErrorMessage = this._describe(error, m.apiKey);

    // If it keeps failing, put it to sleep with backoff.
    if (m.consecutiveFailures >= 3) {
      this._sleep(m, reason, error);
      return;
    }

    // Return to available so the next request can try a different model
    // (the failover loop will try the next one anyway).
    if (m.status === "IN_USE") m.status = "AVAILABLE";

    this._saveState();
  }

  /**
   * Check whether a sleeping model is now available.
   * Performs a lightweight health check.
   * @param {string} modelId
   * @returns {Promise<boolean>} true if the model is available again
   */
  async healthCheck(modelId) {
    const m = this.models.get(modelId);
    if (!m) return false;

    console.log(`[AI] ${m.id} wake-up health check started.`);

    try {
      await this._probe(m);
      this._markHealthy(m);
      console.log(`[AI] ${m.id} available. Returned to active pool.`);
      this._saveState();
      return true;
    } catch (err) {
      const category = categorizeError(err);
      if (category === ERROR_CATEGORIES.RATE_LIMITED) {
        // Sleep again with a longer backoff.
        m.consecutiveFailures += 1;
        this._sleep(m, "RATE_LIMITED", err);
        console.log(`[AI] ${m.id} still rate limited.`);
      } else {
        // Non-rate-limit error — park it, with automatic retry later.
        m.status = "UNAVAILABLE";
        m.lastError = category;
        m.lastErrorMessage = this._describe(err, m.apiKey);
        m.unavailableSince = Date.now();
        console.log(`[AI] ${m.id} health check failed: ${category}. Marked unavailable.`);
        this._saveState();
      }
      return false;
    }
  }

  /**
   * Actively test every configured model and update its status.
   * Used by the admin diagnostics panel.
   * @returns {Promise<Array<{id: string, ok: boolean, category: string|null, message: string|null}>>}
   */
  async probeAll() {
    const results = [];
    for (const [, m] of this.models) {
      try {
        await this._probe(m);
        this._markHealthy(m);
        console.log(`[AI] ${m.id} probe OK.`);
        results.push({ id: m.id, ok: true, category: null, message: null });
      } catch (err) {
        const category = categorizeError(err);
        m.lastError = category;
        m.lastErrorMessage = this._describe(err, m.apiKey);

        if (category === ERROR_CATEGORIES.RATE_LIMITED) {
          m.consecutiveFailures += 1;
          this._sleep(m, category, err);
        } else if (
          category === ERROR_CATEGORIES.AUTH_ERROR ||
          category === ERROR_CATEGORIES.INVALID_REQUEST ||
          category === ERROR_CATEGORIES.CONFIG_ERROR
        ) {
          m.status = "UNAVAILABLE";
          m.unavailableSince = Date.now();
        } else if (m.status !== "SLEEPING") {
          // Transient network/server error — leave it usable.
          m.status = "AVAILABLE";
        }

        console.log(`[AI] ${m.id} probe failed: ${category}.`);
        results.push({
          id: m.id,
          ok: false,
          category,
          message: m.lastErrorMessage,
        });
      }
    }
    this._saveState();
    return results;
  }

  /**
   * Reset one model (or all of them) back to AVAILABLE and clear its errors.
   * @param {string|null} modelId
   * @returns {number} number of models reset
   */
  reset(modelId = null) {
    const targets = modelId
      ? [this.models.get(modelId)].filter(Boolean)
      : [...this.models.values()];

    for (const m of targets) {
      this._markHealthy(m);
      console.log(`[AI] ${m.id} status reset by admin.`);
    }
    if (targets.length) this._saveState();
    return targets.length;
  }

  /**
   * Snapshot of all model statuses (no secrets).
   * @param {{ includeDetails?: boolean }} options
   */
  getStatus({ includeDetails = false } = {}) {
    this._wakeExpiredModels();
    const now = Date.now();
    const snapshot = [];
    for (const [, m] of this.models) {
      const entry = {
        id: m.id,
        provider: m.provider,
        name: m.name,
        priority: m.priority,
        status: m.status,
        lastError: m.lastError,
        sleepUntil: m.sleepUntil ? new Date(m.sleepUntil).toISOString() : null,
        retryInMs: m.sleepUntil ? Math.max(0, m.sleepUntil - now) : 0,
      };
      if (includeDetails) {
        entry.lastErrorMessage = m.lastErrorMessage || null;
        entry.consecutiveFailures = m.consecutiveFailures;
      }
      snapshot.push(entry);
    }
    return snapshot.sort((a, b) => a.priority - b.priority);
  }

  /* ── Internal helpers ─────────────────────────────────────────────────── */

  /** Put a model to sleep using exponential backoff based on its failures. */
  _sleep(m, reason, error = null) {
    const now = Date.now();
    const failures = Math.max(1, m.consecutiveFailures);
    const backoff = Math.min(
      SLEEP_DURATION_MS,
      MIN_SLEEP_MS * 2 ** Math.min(failures - 1, 10),
    );

    m.status = "SLEEPING";
    m.sleepStartedAt = now;
    m.sleepUntil = now + backoff;
    m.lastError = reason;
    m.lastErrorMessage = this._describe(error, m.apiKey);

    const wakeTime = new Date(m.sleepUntil).toISOString();
    console.log(
      `[AI] ${m.id} ${reason === "RATE_LIMITED" ? "rate limited" : `failing (${reason})`}. Sleeping ${Math.round(backoff / 1000)}s until ${wakeTime}.`,
    );

    this._saveState();
  }

  /** Clear every failure marker and return the model to the pool. */
  _markHealthy(m) {
    m.status = "AVAILABLE";
    m.sleepStartedAt = null;
    m.sleepUntil = null;
    m.lastError = null;
    m.lastErrorMessage = null;
    m.unavailableSince = null;
    m.consecutiveFailures = 0;
  }

  /** Short, redacted error text safe to expose to admins. */
  _describe(error, apiKey) {
    const raw = typeof error === "string" ? error : error?.message;
    if (!raw) return null;

    let text = String(raw).slice(0, 300);
    if (apiKey) text = text.split(apiKey).join("[redacted]");
    return text
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  }

  /** Wake any sleeping models whose sleep period has elapsed. */
  _wakeExpiredModels() {
    const now = Date.now();
    for (const [, m] of this.models) {
      if (m.status === "SLEEPING") {
        if (!m.sleepUntil || m.sleepUntil <= now) {
          // Backoff elapsed — give the model another chance.
          this._markHealthy(m);
        }
        continue;
      }

      // Parked models are retried after a cooldown so they recover on their
      // own once the key/credits/config are fixed.
      if (
        m.status === "UNAVAILABLE" &&
        m.unavailableSince &&
        m.unavailableSince + UNAVAILABLE_RETRY_MS <= now
      ) {
        this._markHealthy(m);
      }
    }
  }

  /** Lightweight probe — makes a minimal request to verify the model responds. */
  async _probe(m) {
    const timeout = 15000;
    const baseUrl = normalizeBaseUrl(m.baseUrl) || "https://api.openai.com/v1";
    const url = `${baseUrl}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${m.apiKey}`,
        },
        body: JSON.stringify({
          model: m.name || "gpt-4o-mini",
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 16,
          temperature: 0,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        // Keep the provider's reason — it is what explains 401/402/404/429.
        const body = await res.text().catch(() => "");
        throw Object.assign(
          new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`),
          { status: res.status },
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /* ── Persistence ──────────────────────────────────────────────────────── */

  _saveState() {
    const state = {};
    for (const [id, m] of this.models) {
      state[id] = {
        sleepStartedAt: m.sleepStartedAt,
        sleepUntil: m.sleepUntil,
        lastError: m.lastError,
        lastErrorMessage: m.lastErrorMessage,
      };
    }
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    } catch {
      /* non-fatal */
    }
  }

  _loadState() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      }
    } catch {
      /* corrupted or missing — start fresh */
    }
    return {};
  }
}

/* ── Error categorization (provider-neutral) ────────────────────────────── */

function categorizeError(err) {
  const msg = (err?.message || "").toLowerCase();
  const status = err?.status || err?.statusCode || 0;
  if (err?.code === "AI_NOT_CONFIGURED") return ERROR_CATEGORIES.CONFIG_ERROR;

  // HTTP 429 — universal rate limit.
  if (status === 429 || msg.includes("429")) return ERROR_CATEGORIES.RATE_LIMITED;

  // Common rate-limit phrases across providers.
  const rateLimitPhrases = [
    "rate limit",
    "rate_limit",
    "ratelimit",
    "quota exceeded",
    "usage limit",
    "too many requests",
    "requests per",
    "tokens per",
    "credits have been exhausted",
    "insufficient credits",
    "insufficient_quota",
    "billing",
    "limit reached",
    "throttl",
  ];
  if (rateLimitPhrases.some((p) => msg.includes(p))) return ERROR_CATEGORIES.RATE_LIMITED;

  // Timeout / abort.
  if (msg.includes("abort") || msg.includes("timeout") || msg.includes("timed out"))
    return ERROR_CATEGORIES.TIMEOUT;

  // Server errors (5xx).
  if (status >= 500 || msg.includes("500") || msg.includes("502") || msg.includes("503"))
    return ERROR_CATEGORIES.SERVER_ERROR;

  // Auth errors.
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("unauthorized") ||
    msg.includes("forbidden") ||
    msg.includes("invalid api key") ||
    msg.includes("authentication") ||
    msg.includes("invalid_api_key") ||
    msg.includes("api key not valid") ||
    msg.includes("no auth credentials")
  )
    return ERROR_CATEGORIES.AUTH_ERROR;

  // Bad request / unknown model. Retrying these never helps, so they must not
  // be treated as transient — they need a configuration change.
  if (
    status === 400 ||
    status === 404 ||
    msg.includes("invalid_request") ||
    msg.includes("bad request") ||
    msg.includes("model not found") ||
    msg.includes("model does not exist") ||
    msg.includes("does not exist") ||
    msg.includes("no endpoints found") ||
    msg.includes("not a valid model") ||
    msg.includes("unsupported model") ||
    msg.includes("deprecated")
  )
    return ERROR_CATEGORIES.INVALID_REQUEST;

  // Unavailable / network. Node's fetch reports these as "fetch failed" /
  // "ECONNRESET", which used to fall through to the (permanently parked)
  // UNKNOWN category.
  if (
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("enotfound") ||
    msg.includes("etimedout") ||
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("socket hang up") ||
    msg.includes("unavailable")
  )
    return ERROR_CATEGORIES.UNAVAILABLE;

  return ERROR_CATEGORIES.UNKNOWN;
}

/** Check if a category is retryable (safe to failover to another model). */
function isRetryable(category) {
  return (
    category === ERROR_CATEGORIES.RATE_LIMITED ||
    category === ERROR_CATEGORIES.TIMEOUT ||
    category === ERROR_CATEGORIES.UNAVAILABLE ||
    category === ERROR_CATEGORIES.SERVER_ERROR
  );
}

/**
 * Normalize a base URL to the API root.
 * Tolerates users pasting the full endpoint (.../v1/chat/completions) or a
 * trailing slash — callers always append "/chat/completions" themselves.
 */
function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions\/?$/i, "");
}

/** Singleton instance shared across the application. */
const modelManager = new ModelManager();

module.exports = {
  modelManager,
  ModelManager,
  ERROR_CATEGORIES,
  categorizeError,
  isRetryable,
  normalizeBaseUrl,
  SLEEP_DURATION_MS,
};
