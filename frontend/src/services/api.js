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
  (response) => response,
  (error) => Promise.reject(error),
)

export default api