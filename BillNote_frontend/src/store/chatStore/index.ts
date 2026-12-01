import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ChatSource } from '@/services/chat'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  sources?: ChatSource[]
  /** 该条回答被手动「存入知识库」的时间戳；用于禁用重复提交 */
  savedAt?: number
}

interface ChatState {
  chatHistory: Record<string, ChatMessage[]>
  addMessage: (taskId: string, msg: ChatMessage) => void
  clearChat: (taskId: string) => void
  getMessages: (taskId: string) => ChatMessage[]
  /** 标记某条回答已沉淀进知识库（避免同一问答被反复提交） */
  markSaved: (taskId: string, index: number) => void
}

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
      chatHistory: {},

      addMessage: (taskId, msg) =>
        set(state => ({
          chatHistory: {
            ...state.chatHistory,
            [taskId]: [...(state.chatHistory[taskId] || []), msg],
          },
        })),

      clearChat: (taskId) =>
        set(state => {
          const { [taskId]: _, ...rest } = state.chatHistory
          return { chatHistory: rest }
        }),

      getMessages: (taskId) => get().chatHistory[taskId] || [],

      markSaved: (taskId, index) =>
        set(state => {
          const list = state.chatHistory[taskId]
          if (!list || !list[index]) return state
          return {
            chatHistory: {
              ...state.chatHistory,
              [taskId]: list.map((m, i) =>
                i === index ? { ...m, savedAt: Date.now() } : m,
              ),
            },
          }
        }),
    }),
    {
      name: 'bilinote-chat-storage',
    },
  ),
)
