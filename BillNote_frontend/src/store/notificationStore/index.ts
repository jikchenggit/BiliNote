import { compatStorage } from '../persistCompat'
import { PERSIST_KEYS } from '@/config/brand'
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
  /** 失败通知：红色呈现，点击跳任务中心定位而非查看章节（旧数据无此字段视为成功类） */
  failed?: boolean
}

interface NotificationState {
  items: NotificationItem[]
  archived: NotificationItem[]
  addNotification: (payload: {
    kind: NotificationKind
    title: string
    detail?: string
    course?: string
    taskId?: string
    dedupeKey?: string
    failed?: boolean
  }) => void
  markAsRead: (id: string) => void
  markAllAsRead: () => void
  removeNotification: (id: string) => void
  clearAll: () => void
  removeArchived: (id: string) => void
  clearArchived: () => void
}

const MAX_NOTIFICATIONS = 100
const MAX_ARCHIVED = 200

function formatNow(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function moveAllToArchive(
  items: NotificationItem[],
  archived: NotificationItem[],
): Pick<NotificationState, 'items' | 'archived'> {
  if (items.length === 0) return { items, archived }
  return { items: [], archived: [...items, ...archived].slice(0, MAX_ARCHIVED) }
}

export function migrateNotificationStateV1ToV2(
  persisted: any,
): Pick<NotificationState, 'items' | 'archived'> {
  return {
    items: Array.isArray(persisted?.items) ? persisted.items : [],
    archived: [],
  }
}

export const useNotificationStore = create<NotificationState>()(
  persist(
    (set, get) => ({
      items: [],
      archived: [],

      addNotification: payload => {
        // 只与未归档条目去重：归档是历史，任务重试后再次完成应当重新通知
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
          failed: payload.failed,
        }
        set({
          items: [newItem, ...current].slice(0, MAX_NOTIFICATIONS),
        })
      },

      markAsRead: id =>
        set(state => {
          const items = state.items.map(it => (it.id === id ? { ...it, read: true } : it))
          // 全部已读后整批移入归档，供「归档」页回查
          if (items.some(it => !it.read)) return { items }
          return moveAllToArchive(items, state.archived)
        }),

      markAllAsRead: () =>
        set(state =>
          moveAllToArchive(
            state.items.map(it => (it.read ? it : { ...it, read: true })),
            state.archived,
          ),
        ),

      removeNotification: id =>
        set(state => ({
          items: state.items.filter(it => it.id !== id),
        })),

      clearAll: () => set({ items: [] }),

      removeArchived: id =>
        set(state => ({
          archived: state.archived.filter(it => it.id !== id),
        })),

      clearArchived: () => set({ archived: [] }),
    }),
    {
      name: PERSIST_KEYS.notifications, storage: compatStorage(),
      version: 2,
      migrate: (persisted: any, version: number): NotificationState => {
        let state = persisted
        if (!version || version < 2) {
          state = migrateNotificationStateV1ToV2(state)
        }
        return state as NotificationState
      },
    },
  ),
)
