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

      logout: () => {
        set({ token: null, user: null })
        // 切号隔离：清空本地业务 Store，防止同机切换账号时发生数据串号与误同步
        void import('@/store/courseStore').then(m => m.useCourseStore.getState().resetAllCourseData())
        void import('@/store/taskStore').then(m => m.useTaskStore.getState().clearTasks())
        void import('@/store/notificationStore').then(m => m.useNotificationStore.getState().clearAll())
        void import('@/store/chatStore').then(m => m.useChatStore.setState({ sessions: {}, activeSessionByTask: {} }))
      },

      getAuthHeaders: (): Record<string, string> => {
        const token = get().token
        return token ? { Authorization: `Bearer ${token}` } : {}
      },
    }),
    { name: PERSIST_KEYS.auth, storage: compatStorage() },
  ),
)

