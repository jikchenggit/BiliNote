import { compatStorage } from '../persistCompat'
import { PERSIST_KEYS } from '@/config/brand'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface AuthUser {
  id: number
  email: string
  name: string
  role: 'admin' | 'student'
  avatar?: string
}

interface AuthState {
  token: string | null
  user: AuthUser | null
  setAuth: (token: string, user: AuthUser) => void
  updateProfile: (patch: Partial<Pick<AuthUser, 'name' | 'avatar'>>) => void
  logout: () => void
  getAuthHeaders: () => Record<string, string>
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      user: null,

      setAuth: (token, user) => set({ token, user }),

      updateProfile: (patch) => set(s => ({ user: s.user ? { ...s.user, ...patch } : s.user })),

      logout: () => set({ token: null, user: null }),

      getAuthHeaders: () => {
        const token = get().token
        return token ? { Authorization: `Bearer ${token}` } : {}
      },
    }),
    { name: PERSIST_KEYS.auth, storage: compatStorage() },
  ),
)

