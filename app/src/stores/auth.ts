import { defineStore } from 'pinia'
import { api, setAuthToken } from '@/api/client'
import type { User } from '@/types'

interface AuthState {
  token: string | null
  user: User | null
}

export const useAuthStore = defineStore('auth', {
  state: (): AuthState => ({
    token: null,
    user: null
  }),
  getters: {
    isLoggedIn: (state) => !!state.token
  },
  actions: {
    async login(username: string, password: string) {
      const data = await api.post<{ token: string; user: User }>('/auth/login', {
        username,
        password
      })
      this.token = data.token
      this.user = data.user
      setAuthToken(data.token)
    },
    async fetchMe() {
      const data = await api.get<{ user: User }>('/auth/me')
      this.user = data.user
    },
    async logout() {
      try {
        await api.post('/auth/logout')
      } catch {
        // 忽略登出接口错误，本地仍要清除
      }
      this.token = null
      this.user = null
      setAuthToken(null)
    }
  },
  persist: {
    key: 'aitogether-auth',
    pick: ['token']
  }
})
