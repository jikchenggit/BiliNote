import { useState, useCallback, useMemo, useRef, useEffect, type ReactNode } from 'react'
import { Sender } from '@ant-design/x'
import { ConfigProvider, theme as antdTheme } from 'antd'
import { useTheme } from 'next-themes'
import { Button } from '@/components/ui/button'
import {
  Trash2,
  UserRound,
  Bot,
  Maximize2,
  Minimize2,
  Copy,
  ThumbsUp,
  ThumbsDown,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  ChevronsUp,
  ChevronsDown,
  List,
  Pin,
  Plus,
  MessagesSquare,
  ListOrdered,
  Check,
  SlidersHorizontal,
} from 'lucide-react'
import { toast } from 'react-hot-toast'
import { useChatStore, type ChatFeedback, type ChatMessage, type ChatSession, type InlineCitation, type TeachingMode } from '@/store/chatStore'
import { useTaskStore } from '@/store/taskStore'
import { useAuthStore } from '@/store/authStore'
import { useProviderStore } from '@/store/providerStore'
import { useModelStore } from '@/store/modelStore'
import { useTypewriter } from '@/hooks/useTypewriter'
import { ChatMarkdown } from '@/components/markdown/ChatMarkdown'
import { readJsonResponse } from '@/utils/request'
import { apiFetch } from '@/utils/apiUrl'

type ChatMode = 'half' | 'full'

interface ChatPanelProps {
  taskId: string
  courseName?: string
  mode: ChatMode
  onModeChange: (mode: ChatMode) => void
}

/**
 * 兜底去掉引用痕迹。
 *
 * 后端已经用 include_citations=false 要求模型不要输出 `[[...]]`，
 * 但历史消息或模型偶尔的「不听话」还会留下，这里再清一遍。
 */
function stripCitations(text: string): string {
  if (!text) return ''
  let out = String(text)
  out = out.replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
  out = out.replace(/\[\[[^\]]+\]\]/g, '')
  out = out.replace(/^[ \t]*(?:#{1,6}[ \t]*|\*\*)?依据词条清单[\s\S]*$/m, '')
  return out.trim()
}

/**
 * 复制到剪贴板。
 *
 * 非 HTTPS 的局域网地址下 `navigator.clipboard` 可能不可用，
 * 必须提供 `textarea + execCommand('copy')` 兜底（AGENTS.md 约定）。
 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function formatDate(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

const DAY_MS = 24 * 60 * 60 * 1000

interface SessionGroup {
  label: string
  isPinned?: boolean
  items: ChatSession[]
}

function getSessionDisplayTitle(s: ChatSession): string {
  if (s.title && s.title !== '新对话') return s.title
  const firstUser = s.messages.find(m => m.role === 'user')
  const raw = (firstUser?.content || '').replace(/\s+/g, ' ').trim()
  return raw ? raw.slice(0, 24) : s.title || '新对话'
}

function groupSessionsByTime(sessions: ChatSession[]): SessionGroup[] {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const sevenDaysAgo = startOfToday - 6 * DAY_MS
  const twoWeeksAgo = startOfToday - 13 * DAY_MS
  const oneMonthAgo = startOfToday - 29 * DAY_MS

  const pinned: ChatSession[] = []
  const today: ChatSession[] = []
  const past7Days: ChatSession[] = []
  const past2Weeks: ChatSession[] = []
  const pastMonth: ChatSession[] = []
  const earlier: ChatSession[] = []

  for (const s of sessions) {
    if (s.pinned) {
      pinned.push(s)
      continue
    }
    const ts = s.updatedAt || s.createdAt || 0
    if (ts >= startOfToday) today.push(s)
    else if (ts >= sevenDaysAgo) past7Days.push(s)
    else if (ts >= twoWeeksAgo) past2Weeks.push(s)
    else if (ts >= oneMonthAgo) pastMonth.push(s)
    else earlier.push(s)
  }

  const groups: SessionGroup[] = [
    { label: '已置顶', isPinned: true, items: pinned },
    { label: '今天', items: today },
    { label: '近 7 天', items: past7Days },
    { label: '近 2 周', items: past2Weeks },
    { label: '近 1 个月', items: pastMonth },
    { label: '更早', items: earlier },
  ]
  return groups.filter(g => g.items.length > 0)
}

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      {[0, 1, 2].map(i => (
        <span
          key={i}
          className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-400"
          style={{ animationDelay: `${i * 0.15}s`, animationDuration: '0.9s' }}
        />
      ))}
    </span>
  )
}

function AiAvatar() {
  return (
    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-white">
      <Bot className="h-4 w-4" />
    </div>
  )
}

function UserAvatar() {
  return (
    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-white">
      <UserRound className="h-4 w-4" />
    </div>
  )
}

/** 小图标按钮（复制/点赞/重试等） */
function IconButton({
  title,
  active,
  disabled,
  onClick,
  children,
}: {
  title: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children?: ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={
        active
          ? 'rounded p-1 text-violet-600 dark:text-violet-400 bg-violet-50 dark:bg-violet-500/10'
          : 'rounded p-1 text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-40'
      }
    >
      {children}
    </button>
  )
}

export default function ChatPanel({ taskId, courseName = 'kcsm', mode, onModeChange }: ChatPanelProps) {
  const { resolvedTheme } = useTheme()
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [savingIndex, setSavingIndex] = useState(-1)
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false)
  const [turnMenuOpen, setTurnMenuOpen] = useState(false)
  const [activeTurn, setActiveTurn] = useState(0)
  const [tocOpen, setTocOpen] = useState(false)
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null)
  // 问答设置弹层（模型级联 + 系统提示词，按会话持久化在 chatStore）
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftProviderId, setDraftProviderId] = useState('')
  const [draftModelName, setDraftModelName] = useState('')
  const [draftPrompt, setDraftPrompt] = useState('')
  // 最近一次响应实际使用的模型（后端回传 model 字段）
  const [effectiveModel, setEffectiveModel] = useState('')
  // 流式问答暂存态：增量正文 / 阶段提示（done 后才落库 chatStore，不改 store 结构）
  const [streamText, setStreamText] = useState('')
  const [stageText, setStageText] = useState('')
  // 流式已边生成边展示完毕，落库后跳过打字机二次重放
  const skipTypingRef = useRef(false)
  const tocCloseTimerRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)

  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const sessionsMap = useChatStore(state => state.sessions)
  const activeSessionByTask = useChatStore(state => state.activeSessionByTask)
  const ensureSession = useChatStore(state => state.ensureSession)
  const createSession = useChatStore(state => state.createSession)
  const switchSession = useChatStore(state => state.switchSession)
  const togglePinSession = useChatStore(state => state.togglePinSession)
  const deleteSession = useChatStore(state => state.deleteSession)
  const addMessage = useChatStore(state => state.addMessage)
  const markSaved = useChatStore(state => state.markSaved)
  const setFeedback = useChatStore(state => state.setFeedback)
  const updateSessionSettings = useChatStore(state => state.updateSessionSettings)

  const providers = useProviderStore(state => state.provider)
  const fetchProviderList = useProviderStore(state => state.fetchProviderList)
  const modelList = useModelStore(state => state.modelList)
  const loadEnabledModels = useModelStore(state => state.loadEnabledModels)

  // 滚动容器 + 「是否跟随底部」：用户主动上滚后不再打断阅读
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  const activeSessionId = activeSessionByTask[taskId]
  const session: ChatSession | undefined = activeSessionId
    ? sessionsMap[activeSessionId]
    : undefined
  const messages: ChatMessage[] = session?.messages ?? []

  const sessions = useMemo<ChatSession[]>(() => {
    const all = Object.values(sessionsMap) as ChatSession[]
    return all
      .filter(s => s.taskId === taskId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [sessionsMap, taskId])

  const groupedSessions = useMemo(() => groupSessionsByTime(sessions), [sessions])

  const currentTaskId = useTaskStore(state => state.currentTaskId)
  const tasks = useTaskStore(state => state.tasks)
  const currentTask = useMemo(
    () => tasks.find(t => t.id === currentTaskId) ?? null,
    [tasks, currentTaskId],
  )

  const noteContext = useMemo(() => {
    if (!currentTask) return ''
    if (typeof currentTask.markdown === 'string') return currentTask.markdown
    if (Array.isArray(currentTask.markdown) && currentTask.markdown.length > 0) {
      return currentTask.markdown[currentTask.markdown.length - 1]?.content || ''
    }
    return ''
  }, [currentTask])

  // 切章节 / 首次进入时确保有一个会话
  useEffect(() => {
    ensureSession(taskId, courseName)
  }, [taskId, courseName, ensureSession])

  // 切会话时按会话 id 回读后端反馈（换设备 / 清缓存后恢复按钮状态）
  useEffect(() => {
    if (!activeSessionId) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(
          `/api/ext/chat/feedback?session_id=${encodeURIComponent(activeSessionId)}`,
          { headers: useAuthStore.getState().getAuthHeaders() },
        )
        if (!res.ok) return
        const payload = await res.json()
        const rows: Array<{ message_id: string; rating: string }> = payload?.data ?? []
        if (cancelled) return
        for (const row of rows) {
          if (row.rating !== 'up' && row.rating !== 'down') continue
          const current = useChatStore.getState().sessions[activeSessionId]
          const msg = current?.messages.find(m => m.id === row.message_id)
          if (msg && !msg.feedback) {
            setFeedback(activeSessionId, row.message_id, row.rating as ChatFeedback)
          }
        }
      } catch {
        /* 回读失败不影响使用 */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeSessionId, setFeedback])

  // ── 逐字显示最新一条 AI 回答 ─────────────────────────────────────────────
  const lastAssistantIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return i
    }
    return -1
  }, [messages])

  const lastAssistantText =
    lastAssistantIndex >= 0 ? stripCitations(messages[lastAssistantIndex].content || '') : ''

  const [typingMessageId, setTypingMessageId] = useState('')
  const prevCountRef = useRef(messages.length)
  useEffect(() => {
    const prev = prevCountRef.current
    prevCountRef.current = messages.length
    if (messages.length <= prev) return
    const last = messages.length - 1
    if (messages[last]?.role === 'assistant') {
      if (skipTypingRef.current) skipTypingRef.current = false
      else setTypingMessageId(messages[last].id)
    } else if (last - 1 >= 0 && messages[last - 1]?.role === 'assistant') {
      setTypingMessageId(messages[last - 1].id)
    }
  }, [messages])

  const typed = useTypewriter(lastAssistantText, {
    enabled: lastAssistantIndex >= 0 && messages[lastAssistantIndex]?.id === typingMessageId,
    resetKey: messages[lastAssistantIndex]?.id,
  })

  // ── 轮次导航 & 右侧悬浮目录 ──────────────────────────────────────────────
  const turns = useMemo(
    () =>
      messages.reduce<Array<{ index: number; msgId: string; question: string }>>((acc, m, i) => {
        if (m.role === 'user') acc.push({ index: i, msgId: m.id, question: m.content })
        return acc
      }, []),
    [messages],
  )

  useEffect(() => {
    setActiveTurn(turns.length > 0 ? turns.length - 1 : 0)
  }, [turns.length])

  useEffect(() => {
    return () => {
      if (tocCloseTimerRef.current) window.clearTimeout(tocCloseTimerRef.current)
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  const openToc = useCallback(() => {
    if (tocCloseTimerRef.current) {
      window.clearTimeout(tocCloseTimerRef.current)
      tocCloseTimerRef.current = null
    }
    setTocOpen(true)
  }, [])

  const scheduleCloseToc = useCallback(() => {
    if (tocCloseTimerRef.current) window.clearTimeout(tocCloseTimerRef.current)
    tocCloseTimerRef.current = window.setTimeout(() => {
      setTocOpen(false)
      tocCloseTimerRef.current = null
    }, 150)
  }, [])

  const triggerHighlight = useCallback((msgId: string) => {
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current)
    setHighlightedMsgId(msgId)
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMsgId(null)
      highlightTimerRef.current = null
    }, 1400)
  }, [])

  const jumpToTurn = useCallback(
    (n: number) => {
      const target = turns[n]
      if (!target) return
      stickToBottomRef.current = false
      setActiveTurn(n)
      setTurnMenuOpen(false)
      requestAnimationFrame(() => {
        const container = scrollRef.current
        const byData = container?.querySelector(`[data-msg-id="${CSS.escape(target.msgId)}"]`)
        const el = byData || document.getElementById(`turn-${taskId}-${target.index}`)
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
      triggerHighlight(target.msgId)
    },
    [turns, taskId, triggerHighlight],
  )

  const scrollToTop = useCallback(() => {
    stickToBottomRef.current = false
    setActiveTurn(0)
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const scrollToBottom = useCallback(() => {
    stickToBottomRef.current = true
    if (turns.length > 0) setActiveTurn(turns.length - 1)
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
    }
  }, [turns.length])

  // ── 自动滚动：只跟随底部，用户主动上滚后不再打断阅读 ─────────────────────
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => {
      stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [messages.length, loading, typed.length, streamText])

  // ── 发送 ─────────────────────────────────────────────────────────────────
  const handleSend = useCallback(
    async (value: string) => {
      const question = value.trim()
      if (!question || loading) return

      // 会话显式选了模型 → 优先于任务表单/角色分工（model_override=true）
      const providerId = session?.providerId || currentTask?.formData?.provider_id
      const modelName = session?.modelName || currentTask?.formData?.model_name
      const modelOverride = Boolean(session?.providerId && session?.modelName)

      addMessage(taskId, { role: 'user', content: question })
      setInput('')
      setLoading(true)
      stickToBottomRef.current = true

      try {
        const res = await apiFetch('/api/ext/wiki/query-stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question,
            provider_id: providerId,
            model_name: modelName,
            note_context: noteContext,
            course: courseName,
            include_citations: false,
            inline_citations: true,
            task_id: taskId,
            system_prompt: session?.systemPrompt || '',
            model_override: modelOverride,
            teaching_mode: session?.teachingMode || 'direct',
          }),
        })
        const ct = res.headers.get('content-type') || ''
        if (!res.ok || !ct.includes('ndjson') || !res.body) {
          // 兜底：鉴权失败 / 旧后端等场景返回普通 JSON（含心跳流式的 detail 错误体）
          const data = await readJsonResponse(res)
          if (!res.ok || data.detail) {
            const detail = typeof data.detail === 'string' ? data.detail : data.detail?.message
            toast.error(detail || 'Wiki 问答请求失败')
            return
          }
          setEffectiveModel(typeof data.model === 'string' ? data.model : '')
          addMessage(taskId, {
            role: 'assistant',
            content: stripCitations(data.answer || '未返回有效内容'),
            citations: Array.isArray(data.citations) ? data.citations : undefined,
          })
          return
        }

        // NDJSON 事件流：stage 阶段提示 / delta 增量正文 / done 完整结果 / error；空白行是心跳
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let acc = ''
        let donePayload: { answer?: string; model?: string; citations?: InlineCitation[] } | null = null
        let errorDetail = ''
        let finished = false
        while (!finished) {
          const chunk = await reader.read()
          finished = chunk.done
          if (chunk.value) buf += decoder.decode(chunk.value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed) continue
            let ev: {
              type?: string
              text?: string
              message?: string
              answer?: string
              model?: string
              detail?: unknown
            }
            try {
              ev = JSON.parse(trimmed)
            } catch {
              continue
            }
            if (ev.type === 'stage') {
              setStageText(typeof ev.message === 'string' ? ev.message : '')
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              acc += ev.text
              setStreamText(acc)
            } else if (ev.type === 'done') {
              donePayload = ev
            } else if (ev.type === 'error') {
              errorDetail = typeof ev.detail === 'string' ? ev.detail : 'Wiki 问答请求失败'
            }
          }
        }
        if (errorDetail) {
          toast.error(errorDetail)
          return
        }
        if (!donePayload) {
          toast.error('问答响应中断，请重试')
          return
        }
        setEffectiveModel(typeof donePayload.model === 'string' ? donePayload.model : '')
        // 流式已展示完毕，落库后不再打字机重放
        skipTypingRef.current = true
        addMessage(taskId, {
          role: 'assistant',
          content: stripCitations(donePayload.answer || '未返回有效内容'),
          citations: Array.isArray(donePayload.citations) ? donePayload.citations : undefined,
        })
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '问答请求失败')
      } finally {
        setLoading(false)
        setStreamText('')
        setStageText('')
      }
    },
    [loading, taskId, currentTask, noteContext, addMessage, courseName, session],
  )

  // ── 问答设置弹层 ───────────────────────────────────────────────────────
  const openSettings = useCallback(() => {
    setDraftProviderId(session?.providerId || '')
    setDraftModelName(session?.modelName || '')
    setDraftPrompt(session?.systemPrompt || '')
    setSettingsOpen(true)
    void fetchProviderList()
    void loadEnabledModels()
  }, [session, fetchProviderList, loadEnabledModels])

  const handleSaveSettings = useCallback(() => {
    if (!session) return
    const explicit = Boolean(draftProviderId && draftModelName)
    updateSessionSettings(session.id, {
      systemPrompt: draftPrompt.trim(),
      providerId: explicit ? draftProviderId : '',
      modelName: explicit ? draftModelName : '',
    })
    setSettingsOpen(false)
    toast.success(explicit ? `已指定模型：${draftModelName}` : '已恢复跟随角色分工')
  }, [session, draftProviderId, draftModelName, draftPrompt, updateSessionSettings])

  const questionBefore = useCallback(
    (index: number) => {
      for (let j = index - 1; j >= 0; j -= 1) {
        if (messages[j].role === 'user') return messages[j].content
      }
      return ''
    },
    [messages],
  )

  // ── 操作栏动作 ───────────────────────────────────────────────────────────
  const handleCitationJump = useCallback(
    (c: InlineCitation) => {
      if (c.type === 'video' && c.timestamp_sec !== undefined) {
        window.dispatchEvent(new CustomEvent('bilinote-video-seek', { detail: c.timestamp_sec }))
        return
      }
      if (c.type === 'pdf' || (c.pdf_filename && c.pdf_page)) {
        window.dispatchEvent(new CustomEvent('bilinote-set-right-tab', { detail: { tab: 'pdf' } }))
        window.setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent('bilinote-pdf-jump', {
              detail: { filename: c.pdf_filename, page: c.pdf_page || 1 },
            }),
          )
        }, 80)
        return
      }
      if (c.path) {
        window.dispatchEvent(
          new CustomEvent('bilinote-open-wiki-panel', {
            detail: { courseName: c.course || courseName, page: c.path },
          }),
        )
      }
    },
    [courseName],
  )

  const handleCopy = async (msg: ChatMessage) => {
    const ok = await copyToClipboard(stripCitations(msg.content))
    toast[ok ? 'success' : 'error'](ok ? '已复制' : '复制失败，请手动选择文本')
  }

  const handleFeedback = async (msg: ChatMessage, rating: ChatFeedback) => {
    if (!session) return
    const next = msg.feedback === rating ? undefined : rating
    setFeedback(session.id, msg.id, next)
    try {
      if (next) {
        await fetch('/api/ext/chat/feedback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...useAuthStore.getState().getAuthHeaders(),
          },
          body: JSON.stringify({
            message_id: msg.id,
            rating: next,
            session_id: session.id,
            task_id: taskId,
            course: courseName,
            question: questionBefore(messages.indexOf(msg)),
            answer: stripCitations(msg.content).slice(0, 2000),
          }),
        })
      } else {
        await fetch(`/api/ext/chat/feedback/${encodeURIComponent(msg.id)}`, {
          method: 'DELETE',
          headers: useAuthStore.getState().getAuthHeaders(),
        })
      }
    } catch {
      /* 本地状态已更新，网络失败不回滚 */
    }
  }

  const handleRetry = (index: number) => {
    const question = questionBefore(index)
    if (!question) {
      toast.error('找不到对应的提问，无法重试')
      return
    }
    // 按你的选择：重试 = 追加新一轮，不删除旧回答
    handleSend(question)
  }

  const handleSaveToWiki = useCallback(
    async (index: number) => {
      const msg = messages[index]
      if (!msg || msg.role !== 'assistant' || msg.savedAt || savingIndex >= 0 || !session) return

      const question = questionBefore(index)
      if (!question.trim()) {
        toast.error('找不到对应的提问，无法沉淀')
        return
      }

      setSavingIndex(index)
      try {
        const res = await fetch('/api/ext/wiki/ingest-answer', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...useAuthStore.getState().getAuthHeaders(),
          },
          body: JSON.stringify({
            question,
            answer: stripCitations(msg.content),
            course: courseName,
            provider_id: currentTask?.formData?.provider_id,
            model_name: currentTask?.formData?.model_name,
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          toast.error(data.detail || data.msg || '存入知识库失败')
          return
        }
        markSaved(session.id, msg.id)
        if (data.skipped) {
          toast.success('该问答已在知识库中（自动去重）')
        } else {
          toast.success(
            `已存入知识库：新增 ${data.created?.length || 0} 篇，更新 ${data.updated?.length || 0} 篇`,
          )
        }
      } catch (e) {
        toast.error(`存入失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setSavingIndex(-1)
      }
    },
    [messages, savingIndex, session, questionBefore, courseName, currentTask, markSaved],
  )

  // ── 会话操作 ─────────────────────────────────────────────────────────────
  const handleNewSession = () => {
    createSession(taskId, courseName)
    setSessionMenuOpen(false)
    setInput('')
  }

  const handleSwitchSession = (id: string) => {
    switchSession(taskId, id)
    setSessionMenuOpen(false)
  }

  const handleDeleteSession = (s: ChatSession) => {
    if (!window.confirm(`确定删除会话「${getSessionDisplayTitle(s)}」吗？该会话的对话记录将不可恢复。`)) return
    deleteSession(taskId, s.id)
  }

  const handleClearCurrent = () => {
    if (!session) return
    if (!window.confirm('确定清空当前会话吗？清空后不可恢复。')) return
    deleteSession(taskId, session.id)
  }

  const isEmpty = messages.length === 0 && !loading

  return (
    <div className="flex h-full flex-col border-l">
      {/* 头部 */}
      <div className="relative border-b">
        <div className="flex items-center justify-between px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-sm font-medium">AI 问答（LLM Wiki）</span>
            <span
              className="truncate rounded-full bg-violet-50 dark:bg-violet-500/10 px-2 py-0.5 text-[10px] text-violet-600 dark:text-violet-400"
              title="当前生效模型（回答后按后端响应更新）"
            >
              {session?.modelName || effectiveModel || '跟随角色分工'}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-neutral-400 hover:text-neutral-600"
              onClick={openSettings}
              title="问答设置（模型 / 系统提示词）"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-neutral-400 hover:text-neutral-600"
              onClick={() => onModeChange(mode === 'half' ? 'full' : 'half')}
              title={mode === 'half' ? '全屏' : '半屏'}
            >
              {mode === 'half' ? (
                <Maximize2 className="h-3.5 w-3.5" />
              ) : (
                <Minimize2 className="h-3.5 w-3.5" />
              )}
            </Button>
            {session && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-neutral-400 hover:text-red-500"
                onClick={handleClearCurrent}
                title="清空当前会话"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>

        {/* 问答设置弹层：模型级联（默认跟随角色分工）+ 系统提示词，按会话保存 */}
        {settingsOpen && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setSettingsOpen(false)} />
            <div className="absolute right-2 top-full z-30 mt-1 w-80 rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card p-3 shadow-lg">
              <div className="mb-2 text-xs font-semibold text-slate-700 dark:text-foreground">问答设置（当前会话）</div>
              <label className="mb-1 block text-[11px] text-slate-500 dark:text-muted-foreground">回答模型</label>
              <select
                value={draftProviderId}
                onChange={e => {
                  setDraftProviderId(e.target.value)
                  setDraftModelName('')
                }}
                className="mb-2 w-full rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1.5 text-xs"
              >
                <option value="">跟随角色分工（默认）</option>
                {providers.filter(p => p.enabled).map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              {draftProviderId && (
                <select
                  value={draftModelName}
                  onChange={e => setDraftModelName(e.target.value)}
                  className="mb-2 w-full rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1.5 text-xs"
                >
                  <option value="">选择模型…</option>
                  {modelList.filter(m => m.provider_id === draftProviderId).map(m => (
                    <option key={m.id} value={m.model_name}>{m.model_name}</option>
                  ))}
                </select>
              )}
              <label className="mb-1 block text-[11px] text-slate-500 dark:text-muted-foreground">
                系统提示词（补充指令，追加在内置提示词之后）
              </label>
              <textarea
                value={draftPrompt}
                onChange={e => setDraftPrompt(e.target.value)}
                rows={4}
                placeholder="例如：回答一律以「同学你好」开头；尽量用表格对比。"
                className="mb-2 w-full resize-y rounded-md border border-slate-200 dark:border-border px-2 py-1.5 text-xs"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] leading-tight text-slate-400 dark:text-muted-foreground">
                  选了模型 → 优先于角色分工；留空 → 跟随 chat 角色
                </span>
                <Button
                  size="sm"
                  className="h-7 shrink-0 px-3 text-xs"
                  onClick={handleSaveSettings}
                  disabled={Boolean(draftProviderId) && !draftModelName}
                >
                  保存
                </Button>
              </div>
            </div>
          </>
        )}

        {/* 第二行：会话切换 + 轮次导航 */}
        <div className="flex items-center justify-between gap-1 border-t border-neutral-100 px-2 py-1 text-[11px]">
          <div className="relative min-w-0">
            <button
              type="button"
              onClick={() => setSessionMenuOpen(v => !v)}
              className="flex max-w-[170px] items-center gap-1 rounded px-1.5 py-0.5 text-neutral-500 hover:bg-neutral-100"
              title="切换 / 新建会话"
            >
              <MessagesSquare className="h-3 w-3 shrink-0" />
              <span className="truncate">{session?.title || '新对话'}</span>
              <span className="shrink-0 text-neutral-400">({sessions.length})</span>
              <ChevronDown className="h-3 w-3 shrink-0" />
            </button>

            {sessionMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setSessionMenuOpen(false)} />
                <div className="absolute left-0 top-full z-20 mt-1 w-72 overflow-hidden rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card shadow-lg">
                  {/* 头部：历史会话 + 新建会话 */}
                  <div className="flex items-center justify-between border-b border-slate-100 dark:border-border px-3 py-2.5">
                    <span className="text-xs font-semibold tracking-wide text-slate-700 dark:text-foreground">历史会话</span>
                    <button
                      type="button"
                      onClick={handleNewSession}
                      className="inline-flex items-center gap-1 rounded-md bg-violet-50 dark:bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-600 dark:text-violet-400 transition-colors hover:bg-violet-100 dark:hover:bg-violet-500/10"
                    >
                      <Plus className="h-3 w-3" />
                      <span>新建会话</span>
                    </button>
                  </div>

                  {/* 按置顶与时间分组的会话列表 */}
                  <div className="max-h-80 overflow-y-auto py-1.5">
                    {groupedSessions.length === 0 ? (
                      <div className="px-3 py-6 text-center text-xs text-slate-400 dark:text-muted-foreground">
                        暂无历史会话
                      </div>
                    ) : (
                      groupedSessions.map(group => (
                        <div key={group.label} className="mb-1.5 last:mb-0">
                          <div className="flex items-center gap-1 px-3 pb-1 pt-1.5 text-[11px] font-medium text-slate-400 dark:text-muted-foreground">
                            {group.isPinned && <Pin className="h-2.5 w-2.5 text-violet-500" />}
                            <span>{group.label}</span>
                          </div>
                          <div className="space-y-0.5 px-1.5">
                            {group.items.map(s => {
                              const displayTitle = getSessionDisplayTitle(s)
                              const isActive = s.id === activeSessionId
                              return (
                                <div
                                  key={s.id}
                                  className={`group flex items-center gap-1.5 rounded-lg px-2.5 py-2 transition-colors ${
                                    isActive
                                      ? 'bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400'
                                      : 'text-slate-700 dark:text-foreground hover:bg-slate-100/80 dark:hover:bg-accent/80'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => handleSwitchSession(s.id)}
                                    title={displayTitle}
                                    className="min-w-0 flex-1 text-left"
                                  >
                                    <div
                                      className={`truncate text-xs ${
                                        isActive ? 'font-medium text-violet-700 dark:text-violet-400' : 'text-slate-700 dark:text-foreground'
                                      }`}
                                    >
                                      {displayTitle}
                                    </div>
                                  </button>
                                  <div className="flex shrink-0 items-center gap-0.5">
                                    <button
                                      type="button"
                                      onClick={e => {
                                        e.stopPropagation()
                                        togglePinSession(taskId, s.id)
                                      }}
                                      title={s.pinned ? '取消置顶' : '置顶会话'}
                                      className={`rounded p-1 transition-all ${
                                        s.pinned
                                          ? 'text-violet-600 dark:text-violet-400 opacity-100 hover:bg-violet-100 dark:hover:bg-violet-500/10'
                                          : 'text-slate-400 dark:text-muted-foreground opacity-0 hover:bg-slate-200/70 dark:hover:bg-accent/70 hover:text-slate-700 dark:hover:text-foreground group-hover:opacity-100'
                                      }`}
                                    >
                                      <Pin className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={e => {
                                        e.stopPropagation()
                                        handleDeleteSession(s)
                                      }}
                                      title="删除会话"
                                      className="rounded p-1 text-slate-400 dark:text-muted-foreground opacity-0 transition-all hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-500 group-hover:opacity-100"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {turns.length > 0 && (
            <div className="relative flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => jumpToTurn(Math.max(0, activeTurn - 1))}
                disabled={activeTurn <= 0}
                title="上一轮"
                className="rounded p-0.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-30"
              >
                <ChevronUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => setTurnMenuOpen(v => !v)}
                className="flex items-center gap-1 rounded px-1 py-0.5 text-neutral-500 hover:bg-neutral-100"
                title="查看问题目录"
              >
                <ListOrdered className="h-3 w-3" />
                <span>
                  {activeTurn + 1}/{turns.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => jumpToTurn(Math.min(turns.length - 1, activeTurn + 1))}
                disabled={activeTurn >= turns.length - 1}
                title="下一轮"
                className="rounded p-0.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-30"
              >
                <ChevronDown className="h-3 w-3" />
              </button>

              {turnMenuOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setTurnMenuOpen(false)} />
                  <div className="absolute right-0 top-full z-20 mt-1 max-h-64 w-64 overflow-y-auto rounded-lg border border-neutral-200 bg-white dark:bg-card shadow-lg">
                    {turns.map((t, idx) => (
                      <button
                        key={`${t.index}-${idx}`}
                        type="button"
                        onClick={() => jumpToTurn(idx)}
                        className={`flex w-full items-start gap-1.5 px-2.5 py-1.5 text-left text-[11px] hover:bg-neutral-50 ${
                          idx === activeTurn ? 'bg-violet-50/60 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400' : 'text-neutral-600'
                        }`}
                      >
                        <span className="mt-px shrink-0 text-neutral-400">{idx + 1}.</span>
                        <span className="line-clamp-2">{t.question}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* 第三行：教学模式切换（直接答疑 / 苏格拉底 / 费曼检验 / 考点精讲） */}
        <div className="flex flex-wrap items-center gap-1 border-t border-neutral-100 dark:border-border/60 px-2 py-1 text-[11px]">
          <span className="mr-0.5 text-[10px] text-neutral-400">教学模式</span>
          {(
            [
              { key: 'direct', label: '直接答疑', title: '基于课程知识库直接给出清晰解答' },
              { key: 'socratic', label: '苏格拉底', title: '不直接给答案，通过启发式反问引导你自己推导' },
              { key: 'feynman', label: '费曼检验', title: '扮演初学者追问你的复述，找出理解盲区' },
              { key: 'exam', label: '考点精讲', title: '按核心考点/易错辨析/口诀/自测小问结构回答' },
            ] as Array<{ key: TeachingMode; label: string; title: string }>
          ).map(m => {
            const active = (session?.teachingMode || 'direct') === m.key
            return (
              <button
                key={m.key}
                type="button"
                title={m.title}
                onClick={() => {
                  if (!session) return
                  updateSessionSettings(session.id, { teachingMode: m.key })
                }}
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
                  active
                    ? 'bg-violet-600 text-white shadow-xs'
                    : 'bg-neutral-100 dark:bg-accent text-neutral-600 dark:text-muted-foreground hover:text-foreground'
                }`}
              >
                {m.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* 消息列表 + 右侧长对话悬浮导航栏 */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          ref={scrollRef}
          className={`h-full overflow-y-auto px-3 py-3 ${turns.length >= 2 ? 'pr-12' : ''}`}
        >
          {isEmpty ? (
            <div className="flex h-full items-center justify-center text-center text-sm text-neutral-400">
              <div>
                <p>基于课程 LLM Wiki 与当前笔记提问</p>
                <p className="mt-1 text-xs">问答为只读检索，需要时可把某轮回答「存入知识库」</p>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {messages.map((msg, i) => {
                const isUser = msg.role === 'user'
                const isLastAi = i === lastAssistantIndex
                const body = isUser ? msg.content : isLastAi ? typed.text : stripCitations(msg.content)
                const stillTyping = isLastAi && !typed.done
                const isHighlighted = highlightedMsgId === msg.id

                return (
                  <div
                    key={msg.id}
                    id={`turn-${taskId}-${i}`}
                    data-msg-id={msg.id}
                    className={`flex gap-2 scroll-mt-3 ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isUser && <AiAvatar />}
                    <div className={isUser ? 'flex max-w-[78%] flex-col items-end' : 'max-w-[86%]'}>
                      <div
                        className={`${
                          isUser
                            ? 'rounded-2xl rounded-tr-sm bg-primary px-3.5 py-2 text-sm leading-6 text-white whitespace-pre-wrap break-words shadow-sm shadow-primary/25'
                            : 'rounded-2xl rounded-tl-sm border border-border bg-card px-3.5 py-2 text-foreground shadow-sm'
                        } transition-shadow duration-300 ${
                          isHighlighted ? 'ring-2 ring-violet-400 ring-offset-2' : ''
                        }`}
                      >
                        {isUser ? (
                          body
                        ) : (
                          <div className="text-[13px]">
                            <ChatMarkdown
                              content={body}
                              citations={msg.citations}
                              onCitationClick={handleCitationJump}
                            />
                            {stillTyping && (
                              <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-neutral-400 align-middle" />
                            )}
                            {!stillTyping && Array.isArray(msg.citations) && msg.citations.length > 0 && (
                              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                                <span className="text-[10px] font-medium text-muted-foreground">溯源依据</span>
                                {msg.citations.map(c => (
                                  <button
                                    key={`${c.index}-${c.title}`}
                                    type="button"
                                    title={c.snippet}
                                    onClick={() => handleCitationJump(c)}
                                    className="inline-flex max-w-[200px] items-center gap-1 truncate rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] text-foreground/85 transition-colors hover:border-violet-400 hover:bg-violet-50 hover:text-violet-700 dark:hover:bg-violet-500/15 dark:hover:text-violet-300"
                                  >
                                    <span className="font-semibold text-violet-600 dark:text-violet-400">
                                      [{c.index}]
                                    </span>
                                    <span className="truncate">{c.title}</span>
                                    {c.pdf_page ? (
                                      <span className="shrink-0 text-[9px] text-muted-foreground">
                                        P.{c.pdf_page}
                                      </span>
                                    ) : null}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* 操作栏：复制 / 点赞 / 点踩 / 重试 / 存入知识库 / 时间 */}
                      {!isUser && !stillTyping && (
                        <div className="mt-1 flex flex-wrap items-center gap-0.5 pl-0.5">
                          <IconButton title="复制" onClick={() => handleCopy(msg)}>
                            <Copy className="h-3.5 w-3.5" />
                          </IconButton>
                          <IconButton
                            title="有帮助"
                            active={msg.feedback === 'up'}
                            onClick={() => handleFeedback(msg, 'up')}
                          >
                            <ThumbsUp className="h-3.5 w-3.5" />
                          </IconButton>
                          <IconButton
                            title="没帮助"
                            active={msg.feedback === 'down'}
                            onClick={() => handleFeedback(msg, 'down')}
                          >
                            <ThumbsDown className="h-3.5 w-3.5" />
                          </IconButton>
                          <IconButton title="重试（追加一轮新回答）" onClick={() => handleRetry(i)}>
                            <RotateCcw className="h-3.5 w-3.5" />
                          </IconButton>

                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleSaveToWiki(i)}
                              disabled={!!msg.savedAt || savingIndex >= 0}
                              title="把这一轮问答提炼成词条写入课程 Wiki（不会自动执行）"
                              className={
                                msg.savedAt
                                  ? 'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-600 dark:text-emerald-400'
                                  : 'rounded px-1.5 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50'
                              }
                            >
                              {msg.savedAt ? (
                                <>
                                  <Check className="h-3 w-3" />
                                  已存入知识库
                                </>
                              ) : savingIndex === i ? (
                                '存入中…'
                              ) : (
                                '存入知识库'
                              )}
                            </button>
                          )}

                          <span className="ml-1 text-[10px] text-neutral-300">
                            {formatDate(msg.createdAt)}
                          </span>
                        </div>
                      )}
                    </div>
                    {isUser && <UserAvatar />}
                  </div>
                )
              })}

              {loading && (
                <div className="flex gap-2 justify-start">
                  <AiAvatar />
                  {streamText ? (
                    <div className="max-w-[86%] rounded-2xl rounded-tl-sm border border-border bg-card px-3.5 py-2 text-foreground shadow-sm">
                      <div className="text-[13px]">
                        <ChatMarkdown content={stripCitations(streamText)} />
                        <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-neutral-400 align-middle" />
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-2xl rounded-tl-sm border border-neutral-200 bg-white dark:bg-card px-3 py-2 text-sm text-neutral-500 shadow-2xs">
                      <span className="inline-flex items-center gap-2">
                        <TypingDots />
                        <span>{stageText || '正在检索知识库…'}</span>
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 右侧悬浮导航条 + 悬停展开「对话目录」卡片（提问 >= 2 轮时出现） */}
        {turns.length >= 2 && (
          <>
            {tocOpen && (
              <div
                onMouseEnter={openToc}
                onMouseLeave={scheduleCloseToc}
                className="absolute right-12 top-1/2 z-30 w-64 -translate-y-1/2 overflow-hidden rounded-xl border border-slate-200/90 dark:border-border bg-white/95 dark:bg-card/95 shadow-lg backdrop-blur-md transition-opacity duration-150"
              >
                <div className="flex items-center justify-between border-b border-slate-100 dark:border-border px-3 py-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-foreground">对话目录</span>
                  <span className="text-[10px] text-slate-400 dark:text-muted-foreground">{turns.length} 条提问</span>
                </div>
                <div className="max-h-60 overflow-y-auto py-1">
                  {turns.map((t, idx) => {
                    const cleanQ = t.question.replace(/\s+/g, ' ').trim()
                    const isCurrent = idx === activeTurn
                    return (
                      <button
                        key={t.msgId}
                        type="button"
                        title={cleanQ}
                        onClick={() => jumpToTurn(idx)}
                        className={`flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs transition-colors ${
                          isCurrent
                            ? 'bg-violet-50 dark:bg-violet-500/10 font-medium text-violet-700 dark:text-violet-400'
                            : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-900 dark:hover:text-foreground'
                        }`}
                      >
                        <span className="shrink-0 text-[11px] text-slate-400 dark:text-muted-foreground">{idx + 1}.</span>
                        <span className="truncate">{cleanQ}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <div
              onMouseEnter={openToc}
              onMouseLeave={scheduleCloseToc}
              className="absolute right-2 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-full border border-slate-200/90 dark:border-border bg-white/90 dark:bg-card/90 p-1 shadow-md backdrop-blur-sm"
            >
              <button
                type="button"
                onClick={scrollToTop}
                title="回到顶部"
                className="flex h-7 w-7 items-center justify-center rounded-full text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
              >
                <ChevronsUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => jumpToTurn(Math.max(0, activeTurn - 1))}
                disabled={activeTurn <= 0}
                title="上一条提问"
                className="flex h-7 w-7 items-center justify-center rounded-full text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground disabled:opacity-30"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setTocOpen(v => !v)}
                title="对话目录"
                className={`flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
                  tocOpen
                    ? 'bg-violet-50 dark:bg-violet-500/10 text-violet-600 dark:text-violet-400'
                    : 'text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground'
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => jumpToTurn(Math.min(turns.length - 1, activeTurn + 1))}
                disabled={activeTurn >= turns.length - 1}
                title="下一条提问"
                className="flex h-7 w-7 items-center justify-center rounded-full text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground disabled:opacity-30"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={scrollToBottom}
                title="滚动到底部"
                className="flex h-7 w-7 items-center justify-center rounded-full text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
              >
                <ChevronsDown className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        )}
      </div>

      {/* 输入区域：antd Sender 随主题切换算法（cssinjs 仅切换时重算） */}
      <div className="border-t px-3 py-2">
        <ConfigProvider theme={{ algorithm: resolvedTheme === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}>
          <Sender
            value={input}
            onChange={setInput}
            onSubmit={handleSend}
            loading={loading}
            placeholder="基于 LLM Wiki 与当前笔记提问..."
          />
        </ConfigProvider>
      </div>
    </div>
  )
}
