import React, { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useAuthStore } from '@/store/authStore'
import { useCourseStore } from '@/store/courseStore'
import { useTypewriter } from '@/hooks/useTypewriter'
import type { Transcript } from '@/store/taskStore'
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  History,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Sparkles,
  Upload,
  FilePlus2,
  Link2,
  ExternalLink,
  Download,
  ListTree,
  Maximize2,
  Minimize2,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Trash2,
  HelpCircle,
  Pause,
  Play,
  XCircle,
} from 'lucide-react'

interface KarpathyWikiTabProps {
  courseName?: string
  providerId?: string
  modelName?: string
  lessonTitle?: string
  noteContext?: string
  transcript?: Transcript
  isFull?: boolean
  onToggleFull?: () => void
}

type ActiveView =
  | { kind: 'index' }
  | { kind: 'log' }
  | { kind: 'schema' }
  | { kind: 'page'; slug: string }
  | { kind: 'raw'; filename: string }
  | {
      kind: 'qa'
      question: string
      answer: string
      cited: string[]
      /** 检索通道标签：Lex+PPR / LLM+PPR / LLM+KB / Lex++PPR */
      arm?: string
      /** 命中为空时为 true —— 回答来自通用知识而非词条 */
      pureLlm?: boolean
      note?: string
    }

/** 读取当前登录态的鉴权头（写入类接口需要管理员身份） */
function getAuthHeaders(): Record<string, string> {
  return useAuthStore.getState().getAuthHeaders()
}

/** 后端 obsidian-llm-wiki 兼容的词条引用（路径形如 entities/Foo） */
interface WikiPageRef {
  path: string
  slug: string
  folder: string
  title: string
  aliases: string[]
  tags: string[]
  summary: string
  reviewed: boolean
  sources: string[]
}

/** 侧边栏目录分组标题（与后端 wiki/{folder} 目录一致） */
const FOLDER_LABELS: Record<string, string> = {
  entities: '实体 entities',
  concepts: '概念 concepts',
  sources: '来源 sources',
  contradictions: '矛盾 contradictions',
  pages: '历史词条 pages',
}

/** 折叠状态持久化键（按浏览器会话保存用户的手动折叠选择） */
const WIKI_COLLAPSE_KEY = 'bilinote-wiki-collapsed-folders'

/** 未手动设置过的分组：条目数超过该阈值时默认折叠，避免目录过长 */
const AUTO_COLLAPSE_THRESHOLD = 12

interface WikiOverview {
  index: string
  log: string
  pages: string[]
  raw_files: string[]
  page_refs?: WikiPageRef[]
  counts?: Record<string, number>
}

interface IngestJob {
  id: string
  course: string
  filename: string
  stage: 'queued' | 'parsing' | 'compiling' | 'organizing' | 'done' | 'failed' | 'paused' | 'cancelled'
  progress: number
  message: string
  touched_pages: string[]
  error: string
  created_at: string
  updated_at: string
}

interface ParsedLogEntry {
  timestamp: string
  opType: string
  source: string
  summary: string
  slugs: string[]
  raw: string
}

/**
 * 解析 log.md 的审计条目。
 *
 * 新格式（与 obsidian-llm-wiki 的 log-writer 对齐）是 H2 小节：
 *   ## [2026-01-01 12:00] INGEST:lesson.md | lesson.md
 *   摘要正文
 *   - **新增页面**: [[entities/foo]], [[concepts/bar]]
 *
 * 旧格式是单行 `- [ts] [TAG] rest`，这里一并兼容，
 * 避免升级后历史日志变成空白。
 */
function parseAuditLog(logMd: string): ParsedLogEntry[] {
  const entries: ParsedLogEntry[] = []
  const lines = (logMd || '').split(/\r?\n/)

  // ── 新格式：H2 小节 ──
  const h2Re = /^##\s*\[([^\]]+)\]\s*(.*)$/
  let current: ParsedLogEntry | null = null
  let buffer: string[] = []

  const flush = () => {
    if (!current) return
    const body = buffer.join('\n').trim()
    const slugRe = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
    const slugs: string[] = []
    let m: RegExpExecArray | null
    while ((m = slugRe.exec(body)) !== null) {
      slugs.push(m[1].trim())
    }
    const summaryLine = body.split('\n').find(l => l.trim() && !l.trim().startsWith('-')) || ''
    current.summary = summaryLine.replace(/^>\s*/, '').trim() || current.summary
    current.slugs = slugs
    entries.push(current)
    current = null
    buffer = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    const h2 = line.match(h2Re)
    if (h2) {
      flush()
      const head = h2[2].trim()
      const pipeIdx = head.indexOf('|')
      const opPart = pipeIdx >= 0 ? head.slice(0, pipeIdx).trim() : head
      const titlePart = pipeIdx >= 0 ? head.slice(pipeIdx + 1).trim() : ''
      const colonIdx = opPart.indexOf(':')
      current = {
        timestamp: h2[1].trim(),
        opType: colonIdx >= 0 ? opPart.slice(0, colonIdx).trim() : opPart,
        source: colonIdx >= 0 ? opPart.slice(colonIdx + 1).trim() : titlePart,
        summary: titlePart,
        slugs: [],
        raw: line,
      }
      continue
    }
    if (current) buffer.push(rawLine)
  }
  flush()

  // ── 旧格式：单行 `- [ts] [TAG] rest` ──
  // 升级后同一份 log.md 里会同时存在旧单行与新 H2 条目，因此两个解析器
  // 都要跑（H2 正文里的 `- **新增页面**:` 不匹配 `- [`，不会重复计入）。
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line.startsWith('- [')) continue
    const m = line.match(/^-\s*\[([^\]]+)\]\s*\[([^\]]+)\]\s*(.+)$/)
    if (!m) continue
    const timestamp = m[1].trim()
    const tag = m[2].trim()
    const rest = m[3].trim()
    const colonIdx = tag.indexOf(':')
    const opType = colonIdx >= 0 ? tag.slice(0, colonIdx) : tag
    const source = colonIdx >= 0 ? tag.slice(colonIdx + 1) : ''

    let summary = rest
    let slugs: string[] = []
    const parenMatch = rest.match(/^(.*)\s+\(([^()]+)\)$/)
    if (parenMatch) {
      summary = parenMatch[1].trim()
      slugs = parenMatch[2]
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    }
    entries.push({ timestamp, opType, source, summary, slugs, raw: line })
  }

  // 时间戳形如 `YYYY-MM-DD HH:MM[:SS]`，字典序即时间序；倒序 = 最新在前。
  entries.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
  return entries
}

/**
 * 解析 index.md 的词条行，提取「路径 → 摘要」映射。
 *
 * 索引行格式与 obsidian-llm-wiki 一致：
 *   - [[entities/Foo|Foo]] `aliases: A, B` `source: slug` - 摘要
 */
function parseIndexSummaries(indexMd: string): Record<string, string> {
  const map: Record<string, string> = {}
  const lineRe = /^- \[\[([^\]|]+)(?:\|[^\]]+)?\]\]\s*(?:`aliases:\s*([^`]+)`)?\s*(?:`source:\s*([^`]+)`)?(?:\s*-\s*(.+))?$/
  for (const rawLine of (indexMd || '').split(/\r?\n/)) {
    const m = lineRe.exec(rawLine.trim())
    if (!m) continue
    const path = m[1].trim()
    const slug = path.split('/').pop() || path
    const summary = (m[4] || '').trim()
    if (summary) map[slug] = summary
  }
  return map
}

/** 将正文中的 [[slug]] 或 [[slug|显示文本]] 转换为可点击的 Markdown 链接 */
function transformWikilinks(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`]*`)/g)
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      return part.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_m, rawSlug, rawAlias) => {
        const slug = String(rawSlug).trim()
        const label = String(rawAlias || rawSlug).trim()
        return `[${label}](#wikilink:${encodeURIComponent(slug)})`
      })
    })
    .join('')
}

function extractWikilinks(md: string): string[] {
  const found = new Set<string>()
  const re = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(md)) !== null) {
    const slug = m[1].trim()
    if (slug) found.add(slug)
  }
  return Array.from(found)
}

export const KarpathyWikiTab: React.FC<KarpathyWikiTabProps> = ({
  courseName = 'kcsm',
  providerId,
  modelName,
  lessonTitle = '',
  noteContext = '',
  transcript,
  isFull = false,
  onToggleFull,
}) => {
  const courseQs = `course=${encodeURIComponent(courseName)}`
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const autoIngestToWiki = useCourseStore(state => state.autoIngestToWiki)
  const setAutoIngestToWiki = useCourseStore(state => state.setAutoIngestToWiki)
  const [autoFollow, setAutoFollow] = useState(true)
  const [followBanner, setFollowBanner] = useState('')
  const [showHelp, setShowHelp] = useState(false)
  const [jobs, setJobs] = useState<IngestJob[]>([])
  const [dismissedJobIds, setDismissedJobIds] = useState<Record<string, boolean>>({})
  const lastAutoSwitchRef = useRef<{ slug: string; at: number; sec: number }>({
    slug: '',
    at: 0,
    sec: -1,
  })
  const prevActiveCountRef = useRef<number>(0)
  const completedTimersRef = useRef<Record<string, number>>({})
  const [overview, setOverview] = useState<WikiOverview>({
    index: '',
    log: '',
    pages: [],
    raw_files: [],
  })
  const [activeView, setActiveView] = useState<ActiveView>({ kind: 'index' })
  const [pageContent, setPageContent] = useState<string>('')
  const [schemaText, setSchemaText] = useState<string>('')
  const [schemaDraft, setSchemaDraft] = useState<string>('')
  const [schemaEditing, setSchemaEditing] = useState(false)
  const [schemaSaving, setSchemaSaving] = useState(false)
  const [historyStack, setHistoryStack] = useState<ActiveView[]>([{ kind: 'index' }])
  const [historyIdx, setHistoryIdx] = useState(0)

  // 默认收起左侧目录树，避免窄分屏下挤压阅读区；全屏时可随时展开
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [pagesExpanded, setPagesExpanded] = useState(true)
  const [rawExpanded, setRawExpanded] = useState(false)
  // 目录分组折叠状态：folder → 是否折叠。只有用户手动切换过才记录，
  // 未记录的分组按「条目数超过阈值则默认折叠」处理（见 isGroupCollapsed）。
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(WIKI_COLLAPSE_KEY)
      const parsed = raw ? JSON.parse(raw) : {}
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  })
  const [searchText, setSearchText] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  // 单独标记「正在问答」：busy 也会被 Lint/重建索引占用，提示语不能混用
  const [asking, setAsking] = useState(false)
  // 每次问答 +1，用于强制重播逐字动画 / 重置滚动位置（同一个问题问两次也能重播）
  const [qaSeq, setQaSeq] = useState(0)
  const [loadingPage, setLoadingPage] = useState(false)

  const pageRefs = useMemo<WikiPageRef[]>(() => overview.page_refs || [], [overview.page_refs])

  /** log.md 可能有 512KB，解析一次缓存住，避免每次渲染重复三次 */
  const logEntries = useMemo(() => parseAuditLog(overview.log), [overview.log])

  /**
   * 已知词条集合：包含完整路径（entities/Foo）、裸 slug 与全部别名。
   * 双链目标可能是三者之一（LLM 生成的是裸名，索引里是完整路径）。
   */
  const pageSet = useMemo(() => {
    const set = new Set<string>(overview.pages || [])
    for (const ref of pageRefs) {
      set.add(ref.path)
      set.add(ref.slug)
      for (const alias of ref.aliases || []) {
        if (alias.trim()) set.add(alias.trim())
      }
    }
    return set
  }, [overview.pages, pageRefs])

  // 为每个 Wiki 词条构建关键词索引（词条 slug 拆分词 + index.md 中文二/三字词段 + 英文缩写）
  const pageKeywords = useMemo(() => {
    const STOP_ZH = new Set([
      '课程', '说明', '介绍', '系统', '功能', '工具', '环境', '平台', '使用',
      '进行', '通过', '以及', '可以', '需要', '支持', '包括', '主要', '核心',
      '相关', '操作', '方法', '步骤', '流程', '内容', '文档', '课件', '笔记',
    ])
    const summaryMap = parseIndexSummaries(overview.index || '')
    return (overview.pages || []).map(slug => {
      const slugLower = slug.toLowerCase()
      const slugTokens = slugLower
        .split(/[-_\s]+/)
        .filter(t => t.length >= 2 && !/^\d+$/.test(t))
      const summary = summaryMap[slug] || ''
      const summaryEn = (summary.match(/[a-zA-Z][a-zA-Z0-9]{1,}/g) || []).map(s => s.toLowerCase())

      // 从中文短语切片提取 2~3 字核心词，大幅提高与 ASR 语音转写的命中率
      const zhTerms = new Set<string>()
      const zhChunks = `${slug} ${summary}`.match(/[\u4e00-\u9fa5]{2,}/g) || []
      for (const chunk of zhChunks) {
        if (chunk.length <= 4 && !STOP_ZH.has(chunk)) {
          zhTerms.add(chunk)
        }
        for (let i = 0; i <= chunk.length - 2; i++) {
          const bi = chunk.slice(i, i + 2)
          if (!STOP_ZH.has(bi)) zhTerms.add(bi)
        }
        for (let i = 0; i <= chunk.length - 3; i++) {
          const tri = chunk.slice(i, i + 3)
          if (!STOP_ZH.has(tri)) zhTerms.add(tri)
        }
      }

      return {
        slug,
        slugLower,
        tokens: Array.from(new Set([...slugTokens, ...summaryEn])),
        zhTerms: Array.from(zhTerms),
      }
    })
  }, [overview.pages, overview.index])

  // 监听视频播放进度：根据当前时间点前后字幕快速匹配并自动打开对应 Wiki 词条
  useEffect(() => {
    if (!autoFollow || pageKeywords.length === 0) {
      return
    }

    const matchAndOpenAt = (sec: number, force = false) => {
      const now = Date.now()
      const jumped = Math.abs(sec - lastAutoSwitchRef.current.sec) >= 5
      // 正常播放冷却 2 秒；用户拖拽进度条跳转时立即响应
      if (!force && !jumped && now - lastAutoSwitchRef.current.at < 2000) return

      const segments = transcript?.segments || []
      const centerText = segments
        .filter(s => s.end >= sec - 5 && s.start <= sec + 5)
        .map(s => s.text)
        .join(' ')
      const outerText = segments
        .filter(s => s.end >= sec - 14 && s.start <= sec + 12)
        .map(s => s.text)
        .join(' ')

      const titleFallback = lessonTitle || ''
      const centerLower = centerText.toLowerCase()
      const outerLower = `${outerText} ${titleFallback}`.toLowerCase()
      if (!outerLower.trim()) return

      let bestSlug = ''
      let bestScore = 0

      for (const item of pageKeywords) {
        let score = 0
        if (centerLower.includes(item.slugLower)) score += 14
        else if (outerLower.includes(item.slugLower)) score += 8

        for (const tok of item.tokens) {
          const w = tok.length >= 3 ? 5 : 3
          if (centerLower.includes(tok)) score += w * 1.5
          else if (outerLower.includes(tok)) score += w
        }
        for (const zh of item.zhTerms) {
          const w = zh.length >= 3 ? 4 : 2.5
          if (centerText.includes(zh)) score += w * 1.5
          else if (outerText.includes(zh)) score += w
        }
        // 轻度结合当前章节标题加权，避免开场空白/过渡段长时间不触发
        if (titleFallback) {
          const titleLower = titleFallback.toLowerCase()
          for (const tok of item.tokens) {
            if (tok.length >= 3 && titleLower.includes(tok)) score += 1.5
          }
        }
        if (score > bestScore) {
          bestScore = score
          bestSlug = item.slug
        }
      }

      if (bestScore >= 3 && bestSlug && bestSlug !== lastAutoSwitchRef.current.slug) {
        lastAutoSwitchRef.current = { slug: bestSlug, at: now, sec }
        const mm = String(Math.floor(sec / 60)).padStart(2, '0')
        const ss = String(Math.floor(sec % 60)).padStart(2, '0')
        setFollowBanner(`已随视频 @${mm}:${ss} 自动打开 [[${bestSlug}]]`)
        loadSlug(bestSlug, false)
      }
    }

    const handleVideoTime = (e: Event) => {
      const detail = (e as CustomEvent<{ sec: number; duration: number }>).detail
      if (!detail) return
      matchAndOpenAt(detail.sec, false)
    }

    // 开启跟随或刚加载完 Wiki 时，立刻按当前播放时间点匹配一次
    const initSec = Number((window as any).__bilinoteCurrentTime || 0)
    if (initSec > 0 || lessonTitle) {
      matchAndOpenAt(initSec, true)
    }

    window.addEventListener('bilinote-video-time', handleVideoTime)
    return () => window.removeEventListener('bilinote-video-time', handleVideoTime)
  }, [autoFollow, pageKeywords, transcript, lessonTitle])

  /**
   * 侧边栏按目录分组展示词条（entities / concepts / sources / contradictions / pages）。
   * 旧知识库只有 pages/ 目录时自动降级为单组。
   */
  const filteredGroups = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    const source: WikiPageRef[] = pageRefs.length
      ? pageRefs
      : (overview.pages || []).map(slug => ({
          path: slug,
          slug,
          folder: 'pages',
          title: slug,
          aliases: [],
          tags: [],
          summary: '',
          reviewed: false,
          sources: [],
        }))
    const groups = new Map<string, WikiPageRef[]>()
    for (const ref of source) {
      if (q) {
        const hay = `${ref.path} ${ref.title} ${(ref.aliases || []).join(' ')} ${ref.summary || ''}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      const list = groups.get(ref.folder) || []
      list.push(ref)
      groups.set(ref.folder, list)
    }
    return Array.from(groups.entries()).map(([folder, items]) => ({
      folder,
      label: FOLDER_LABELS[folder] || folder,
      items,
    }))
  }, [pageRefs, overview.pages, searchText])

  const filteredPageCount = useMemo(
    () => filteredGroups.reduce((sum, g) => sum + g.items.length, 0),
    [filteredGroups],
  )

  /**
   * 某个分组是否折叠。
   *
   * 优先级：搜索时强制展开（否则搜到的词条藏在折叠区里）→ 用户手动选择 →
   * 条目数超过阈值时默认折叠（解决「56 个词条平铺太长」的问题）。
   */
  const isGroupCollapsed = (group: { folder: string; items: unknown[] }) => {
    if (searchText.trim()) return false
    const override = collapsedFolders[group.folder]
    if (typeof override === 'boolean') return override
    return group.items.length > AUTO_COLLAPSE_THRESHOLD
  }

  const allGroupsCollapsed = useMemo(
    () => filteredGroups.length > 0 && filteredGroups.every(g => isGroupCollapsed(g)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filteredGroups, collapsedFolders, searchText],
  )

  const toggleFolder = (group: { folder: string; items: unknown[] }) => {
    const currentlyCollapsed = isGroupCollapsed(group)
    setCollapsedFolders(prev => ({ ...prev, [group.folder]: !currentlyCollapsed }))
  }

  /** 一键：全部折叠时展开全部，否则折叠全部 */
  const toggleAllGroups = () => {
    const next: Record<string, boolean> = { ...collapsedFolders }
    for (const g of filteredGroups) next[g.folder] = !allGroupsCollapsed
    setCollapsedFolders(next)
  }

  // 持久化折叠选择，下次打开保持同一视图
  useEffect(() => {
    try {
      window.localStorage.setItem(WIKI_COLLAPSE_KEY, JSON.stringify(collapsedFolders))
    } catch {
      // localStorage 不可用（隐私模式等）时忽略
    }
  }, [collapsedFolders])

  const fetchOverview = async (): Promise<WikiOverview | null> => {
    try {
      const res = await fetch(`/api/ext/wiki/overview?${courseQs}`)
      const r = await res.json()
      if (!res.ok) return null
      setOverview(r)
      return r
    } catch {
      return null
    }
  }

  const fetchJobs = async () => {
    try {
      const res = await fetch(`/api/ext/wiki/jobs?${courseQs}`)
      if (!res.ok) return
      const d = await res.json()
      const list: IngestJob[] = d.jobs || []
      setJobs(list)
      const activeCount = list.filter(j => j.stage !== 'done' && j.stage !== 'failed').length
      // 有摄入任务刚完成时自动刷新 Wiki 目录与词条
      if (prevActiveCountRef.current > 0 && activeCount < prevActiveCountRef.current) {
        fetchOverview()
      }
      prevActiveCountRef.current = activeCount
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    setActiveView({ kind: 'index' })
    setHistoryStack([{ kind: 'index' }])
    setHistoryIdx(0)
    fetchOverview()
    fetchJobs()
  }, [courseName])

  // 当存在进行中的摄入任务时每 2 秒自动轮询进度
  useEffect(() => {
    const hasRunning = jobs.some(
      j =>
        j.stage !== 'done' &&
        j.stage !== 'failed' &&
        j.stage !== 'paused' &&
        j.stage !== 'cancelled',
    )
    if (!hasRunning) return
    const timer = setInterval(fetchJobs, 2000)
    return () => clearInterval(timer)
  }, [jobs, courseName])

  // 摄入完成或已取消的任务 6 秒后自动隐藏，避免长期占据阅读区
  useEffect(() => {
    for (const job of jobs) {
      if (
        (job.stage === 'done' || job.stage === 'cancelled') &&
        !dismissedJobIds[job.id] &&
        !completedTimersRef.current[job.id]
      ) {
        completedTimersRef.current[job.id] = window.setTimeout(() => {
          setDismissedJobIds(prev => ({ ...prev, [job.id]: true }))
          delete completedTimersRef.current[job.id]
        }, 6000)
      }
    }
  }, [jobs, dismissedJobIds])

  useEffect(() => {
    return () => {
      Object.values(completedTimersRef.current).forEach(t => window.clearTimeout(t))
    }
  }, [])

  const visibleJobs = useMemo(
    () => jobs.filter(j => !dismissedJobIds[j.id]).slice(0, 3),
    [jobs, dismissedJobIds],
  )

  const handleTogglePauseJob = async (job: IngestJob) => {
    const action = job.stage === 'paused' ? 'resume' : 'pause'
    try {
      await fetch(`/api/ext/wiki/jobs/${encodeURIComponent(job.id)}/${action}`, {
        method: 'POST',
        headers: getAuthHeaders(),
      })
      await fetchJobs()
    } catch {
      // ignore
    }
  }

  const handleCancelJob = async (job: IngestJob) => {
    try {
      await fetch(`/api/ext/wiki/jobs/${encodeURIComponent(job.id)}/cancel`, {
        method: 'POST',
        headers: getAuthHeaders(),
      })
      await fetchJobs()
    } catch {
      // ignore
    }
  }

  const pushView = (next: ActiveView) => {
    const trimmed = historyStack.slice(0, historyIdx + 1)
    trimmed.push(next)
    setHistoryStack(trimmed)
    setHistoryIdx(trimmed.length - 1)
    setActiveView(next)
  }

  /**
   * 打开一个词条。
   *
   * `path` 可以是完整路径（entities/Foo）、裸 slug 或别名——
   * 后端统一解析，解析不到时给出「尚未建页」的提示。
   */
  const loadSlug = async (slug: string, recordHistory = true) => {
    setLoadingPage(true)
    if (!isFull) setSidebarOpen(false)
    try {
      const res = await fetch(
        `/api/ext/wiki/page?path=${encodeURIComponent(slug)}&${courseQs}`,
      )
      const d = await res.json()
      if (res.ok) {
        const body = String(d.content || '')
        setPageContent(
          body.trim().startsWith('#') ? body : `# ${d.title || d.slug}\n\n${body}`,
        )
      } else {
        setPageContent(
          `# ${slug}\n\n> 词条 \`[[${slug}]]\` 尚未生成正文页面。点击上方 **Lint 自检** 可自动补全悬空词条。`,
        )
      }
      if (recordHistory) pushView({ kind: 'page', slug })
      else setActiveView({ kind: 'page', slug })
    } catch (e) {
      setPageContent(`# ${slug}\n\n加载失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoadingPage(false)
    }
  }

  const openRawFile = async (filename: string, recordHistory = true) => {
    if (!isFull) setSidebarOpen(false)
    const isPdf = filename.toLowerCase().endsWith('.pdf')
    if (!isPdf) {
      setLoadingPage(true)
      try {
        const res = await fetch(`/api/ext/wiki/raw-text/${encodeURIComponent(filename)}?${courseQs}`)
        const d = await res.json()
        setPageContent(res.ok ? `# ${filename}\n\n${d.content}` : `无法预览：${d.detail || res.statusText}`)
      } catch (e) {
        setPageContent(`加载失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setLoadingPage(false)
      }
    }
    if (recordHistory) pushView({ kind: 'raw', filename })
    else setActiveView({ kind: 'raw', filename })
  }

  const navigateHistory = async (delta: -1 | 1) => {
    const targetIdx = historyIdx + delta
    if (targetIdx < 0 || targetIdx >= historyStack.length) return
    const target = historyStack[targetIdx]
    setHistoryIdx(targetIdx)
    if (target.kind === 'page') {
      await loadSlug(target.slug, false)
    } else if (target.kind === 'raw') {
      await openRawFile(target.filename, false)
    } else {
      setActiveView(target)
    }
  }

  const openView = async (kind: 'index' | 'log') => {
    if (!isFull) setSidebarOpen(false)
    await fetchOverview()
    pushView({ kind })
  }

  /** 读取编排规范 schema/config.md（所有登录用户可读） */
  const loadSchema = async () => {
    if (!isFull) setSidebarOpen(false)
    setSchemaEditing(false)
    try {
      const res = await fetch(`/api/ext/wiki/schema?${courseQs}`)
      const d = await res.json()
      const text = res.ok ? String(d.content || '') : `读取编排规范失败：${d.detail || res.statusText}`
      setSchemaText(text)
      setSchemaDraft(text)
    } catch (e) {
      const msg = `读取编排规范失败：${e instanceof Error ? e.message : String(e)}`
      setSchemaText(msg)
      setSchemaDraft(msg)
    }
    pushView({ kind: 'schema' })
  }

  /** 保存编排规范（管理员） */
  const saveSchema = async () => {
    if (schemaSaving) return
    setSchemaSaving(true)
    try {
      const res = await fetch('/api/ext/wiki/schema', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({ content: schemaDraft, course: courseName }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`保存失败：${d.detail || res.statusText}`)
        return
      }
      setSchemaText(String(d.content || schemaDraft))
      setSchemaDraft(String(d.content || schemaDraft))
      setSchemaEditing(false)
    } catch (e) {
      alert(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSchemaSaving(false)
    }
  }

  /** 恢复内置默认编排规范（管理员） */
  const resetSchema = async () => {
    if (!window.confirm('确定把编排规范恢复为内置默认模板吗？当前修改会丢失。')) return
    setSchemaSaving(true)
    try {
      const res = await fetch(`/api/ext/wiki/schema/reset?${courseQs}`, {
        method: 'POST',
        headers: getAuthHeaders(),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`恢复失败：${d.detail || res.statusText}`)
        return
      }
      setSchemaText(String(d.content || ''))
      setSchemaDraft(String(d.content || ''))
      setSchemaEditing(false)
    } catch (e) {
      alert(`恢复失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSchemaSaving(false)
    }
  }

  const handleRegenerateIndex = async () => {
    setBusy(true)
    try {
      const res = await fetch(`/api/ext/wiki/regenerate-index?${courseQs}`, {
        method: 'POST',
        headers: getAuthHeaders(),
      })
      if (res.ok) {
        await openView('index')
      }
    } finally {
      setBusy(false)
    }
  }

  /** 把历史 pages/ 词条按类型归位到 entities/ concepts/ sources/ */
  const handleMigrateLegacy = async () => {
    const legacyCount = overview.counts?.legacy || 0
    if (
      !window.confirm(
        `将把 ${legacyCount} 篇历史词条（当前都在 pages/ 目录）按「实体 / 概念 / 来源」` +
          `重新归类到 entities/ concepts/ sources/，并自动补全 frontmatter 与双链。\n\n` +
          `文件只移动不删除；目标同名文件存在时会跳过并在结果里列出。是否继续？`,
      )
    ) {
      return
    }
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/migrate-pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          provider_id: providerId,
          model_name: modelName,
          course: courseName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`整理失败：${d.detail || res.statusText}`)
        return
      }
      await fetchOverview()
      await openView('log')
      const conflictNote = d.conflicts?.length
        ? `\n有 ${d.conflicts.length} 处因目标已存在被跳过（见日志）。`
        : ''
      alert(`已归位 ${d.moved_count || 0} 篇词条。${conflictNote}`)
    } catch (e) {
      alert(`整理失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const uploadDocs = async (files: FileList | null) => {
    if (!files?.length) return
    const fd = new FormData()
    Array.from(files).forEach(f => fd.append('files', f))
    fd.append('course', courseName)
    if (providerId) fd.append('provider_id', providerId)
    if (modelName) fd.append('model_name', modelName)
    if (noteContext) fd.append('video_context', noteContext)
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: fd,
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`上传失败：${d.detail || res.statusText}`)
        return
      }
      await fetchOverview()
      await fetchJobs()
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteRawFile = async (filename: string) => {
    if (!window.confirm(`确定删除原始课件「${filename}」吗？删除后可重新上传以触发重新摄入。`)) {
      return
    }
    const res = await fetch(`/api/ext/wiki/raw/${encodeURIComponent(filename)}?${courseQs}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    })
    if (res.ok) {
      if (activeView.kind === 'raw' && activeView.filename === filename) {
        setActiveView({ kind: 'index' })
      }
      await fetchOverview()
    } else {
      const d = await res.json().catch(() => ({}))
      alert(`删除失败：${d.detail || res.statusText}`)
    }
  }

  const ingestCurrentVideoNote = async () => {
    if (!noteContext.trim()) {
      alert('当前没有可并入的视频笔记内容')
      return
    }
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          title: lessonTitle || '当前视频笔记',
          content: noteContext,
          provider_id: providerId,
          model_name: modelName,
          course: courseName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`并入失败：${d.detail || res.statusText}`)
        return
      }
      await fetchJobs()
    } finally {
      setBusy(false)
    }
  }

  const askWiki = async () => {
    const q = query.trim()
    if (!q || busy) return
    setBusy(true)
    setAsking(true)
    setQuery('')
    try {
      const res = await fetch('/api/ext/wiki/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: q,
          provider_id: providerId,
          model_name: modelName,
          note_context: noteContext,
          course: courseName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        setQaSeq(v => v + 1)
        pushView({
          kind: 'qa',
          question: q,
          answer: `提问失败：${d.detail || res.statusText}`,
          cited: [],
        })
        return
      }
      setQaSeq(v => v + 1)
      pushView({
        kind: 'qa',
        question: q,
        answer: d.answer || '未返回内容',
        cited: d.cited || [],
        arm: d.arm,
        pureLlm: !!d.pure_llm,
        note: d.note,
      })
    } catch (e) {
      // 之前没有 catch：网络中断 / 响应不是 JSON 时页面毫无反馈，看起来像「点了没反应」
      setQaSeq(v => v + 1)
      pushView({
        kind: 'qa',
        question: q,
        answer: `提问失败：${e instanceof Error ? e.message : String(e)}`,
        cited: [],
      })
    } finally {
      setBusy(false)
      setAsking(false)
    }
  }

  const runLint = async () => {
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/lint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          provider_id: providerId,
          model_name: modelName,
          course: courseName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`Lint 失败：${d.detail || res.statusText}`)
        return
      }
      await openView('log')
      alert(`Lint 一致性巡检完成，更新词条 ${d.updated?.length || 0} 个`)
    } finally {
      setBusy(false)
    }
  }

  // ── Wiki 页问答：逐字显示 + 每次出结果都从顶部开始读 ─────────────────────
  const qaQuestion = activeView.kind === 'qa' ? activeView.question : ''
  const qaAnswer = activeView.kind === 'qa' ? activeView.answer : ''
  const qaTyped = useTypewriter(qaAnswer, {
    enabled: activeView.kind === 'qa',
    resetKey: qaSeq,
  })
  const contentScrollRef = useRef<HTMLDivElement>(null)

  // 新问题的答案出现时回到顶部；否则会停在上一段长答案的尾部，看起来像「没反应」
  useEffect(() => {
    if (!qaQuestion) return
    const el = contentScrollRef.current
    if (el) el.scrollTop = 0
  }, [qaSeq, qaQuestion])

  const rawDisplayMd = useMemo(() => {
    if (activeView.kind === 'index') return overview.index || '## 课程自演进知识图谱总目录 (index.md)\n\n暂无词条，请上传课件或并入章节笔记。'
    if (activeView.kind === 'log') return overview.log || '## 知识库演进审计账本 (log.md)\n\n暂无演进记录。'
    // schema 用独立的编辑器/只读视图渲染，不走 Markdown 文章分支
    if (activeView.kind === 'schema') return ''
    if (activeView.kind === 'page' || activeView.kind === 'raw') return pageContent
    if (activeView.kind === 'qa') {
      // 检索通道标签 + 未命中词条时的核验提示（与 obsidian-llm-wiki 的 verify-vault 横幅一致）
      const armLine = activeView.arm
        ? `> 检索通道：\`${activeView.arm}\`${activeView.pureLlm ? ' · **未命中知识库词条，以下为通用知识回答，请自行核验**' : ''}\n\n`
        : ''
      const citedLine = activeView.cited.length
        ? `> 命中词条：${activeView.cited.map(s => `[[${s}]]`).join(' · ')}\n\n`
        : ''
      return `# 问答：${activeView.question}\n\n${armLine}${citedLine}${qaTyped.text}`
    }
    return ''
  }, [activeView, overview, pageContent, qaTyped.text])

  const renderedMd = useMemo(() => transformWikilinks(rawDisplayMd), [rawDisplayMd])
  const outgoingLinks = useMemo(() => extractWikilinks(rawDisplayMd), [rawDisplayMd])

  const breadcrumbText = useMemo(() => {
    if (activeView.kind === 'index') return 'wiki / index.md'
    if (activeView.kind === 'log') return 'wiki / log.md'
    if (activeView.kind === 'schema') return 'wiki / schema / config.md'
    if (activeView.kind === 'page') {
      const target = activeView.slug
      return target.includes('/') ? `wiki / ${target}.md` : `wiki / pages / ${target}.md`
    }
    if (activeView.kind === 'raw') return `raw / ${activeView.filename}`
    return `问答 / ${activeView.question.slice(0, 18)}`
  }, [activeView])

  const mdComponents = useMemo(
    () => ({
      a: ({ href, children, ...props }: any) => {
        if (href && href.startsWith('#wikilink:')) {
          const targetSlug = decodeURIComponent(href.slice('#wikilink:'.length))
          const exists = pageSet.has(targetSlug)
          return (
            <button
              type="button"
              onClick={() => loadSlug(targetSlug)}
              title={exists ? `跳转到词条：${targetSlug}` : `词条尚未创建：${targetSlug}`}
              className={
                exists
                  ? 'mx-0.5 inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-violet-700 underline decoration-violet-300 underline-offset-4 transition-colors hover:bg-violet-50 hover:text-violet-900'
                  : 'mx-0.5 inline-flex items-center rounded px-1 py-0.5 text-slate-400 underline decoration-dashed decoration-slate-300 underline-offset-4 hover:bg-slate-100 hover:text-slate-600'
              }
            >
              {children}
            </button>
          )
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-violet-600 underline underline-offset-4 hover:text-violet-800"
            {...props}
          >
            {children}
          </a>
        )
      },
      h1: ({ children, ...props }: any) => (
        <h1 className="mb-3 border-b border-slate-200 pb-2 text-xl font-bold tracking-tight text-slate-900" {...props}>
          {children}
        </h1>
      ),
      h2: ({ children, ...props }: any) => (
        <h2 className="mt-5 mb-2.5 flex items-center gap-2 border-b border-slate-100 pb-1 text-base font-semibold text-slate-800" {...props}>
          <span className="h-3.5 w-1 rounded-full bg-violet-500" />
          <span>{children}</span>
        </h2>
      ),
      h3: ({ children, ...props }: any) => (
        <h3 className="mt-4 mb-1.5 text-sm font-semibold text-slate-800" {...props}>
          {children}
        </h3>
      ),
      p: ({ children, ...props }: any) => (
        <p className="my-2 leading-7 text-slate-700" {...props}>
          {children}
        </p>
      ),
      ul: ({ children, ...props }: any) => (
        <ul className="my-2.5 ml-5 list-disc space-y-1.5 text-slate-700" {...props}>
          {children}
        </ul>
      ),
      ol: ({ children, ...props }: any) => (
        <ol className="my-2.5 ml-5 list-decimal space-y-1.5 text-slate-700" {...props}>
          {children}
        </ol>
      ),
      blockquote: ({ children, ...props }: any) => (
        <blockquote
          className="my-2.5 rounded-r-md border-l-4 border-violet-400 bg-violet-50/60 px-3 py-2 text-xs text-slate-700"
          {...props}
        >
          {children}
        </blockquote>
      ),
      code: ({ inline, children, ...props }: any) =>
        inline ? (
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-violet-700" {...props}>
            {children}
          </code>
        ) : (
          <pre className="my-2.5 overflow-x-auto rounded-lg border border-slate-200 bg-slate-900 p-3 font-mono text-xs leading-6 text-slate-100">
            <code {...props}>{children}</code>
          </pre>
        ),
      table: ({ children, ...props }: any) => (
        <div className="my-3 overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full border-collapse text-xs" {...props}>
            {children}
          </table>
        </div>
      ),
      th: ({ children, ...props }: any) => (
        <th className="border-b border-slate-200 bg-slate-50 px-2.5 py-1.5 text-left font-semibold text-slate-700" {...props}>
          {children}
        </th>
      ),
      td: ({ children, ...props }: any) => (
        <td className="border-b border-slate-100 px-2.5 py-1.5 text-slate-700" {...props}>
          {children}
        </td>
      ),
    }),
    [pageSet],
  )

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-white text-slate-800">
      {/* 可折叠的 Obsidian 文件树：窄屏时浮层不挤压正文，全屏时并排显示 */}
      {sidebarOpen && (
        <aside
          className={
            isFull
              ? 'flex w-60 shrink-0 flex-col border-r border-slate-200 bg-[#f6f7f9]'
              : 'absolute inset-y-0 left-0 z-20 flex w-60 flex-col border-r border-slate-200 bg-[#f6f7f9] shadow-lg'
          }
        >
          <div className="flex items-center gap-1.5 border-b border-slate-200 p-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                placeholder="搜索词条..."
                className="w-full rounded-md border border-slate-200 bg-white py-1 pr-2 pl-7 text-xs text-slate-700 outline-none focus:border-violet-400"
              />
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              title="折叠目录"
              className="rounded p-1 text-slate-500 hover:bg-slate-200"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2 text-xs">
            <div className="mb-3 space-y-0.5">
              <button
                type="button"
                onClick={() => openView('index')}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  activeView.kind === 'index'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-violet-600" />
                <span className="truncate">总目录 (index.md)</span>
              </button>

              <button
                type="button"
                onClick={() => openView('log')}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  activeView.kind === 'log'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <History className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate">演进日志 (log.md)</span>
              </button>

              <button
                type="button"
                onClick={() => loadSchema()}
                title="课程编排规范：每次摄入/合并/问答/巡检都会注入大模型系统提示词"
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  activeView.kind === 'schema'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <Settings2 className="h-3.5 w-3.5 shrink-0 text-sky-600" />
                <span className="truncate">编排规范 (schema)</span>
              </button>
            </div>

            <div className="mb-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setPagesExpanded(v => !v)}
                  className="flex flex-1 items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-200/60"
                >
                  {pagesExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  <FolderOpen className="h-3.5 w-3.5 text-amber-500" />
                  <span>wiki</span>
                  <span className="ml-auto rounded-full bg-slate-200 px-1.5 text-[10px] text-slate-600">
                    {filteredPageCount}
                  </span>
                </button>
                {pagesExpanded && filteredGroups.length > 1 && (
                  <button
                    type="button"
                    onClick={toggleAllGroups}
                    title={allGroupsCollapsed ? '展开全部分组' : '折叠全部分组'}
                    className="shrink-0 rounded px-1.5 py-1 text-[10px] font-medium text-slate-500 hover:bg-slate-200/70 hover:text-slate-700"
                  >
                    {allGroupsCollapsed ? '展开全部' : '折叠全部'}
                  </button>
                )}
              </div>
              {pagesExpanded && (
                <div className="mt-0.5 space-y-1 pl-1">
                  {filteredPageCount === 0 ? (
                    <div className="px-2 py-1 text-slate-400">暂无词条</div>
                  ) : (
                    filteredGroups.map(group => {
                      const collapsed = isGroupCollapsed(group)
                      return (
                        <div key={group.folder}>
                          <button
                            type="button"
                            onClick={() => toggleFolder(group)}
                            title={collapsed ? '展开该分组' : '折叠该分组'}
                            className="flex w-full items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 hover:bg-slate-200/60 hover:text-slate-600"
                          >
                            {collapsed ? (
                              <ChevronRight className="h-3 w-3 shrink-0" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            )}
                            <span>{group.label}</span>
                            <span className="rounded-full bg-slate-200 px-1 text-[9px] text-slate-500">
                              {group.items.length}
                            </span>
                          </button>
                          {!collapsed && (
                            <div className="mt-0.5 space-y-0.5 pl-2">
                              {group.items.map(ref => {
                                const active = activeView.kind === 'page' && activeView.slug === ref.path
                                const label = ref.title && ref.title !== ref.slug ? ref.title : ref.slug
                                return (
                                  <button
                                    key={ref.path}
                                    type="button"
                                    onClick={() => loadSlug(ref.path)}
                                    title={`${ref.path}${ref.aliases?.length ? ` · 别名: ${ref.aliases.join(' / ')}` : ''}`}
                                    className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left transition-colors ${
                                      active
                                        ? 'bg-violet-100 font-medium text-violet-800'
                                        : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                                }`}
                              >
                                <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                                <span className="truncate">{label}</span>
                                {ref.reviewed && (
                                  <span className="ml-auto shrink-0 rounded bg-emerald-100 px-1 text-[9px] text-emerald-700">
                                    已审阅
                                  </span>
                                )}
                              </button>
                            )
                          })}
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              )}
            </div>

            <div>
              <button
                type="button"
                onClick={() => setRawExpanded(v => !v)}
                className="flex w-full items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-200/60"
              >
                {rawExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
                <span>raw 原始课件</span>
                <span className="ml-auto rounded-full bg-slate-200 px-1.5 text-[10px] text-slate-600">
                  {overview.raw_files.length}
                </span>
              </button>
              {rawExpanded && (
                <div className="mt-0.5 space-y-0.5 pl-3">
                  {overview.raw_files.length === 0 ? (
                    <div className="px-2 py-1 text-slate-400">未上传课件</div>
                  ) : (
                    overview.raw_files.map(name => {
                      const active = activeView.kind === 'raw' && activeView.filename === name
                      return (
                        <div
                          key={name}
                          className={`group flex w-full items-center gap-1 rounded-md px-2 py-1 transition-colors ${
                            active
                              ? 'bg-emerald-100 font-medium text-emerald-800'
                              : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => openRawFile(name)}
                            title={name}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                            <span className="truncate">{name}</span>
                          </button>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleDeleteRawFile(name)}
                              title="删除课件（删除后可重新上传触发重新摄入）"
                              className="shrink-0 rounded p-0.5 text-slate-400 opacity-0 transition-opacity hover:bg-red-50 hover:text-red-600 group-hover:opacity-100"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* 右侧主阅读区（100% 宽度，不再被侧边栏挤窄） */}
      <div className="flex min-w-0 flex-1 flex-col bg-white">
        {/* 顶栏 1：目录折叠 + 历史导航 + 面包屑 + 全屏切换 */}
        <div className="flex items-center justify-between gap-1.5 border-b border-slate-100 px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setSidebarOpen(v => !v)}
              className="flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
              title={sidebarOpen ? '折叠 Wiki 目录' : '展开 Wiki 目录'}
            >
              {sidebarOpen ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeftOpen className="h-3.5 w-3.5" />}
              <span>目录 ({overview.pages.length})</span>
            </button>
            <button
              type="button"
              onClick={() => navigateHistory(-1)}
              disabled={historyIdx <= 0}
              title="后退"
              className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => navigateHistory(1)}
              disabled={historyIdx >= historyStack.length - 1}
              title="前进"
              className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <span className="truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">
              {breadcrumbText}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setAutoFollow(v => !v)
                setFollowBanner('')
              }}
              title="开启后，视频讲到哪个知识点自动打开对应 Wiki 词条"
              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                autoFollow
                  ? 'border-violet-300 bg-violet-50 text-violet-700'
                  : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-100'
              }`}
            >
              {autoFollow ? '🎯 跟随: 开' : '跟随: 关'}
            </button>

            <button
              type="button"
              onClick={() => setShowHelp(v => !v)}
              title="查看 Wiki 功能使用说明"
              className={`shrink-0 rounded p-1 transition-colors ${
                showHelp
                  ? 'bg-blue-100 text-blue-700'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800'
              }`}
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </button>

            {onToggleFull && (
              <button
                type="button"
                onClick={onToggleFull}
                title={isFull ? '退出全屏阅读' : '全屏阅读 Wiki'}
                className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                {isFull ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>
        </div>

        {/* 顶栏 2：obsidian-llm-wiki 核心动作（index.md / 重建索引 / 传课件 / 笔记入库 / Lint / 导出Zip） */}
        <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => openView('index')}
            title="查看当前课程 Wiki 总目录（index.md），所有词条均可点击跳转"
            className={`flex items-center gap-1 rounded px-2 py-1 ${
              activeView.kind === 'index'
                ? 'bg-violet-100 font-semibold text-violet-800'
                : 'text-slate-600 hover:bg-slate-200/70'
            }`}
          >
            <BookOpen className="h-3 w-3" />
            <span>index</span>
          </button>

          <button
            type="button"
            onClick={() => openView('log')}
            title="查看知识库演进时间线（课件摄入、问答反哺、Lint 巡检记录）"
            className={`flex items-center gap-1 rounded px-2 py-1 ${
              activeView.kind === 'log'
                ? 'bg-violet-100 font-semibold text-violet-800'
                : 'text-slate-600 hover:bg-slate-200/70'
            }`}
          >
            <History className="h-3 w-3" />
            <span>log</span>
          </button>

          {isAdmin && (
            <button
              type="button"
              onClick={handleRegenerateIndex}
              disabled={busy}
              title="重新扫描所有词条与原始课件，自动整理更新 index.md 总目录"
              className="flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            >
              <ListTree className="h-3 w-3" />
              <span>重建索引</span>
            </button>
          )}

          {/* 历史词条归位：仅在存在 pages/ 词条时出现 */}
          {isAdmin && (overview.counts?.legacy || 0) > 0 && (
            <button
              type="button"
              onClick={handleMigrateLegacy}
              disabled={busy}
              title="把历史 pages/ 词条按实体/概念/来源重新归类，侧边栏即可显示分层目录"
              className="flex items-center gap-1 rounded border border-sky-300 bg-sky-50 px-2 py-1 font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-40"
            >
              <FolderOpen className="h-3 w-3" />
              <span>整理旧词条 ({overview.counts?.legacy || 0})</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fetchOverview()}
            title="刷新目录与词条列表"
            className="rounded border border-slate-200 bg-white p-1 text-slate-600 hover:bg-slate-100"
          >
            <RefreshCw className="h-3 w-3" />
          </button>

          {isAdmin && (
            <>
              <label
                title="批量上传 PDF/PPTX/MD/TXT 讲义到当前课程 Wiki，自动解析并编译双链词条（不改变章节配套 PDF 绑定）"
                className="ml-auto flex cursor-pointer items-center gap-1 rounded bg-emerald-600 px-2 py-1 font-medium text-white hover:bg-emerald-700"
              >
                <Upload className="h-3 w-3" />
                <span>传课件</span>
                <input
                  type="file"
                  multiple
                  accept=".pptx,.pdf,.md,.txt"
                  className="hidden"
                  onChange={e => {
                    uploadDocs(e.target.files)
                    e.target.value = ''
                  }}
                />
              </label>

              <button
                type="button"
                onClick={ingestCurrentVideoNote}
                disabled={busy || !noteContext}
                title="立即将当前视频生成的笔记正文编译提炼为双链词条写入课程 Wiki（无需 PDF）"
                className="flex items-center gap-1 rounded bg-violet-600 px-2 py-1 font-medium text-white hover:bg-violet-700 disabled:opacity-40"
              >
                <FilePlus2 className="h-3 w-3" />
                <span>笔记入库</span>
              </button>

              <button
                type="button"
                onClick={() => setAutoIngestToWiki(!autoIngestToWiki)}
                title="开启后，每次视频笔记生成完毕会自动入库到所属课程 Wiki，无需手动点击"
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  autoIngestToWiki
                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                    : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-100'
                }`}
              >
                {autoIngestToWiki ? '自动入库: 开' : '自动入库: 关'}
              </button>

              <button
                type="button"
                onClick={runLint}
                disabled={busy}
                title="调用大模型全面巡检 Wiki：修复前后矛盾并自动补齐尚未建页的悬空 [[双链]] 词条"
                className="flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" />
                <span>Lint</span>
              </button>
            </>
          )}

          <a
            href={`/api/ext/wiki/export-zip?${courseQs}`}
            download={`${courseName}-Obsidian-Wiki.zip`}
            title="一键打包下载当前课程的 Obsidian 知识包（含 index.md、log.md、pages 与 raw 课件）"
            className={`${isAdmin ? '' : 'ml-auto '}flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-slate-700 hover:bg-slate-100`}
          >
            <Download className="h-3 w-3" />
            <span>导出Zip</span>
          </a>
        </div>

        {/* 新手快速使用说明（点击右上角 ? 切换） */}
        {showHelp && (
          <div className="border-b border-blue-100 bg-blue-50/70 px-3 py-2.5 text-xs leading-5 text-slate-700">
            <div className="mb-1 flex items-center justify-between font-semibold text-blue-900">
              <span>📖 课程演进 Wiki 使用指南</span>
              <button
                type="button"
                onClick={() => setShowHelp(false)}
                className="text-blue-500 hover:text-blue-800"
              >
                收起
              </button>
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
              <li>
                <b>传课件</b>：批量上传 PDF/PPTX 讲义并自动摄入整理进本课程 Wiki（想把 PDF 绑定到当前章节独立阅读，请用上方「配套 PDF」选项卡）。
              </li>
              <li>
                <b>笔记入库</b>：把当前视频生成的笔记正文提炼为 <code className="rounded bg-white px-1">[[双链]]</code> 词条存入 Wiki，没有 PDF 的章节也能沉淀知识。
              </li>
              <li>
                <b>整理旧词条</b>：若左侧只看到一个「历史词条 pages」分组，说明这些是旧版平铺写入的词条；点一次即可按「实体 / 概念 / 来源」重新归位，侧边栏随即变成分层目录。
              </li>
              <li>
                <b>目录折叠</b>：点「实体 / 概念 / 来源」分组标题可折叠该组（条目多的分组默认折叠），右上角「折叠全部 / 展开全部」一键切换，选择会被记住。
              </li>
              <li>
                <b>🎯 跟随</b>：开启后播放视频时，讲到对应知识点会自动打开关联 Wiki 词条；点击正文紫色 <code className="rounded bg-white px-1">[[词条]]</code> 可像 Obsidian 一样自由跳转。
              </li>
              <li>
                <b>Lint / 重建索引 / 导出Zip</b>：定期点 Lint 修复矛盾与补全悬空词条；点「导出Zip」可直接导入本地 Obsidian。
              </li>
            </ul>
          </div>
        )}

        {/* 自动摄入进度任务条（仅显示未隐藏的任务，完成后 6 秒自动消失，也可手动关闭） */}
        {visibleJobs.length > 0 && (
          <div className="space-y-1.5 border-b border-slate-200 bg-slate-50/90 px-3 py-2 text-xs">
            {visibleJobs.map(job => (
              <div
                key={job.id}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 shadow-2xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 font-medium text-slate-800">
                    {job.stage === 'done' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : job.stage === 'failed' ? (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />
                    ) : job.stage === 'cancelled' ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    ) : job.stage === 'paused' ? (
                      <Pause className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    ) : (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-600" />
                    )}
                    <span className="truncate">{job.filename}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isAdmin &&
                      job.stage !== 'done' &&
                      job.stage !== 'failed' &&
                      job.stage !== 'cancelled' && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleTogglePauseJob(job)}
                            title={job.stage === 'paused' ? '继续该课件摄入' : '暂停该课件摄入'}
                            className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                              job.stage === 'paused'
                                ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                : 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                            }`}
                          >
                            {job.stage === 'paused' ? (
                              <>
                                <Play className="h-2.5 w-2.5" />
                                <span>继续</span>
                              </>
                            ) : (
                              <>
                                <Pause className="h-2.5 w-2.5" />
                                <span>暂停</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCancelJob(job)}
                            title="彻底取消该摄入任务（不再写入 Wiki）"
                            className="inline-flex items-center gap-0.5 rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-600 transition-colors hover:bg-red-100"
                          >
                            <XCircle className="h-2.5 w-2.5" />
                            <span>取消摄入</span>
                          </button>
                        </>
                      )}
                    <span className="font-mono text-[11px] text-slate-500">
                      {job.progress}% · {job.updated_at}
                    </span>
                    {(job.stage === 'done' || job.stage === 'failed' || job.stage === 'cancelled') && (
                      <button
                        type="button"
                        onClick={() => setDismissedJobIds(prev => ({ ...prev, [job.id]: true }))}
                        title="关闭此进度条"
                        className="rounded px-1 py-0.5 text-[11px] text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      job.stage === 'failed'
                        ? 'bg-red-500'
                        : job.stage === 'cancelled'
                          ? 'bg-slate-400'
                          : job.stage === 'done'
                            ? 'bg-emerald-500'
                            : job.stage === 'paused'
                              ? 'bg-amber-500'
                              : 'bg-violet-600'
                    }`}
                    style={{ width: `${job.progress}%` }}
                  />
                </div>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-500">
                  <span className="truncate">{job.message}</span>
                  {job.touched_pages.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {job.touched_pages.slice(0, 4).map(slug => (
                        <button
                          key={slug}
                          type="button"
                          onClick={() => loadSlug(slug)}
                          className="rounded bg-violet-50 px-1.5 py-0.2 text-[10px] font-medium text-violet-700 hover:bg-violet-100"
                        >
                          [[{slug}]]
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 自动跟随命中提示条 */}
        {autoFollow && followBanner && (
          <div className="flex items-center justify-between border-b border-violet-100 bg-violet-50/70 px-3 py-1 text-[11px] text-violet-700">
            <span className="truncate">🎯 {followBanner}</span>
            <button
              type="button"
              onClick={() => setFollowBanner('')}
              className="ml-2 shrink-0 text-violet-400 hover:text-violet-700"
            >
              ×
            </button>
          </div>
        )}

        {/* 内容区 */}
        {activeView.kind === 'raw' && activeView.filename.toLowerCase().endsWith('.pdf') ? (
          <div className="flex flex-1 flex-col overflow-hidden bg-slate-100">
            <div className="flex items-center justify-between border-b border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600">
              <span className="truncate font-medium">{activeView.filename}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}?${courseQs}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>新窗口</span>
                </a>
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}?${courseQs}`}
                  download={activeView.filename}
                  className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                >
                  <Download className="h-3 w-3" />
                  <span>下载</span>
                </a>
              </div>
            </div>
            <iframe
              src={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}?${courseQs}#view=FitH&navpanes=0`}
              title={activeView.filename}
              className="h-full w-full flex-1 border-0"
            />
          </div>
        ) : activeView.kind === 'log' ? (
          <div className="flex-1 overflow-y-auto bg-slate-50/50 px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl space-y-3' : 'space-y-3'}>
              <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-800">
                  <History className="h-4 w-4 text-violet-600" />
                  <span>知识库演进时间线</span>
                </h2>
                <span className="text-xs text-slate-400">
                  共 {logEntries.length} 条记录
                </span>
              </div>

              {logEntries.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400">暂无演进记录</div>
              ) : (
                <div className="relative space-y-3 before:absolute before:top-2 before:bottom-2 before:left-2.5 before:w-px before:bg-slate-200">
                  {logEntries.map((entry, idx) => {
                    const badgeStyle =
                      entry.opType === 'INGEST'
                        ? { cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', label: '课件摄入' }
                        : entry.opType === 'EVOLVE'
                          ? { cls: 'bg-violet-50 text-violet-700 border-violet-200', label: '问答演进' }
                          : entry.opType === 'LINT'
                            ? { cls: 'bg-amber-50 text-amber-800 border-amber-200', label: 'Lint 巡检' }
                            : entry.opType === 'DELETE-RAW'
                              ? { cls: 'bg-rose-50 text-rose-700 border-rose-200', label: '删除课件' }
                              : { cls: 'bg-blue-50 text-blue-700 border-blue-200', label: '重建索引' }

                    return (
                      <div key={idx} className="relative pl-7">
                        <span className="absolute top-3 left-1.5 h-2.5 w-2.5 rounded-full border-2 border-white bg-violet-500 shadow-2xs" />
                        <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-2xs transition-shadow hover:shadow-xs">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeStyle.cls}`}
                              >
                                {badgeStyle.label}
                              </span>
                              {entry.source && (
                                <span
                                  className="max-w-[220px] truncate text-xs font-medium text-slate-700"
                                  title={entry.source}
                                >
                                  {entry.source}
                                </span>
                              )}
                            </div>
                            <span className="font-mono text-[10px] text-slate-400">
                              {entry.timestamp}
                            </span>
                          </div>

                          <p className="mt-2 text-xs leading-6 text-slate-600">{entry.summary}</p>

                          {entry.slugs.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1 border-t border-slate-100 pt-2">
                              {entry.slugs.map(slug => (
                                <button
                                  key={slug}
                                  type="button"
                                  onClick={() => loadSlug(slug)}
                                  className="rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-100"
                                >
                                  [[{slug}]]
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        ) : activeView.kind === 'schema' ? (
          <div className="flex-1 overflow-y-auto bg-slate-50/50 px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl' : 'w-full'}>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                <div>
                  <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-800">
                    <Settings2 className="h-4 w-4 text-sky-600" />
                    <span>课程编排规范 (schema/config.md)</span>
                  </h2>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    这份规范会在每次摄入 / 合并 / 问答 / 巡检时注入大模型系统提示词，修改后立刻影响之后的编译结果。
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isAdmin && !schemaEditing && (
                    <>
                      <button
                        type="button"
                        onClick={() => setSchemaEditing(true)}
                        className="rounded border border-sky-300 bg-sky-50 px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-100"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={resetSchema}
                        disabled={schemaSaving}
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                      >
                        恢复默认
                      </button>
                    </>
                  )}
                  {isAdmin && schemaEditing && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setSchemaDraft(schemaText)
                          setSchemaEditing(false)
                        }}
                        disabled={schemaSaving}
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={saveSchema}
                        disabled={schemaSaving}
                        className="rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-40"
                      >
                        {schemaSaving ? '保存中...' : '保存'}
                      </button>
                    </>
                  )}
                  {!isAdmin && (
                    <span className="rounded bg-slate-100 px-2 py-1 text-[11px] text-slate-500">
                      只读（仅管理员可编辑）
                    </span>
                  )}
                </div>
              </div>

              {schemaEditing ? (
                <textarea
                  value={schemaDraft}
                  onChange={e => setSchemaDraft(e.target.value)}
                  spellCheck={false}
                  className="h-[calc(100vh-15rem)] min-h-[420px] w-full resize-y rounded-lg border border-slate-300 bg-white p-3 font-mono text-xs leading-6 text-slate-800 outline-none focus:border-sky-400"
                />
              ) : (
                <article className="text-sm">
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                    {transformWikilinks(schemaText || '（暂无编排规范）')}
                  </ReactMarkdown>
                </article>
              )}
            </div>
          </div>
        ) : (
          <div ref={contentScrollRef} className="flex-1 overflow-y-auto px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl' : 'w-full'}>
              {loadingPage ? (
                <div className="py-12 text-center text-sm text-slate-400">正在加载词条...</div>
              ) : (
                <>
                  <article className="text-sm">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                      {renderedMd}
                    </ReactMarkdown>
                  </article>

                  {outgoingLinks.length > 0 && activeView.kind !== 'index' && (
                    <div className="mt-6 border-t border-slate-200 pt-3">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                        <Link2 className="h-3.5 w-3.5 text-violet-500" />
                        <span>关联双链词条 ({outgoingLinks.length})</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {outgoingLinks.map(slug => {
                          const exists = pageSet.has(slug)
                          return (
                            <button
                              key={slug}
                              type="button"
                              onClick={() => loadSlug(slug)}
                              className={
                                exists
                                  ? 'rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-medium text-violet-700 hover:bg-violet-100'
                                  : 'rounded-full border border-dashed border-slate-300 bg-slate-50 px-2.5 py-0.5 text-xs text-slate-400 hover:bg-slate-100'
                              }
                            >
                              [[{slug}]]
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* 底部 Wiki 提问栏 */}
        <div className="border-t border-slate-200 bg-slate-50/80 px-3 py-2">
          {asking && (
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-violet-600">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>正在检索知识库并生成回答…（已命中词条会先做图谱扩展）</span>
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && askWiki()}
              placeholder="向课程 LLM Wiki 提问..."
              disabled={asking}
              className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 outline-none focus:border-violet-400 disabled:bg-slate-100 disabled:text-slate-400"
            />
            <button
              type="button"
              onClick={askWiki}
              disabled={busy || !query.trim()}
              className="flex shrink-0 items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-40"
            >
              {asking ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
              <span>{asking ? '思考中' : '提问'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
