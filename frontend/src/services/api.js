import axios from 'axios'
import { getToken } from './auth'

// ── Backend cold-start status (Render free tier) ────────────────────────
// Render spins down after inactivity; the first /api request returns an
// HTML "activating" page instead of JSON. This flag is flipped ONLY while
// that is happening so a single loading overlay can be shown. It defaults
// to false and is never touched on normal requests — the rest of the UI
// renders exactly as before.
export const backendStatus = {
  startingUp: false,
}

const BACKEND_STATUS_EVENT = 'voxcode:backend-status'

function emitBackendStatus() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(BACKEND_STATUS_EVENT))
  }
}

function setStartingUp(value) {
  if (backendStatus.startingUp === value) return
  backendStatus.startingUp = value
  emitBackendStatus()
}

// Returns an unsubscribe function.
export function subscribeBackendStatus(callback) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(BACKEND_STATUS_EVENT, callback)
  return () => window.removeEventListener(BACKEND_STATUS_EVENT, callback)
}

const baseURL = import.meta.env.DEV
  ? '/api'
  : (import.meta.env.VITE_API_URL || 'http://localhost:5000/api');

const api = axios.create({
  baseURL,
  // AI generation (teaching lessons, chat) can take a while — the backend's
  // own AI timeout is 45s per model plus failover. The client must wait longer
  // than the backend or it aborts first and shows a generic error instead of
  // the real response/error.
  timeout: 120000, // 120 seconds
})

api.interceptors.request.use((config) => {
  const token = getToken()
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  if (!(config.data instanceof FormData)) {
    config.headers['Content-Type'] = 'application/json'
  }
  return config
})

// ── Cold-start handling ─────────────────────────────────────────────────
// If (and only if) a response comes back as HTML, the backend is still
// booting: show the loading overlay, wait, and retry a few times. Any
// normal JSON response passes straight through with zero changes.
const MAX_COLD_START_RETRIES = 3
const COLD_START_RETRY_DELAY_MS = 6000 // Render cold start usually takes 5–30s

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function looksLikeHtml(data, headers) {
  if (typeof data === 'string') {
    const head = data.trimStart().slice(0, 64).toLowerCase()
    return head.startsWith('<!doctype') || head.startsWith('<html')
  }
  const contentType = headers?.['content-type']
  return typeof contentType === 'string' && contentType.includes('text/html')
}

function isColdStartResponse(response) {
  return !!response && looksLikeHtml(response.data, response.headers)
}

api.interceptors.response.use(
  (response) => {
    // A real JSON response means the backend is up — clear any overlay.
    setStartingUp(false)
    return response
  },
  async (error) => {
    if (!isColdStartResponse(error?.response) || !error?.config) {
      return Promise.reject(error)
    }

    // Inner retry attempts reject immediately here and let the loop below
    // decide — this prevents recursive retry storms.
    if (error.config.__coldStartRetrying) {
      return Promise.reject(error)
    }
    error.config.__coldStartRetrying = true

    setStartingUp(true)
    let lastError = error
    for (let attempt = 0; attempt < MAX_COLD_START_RETRIES; attempt++) {
      await sleep(COLD_START_RETRY_DELAY_MS)
      try {
        const result = await api.request(error.config)
        setStartingUp(false)
        return result
      } catch (retryError) {
        lastError = retryError
        // Backend answered with something other than the HTML boot page
        // (real error or real data) — stop retrying and hide the overlay.
        if (!isColdStartResponse(retryError?.response)) {
          setStartingUp(false)
          return Promise.reject(retryError)
        }
      }
    }

    // Still booting after all retries — give up, hide overlay, surface error.
    setStartingUp(false)
    return Promise.reject(lastError)
  },
)

export default api
