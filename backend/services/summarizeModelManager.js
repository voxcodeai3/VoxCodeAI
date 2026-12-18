/**
 * VoxCode Summarizing Model Manager — the summarizer's OWN multi-model pool
 * with failover and backoff. This is a structural copy of the Main AI's
 * modelManager, but FULLY ISOLATED:
 *
 *   - Reads its own numbered env vars:
 *     SUMMARIZE_MODEL_N_PROVIDER, SUMMARIZE_MODEL_N_NAME,
 *     SUMMARIZE_MODEL_N_API_KEY, SUMMARIZE_MODEL_N_BASE_URL,
 *     SUMMARIZE_MODEL_N_PRIORITY   (N = 1, 2, 3, … up to 20)
 *
 *   - Falls back to single-slot vars when no numbered vars exist:
 *     SUMMARIZE_API_URL, SUMMARIZE_API_KEY, SUMMARIZE_MODEL
 *
 *   - Persists sleep state to its OWN file (summarize-model-state.json)
 *     so it never interferes with the Main AI's model-state.json.
 *
 *   - Never reads AI_MODEL_* credentials, and the Main AI never reads
 *     SUMMARIZE_* credentials. The two pools are completely independent:
 *     a model sleeping for the Main AI does NOT sleep for the summarizer
 *     (and vice versa).
 *
 * Same behavior as the Main AI pool: highest-priority AVAILABLE model is
 * selected, rate-limited models sleep with exponential backoff (1 min → 1 hr
 * cap), auth/config errors park the model (auto-retry after 15 min).
 *
 * Error categorization helpers are imported from modelManager so both pools
 * classify provider errors identically (pure functions — no shared state).
 */

const fs = require("fs");
const path = require("path");

const {
  ERROR_CATEGORIES,
  categorizeError,
  isRetryable,
  normalizeBaseUrl,
  SLEEP_DURATION_MS,
} = require("./modelManager");

const MIN_SLEEP_MS = 60 * 1000; // first rate-limit backoff: 1 minute
const UNAVAILABLE_RETRY_MS = 15 * 60 * 1000; // parked models retry after 15 min
const STATE_FILE = path.join(__dirname, "..", "summarize-model-state.json");
const LOG_TAG = "[SummarizeModelManager]";

/* ── Env var parsing ────────────────────────────────────────────────────── */

function parseNumberedModels() {
  const models = [];
  for (let i = 1; i <= 20; i++) {
    const provider = (process.env[`SUMMARIZE_MODEL_${i}_PROVIDER`] || "").trim();
    const name = (process.env[`SUMMARIZE_MODEL_${i}_NAME`] || "").trim();
    const apiKey = (process.env[`SUMMARIZE_MODEL_${i}_API_KEY`] || "").trim();
    const baseUrl = (process.env[`SUMMARIZE_MODEL_${i}_BASE_URL`] || "").trim();
    const priority = parseInt(process.env[`SUMMARIZE_MODEL_${i}_PRIORITY`], 10) || i;

    if (!apiKey) continue; // skip unconfigured slots

    models.push({
      id: `summarize-model-${i}`,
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
  const name = (process.env.SUMMARIZE_MODEL || "").trim();
  const apiKey = (process.env.SUMMARIZE_API_KEY || "").trim();
  const baseUrl = (process.env.SUMMARIZE_API_URL || "").trim();

  if (!apiKey) return null;

  return {
    id: "summarize-model-legacy",
    provider: null,
    name: name || null,
    apiKey,
    baseUrl: baseUrl || null,
    priority: 1,
  };
}

/* ── Summarize Model Manager class (copy of Main AI ModelManager) ───────── */

class SummarizeModelManager {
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
        `${LOG_TAG} ${cfg.id}: provider=${cfg.provider || "(none)"} model=${cfg.name || "(default)"}`,
      );
    }

    // Restore sleeping models whose wake time hasn't passed yet.
    const now = Date.now();
    for (const [, m] of this.models) {
      if (m.sleepUntil && m.sleepUntil > now) {
        m.status = "SLEEPING";
      } else if (m.sleepUntil) {
        this._markHealthy(m);
      }
    }

    this.initialized = true;
    const count = this.models.size;
    if (count) {
      console.log(`${LOG_TAG} Loaded ${count} summarizer model(s).`);
    } else {
      console.log(`${LOG_TAG} No summarizer models configured.`);
    }
  }

  /** Number of configured models. */
  get size() {
    return this.models.size;
  }

  /**
   * Select the highest-priority AVAILABLE model.
   * Returns null when no model is available.
   */
  select() {
    this._wakeExpiredModels();

    let best = null;
    for (const [, m] of this.models) {
      if (m.status !== "AVAILABLE") continue;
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
   * Mark a model as rate-limited and put it to sleep with exponential
   * backoff (1 minute → 2 → 4 → 8 … capped at 1 hour).
   */
  markRateLimited(modelId, reason = "RATE_LIMITED", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.consecutiveFailures += 1;
    this._sleep(m, reason, error);
  }

  /**
   * Mark a model as unavailable (bad key, deprecated model, missing config).
   * Retried automatically after UNAVAILABLE_RETRY_MS.
   */
  markUnavailable(modelId, reason = "UNAVAILABLE", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.status = "UNAVAILABLE";
    m.lastError = reason;
    m.lastErrorMessage = this._describe(error, m.apiKey);
    m.unavailableSince = Date.now();
    m.consecutiveFailures += 1;

    console.log(`${LOG_TAG} ${m.id} marked unavailable: ${reason}.`);
    this._saveState();
  }

  /**
   * Mark a model as temporarily errored — it stays AVAILABLE for retry
   * unless it hits the failure threshold.
   */
  markError(modelId, reason = "UNKNOWN", error = null) {
    const m = this.models.get(modelId);
    if (!m) return;

    m.consecutiveFailures += 1;
    m.lastError = reason;
    m.lastErrorMessage = this._describe(error, m.apiKey);

    if (m.consecutiveFailures >= 3) {
      this._sleep(m, reason, error);
      return;
    }

    if (m.status === "IN_USE") m.status = "AVAILABLE";

    this._saveState();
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

  /**
   * Reset one model (or all of them) back to AVAILABLE and clear errors.
   * @param {string|null} modelId
   * @returns {number} number of models reset
   */
  reset(modelId = null) {
    const targets = modelId
      ? [this.models.get(modelId)].filter(Boolean)
      : [...this.models.values()];

    for (const m of targets) {
      this._markHealthy(m);
      console.log(`${LOG_TAG} ${m.id} status reset.`);
    }
    if (targets.length) this._saveState();
    return targets.length;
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
      `${LOG_TAG} ${m.id} ${reason === "RATE_LIMITED" ? "rate limited" : `failing (${reason})`}. Sleeping ${Math.round(backoff / 1000)}s until ${wakeTime}.`,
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
          this._markHealthy(m);
        }
        continue;
      }

      if (
        m.status === "UNAVAILABLE" &&
        m.unavailableSince &&
        m.unavailableSince + UNAVAILABLE_RETRY_MS <= now
      ) {
        this._markHealthy(m);
      }
    }
  }

  /* ── Persistence (own file — never touches model-state.json) ──────────── */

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

/** Singleton instance for the summarizer pool (isolated from Main AI). */
const summarizeModelManager = new SummarizeModelManager();

module.exports = {
  summarizeModelManager,
  SummarizeModelManager,
};
