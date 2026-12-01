import axios from 'axios'

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
  timeout: 15000
})

let token: string | null = null

export function setAuthToken(value: string | null) {
  token = value
  if (value) {
    api.defaults.headers.common.Authorization = `Bearer ${value}`
  } else {
    delete api.defaults.headers.common.Authorization
  }
}

export function getAuthToken() {
  return token
}

api.interceptors.response.use(
  (response) => response.data,
  (error) => Promise.reject(error)
)
