import { compatStorage } from '../persistCompat'
import { PERSIST_KEYS } from '@/config/brand'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ChatSource } from '@/services/chat'

export type ChatFeedback = 'up' | 'down'
export type TeachingMode = 'direct' | 'socratic' | 'feynman' | 'exam'

export interface InlineCitation {
  index: number
  type: 'wiki' | 'pdf' | 'video'
  title: string
  snippet: string
  path?: string
  course?: string
  pdf_filename?: string
  pdf_page?: number
  task_id?: string
  timestamp_sec?: number
}

export interface ChatMessage {
  /** 稳定消息 id：反馈落库 / 滚动定位都用它 */
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  sources?: ChatSource[]
  /** 句级溯源来源列表（[1][2] 徽标点击跳转） */
  citations?: InlineCitation[]
  /** 该条回答被手动「存入知识库」的时间戳；用于禁用重复提交 */
  savedAt?: number
  /** 点赞 / 点踩 */
  feedback?: ChatFeedback
}

export interface ChatSession {
  id: string
  taskId: string
  courseId: string
  title: string
  createdAt: number
  updatedAt: number
  pinned?: boolean
  messages: ChatMessage[]
  /** 用户自定义补充指令（随 /wiki/query 的 system_prompt 发送；空=不追加） */
  systemPrompt?: string
  /** 显式选择的供应商/模型（两者都有值时请求带 model_override=true；空=跟随角色分工） */
  providerId?: string
  modelName?: string
  /** 教学模式：direct | socratic | feynman | exam */
  teachingMode?: TeachingMode
}

interface ChatState {
  sessions: Record<string, ChatSession>
  activeSessionByTask: Record<string, string>

  listSessions: (taskId: string) => ChatSession[]
  getMessages: (taskId: string) => ChatMessage[]
  ensureSession: (taskId: string, courseId?: string) => string
  createSession: (taskId: string, courseId?: string) => string
  switchSession: (taskId: string, sessionId: string) => void
  renameSession: (sessionId: string, title: string) => void
  togglePinSession: (taskId: string, sessionId: string) => void
  deleteSession: (taskId: string, sessionId: string) => void
  clearChat: (taskId: string) => void
  addMessage: (
    taskId: string,
    msg: {
      role: 'user' | 'assistant'
      content: string
      sources?: ChatSource[]
      citations?: InlineCitation[]
    },
  ) => string
  markSaved: (sessionId: string, messageId: string) => void
  setFeedback: (sessionId: string, messageId: string, feedback?: ChatFeedback) => void
  updateSessionSettings: (
    sessionId: string,
    patch: {
      systemPrompt?: string
      providerId?: string
      modelName?: string
      teachingMode?: TeachingMode
    },
  ) => void
}

const DEFAULT_TITLE = '新对话'

function _uid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    /* ignore */
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** djb2：用于把 taskId 稳定映射成迁移后的 session id */
function _hash(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i += 1) {
    h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  }
  return h.toString(36)
}

function _titleFromMessages(messages: ChatMessage[]): string {
  const firstUser = messages.find(m => m.role === 'user')
  const raw = (firstUser?.content || '').replace(/\s+/g, ' ').trim()
  return raw ? raw.slice(0, 18) : DEFAULT_TITLE
}

/**
 * v1 → v2 迁移：旧的 `chatHistory: { [taskId]: ChatMessage[] }`
 * 转成「每个章节一个会话」，并给每条消息补齐 id / createdAt。
 *
 * 导出为纯函数，便于人工核验：不读 store、不产生副作用。
 */
export function migrateChatStateV1(persisted: any): Pick<
  ChatState,
  'sessions' | 'activeSessionByTask'
> {
  const old = persisted?.chatHistory
  const sessions: Record<string, ChatSession> = {}
  const activeSessionByTask: Record<string, string> = {}
  if (!old || typeof old !== 'object') return { sessions, activeSessionByTask }

  const now = Date.now()
  for (const [taskId, raw] of Object.entries<any>(old)) {
    if (!Array.isArray(raw) || raw.length === 0) continue
    const sessionId = `s-${_hash(String(taskId))}`
    const messages: ChatMessage[] = raw
      .filter(m => m && typeof m.content === 'string')
      .map((m, i) => ({
        id: `${sessionId}-m${i}`,
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content,
        createdAt: now,
        ...(m.sources ? { sources: m.sources } : {}),
        ...(m.savedAt ? { savedAt: m.savedAt } : {}),
      }))
    if (messages.length === 0) continue
    sessions[sessionId] = {
      id: sessionId,
      taskId,
      courseId: '',
      title: _titleFromMessages(messages),
      createdAt: now,
      updatedAt: now,
      pinned: false,
      messages,
    }
    activeSessionByTask[taskId] = sessionId
  }
  return { sessions, activeSessionByTask }
}

/**
 * v2 → v3 迁移：为已有会话补齐可选 `pinned` 字段，完整保留所有历史会话与消息。
 * 导出为纯函数，不读 store、不产生副作用。
 */
export function migrateChatStateV2ToV3(persisted: any): Pick<
  ChatState,
  'sessions' | 'activeSessionByTask'
> {
  const rawSessions = persisted?.sessions
  const sessions: Record<string, ChatSession> = {}
  if (rawSessions && typeof rawSessions === 'object') {
    for (const [id, s] of Object.entries<any>(rawSessions)) {
      if (!s || typeof s !== 'object') continue
      sessions[id] = {
        ...s,
        pinned: Boolean(s.pinned),
      }
    }
  }
  const activeSessionByTask: Record<string, string> =
    persisted?.activeSessionByTask && typeof persisted.activeSessionByTask === 'object'
      ? { ...persisted.activeSessionByTask }
      : {}
  return { sessions, activeSessionByTask }
}

/**
 * v3 → v4 迁移：为已有会话补齐可选的问答设置字段
 * （systemPrompt / providerId / modelName，旧会话默认空=跟随角色分工），
 * 完整保留所有历史会话与消息。导出为纯函数，不读 store、不产生副作用。
 */
export function migrateChatStateV3ToV4(persisted: any): Pick<
  ChatState,
  'sessions' | 'activeSessionByTask'
> {
  const rawSessions = persisted?.sessions
  const sessions: Record<string, ChatSession> = {}
  if (rawSessions && typeof rawSessions === 'object') {
    for (const [id, s] of Object.entries<any>(rawSessions)) {
      if (!s || typeof s !== 'object') continue
      sessions[id] = {
        ...s,
        systemPrompt: typeof s.systemPrompt === 'string' ? s.systemPrompt : '',
        providerId: typeof s.providerId === 'string' ? s.providerId : '',
        modelName: typeof s.modelName === 'string' ? s.modelName : '',
      }
    }
  }
  const activeSessionByTask: Record<string, string> =
    persisted?.activeSessionByTask && typeof persisted.activeSessionByTask === 'object'
      ? { ...persisted.activeSessionByTask }
      : {}
  return { sessions, activeSessionByTask }
}

/**
 * v4 → v5 迁移：为已有会话补齐 `teachingMode`（默认 `'direct'`），
 * 完整保留所有历史会话与消息。导出为纯函数，不读 store、不产生副作用。
 */
export function migrateChatStateV4ToV5(persisted: any): Pick<
  ChatState,
  'sessions' | 'activeSessionByTask'
> {
  const rawSessions = persisted?.sessions
  const sessions: Record<string, ChatSession> = {}
  if (rawSessions && typeof rawSessions === 'object') {
    for (const [id, s] of Object.entries<any>(rawSessions)) {
      if (!s || typeof s !== 'object') continue
      const mode = s.teachingMode
      const validMode: TeachingMode =
        mode === 'socratic' || mode === 'feynman' || mode === 'exam' ? mode : 'direct'
      sessions[id] = {
        ...s,
        teachingMode: validMode,
      }
    }
  }
  const activeSessionByTask: Record<string, string> =
    persisted?.activeSessionByTask && typeof persisted.activeSessionByTask === 'object'
      ? { ...persisted.activeSessionByTask }
      : {}
  return { sessions, activeSessionByTask }
}

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
      sessions: {},
      activeSessionByTask: {},

      listSessions: (taskId) =>
        (Object.values(get().sessions) as ChatSession[])
          .filter(s => s.taskId === taskId)
          .sort((a, b) => b.updatedAt - a.updatedAt),

      getMessages: (taskId) => {
        const state = get()
        const sid = state.activeSessionByTask[taskId]
        return sid ? state.sessions[sid]?.messages ?? [] : []
      },

      ensureSession: (taskId, courseId = '') => {
        const state = get()
        const sid = state.activeSessionByTask[taskId]
        if (sid && state.sessions[sid]) return sid

        // 该章节已有会话（例如迁移过来的）→ 选中最近的一个
        const existing = (Object.values(state.sessions) as ChatSession[])
          .filter(s => s.taskId === taskId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
        if (existing.length > 0) {
          const pick = existing[0].id
          set(s => ({ activeSessionByTask: { ...s.activeSessionByTask, [taskId]: pick } }))
          return pick
        }
        return get().createSession(taskId, courseId)
      },

      createSession: (taskId, courseId = '') => {
        const now = Date.now()
        const id = `s-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const session: ChatSession = {
          id,
          taskId,
          courseId,
          title: DEFAULT_TITLE,
          createdAt: now,
          updatedAt: now,
          messages: [],
        }
        set(state => ({
          sessions: { ...state.sessions, [id]: session },
          activeSessionByTask: { ...state.activeSessionByTask, [taskId]: id },
        }))
        return id
      },

      switchSession: (taskId, sessionId) =>
        set(state =>
          state.sessions[sessionId]
            ? { activeSessionByTask: { ...state.activeSessionByTask, [taskId]: sessionId } }
            : state,
        ),

      renameSession: (sessionId, title) =>
        set(state => {
          const s = state.sessions[sessionId]
          if (!s) return state
          const clean = title.trim()
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: { ...s, title: clean || DEFAULT_TITLE, updatedAt: Date.now() },
            },
          }
        }),

      togglePinSession: (_taskId, sessionId) =>
        set(state => {
          const s = state.sessions[sessionId]
          if (!s) return state
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: { ...s, pinned: !s.pinned },
            },
          }
        }),

      deleteSession: (taskId, sessionId) =>
        set(state => {
          const { [sessionId]: _removed, ...rest } = state.sessions
          const nextActive = { ...state.activeSessionByTask }
          if (nextActive[taskId] === sessionId) {
            const fallback = (Object.values(rest) as ChatSession[])
              .filter(s => s.taskId === taskId)
              .sort((a, b) => b.updatedAt - a.updatedAt)[0]
            if (fallback) nextActive[taskId] = fallback.id
            else delete nextActive[taskId]
          }
          return { sessions: rest, activeSessionByTask: nextActive }
        }),

      clearChat: (taskId) => {
        const sid = get().activeSessionByTask[taskId]
        if (!sid) return
        get().deleteSession(taskId, sid)
      },

      addMessage: (taskId, msg) => {
        const sessionId = get().ensureSession(taskId)
        const message: ChatMessage = {
          id: _uid(),
          role: msg.role,
          content: msg.content,
          createdAt: Date.now(),
          ...(msg.sources ? { sources: msg.sources } : {}),
        }
        set(state => {
          const session = state.sessions[sessionId]
          if (!session) return state
          const messages = [...session.messages, message]
          const isFirstUser = msg.role === 'user' && !session.messages.some(m => m.role === 'user')
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: {
                ...session,
                messages,
                title:
                  isFirstUser || session.title === DEFAULT_TITLE
                    ? _titleFromMessages(messages)
                    : session.title,
                updatedAt: message.createdAt,
              },
            },
          }
        })
        return message.id
      },

      markSaved: (sessionId, messageId) =>
        set(state => {
          const session = state.sessions[sessionId]
          if (!session) return state
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: {
                ...session,
                messages: session.messages.map(m =>
                  m.id === messageId ? { ...m, savedAt: Date.now() } : m,
                ),
              },
            },
          }
        }),

      setFeedback: (sessionId, messageId, feedback) =>
        set(state => {
          const session = state.sessions[sessionId]
          if (!session) return state
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: {
                ...session,
                messages: session.messages.map(m =>
                  m.id === messageId ? { ...m, feedback } : m,
                ),
              },
            },
          }
        }),

      updateSessionSettings: (sessionId, patch) =>
        set(state => {
          const session = state.sessions[sessionId]
          if (!session) return state
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: { ...session, ...patch },
            },
          }
        }),
    }),
    {
      name: PERSIST_KEYS.chat, storage: compatStorage(),
      version: 5,
      migrate: (persisted: any, version: number): ChatState => {
        // v1 = 单章节一个数组（chatHistory）；v2 = 多会话；v3 = 会话置顶（pinned）；
        // v4 = 问答设置（systemPrompt / providerId / modelName）；v5 = 教学模式（teachingMode）
        let state = persisted
        if (!version || version < 2) {
          state = migrateChatStateV1(state)
        }
        if (!version || version < 3) {
          state = migrateChatStateV2ToV3(state)
        }
        if (!version || version < 4) {
          state = migrateChatStateV3ToV4(state)
        }
        if (!version || version < 5) {
          state = migrateChatStateV4ToV5(state)
        }
        return state as ChatState
      },
    },
  ),
)
