import { useState, useCallback, useMemo, useRef, useEffect } from 'react'
import { Sender } from '@ant-design/x'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button } from '@/components/ui/button'
import { Trash2, UserRound, Bot, Maximize2, Minimize2 } from 'lucide-react'
import { toast } from 'react-hot-toast'
import { useChatStore } from '@/store/chatStore'
import { useTaskStore } from '@/store/taskStore'
import { useTypewriter } from '@/hooks/useTypewriter'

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
 * 但历史消息或模型偶尔的「不听话」还会留下，这里再清一遍，
 * 保证「AI 对话」里看不到词条双链与依据清单。
 */
function stripCitations(text: string): string {
  if (!text) return ''
  let out = String(text)
  out = out.replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
  out = out.replace(/\[\[[^\]]+\]\]/g, '')
  out = out.replace(/^[ \t]*(?:#{1,6}[ \t]*|\*\*)?依据词条清单[\s\S]*$/m, '')
  return out.trim()
}

/** 三点跳动：表示「正在检索/思考」 */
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
    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-neutral-500 text-white">
      <Bot className="h-4 w-4" />
    </div>
  )
}

function UserAvatar() {
  return (
    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-500 text-white">
      <UserRound className="h-4 w-4" />
    </div>
  )
}

export default function ChatPanel({ taskId, courseName = 'kcsm', mode, onModeChange }: ChatPanelProps) {
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)

  // 滚动容器 + 「是否跟随底部」：用户主动上滚后不再打断阅读
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  const messages = useChatStore(state => state.chatHistory[taskId]) ?? []
  const addMessage = useChatStore(state => state.addMessage)
  const clearChat = useChatStore(state => state.clearChat)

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

  const handleSend = useCallback(
    async (value: string) => {
      const question = value.trim()
      if (!question || loading) return

      const providerId = currentTask?.formData?.provider_id
      const modelName = currentTask?.formData?.model_name

      addMessage(taskId, { role: 'user', content: question })
      setInput('')
      setLoading(true)
      // 主动提问时强制回到底部，确保能看到「正在检索」与接下来的回答
      stickToBottomRef.current = true

      try {
        const res = await fetch('/api/ext/wiki/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question,
            provider_id: providerId,
            model_name: modelName,
            note_context: noteContext,
            course: courseName,
            // 「AI 对话」不需要引用块：后端据此改用纯作答提示词并清理 [[双链]]
            include_citations: false,
          }),
        })
        const data = await res.json()
        if (!res.ok) {
          toast.error(data.detail || 'Wiki 问答请求失败')
          return
        }
        addMessage(taskId, {
          role: 'assistant',
          content: stripCitations(data.answer || '未返回有效内容'),
        })
      } catch {
        toast.error('问答请求失败')
      } finally {
        setLoading(false)
      }
    },
    [loading, taskId, currentTask, noteContext, addMessage, courseName],
  )

  // ── 逐字显示最新一条 AI 回答 ─────────────────────────────────────────────
  const lastAssistantIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return i
    }
    return -1
  }, [messages])

  const lastAssistantText =
    lastAssistantIndex >= 0 ? stripCitations(messages[lastAssistantIndex].content || '') : ''

  // 只对「本轮新到的回答」播放逐字效果：
  // 切走再切回来、或打开历史会话时不重播，避免每次进页面都重打一遍。
  const [typingIndex, setTypingIndex] = useState(-1)
  const prevCountRef = useRef(messages.length)
  useEffect(() => {
    const prev = prevCountRef.current
    prevCountRef.current = messages.length
    if (messages.length <= prev) return
    const last = messages.length - 1
    if (messages[last]?.role === 'assistant') {
      setTypingIndex(last)
    } else if (last - 1 >= 0 && messages[last - 1]?.role === 'assistant') {
      setTypingIndex(last - 1)
    }
  }, [messages])

  const typed = useTypewriter(lastAssistantText, {
    enabled: lastAssistantIndex >= 0 && lastAssistantIndex === typingIndex,
    resetKey: lastAssistantIndex,
  })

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
    // 逐字增长时用即时滚动（每帧跟随），不会出现「一下跳到底」的突兀感
    el.scrollTop = el.scrollHeight
  }, [messages.length, loading, typed.length])

  const isEmpty = messages.length === 0 && !loading

  return (
    <div className="flex h-full flex-col border-l">
      {/* 头部 */}
      <div className="flex items-center justify-between border-b px-3 py-2">
        <span className="text-sm font-medium">AI 问答（LLM Wiki）</span>
        <div className="flex items-center gap-1">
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
          {messages.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-neutral-400 hover:text-red-500"
              onClick={() => clearChat(taskId)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* 消息列表 */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-3">
        {isEmpty ? (
          <div className="flex h-full items-center justify-center text-center text-sm text-neutral-400">
            <div>
              <p>基于课程 LLM Wiki 与当前笔记提问</p>
              <p className="mt-1 text-xs">无需向量索引，问答结果自动反哺演进 Wiki</p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {messages.map((msg, i) => {
              const isUser = msg.role === 'user'
              const isLastAi = i === lastAssistantIndex
              const body = isUser
                ? msg.content
                : isLastAi
                  ? typed.text
                  : stripCitations(msg.content)

              return (
                <div
                  key={`msg-${i}`}
                  className={`flex gap-2 ${isUser ? 'justify-end' : 'justify-start'}`}
                >
                  {!isUser && <AiAvatar />}
                  <div
                    className={
                      isUser
                        ? 'max-w-[78%] rounded-2xl rounded-tr-sm bg-blue-500 px-3 py-2 text-sm leading-6 text-white whitespace-pre-wrap break-words'
                        : 'max-w-[86%] rounded-2xl rounded-tl-sm border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-800 shadow-2xs'
                    }
                  >
                    {isUser ? (
                      body
                    ) : (
                      <div className="markdown-body prose prose-sm max-w-none prose-p:my-1 prose-li:my-0.5 prose-headings:my-2">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>
                        {/* 逐字显示时在末尾跟一个光标，明确「还在输出」 */}
                        {isLastAi && !typed.done && (
                          <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-neutral-400 align-middle" />
                        )}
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
                <div className="rounded-2xl rounded-tl-sm border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-500 shadow-2xs">
                  <span className="inline-flex items-center gap-2">
                    <TypingDots />
                    <span>正在检索知识库…</span>
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 输入区域 */}
      <div className="border-t px-3 py-2">
        <Sender
          value={input}
          onChange={setInput}
          onSubmit={handleSend}
          loading={loading}
          placeholder="基于 LLM Wiki 与当前笔记提问..."
        />
      </div>
    </div>
  )
}
