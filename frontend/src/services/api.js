import axios from 'axios'
import { getToken } from './auth'

const baseURL = import.meta.env.DEV
  ? '/api'
  : (import.meta.env.VITE_API_URL || 'http://localhost:5000/api');

const api = axios.create({
  baseURL,
  // AI generation (teaching lessons, chat) can take a while — the backend's
  // own AI timeout is 45s per model plus failover. The client must wait longer
  // than the backend or it aborts first and shows a generic error instead of
  // the real response/error.
  timeout: 90000, // 90 seconds
})

// ── Backend status (Render cold-start handling) ─────────────────────────
// Render's free tier spins down after inactivity. The first request hits an
// HTML "activating" page instead of JSON. We detect that here so the UI can
// show a friendly message instead of raw HTML or a cryptic error.
export const backendStatus = {
  available: true,
  startingUp: false,
  lastChecked: null,
  retryCount: 0,
}

const RETRY_DELAY_MS = 6000   // wait for Render to finish spinning up
const MAX_RETRIES = 3

function isHtmlBody(data) {
  if (typeof data !== 'string') return false
  const trimmed = data.trim()
  return trimmed.startsWith('<') || trimmed.startsWith('<!DOCTYPE')
}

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

api.interceptors.response.use(
  (response) => {
    backendStatus.available = true
    backendStatus.startingUp = false
    backendStatus.lastChecked = Date.now()
    backendStatus.retryCount = 0
    return response
  },
  async (error) => {
    // Detect Render cold start: HTML response instead of JSON
    if (
      error.response &&
      isHtmlBody(error.response.data)
    ) {
      backendStatus.available = false
      backendStatus.startingUp = true
      backendStatus.lastChecked = Date.now()

      // Auto-retry once Render finishes spinning up
      if (backendStatus.retryCount < MAX_RETRIES) {
        backendStatus.retryCount += 1
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(axios(error.config))
          }, RETRY_DELAY_MS)
        })
      }

      const coldStartError = new Error(
        'Backend is starting up. Please wait a moment and try again.',
      )
      coldStartError.code = 'BACKEND_COLD_START'
      coldStartError.isAxiosError = true
      coldStartError.response = error.response
      return Promise.reject(coldStartError)
    }

    // Other HTTP errors (502, 503, 504, etc.) — mark backend as unavailable
    if (error.response) {
      backendStatus.available = false
      backendStatus.lastChecked = Date.now()
    }

    return Promise.reject(error)
  }
)

export default api