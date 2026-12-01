import axios from 'axios'

export const http = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
  timeout: 15000
})

let token: string | null = null

export function setAuthToken(value: string | null) {
  token = value
  if (value) {
    http.defaults.headers.common.Authorization = `Bearer ${value}`
  } else {
    delete http.defaults.headers.common.Authorization
  }
}

export function getAuthToken() {
  return token
}

export const api = {
  get: <T>(url: string): Promise<T> => http.get(url).then((r) => r.data as T),
  post: <T>(url: string, data?: unknown): Promise<T> =>
    http.post(url, data).then((r) => r.data as T)
}
