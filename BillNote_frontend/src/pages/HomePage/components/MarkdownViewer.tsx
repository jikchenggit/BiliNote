import { useState, useEffect, useMemo, memo, FC } from 'react'
import ReactMarkdown from 'react-markdown'
import { Button } from '@/components/ui/button.tsx'
import {
  Copy,
  Download,
  ArrowRight,
  Play,
  Pause,
  ExternalLink,
  CheckCircle2,
  XCircle,
  Loader2,
  Clock,
  RefreshCw,
} from 'lucide-react'
import { toast } from 'react-hot-toast'
import Error from '@/components/Lottie/error.tsx'
import Loading from '@/components/Lottie/Loading.tsx'
import Idle from '@/components/Lottie/Idle.tsx'
import StepBar from '@/pages/HomePage/components/StepBar.tsx'
import { videoStageInfo } from '@/utils/taskProgress'
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'
import { atomDark as codeStyle } from 'react-syntax-highlighter/dist/esm/styles/prism'
import Zoom from 'react-medium-image-zoom'
import 'react-medium-image-zoom/dist/styles.css'
import gfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import rehypeSlug from 'rehype-slug'
import 'katex/dist/katex.min.css'
import 'github-markdown-css/github-markdown-light.css'
import { ScrollArea } from '@/components/ui/scroll-area.tsx'
import { ResizablePanel, ResizablePanelGroup, ResizableHandle } from '@/components/ui/resizable'
import { useTaskStore } from '@/store/taskStore'
import { noteStyles } from '@/constant/note.ts'
import { MarkdownHeader } from '@/pages/HomePage/components/MarkdownHeader.tsx'
import TranscriptViewer from '@/pages/HomePage/components/transcriptViewer.tsx'
import MarkmapEditor from '@/pages/HomePage/components/MarkmapComponent.tsx'
import ChatPanel from '@/pages/HomePage/components/ChatPanel.tsx'
import VideoBanner from '@/pages/HomePage/components/VideoBanner.tsx'
import { KarpathyWikiTab } from '@/components/ext/KarpathyWikiTab.tsx'
import { VideoCropPlayer } from '@/components/ext/VideoCropPlayer.tsx'
import { ChapterPdfTab } from '@/components/ext/ChapterPdfTab.tsx'
import { CommentsTab } from '@/components/ext/CommentsTab.tsx'
import { useChatStore } from '@/store/chatStore'
import { useCourseStore, sortChapters } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { pause_task, resume_task, pause_all_tasks, resume_all_tasks } from '@/services/note.ts'

interface VersionNote {
  ver_id: string
  content: string
  style: string
  model_name: string
  created_at?: string
}

interface MarkdownViewerProps {
  content: string | VersionNote[]
  status: 'idle' | 'loading' | 'success' | 'failed'
}

const steps = [
  { label: '解析链接', key: 'PARSING' },
  { label: '下载音频', key: 'DOWNLOADING' },
  { label: '转写文字', key: 'TRANSCRIBING' },
  { label: '总结内容', key: 'SUMMARIZING' },
  { label: '排版整理', key: 'FORMATTING' },
  { label: '保存笔记', key: 'SAVING' },
  { label: '生成完成', key: 'SUCCESS' },
]

function getTaskDisplayName(task: any): string {
  if (task?.audioMeta?.title) return task.audioMeta.title
  const rawUrl = String(task?.formData?.video_url || '')
  if (rawUrl) {
    const seg = rawUrl.split('/').pop() || rawUrl
    try {
      return decodeURIComponent(seg).replace(/\.[^/.]+$/, '')
    } catch {
      return seg.replace(/\.[^/.]+$/, '')
    }
  }
  return `任务 ${(task?.id || '').slice(0, 8)}`
}

const remarkPlugins = [gfm, remarkMath]
const rehypePlugins = [rehypeKatex, rehypeSlug]

/**
 * 复制到剪贴板。局域网 HTTP（如 http://192.168.x.x）下 navigator.clipboard 不可用，
 * 降级用 textarea + execCommand('copy') 兜底（AGENTS.md 约定）。失败时抛错由调用方提示。
 */
async function copyTextWithFallback(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  document.body.appendChild(textarea)
  textarea.focus()
  textarea.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(textarea)
  if (!ok) throw new Error('execCommand failed')
}

/**
 * 构建 ReactMarkdown components 对象，baseURL 用于修正图片路径。
 * 使用函数 + useMemo 避免每次渲染都创建新的函数实例。
 */
function createMarkdownComponents(baseURL: string) {
  return {
    h1: ({ children, ...props }: any) => (
      <h1
        className="text-primary my-6 scroll-m-20 text-3xl font-extrabold tracking-tight lg:text-4xl"
        {...props}
      >
        {children}
      </h1>
    ),
    h2: ({ children, ...props }: any) => (
      <h2
        className="text-primary mt-10 mb-4 scroll-m-20 border-b pb-2 text-2xl font-semibold tracking-tight first:mt-0"
        {...props}
      >
        {children}
      </h2>
    ),
    h3: ({ children, ...props }: any) => (
      <h3
        className="text-primary mt-8 mb-4 scroll-m-20 text-xl font-semibold tracking-tight"
        {...props}
      >
        {children}
      </h3>
    ),
    h4: ({ children, ...props }: any) => (
      <h4
        className="text-primary mt-6 mb-2 scroll-m-20 text-lg font-semibold tracking-tight"
        {...props}
      >
        {children}
      </h4>
    ),
    p: ({ children, ...props }: any) => (
      <p className="leading-7 [&:not(:first-child)]:mt-6" {...props}>
        {children}
      </p>
    ),
    a: ({ href, children, ...props }: any) => {
      const isOriginLink =
        typeof children[0] === 'string' &&
        (children[0] as string).startsWith('原片 @')

      if (isOriginLink) {
        const timeMatch = (children[0] as string).match(/原片 @ (\d{1,2}):(\d{2})(?::(\d{2}))?/)
        const timeText = timeMatch
          ? timeMatch[3]
            ? `${timeMatch[1]}:${timeMatch[2]}:${timeMatch[3]}`
            : `${timeMatch[1]}:${timeMatch[2]}`
          : '原片'
        const targetSec = timeMatch
          ? timeMatch[3]
            ? Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3])
            : Number(timeMatch[1]) * 60 + Number(timeMatch[2])
          : null

        const isExternalHttp = typeof href === 'string' && /^https?:\/\//i.test(href)

        return (
          <span className="origin-link my-2 inline-flex">
            <a
              href={href}
              target={isExternalHttp ? '_blank' : undefined}
              rel={isExternalHttp ? 'noopener noreferrer' : undefined}
              onClick={e => {
                if (targetSec !== null) {
                  window.dispatchEvent(new CustomEvent('bilinote-video-seek', { detail: targetSec }))
                  if (!isExternalHttp) e.preventDefault()
                }
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-primary-light px-3 py-1 text-sm font-medium text-primary transition-colors hover:bg-primary/10"
              {...props}
            >
              <Play className="h-3.5 w-3.5" />
              <span>原片（{timeText}）</span>
            </a>
          </span>
        )
      }

      // 处理笔记内部锚点链接（如目录跳转）
      if (href?.startsWith('#')) {
        const handleAnchorClick = (e: React.MouseEvent) => {
          e.preventDefault()
          const id = decodeURIComponent(href.slice(1))

          // 1. 优先精确匹配 id
          let target = document.getElementById(id)

          // 2. 精确失败时按 heading 文本模糊匹配
          // LLM 生成的目录锚点可能和 heading 实际文本不完全一致
          //（例如 heading 带 *Content-[00:00]* 后缀，目录链接里没有）
          if (!target) {
            const normalize = (s: string) =>
              s.replace(/[-：:\s*\[\]]/g, '').toLowerCase()
            const search = normalize(id)
            const headings = document.querySelectorAll('h1, h2, h3, h4, h5, h6')
            for (const h of headings) {
              const text = h.textContent || ''
              if (normalize(text).includes(search) || search.includes(normalize(text))) {
                target = h
                break
              }
            }
          }

          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' })
          } else {
            toast.error('未找到对应章节')
          }
        }

        return (
          <a
            href={href}
            onClick={handleAnchorClick}
            className="text-primary hover:text-primary/80 inline-flex items-center gap-0.5 font-medium underline underline-offset-4"
            {...props}
          >
            {children}
          </a>
        )
      }

      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:text-primary/80 inline-flex items-center gap-0.5 font-medium underline underline-offset-4"
          {...props}
        >
          {children}
          {href?.startsWith('http') && (
            <ExternalLink className="ml-0.5 inline-block h-3 w-3" />
          )}
        </a>
      )
    },
    img: ({ node, ...props }: any) => {
      let src = props.src
      if (src.startsWith('/')) {
        src = baseURL + src
      }
      props.src = src

      return (
        <div className="my-8 flex justify-center">
          <Zoom>
            <img
              {...props}
              className="max-w-full cursor-zoom-in rounded-lg object-cover shadow-md transition-all hover:shadow-lg"
              style={{ maxHeight: '500px' }}
            />
          </Zoom>
        </div>
      )
    },
    strong: ({ children, ...props }: any) => (
      <strong className="text-primary font-bold" {...props}>
        {children}
      </strong>
    ),
    // ordered/index/checked 是 react-markdown 注入的元信息，不能透传给 DOM（React 非布尔属性告警）
    li: ({ children, ...props }: any) => {
      delete props.ordered
      delete props.index
      delete props.checked
      const rawText = String(children)
      const isFakeHeading = /^(\*\*.+\*\*)$/.test(rawText.trim())

      if (isFakeHeading) {
        return (
          <div className="text-primary my-4 text-lg font-bold">{children}</div>
        )
      }

      return (
        <li className="my-1" {...props}>
          {children}
        </li>
      )
    },
    ul: ({ children, ...props }: any) => {
      delete props.ordered
      delete props.depth
      return (
        <ul className="my-6 ml-6 list-disc [&>li]:mt-2" {...props}>
          {children}
        </ul>
      )
    },
    ol: ({ children, ...props }: any) => {
      delete props.ordered
      delete props.depth
      return (
        <ol className="my-6 ml-6 list-decimal [&>li]:mt-2" {...props}>
          {children}
        </ol>
      )
    },
    blockquote: ({ children, ...props }: any) => (
      <blockquote
        className="border-primary/20 text-muted-foreground mt-6 border-l-4 pl-4 italic"
        {...props}
      >
        {children}
      </blockquote>
    ),
    code: ({ inline, className, children, ...props }: any) => {
      const match = /language-(\w+)/.exec(className || '')
      const codeContent = String(children).replace(/\n$/, '')

      if (!inline && match) {
        return (
          <div className="group bg-muted relative my-6 overflow-hidden rounded-lg border shadow-sm">
            <div className="bg-muted text-muted-foreground flex items-center justify-between px-4 py-1.5 text-sm font-medium">
              <div>{match[1].toUpperCase()}</div>
              <button
                onClick={async () => {
                  try {
                    await copyTextWithFallback(codeContent)
                    toast.success('代码已复制')
                  } catch {
                    toast.error('复制失败')
                  }
                }}
                className="bg-background/80 hover:bg-background flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Copy className="h-3.5 w-3.5" />
                复制
              </button>
            </div>
            <SyntaxHighlighter
              style={codeStyle}
              language={match[1]}
              PreTag="div"
              className="!bg-muted !m-0 !p-0"
              customStyle={{
                margin: 0,
                padding: '1rem',
                background: 'transparent',
                fontSize: '0.9rem',
              }}
              {...props}
            >
              {codeContent}
            </SyntaxHighlighter>
          </div>
        )
      }

      return (
        <code
          className="bg-muted relative rounded px-[0.3rem] py-[0.2rem] font-mono text-sm"
          {...props}
        >
          {children}
        </code>
      )
    },
    table: ({ children, ...props }: any) => (
      <div className="my-6 w-full overflow-y-auto">
        <table className="w-full border-collapse text-sm" {...props}>
          {children}
        </table>
      </div>
    ),
    th: ({ children, ...props }: any) => (
      <th
        className="border-muted-foreground/20 border px-4 py-2 text-left font-medium [&[align=center]]:text-center [&[align=right]]:text-right"
        {...props}
      >
        {children}
      </th>
    ),
    td: ({ children, ...props }: any) => (
      <td
        className="border-muted-foreground/20 border px-4 py-2 text-left [&[align=center]]:text-center [&[align=right]]:text-right"
        {...props}
      >
        {children}
      </td>
    ),
    hr: ({ ...props }: any) => (
      <hr className="border-muted-foreground/20 my-8" {...props} />
    ),
  }
}

const MarkdownViewer: FC<MarkdownViewerProps> = memo(({ status }) => {
  const [copied, setCopied] = useState(false)
  const [currentVerId, setCurrentVerId] = useState<string>('')
  const [selectedContent, setSelectedContent] = useState<string>('')
  const [modelName, setModelName] = useState<string>('')
  const [style, setStyle] = useState<string>('')
  const [createTime, setCreateTime] = useState<string>('')
  // 确保baseURL没有尾部斜杠
  const baseURL = (String(import.meta.env.VITE_API_BASE_URL || '').replace('/api','') || '').replace(/\/$/, '')
  const getCurrentTask = useTaskStore.getState().getCurrentTask
  const tasks = useTaskStore(state => state.tasks)
  const setCurrentTask = useTaskStore(state => state.setCurrentTask)
  const updateTaskContent = useTaskStore(state => state.updateTaskContent)
  const currentTask = useTaskStore(state => state.getCurrentTask())
  const taskStatus = currentTask?.status || 'PENDING'
  const retryTask = useTaskStore.getState().retryTask

  const handleTogglePauseTask = async (taskId: string, currentSt: string) => {
    try {
      if (currentSt === 'PAUSED') {
        await resume_task(taskId)
        updateTaskContent(taskId, { status: 'PENDING' as any })
        toast.success('已恢复该任务')
      } else {
        await pause_task(taskId)
        updateTaskContent(taskId, { status: 'PAUSED' as any })
        toast.success('已暂停该任务（当前阶段结束后生效）')
      }
    } catch {
      toast.error('操作失败，请稍后重试')
    }
  }

  const handlePauseAllTasks = async () => {
    const runningIds = tasks
      .filter(t => t.status !== 'SUCCESS' && t.status !== 'FAILED' && t.status !== 'PAUSED')
      .map(t => t.id)
    try {
      await pause_all_tasks(runningIds)
      runningIds.forEach(id => updateTaskContent(id, { status: 'PAUSED' as any }))
      toast.success(`已一键暂停全部任务（${runningIds.length} 个）`)
    } catch {
      toast.error('一键暂停失败')
    }
  }

  const handleResumeAllTasks = async () => {
    const pausedIds = tasks.filter(t => t.status === 'PAUSED').map(t => t.id)
    try {
      await resume_all_tasks(pausedIds)
      pausedIds.forEach(id => updateTaskContent(id, { status: 'PENDING' as any }))
      toast.success(`已一键恢复全部任务（${pausedIds.length} 个）`)
    } catch {
      toast.error('一键恢复失败')
    }
  }

  const activeTasks = useMemo(
    () => tasks.filter(t => t.status !== 'SUCCESS' && t.status !== 'FAILED'),
    [tasks]
  )

  // 批量任务视图：包含所有进行中任务 + 最近 3 小时内完成/失败的任务
  const batchQueueTasks = useMemo(() => {
    const cutoff = Date.now() - 3 * 60 * 60 * 1000
    return tasks.filter(t => {
      if (t.status !== 'SUCCESS' && t.status !== 'FAILED') return true
      const ts = t.createdAt ? new Date(t.createdAt).getTime() : 0
      return ts >= cutoff
    })
  }, [tasks])
  const isMultiVersion = Array.isArray(currentTask?.markdown)
  const [rightTab, setRightTab] = useState<'pdf' | 'map' | 'wiki' | 'chat' | 'note' | 'transcript' | 'comments'>('wiki')
  const [rightFull, setRightFull] = useState(false)
  const [isDraggingSplit, setIsDraggingSplit] = useState(false)
  const addChatMessage = useChatStore(state => state.addMessage)
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const chapterSortMode = useCourseStore(state => state.chapterSortMode)
  const manualChapterOrder = useCourseStore(state => state.manualChapterOrder)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const currentCourseName = useMemo(() => {
    const cid = (currentTask?.id && taskCourseMap[currentTask.id]) || activeCourseId
    return courses.find(c => c.id === cid)?.name || 'KCSM'
  }, [currentTask?.id, taskCourseMap, activeCourseId, courses])

  // 连播：本章播完自动切到课程排序中的下一个已完成章节
  const [continuousPlay, setContinuousPlay] = useState(() => {
    try {
      return localStorage.getItem('bilinote-continuous-play') === '1'
    } catch {
      return false
    }
  })
  const toggleContinuousPlay = () => {
    setContinuousPlay(v => {
      const next = !v
      try {
        localStorage.setItem('bilinote-continuous-play', next ? '1' : '0')
      } catch {}
      return next
    })
  }

  const orderedCourseChapters = useMemo(() => {
    const defaultCourseId = courses[0]?.id || 'kcsm'
    const cid = (currentTask?.id && taskCourseMap[currentTask.id]) || activeCourseId
    const resolved = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
    const filtered = tasks.filter(t => {
      const tcid = taskCourseMap[t.id]
      const r = tcid && courses.some(c => c.id === tcid) ? tcid : defaultCourseId
      return r === resolved
    })
    return sortChapters(filtered, chapterSortMode, manualChapterOrder[resolved])
  }, [currentTask?.id, taskCourseMap, activeCourseId, courses, tasks, chapterSortMode, manualChapterOrder])

  const handleVideoEnded = () => {
    const idx = orderedCourseChapters.findIndex(t => t.id === currentTask?.id)
    if (idx < 0) return
    const next = orderedCourseChapters.slice(idx + 1).find(t => t.status === 'SUCCESS')
    if (next) setCurrentTask(next.id)
    else toast.success('本课程章节已播放完毕')
  }

  // 原文参照仅管理员可见：角色变化或残留 tab 时回退到 Wiki
  useEffect(() => {
    if (!isAdmin && rightTab === 'transcript') setRightTab('wiki')
  }, [isAdmin, rightTab])

  // 缓存 ReactMarkdown components，仅在 baseURL 变化时重建
  const markdownComponents = useMemo(() => createMarkdownComponents(baseURL), [baseURL])

  // 多版本内容处理
  useEffect(() => {
    if (!currentTask) return

    if (!isMultiVersion) {
      setCurrentVerId('') // 清空旧版本 ID
      setModelName(currentTask.formData.model_name)
      setStyle(currentTask.formData.style)
      setCreateTime(currentTask.createdAt)
      setSelectedContent(currentTask?.markdown)
    } else {
      const latestVersion = [...currentTask.markdown].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )[0]

      if (latestVersion) {
        setCurrentVerId(latestVersion.ver_id)
      }
    }
  }, [currentTask?.id, taskStatus])
  useEffect(() => {
    if (!currentTask || !isMultiVersion) return

    const currentVer = currentTask.markdown.find(v => v.ver_id === currentVerId)
    if (currentVer) {
      setModelName(currentVer.model_name)
      setStyle(currentVer.style)
      setCreateTime(currentVer.created_at || '')
      setSelectedContent(currentVer.content)
    }
  }, [currentVerId, currentTask?.id])
  const handleCopy = async () => {
    try {
      await copyTextWithFallback(selectedContent)
      setCopied(true)
      toast.success('已复制当前章节笔记 Markdown')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error('复制失败')
    }
  }
  const handleDownload = () => {
    const task = getCurrentTask()
    const name = task?.audioMeta.title || 'note'
    const blob = new Blob([selectedContent], { type: 'text/markdown;charset=utf-8' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `${name}.md`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  }

  if (status === 'loading') {
    const showBatchPanel = batchQueueTasks.length > 1
    if (!showBatchPanel) {
      const isPausedSingle = taskStatus === 'PAUSED'
      const singleInfo = videoStageInfo(taskStatus)
      return (
        <div className="flex h-screen w-full flex-col items-center justify-center space-y-4 text-neutral-500">
          <StepBar steps={steps} currentStep={taskStatus} />
          <div className="w-full max-w-md">
            <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
              <span>{singleInfo.label}</span>
              <span className="font-mono font-semibold text-foreground">{singleInfo.pct}%</span>
            </div>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={singleInfo.pct}
              aria-label={singleInfo.label}
              className="h-2 w-full overflow-hidden rounded-full bg-slate-100"
            >
              <div
                className={`h-full rounded-full transition-all duration-500 ${singleInfo.barColor}`}
                style={{ width: `${singleInfo.pct}%` }}
              />
            </div>
          </div>
          {!isPausedSingle && <Loading className="h-5 w-5" />}
          <div className="text-center text-sm">
            <p className="text-lg font-bold text-slate-800">
              {isPausedSingle ? '任务已暂停：' : '正在生成笔记：'}
              {getTaskDisplayName(currentTask)}
            </p>
            <p className="mt-2 text-xs text-neutral-500">
              {isPausedSingle
                ? '点击下方按钮可随时恢复生成'
                : '这可能需要几秒钟时间，取决于视频长度'}
            </p>
          </div>
          {currentTask && (
            <button
              type="button"
              onClick={() => handleTogglePauseTask(currentTask.id, taskStatus)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                isPausedSingle
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
              }`}
            >
              {isPausedSingle ? (
                <>
                  <Play className="h-3.5 w-3.5" />
                  <span>继续生成</span>
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5" />
                  <span>暂停任务</span>
                </>
              )}
            </button>
          )}
        </div>
      )
    }

    const doneCount = batchQueueTasks.filter(t => t.status === 'SUCCESS').length
    const failCount = batchQueueTasks.filter(t => t.status === 'FAILED').length
    const pausedCount = batchQueueTasks.filter(t => t.status === 'PAUSED').length
    const runningCount = batchQueueTasks.length - doneCount - failCount - pausedCount
    const totalPct = Math.round(
      batchQueueTasks.reduce((acc, t) => {
        const info = videoStageInfo(t.status)
        return acc + (t.status === 'FAILED' ? 100 : info.pct)
      }, 0) / Math.max(batchQueueTasks.length, 1)
    )

    return (
      <div className="flex h-screen w-full flex-col overflow-hidden bg-slate-50/60">
        {/* 当前聚焦任务的步骤条 */}
        <div className="shrink-0 border-b border-slate-200 bg-white px-6 pt-5 pb-4">
          <div className="mx-auto max-w-4xl">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  批量视频笔记生成队列
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  当前聚焦：{getTaskDisplayName(currentTask)}（每 3 秒自动刷新进度）
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full bg-blue-50 px-2.5 py-1 font-medium text-blue-700">
                  进行中 {runningCount}
                </span>
                {pausedCount > 0 && (
                  <span className="rounded-full bg-amber-50 px-2.5 py-1 font-medium text-amber-700">
                    已暂停 {pausedCount}
                  </span>
                )}
                <span className="rounded-full bg-emerald-50 px-2.5 py-1 font-medium text-emerald-700">
                  已完成 {doneCount}
                </span>
                {failCount > 0 && (
                  <span className="rounded-full bg-red-50 px-2.5 py-1 font-medium text-red-700">
                    失败 {failCount}
                  </span>
                )}
                <span className="rounded-full bg-slate-100 px-2.5 py-1 font-semibold text-slate-700">
                  总进度 {totalPct}%
                </span>
                {runningCount > 0 && (
                  <button
                    type="button"
                    onClick={handlePauseAllTasks}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 font-medium text-amber-800 hover:bg-amber-100"
                  >
                    <Pause className="h-3.5 w-3.5" />
                    <span>一键暂停全部</span>
                  </button>
                )}
                {pausedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleResumeAllTasks}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-700"
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>一键继续全部</span>
                  </button>
                )}
              </div>
            </div>

            {/* 总进度条 */}
            <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-gradient-to-r from-blue-500 via-indigo-500 to-emerald-500 transition-all duration-500"
                style={{ width: `${totalPct}%` }}
              />
            </div>

            <StepBar steps={steps} currentStep={taskStatus} />
          </div>
        </div>

        {/* 多任务独立进度条列表 */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <div className="mx-auto max-w-4xl space-y-2.5">
            {batchQueueTasks.map((t, idx) => {
              const info = videoStageInfo(t.status)
              const isFocused = t.id === currentTask?.id
              const isActive = t.status !== 'SUCCESS' && t.status !== 'FAILED' && t.status !== 'PAUSED'
              const isPaused = t.status === 'PAUSED'

              return (
                <div
                  key={t.id}
                  onClick={() => setCurrentTask(t.id)}
                  className={`cursor-pointer rounded-xl border bg-white p-3.5 shadow-xs transition-all hover:border-primary/40 ${
                    isFocused ? 'border-primary/60 ring-1 ring-primary/15' : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-6 shrink-0 text-right font-mono text-xs text-slate-400">
                        #{batchQueueTasks.length - idx}
                      </span>
                      {t.status === 'SUCCESS' ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                      ) : t.status === 'FAILED' ? (
                        <XCircle className="h-4 w-4 shrink-0 text-red-500" />
                      ) : isPaused ? (
                        <Pause className="h-4 w-4 shrink-0 text-amber-500" />
                      ) : t.status === 'PENDING' ? (
                        <Clock className="h-4 w-4 shrink-0 text-slate-400" />
                      ) : (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      )}
                      <span
                        className="truncate text-sm font-medium text-slate-800"
                        title={getTaskDisplayName(t)}
                      >
                        {getTaskDisplayName(t)}
                      </span>
                      {isFocused && (
                        <span className="shrink-0 rounded bg-primary-light px-1.5 py-0.5 text-[10px] font-medium text-primary">
                          当前查看
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${info.badgeClass}`}
                      >
                        {info.label} · {t.status === 'FAILED' ? '失败' : `${info.pct}%`}
                      </span>
                      {t.status !== 'SUCCESS' && t.status !== 'FAILED' && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation()
                            handleTogglePauseTask(t.id, t.status)
                          }}
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                            isPaused
                              ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                              : 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                          }`}
                        >
                          {isPaused ? (
                            <>
                              <Play className="h-3 w-3" />
                              <span>继续</span>
                            </>
                          ) : (
                            <>
                              <Pause className="h-3 w-3" />
                              <span>暂停</span>
                            </>
                          )}
                        </button>
                      )}
                      {t.status === 'SUCCESS' && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation()
                            setCurrentTask(t.id)
                          }}
                          className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          查看笔记
                        </button>
                      )}
                      {t.status === 'FAILED' && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation()
                            retryTask(t.id)
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-1 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          <RefreshCw className="h-3 w-3" />
                          重试
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 单个任务进度条 */}
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={info.pct}
                    aria-label={info.label}
                    className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-100"
                  >
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${info.barColor} ${
                        isActive && t.status !== 'PENDING' ? 'animate-pulse' : ''
                      }`}
                      style={{ width: `${info.pct}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    )
  }

  if (status === 'idle') {
    return (
      <div className="flex h-screen w-full flex-col items-center justify-center space-y-3 text-neutral-500">
        <Idle />
        <div className="text-center">
          <p className="text-lg font-bold">上传视频/课件或输入链接并点击"生成课程"</p>
          <p className="mt-2 text-xs text-neutral-500">支持本地课程批量上传及哔哩哔哩、YouTube、抖音等视频平台</p>
        </div>
      </div>
    )
  }

  if (status === 'failed' && !isMultiVersion) {
    return (
      <div className="flex h-screen w-full flex-col items-center justify-center gap-4 space-y-3">
        <Error />
        <div className="text-center">
          <p className="text-lg font-bold text-red-500">笔记生成失败</p>
          <p className="mt-2 mb-2 text-xs text-red-400">请检查后台或稍后再试</p>

          <Button onClick={() => retryTask(currentTask.id)} size="lg">
            重试
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden">
      <MarkdownHeader
        currentTask={currentTask}
        isMultiVersion={isMultiVersion}
        currentVerId={currentVerId}
        setCurrentVerId={setCurrentVerId}
        modelName={modelName}
        style={style}
        noteStyles={noteStyles}
        onCopy={handleCopy}
        onDownload={handleDownload}
        createAt={createTime}
        rightTab={rightTab}
        setRightTab={tab => {
          setRightFull(false)
          setRightTab(tab)
        }}
      />

      {activeTasks.length > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-primary/20 bg-primary-light/70 px-4 py-1.5 text-xs text-primary">
          <div className="flex min-w-0 items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
            <span
              className="truncate"
              title={`后台队列还有 ${activeTasks.length} 个视频正在生成笔记（当前：${getTaskDisplayName(activeTasks[0])} · ${videoStageInfo(activeTasks[0].status).label}）`}
            >
              后台队列还有 <strong>{activeTasks.length}</strong> 个视频正在生成笔记（当前：
              {getTaskDisplayName(activeTasks[0])} ·{' '}
              {videoStageInfo(activeTasks[0].status).label}）
            </span>
          </div>
          <button
            type="button"
            onClick={() => setCurrentTask(activeTasks[0].id)}
            className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            查看全部进度
          </button>
        </div>
      )}

      {rightFull && rightTab === 'chat' && currentTask ? (
        <div className="flex-1 overflow-hidden bg-white">
          <ChatPanel
            taskId={currentTask.id}
            courseName={currentCourseName}
            mode="full"
            onModeChange={m => setRightFull(m === 'full')}
          />
        </div>
      ) : rightFull && rightTab === 'wiki' ? (
        <div className="flex-1 overflow-hidden bg-white">
          <KarpathyWikiTab
            courseName={currentCourseName}
            providerId={currentTask?.formData?.provider_id}
            modelName={currentTask?.formData?.model_name}
            lessonTitle={currentTask?.audioMeta?.title || ''}
            noteContext={selectedContent}
            transcript={currentTask?.transcript}
            isFull
            onToggleFull={() => setRightFull(false)}
          />
        </div>
      ) : (
        <div className="flex-1 overflow-hidden bg-white">
          <ResizablePanelGroup direction="horizontal" className="h-full w-full">
            {/* 左主区：全高视频播放器（含暂停框选 VLM） */}
            <ResizablePanel defaultSize={68} minSize={20}>
              <div
                className={`h-full w-full overflow-hidden ${
                  isDraggingSplit ? 'pointer-events-none select-none' : ''
                }`}
              >
                {currentTask ? (
                  <VideoCropPlayer
                    videoUrl={currentTask.formData?.video_url}
                    platform={currentTask.formData?.platform}
                    lessonTitle={currentTask.audioMeta?.title || '课程视频'}
                    courseName={currentCourseName}
                    taskId={currentTask.id}
                    providerId={currentTask.formData?.provider_id}
                    modelName={currentTask.formData?.model_name}
                    transcript={currentTask.transcript}
                    markdown={selectedContent}
                    continuousPlay={continuousPlay}
                    onToggleContinuousPlay={toggleContinuousPlay}
                    autoPlay={continuousPlay}
                    onVideoEnded={handleVideoEnded}
                    onAnswer={(question, answer) => {
                      addChatMessage(currentTask.id, {
                        role: 'user',
                        content: `[框选视觉提问] ${question}`,
                      })
                      addChatMessage(currentTask.id, {
                        role: 'assistant',
                        content: answer,
                      })
                      setRightFull(false)
                      setRightTab('chat')
                    }}
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-slate-950 text-sm text-slate-400">
                    点击左侧「新建章节」上传或输入视频链接
                  </div>
                )}
              </div>
            </ResizablePanel>

            <ResizableHandle
              withHandle
              onDragging={dragging => setIsDraggingSplit(dragging)}
              className="w-1.5 bg-slate-200 transition-colors hover:bg-blue-400 active:bg-blue-500"
            />

            {/* 右主区：配套 PDF / 思维导图 / 演进 Wiki / AI 对话 / 笔记正文 / 原文参照 */}
            <ResizablePanel defaultSize={32} minSize={20}>
              <div
                className={`h-full w-full overflow-hidden ${
                  isDraggingSplit ? 'pointer-events-none select-none' : ''
                }`}
              >
                {rightTab === 'pdf' && currentTask && (
                  <ChapterPdfTab
                    taskId={currentTask.id}
                    courseName={currentCourseName}
                    providerId={currentTask.formData?.provider_id}
                    modelName={currentTask.formData?.model_name}
                    noteContext={selectedContent}
                  />
                )}
                {rightTab === 'wiki' && (
                  <KarpathyWikiTab
                    courseName={currentCourseName}
                    providerId={currentTask?.formData?.provider_id}
                    modelName={currentTask?.formData?.model_name}
                    lessonTitle={currentTask?.audioMeta?.title || ''}
                    noteContext={selectedContent}
                    transcript={currentTask?.transcript}
                    isFull={false}
                    onToggleFull={() => setRightFull(true)}
                  />
                )}
                {rightTab === 'chat' && currentTask && (
                  <ChatPanel
                    taskId={currentTask.id}
                    courseName={currentCourseName}
                    mode="half"
                    onModeChange={m => setRightFull(m === 'full')}
                  />
                )}
                {rightTab === 'note' && (
                  // Radix Viewport 内层默认 display:table 会按内容最大宽度撑开，窄面板下正文不换行被裁切；改为 block 让文本按面板宽度换行
                  <ScrollArea className="h-full w-full [&>div>div]:!block">
                    <div className="p-4">
                      <VideoBanner
                        audioMeta={currentTask?.audioMeta}
                        videoUrl={currentTask?.formData?.video_url}
                      />
                      {selectedContent && selectedContent !== 'loading' && selectedContent !== 'empty' ? (
                        <div className="markdown-body w-full">
                          <ReactMarkdown
                            remarkPlugins={remarkPlugins}
                            rehypePlugins={rehypePlugins}
                            components={markdownComponents}
                          >
                            {selectedContent.replace(/^>\s*来源链接：[^\n]*\n*/m, '')}
                          </ReactMarkdown>
                        </div>
                      ) : (
                        <div className="flex py-16 items-center justify-center">
                          <div className="w-[300px] text-center">
                            <div className="bg-primary-light mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full">
                              <ArrowRight className="text-primary h-6 w-6" />
                            </div>
                            <p className="mb-1 text-sm text-neutral-600">暂无笔记正文</p>
                          </div>
                        </div>
                      )}
                    </div>
                  </ScrollArea>
                )}
                {rightTab === 'map' && (
                  <MarkmapEditor
                    value={selectedContent || '# 思维导图'}
                    onChange={() => {}}
                    height="100%"
                    title={currentTask?.audioMeta?.title || '思维导图'}
                  />
                )}
                {rightTab === 'transcript' && isAdmin && (
                  <div className="h-full w-full p-2">
                    <TranscriptViewer />
                  </div>
                )}
                {rightTab === 'comments' && currentTask && (
                  <CommentsTab
                    courseName={currentCourseName}
                    taskId={currentTask.id}
                    chapterTitle={currentTask.audioMeta?.title || '未命名章节'}
                    providerId={currentTask.formData?.provider_id}
                    modelName={currentTask.formData?.model_name}
                  />
                )}
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      )}
    </div>
  )
})

MarkdownViewer.displayName = 'MarkdownViewer'

export default MarkdownViewer
