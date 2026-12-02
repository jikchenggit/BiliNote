import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type NotificationKind = 'video' | 'wiki'

export interface NotificationItem {
  id: string
  kind: NotificationKind
  title: string
  detail?: string
  course?: string
  taskId?: string
  createdAt: string
  read: boolean
  dedupeKey?: string
}

interface NotificationState {
  items: NotificationItem[]
  addNotification: (payload: {
    kind: NotificationKind
    title: string
    detail?: string
    course?: string
    taskId?: string
    dedupeKey?: string
  }) => void
  markAsRead: (id: string) => void
  markAllAsRead: () => void
  removeNotification: (id: string) => void
  clearAll: () => void
}

const MAX_NOTIFICATIONS = 100

function formatNow(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export const useNotificationStore = create<NotificationState>()(
  persist(
    (set, get) => ({
      items: [],

      addNotification: payload => {
        const current = get().items
        if (payload.dedupeKey && current.some(it => it.dedupeKey === payload.dedupeKey)) {
          return
        }
        const newItem: NotificationItem = {
          id: `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          kind: payload.kind,
          title: payload.title,
          detail: payload.detail,
          course: payload.course,
          taskId: payload.taskId,
          createdAt: formatNow(),
          read: false,
          dedupeKey: payload.dedupeKey,
        }
        set({
          items: [newItem, ...current].slice(0, MAX_NOTIFICATIONS),
        })
      },

      markAsRead: id =>
        set(state => ({
          items: state.items.map(it => (it.id === id ? { ...it, read: true } : it)),
        })),

      markAllAsRead: () =>
        set(state => ({
          items: state.items.map(it => (it.read ? it : { ...it, read: true })),
        })),

      removeNotification: id =>
        set(state => ({
          items: state.items.filter(it => it.id !== id),
        })),

      clearAll: () => set({ items: [] }),
    }),
    {
      name: 'bilinote-notifications-storage',
      version: 1,
    },
  ),
)
