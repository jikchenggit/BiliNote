import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useAuthStore } from '@/store/authStore'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
import toast from 'react-hot-toast'
import { autoBindCoursePdfs } from '@/utils/chapterBinding.ts'
import { WikiMarkdown } from '@/components/markdown/WikiMarkdown'
import { ContradictionResolvePanel } from '@/components/ext/ContradictionResolvePanel'
import { wikiStageLabel, lintStageLabel, lintStageKey, LINT_STEPS, WIKI_INGEST_STEPS, wikiIngestStageKey } from '@/utils/taskProgress'
import TaskStageBar from '@/components/ext/TaskStageBar'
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
  ClipboardList,
  X,
  Crosshair,
  Video,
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
  /**
   * companion（默认）= 章节内伴随阅读：只保留目录/正文/双链/搜索/随视频跟随，
   * 上传课件/台账/看板/巡检/导出/schema 编辑/raw 删除等管理 UI 一律隐藏；
   * manage = 顶部「知识库」独立面板：全能力（isAdmin 门控不变）。
   */
  mode?: 'companion' | 'manage'
  /** overview 加载后回传 wiki_scope（course/global），供独立面板显示全局库徽章 */
  onScopeChange?: (scope: string) => void
  /** 打开时希望直达的词条 slug（关联看板「打开来源词条」回路）；变化即跳转 */
  initialPage?: string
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
const WIKI_COLLAPSE_KEY = 'knote-wiki-collapsed-folders'

/** 未手动设置过的分组：条目数超过该阈值时默认折叠，避免目录过长 */
const AUTO_COLLAPSE_THRESHOLD = 12

interface WikiOverview {
  index: string
  log: string
  pages: string[]
  raw_files: string[]
  page_refs?: WikiPageRef[]
  counts?: Record<string, number>
  wiki_scope?: string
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

/** 摄入台账条目：一份课件或视频笔记的摄入结果（来自 GET /wiki/ingest-ledger） */
interface LedgerItem {
  kind: 'courseware' | 'video-note'
  name: string
  /** 视频笔记的稳定匹配键（「视频笔记-{章节标题}」），用于与本地章节对齐 */
  match_key?: string
  status: string
  source_page: string
  error: string
  touched_pages: string[]
  updated: string
}

/** 台账状态 → 中文标签与配色（running 阶段复用 wikiStageLabel） */
const LEDGER_STATUS_META: Record<string, { label: string; cls: string }> = {
  done: { label: '已摄入', cls: 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  failed: { label: '失败', cls: 'border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 text-red-600 dark:text-red-400' },
  not_ingested: { label: '未摄入', cls: 'border-slate-200 dark:border-border bg-slate-50 dark:bg-background text-slate-500 dark:text-muted-foreground' },
  paused: { label: '已暂停', cls: 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400' },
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

/** 转义正则元字符，用于把词条英文 token 编译成整词匹配正则 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 提取正文中的 [[双链]] 目标（用于底部「关联双链词条」） */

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
  mode = 'companion',
  onScopeChange,
  initialPage,
}) => {
  const courseQs = `course=${encodeURIComponent(courseName)}`
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  // 管理 UI（摄入/维护/导出/台账/看板/schema 编辑/raw 删除）仅 manage 模式挂载
  const isManage = mode === 'manage'
  const autoIngestToWiki = useCourseStore(state => state.autoIngestToWiki)
  const setAutoIngestToWiki = useCourseStore(state => state.setAutoIngestToWiki)
  const courses = useCourseStore(state => state.courses)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const tasks = useTaskStore(state => state.tasks)
  const [autoFollow, setAutoFollow] = useState(true)
  const [followBanner, setFollowBanner] = useState('')
  const [showHelp, setShowHelp] = useState(false)
  const [showLedger, setShowLedger] = useState(false)
  const [ledger, setLedger] = useState<LedgerItem[]>([])
  const [ledgerLoading, setLedgerLoading] = useState(false)
  const [ledgerError, setLedgerError] = useState('')
  const [exporting, setExporting] = useState(false)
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
  const [busy, setBusy] = useState(false)
  const [loadingPage, setLoadingPage] = useState(false)
  // 一致性巡检后台 job（POST /wiki/lint 返回 job_id，轮询任务中心展示阶段进度）
  const [lintJob, setLintJob] = useState<{
    id: string
    stage: string
    progress: number
    message: string
    status: string
  } | null>(null)

  const pageRefs = useMemo<WikiPageRef[]>(() => overview.page_refs || [], [overview.page_refs])

  /** 全局共享模式：标题/导出名显示「全局知识库」（courseQs 照传，服务端忽略） */
  const isGlobalWiki = overview.wiki_scope === 'global'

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

      // 只提取 3 字及以上中文核心词：2 字片段（如「学习」「方法」）在口语里
      // 几乎处处出现，是跟随误命中的主因，一律丢弃。词条自身的完整 slug 仍由
      // 下方 slugLower 整串匹配兜底，短词条不会因此漏配。
      const zhTerms = new Set<string>()
      const zhChunks = `${slug} ${summary}`.match(/[\u4e00-\u9fa5]{3,}/g) || []
      for (const chunk of zhChunks) {
        if (chunk.length <= 4 && !STOP_ZH.has(chunk)) {
          zhTerms.add(chunk)
        }
        for (let i = 0; i <= chunk.length - 3; i++) {
          const tri = chunk.slice(i, i + 3)
          if (!STOP_ZH.has(tri)) zhTerms.add(tri)
        }
      }

      const tokens = Array.from(new Set([...slugTokens, ...summaryEn]))
      return {
        slug,
        slugLower,
        tokens,
        // 英文 token 编译成整词正则，避免 "art" 命中 "start" 之类的子串误配
        enRes: tokens.map(t => new RegExp(`\\b${escapeRe(t)}\\b`, 'i')),
        zhTerms: Array.from(zhTerms),
      }
    })
  }, [overview.pages, overview.index])

  // 切换章节时清空跟随状态，避免上一章命中的词条 slug 残留影响本章匹配
  useEffect(() => {
    lastAutoSwitchRef.current = { slug: '', at: 0, sec: -1 }
    setFollowBanner('')
  }, [lessonTitle])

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
      // 匹配证据只来自字幕本身，不再把章节标题混进 outer 窗口——否则标题里的词
      // 会让无关词条在整个章节里持续命中，正是「跟随对不上」的根因。
      const outerLower = outerText.toLowerCase()
      if (!outerLower.trim()) return

      const prevSlug = lastAutoSwitchRef.current.slug
      let bestSlug = ''
      let bestScore = 0
      let prevScore = 0

      for (const item of pageKeywords) {
        let score = 0
        if (centerLower.includes(item.slugLower)) score += 14
        else if (outerLower.includes(item.slugLower)) score += 8

        for (let i = 0; i < item.tokens.length; i++) {
          const w = item.tokens[i].length >= 3 ? 5 : 3
          const re = item.enRes[i]
          if (re.test(centerLower)) score += w * 1.5
          else if (re.test(outerLower)) score += w
        }
        for (const zh of item.zhTerms) {
          if (centerText.includes(zh)) score += 6
          else if (outerText.includes(zh)) score += 4
        }
        // 标题只作弱 tiebreaker，且必须已有字幕证据才生效，杜绝纯标题命中
        if (titleFallback && score > 0) {
          const titleLower = titleFallback.toLowerCase()
          for (const tok of item.tokens) {
            if (tok.length >= 3 && titleLower.includes(tok)) score += 1
          }
        }
        if (item.slug === prevSlug) prevScore = score
        if (score > bestScore) {
          bestScore = score
          bestSlug = item.slug
        }
      }

      // 阈值 8 保证有实打实的字幕证据；切换迟滞要求新词条比当前词条高出 4 分，
      // 避免两个相近词条来回抖动。
      const threshold = Math.max(8, prevSlug && bestSlug !== prevSlug ? prevScore + 4 : 0)
      if (bestScore >= threshold && bestSlug && bestSlug !== prevSlug) {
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
    if (initSec > 0) {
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
      onScopeChange?.(r.wiki_scope || 'course')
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
        if (showLedger) fetchLedger()
      }
      prevActiveCountRef.current = activeCount
    } catch {
      // ignore
    }
  }

  /**
   * 后端台账只覆盖「有课件 / 有队列 / 有溯源页」的来源；从未发起过摄入的
   * 已完成视频笔记在这里补为 not_ingested 行，保证「哪些没摄入」也可见。
   * 匹配键与后端 ingest-note 的标签一致：「视频笔记-{章节标题}」。
   */
  const mergePendingNotes = (items: LedgerItem[]): LedgerItem[] => {
    const known = new Set(
      items.filter(i => i.kind === 'video-note').map(i => (i.match_key || i.name).trim()),
    )
    const defaultCourseId = courses[0]?.id || 'kcsm'
    const extra: LedgerItem[] = []
    for (const t of tasks) {
      if (t.status !== 'SUCCESS') continue
      const cid = taskCourseMap[t.id]
      const resolved = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
      if (courses.find(c => c.id === resolved)?.name !== courseName) continue
      const title = extractChapterName(t)
      if (!title) continue
      const key = `视频笔记-${title}`
      if (known.has(key) || known.has(title)) continue
      known.add(key)
      extra.push({
        kind: 'video-note',
        name: title,
        match_key: key,
        status: 'not_ingested',
        source_page: '',
        error: '',
        touched_pages: [],
        updated: '',
      })
    }
    return extra.length ? [...items, ...extra] : items
  }

  const fetchLedger = async () => {
    setLedgerLoading(true)
    setLedgerError('')
    try {
      const res = await fetch(`/api/ext/wiki/ingest-ledger?${courseQs}`)
      const d = await res.json()
      if (res.ok) setLedger(mergePendingNotes(d.items || []))
      else setLedgerError(d.detail || res.statusText)
    } catch (e) {
      setLedgerError(e instanceof Error ? e.message : String(e))
    } finally {
      setLedgerLoading(false)
    }
  }

  // 已完成章节集合变化（新笔记生成成功）且台账打开时，重新拉取补全 not_ingested 行
  const successTaskKey = useMemo(
    () => tasks.filter(t => t.status === 'SUCCESS').map(t => t.id).join(','),
    [tasks],
  )
  useEffect(() => {
    if (showLedger) fetchLedger()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [successTaskKey, showLedger])

  /** 带管理员鉴权 Header 导出整个 Wiki（后端 export-zip 仅管理员，裸链接会 401） */
  const handleExportWiki = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const res = await fetch(`/api/ext/wiki/export-zip?${courseQs}`, {
        headers: getAuthHeaders(),
      })
      if (!res.ok) {
        toast.error(
          res.status === 401 || res.status === 403
            ? '导出整个 Wiki 仅管理员可用，请先登录管理员账号'
            : `导出失败 (${res.status})`,
        )
        return
      }
      const disp = res.headers.get('Content-Disposition') || ''
      const mUtf8 = disp.match(/filename\*=UTF-8''([^;]+)/i)
      const filename = mUtf8
        ? decodeURIComponent(mUtf8[1])
        : `${isGlobalWiki ? '全局知识库' : courseName}-Obsidian-Wiki.zip`
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(objUrl)
      toast.success('已导出当前课程完整 Obsidian 知识包')
    } catch {
      toast.error('导出失败，请检查网络连接')
    } finally {
      setExporting(false)
    }
  }

  const toggleLedger = () => {
    const next = !showLedger
    setShowLedger(next)
    if (next) fetchLedger()
  }

  useEffect(() => {
    setActiveView({ kind: 'index' })
    setHistoryStack([{ kind: 'index' }])
    setHistoryIdx(0)
    fetchOverview()
    // 摄入进度仅管理员可见：学员不拉 jobs，避免无意义轮询
    if (isAdmin) fetchJobs()
    if (showLedger) fetchLedger()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseName])

  // 当存在进行中的摄入任务时每 2 秒自动轮询进度（学员无进度 UI，不轮询）
  useEffect(() => {
    if (!isAdmin) return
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
  }, [jobs, courseName, isAdmin])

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

  // 摄入任务条仅显示进行中（queued/parsing/compiling/organizing/paused 等）；
  // 终态（done/failed/cancelled）不再渲染，避免每次打开面板都看到历史进度条
  const visibleJobs = useMemo(
    () =>
      jobs
        .filter(
          j =>
            !dismissedJobIds[j.id] &&
            j.stage !== 'done' &&
            j.stage !== 'failed' &&
            j.stage !== 'cancelled',
        )
        .slice(0, 3),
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

  const handleRetryJob = async (job: IngestJob) => {
    try {
      const res = await fetch(`/api/ext/wiki/jobs/${encodeURIComponent(job.id)}/retry`, {
        method: 'POST',
        headers: getAuthHeaders(),
      })
      const d = await res.json().catch(() => null)
      if (!res.ok) {
        toast.error(d?.detail || '重试失败，请稍后再试')
        return
      }
      toast.success('已重新加入摄入队列')
      await fetchJobs()
    } catch {
      toast.error('重试失败，请检查网络')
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

  // 关联看板「打开来源词条」回路：独立面板携带 slug 打开/变化时直达词条
  useEffect(() => {
    if (initialPage) void loadSlug(initialPage)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPage])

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
    const fileArr = Array.from(files)
    setBusy(true)
    const CONCURRENCY = Math.min(3, fileArr.length)
    let cursor = 0
    let okCount = 0
    const failedErrors: string[] = []

    const uploadOne = async (f: File) => {
      const fd = new FormData()
      fd.append('files', f)
      fd.append('course', courseName)
      if (providerId) fd.append('provider_id', providerId)
      if (modelName) fd.append('model_name', modelName)
      if (noteContext) fd.append('video_context', noteContext)
      const res = await fetch('/api/ext/wiki/ingest', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: fd,
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(d.detail || res.statusText || `HTTP ${res.status}`)
      }
      okCount += 1
    }

    try {
      const worker = async () => {
        while (true) {
          const idx = cursor
          cursor += 1
          if (idx >= fileArr.length) break
          try {
            await uploadOne(fileArr[idx])
          } catch (err: any) {
            failedErrors.push(`${fileArr[idx].name}：${err?.message || '上传失败'}`)
          }
        }
      }

      await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))

      if (failedErrors.length > 0) {
        alert(`部分课件上传失败（成功 ${okCount}/${fileArr.length}）：\n${failedErrors[0]}`)
      }
      if (okCount === 0) return

      await fetchOverview()
      await fetchJobs()
      // 上传只把文件落到 raw/，并不建立「章节 ↔ 课件」绑定。
      // 这里顺手按文件名自动关联一次，省掉用户再点一次「自动关联」。
      try {
        const result = await autoBindCoursePdfs(useCourseStore.getState().activeCourseId)
        if (result.matched > 0) {
          toast.success(`已自动关联 ${result.matched} 个章节的课件`)
        } else if (result.attempted > 0) {
          toast(
            '课件已上传，但没有文件名能对上现有章节，可在左侧章节里手动选择',
            { icon: 'ℹ️' },
          )
        }
      } catch {
        // 自动关联失败不影响上传结果
      }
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
      // 后台 job：立即展示进度面板，由轮询 effect 跟进阶段与完成/失败
      setLintJob({
        id: d.job_id,
        stage: 'queued',
        progress: 0,
        message: '已提交一致性巡检任务…',
        status: 'running',
      })
    } finally {
      setBusy(false)
    }
  }

  // 巡检 job 运行期间每 1.5s 轮询统一任务中心，刷新进度条与阶段清单
  useEffect(() => {
    if (!lintJob || lintJob.status !== 'running') return
    const jobId = lintJob.id
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/tasks/center', { headers: getAuthHeaders() })
        if (!res.ok) return
        const d = await res.json()
        const list = Array.isArray(d.tasks)
          ? d.tasks
          : Array.isArray(d.data?.tasks)
            ? d.data.tasks
            : []
        const job = list.find((t: { id?: string }) => t.id === jobId)
        if (!job) return
        if (job.status === 'done' || job.stage === 'done') {
          setLintJob(null)
          toast.success(job.message || '一致性巡检完成')
          void openView('log')
        } else if (job.status === 'failed' || job.stage === 'failed') {
          setLintJob(null)
          toast.error(job.message || '一致性巡检失败')
        } else {
          setLintJob({
            id: jobId,
            stage: String(job.stage || ''),
            progress: Number(job.progress) || 0,
            message: String(job.message || ''),
            status: String(job.status || 'running'),
          })
        }
      } catch {
        // 静默忽略轮询网络抖动
      }
    }, 1500)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lintJob?.id, lintJob?.status])

  // 刷新/重新打开面板时恢复在途巡检：lint job 活在任务中心（kind=kb，
  // 后端 _lint_running 防重入保证全局至多一个），挂载时水合回本地 lintJob，
  // 上面的 1.5s 轮询 effect 自然接管后续进度与完成/失败收尾。
  useEffect(() => {
    if (!isManage) return
    let cancelled = false
    const hydrateLintJob = async () => {
      try {
        const res = await fetch('/api/tasks/center', { headers: getAuthHeaders() })
        if (!res.ok) return
        const d = await res.json()
        const list = Array.isArray(d.tasks)
          ? d.tasks
          : Array.isArray(d.data?.tasks)
            ? d.data.tasks
            : []
        const job = list.find(
          (t: { kind?: string; title?: string; status?: string }) =>
            t.kind === 'kb' &&
            t.title === 'Wiki 一致性巡检' &&
            (t.status === 'running' || t.status === 'queued'),
        )
        if (!cancelled && job) {
          setLintJob({
            id: String(job.id),
            stage: String(job.stage || 'queued'),
            progress: Number(job.progress) || 0,
            message: String(job.message || ''),
            status: String(job.status || 'running'),
          })
        }
      } catch {
        // 静默忽略水合网络抖动
      }
    }
    void hydrateLintJob()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isManage, courseName])

  // Wiki 页只负责知识库浏览；问答已收口到右侧「AI 对话」。
  // 这里保留 qa 分支仅为兼容历史记录（不再产生新的 qa 视图）。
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
      return `# 问答：${activeView.question}\n\n${armLine}${citedLine}${activeView.answer}`
    }
    return ''
  }, [activeView, overview, pageContent])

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

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-white dark:bg-card text-slate-800 dark:text-foreground">
      {/* 可折叠的 Obsidian 文件树：窄屏时浮层不挤压正文，全屏时并排显示 */}
      {sidebarOpen && (
        <aside
          className={
            isFull
              ? 'flex w-60 shrink-0 flex-col border-r border-slate-200 dark:border-border bg-muted'
              : 'absolute inset-y-0 left-0 z-20 flex w-60 flex-col border-r border-slate-200 dark:border-border bg-muted shadow-lg'
          }
        >
          <div className="flex items-center gap-1.5 border-b border-slate-200 dark:border-border p-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400 dark:text-muted-foreground" />
              <input
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                placeholder="搜索词条..."
                className="w-full rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card py-1 pr-2 pl-7 text-xs text-slate-700 dark:text-foreground outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-400/20"
              />
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              title="折叠目录"
              className="rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-200 dark:hover:bg-accent"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2 text-xs">
            {isGlobalWiki && (
              <div className="mb-2 rounded-md bg-violet-50 dark:bg-violet-500/10 px-2 py-1 text-[10px] font-medium text-violet-700 dark:text-violet-400">
                全局知识库 · 全课程共享
              </div>
            )}
            <div className="mb-3 space-y-0.5">
              <button
                type="button"
                onClick={() => openView('index')}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  activeView.kind === 'index'
                    ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                    : 'text-slate-700 dark:text-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
                }`}
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                <span className="truncate">总目录 (index.md)</span>
              </button>

              <button
                type="button"
                onClick={() => openView('log')}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  activeView.kind === 'log'
                    ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                    : 'text-slate-700 dark:text-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
                }`}
              >
                <History className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-muted-foreground" />
                <span className="truncate">演进日志 (log.md)</span>
              </button>

              {isManage && (
                <button
                  type="button"
                  onClick={() => loadSchema()}
                  title="课程编排规范：每次摄入/合并/问答/巡检都会注入大模型系统提示词"
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                    activeView.kind === 'schema'
                      ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                      : 'text-slate-700 dark:text-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
                  }`}
                >
                  <Settings2 className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span className="truncate">编排规范 (schema)</span>
                </button>
              )}
            </div>

            <div className="mb-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setPagesExpanded(v => !v)}
                  className="flex flex-1 items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 dark:text-muted-foreground hover:bg-slate-200/60 dark:hover:bg-accent/60"
                >
                  {pagesExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  <FolderOpen className="h-3.5 w-3.5 text-amber-500" />
                  <span>wiki</span>
                  <span className="ml-auto rounded-full bg-slate-200 dark:bg-accent px-1.5 text-[10px] text-slate-600 dark:text-muted-foreground">
                    {filteredPageCount}
                  </span>
                </button>
                {pagesExpanded && filteredGroups.length > 1 && (
                  <button
                    type="button"
                    onClick={toggleAllGroups}
                    title={allGroupsCollapsed ? '展开全部分组' : '折叠全部分组'}
                    className="shrink-0 rounded px-1.5 py-1 text-[10px] font-medium text-slate-500 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70 hover:text-slate-700 dark:hover:text-foreground"
                  >
                    {allGroupsCollapsed ? '展开全部' : '折叠全部'}
                  </button>
                )}
              </div>
              {pagesExpanded && (
                <div className="mt-0.5 space-y-1 pl-1">
                  {filteredPageCount === 0 ? (
                    <div className="px-2 py-1 text-slate-400 dark:text-muted-foreground">暂无词条</div>
                  ) : (
                    filteredGroups.map(group => {
                      const collapsed = isGroupCollapsed(group)
                      return (
                        <div key={group.folder}>
                          <button
                            type="button"
                            onClick={() => toggleFolder(group)}
                            title={collapsed ? '展开该分组' : '折叠该分组'}
                            className="flex w-full items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-muted-foreground hover:bg-slate-200/60 dark:hover:bg-accent/60 hover:text-slate-600 dark:hover:text-muted-foreground"
                          >
                            {collapsed ? (
                              <ChevronRight className="h-3 w-3 shrink-0" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            )}
                            <span>{group.label}</span>
                            <span className="rounded-full bg-slate-200 dark:bg-accent px-1 text-[9px] text-slate-500 dark:text-muted-foreground">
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
                                        ? 'bg-violet-100 dark:bg-violet-500/10 font-medium text-violet-800 dark:text-violet-400'
                                        : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70 hover:text-slate-900 dark:hover:text-foreground'
                                }`}
                              >
                                <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-muted-foreground" />
                                <span className="truncate">{label}</span>
                                {ref.reviewed && (
                                  <span className="ml-auto shrink-0 rounded bg-emerald-100 dark:bg-emerald-500/10 px-1 text-[9px] text-emerald-700 dark:text-emerald-400">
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
                className="flex w-full items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 dark:text-muted-foreground hover:bg-slate-200/60 dark:hover:bg-accent/60"
              >
                {rawExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
                <span>raw 原始课件</span>
                <span className="ml-auto rounded-full bg-slate-200 dark:bg-accent px-1.5 text-[10px] text-slate-600 dark:text-muted-foreground">
                  {overview.raw_files.length}
                </span>
              </button>
              {rawExpanded && (
                <div className="mt-0.5 space-y-0.5 pl-3">
                  {overview.raw_files.length === 0 ? (
                    <div className="px-2 py-1 text-slate-400 dark:text-muted-foreground">未上传课件</div>
                  ) : (
                    overview.raw_files.map(name => {
                      const active = activeView.kind === 'raw' && activeView.filename === name
                      return (
                        <div
                          key={name}
                          className={`group flex w-full items-center gap-1 rounded-md px-2 py-1 transition-colors ${
                            active
                              ? 'bg-emerald-100 dark:bg-emerald-500/10 font-medium text-emerald-800 dark:text-emerald-400'
                              : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70 hover:text-slate-900 dark:hover:text-foreground'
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
                          {isAdmin && isManage && (
                            <button
                              type="button"
                              onClick={() => handleDeleteRawFile(name)}
                              title="删除课件（删除后可重新上传触发重新摄入）"
                              className="shrink-0 rounded p-0.5 text-slate-400 dark:text-muted-foreground opacity-0 transition-opacity hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400 group-hover:opacity-100"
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
      <div className="flex min-w-0 flex-1 flex-col bg-white dark:bg-card">
        {/* 顶栏 1：目录折叠 + 历史导航 + 面包屑 + 全屏切换 */}
        <div className="flex items-center justify-between gap-1.5 border-b border-slate-100 dark:border-border px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setSidebarOpen(v => !v)}
              className="flex shrink-0 items-center gap-1 rounded-md border border-slate-200 dark:border-border bg-slate-50 dark:bg-background px-2 py-1 text-xs font-medium text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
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
              className="rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-30"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => navigateHistory(1)}
              disabled={historyIdx >= historyStack.length - 1}
              title="前进"
              className="rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-30"
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <span className="truncate rounded bg-slate-100 dark:bg-muted px-1.5 py-0.5 font-mono text-[11px] text-slate-600 dark:text-muted-foreground">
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
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                autoFollow
                  ? 'border-violet-300 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400'
                  : 'border-slate-200 dark:border-border bg-white dark:bg-card text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent'
              }`}
            >
              <Crosshair className="h-3 w-3" aria-hidden="true" />
              {autoFollow ? '跟随: 开' : '跟随: 关'}
            </button>

            <button
              type="button"
              onClick={() => setShowHelp(v => !v)}
              title="查看 Wiki 功能使用说明"
              className={`shrink-0 rounded p-1 transition-colors ${
                showHelp
                  ? 'bg-blue-100 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400'
                  : 'text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground'
              }`}
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </button>

            {mode === 'companion' ? (
              <button
                type="button"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent('bilinote-open-wiki-panel', { detail: { courseName } }),
                  )
                }
                title="打开知识库独立面板（全屏，不中断视频播放）"
                className="shrink-0 rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            ) : onToggleFull ? (
              <button
                type="button"
                onClick={onToggleFull}
                title={isFull ? '退出全屏阅读' : '全屏阅读 Wiki'}
                className="shrink-0 rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
              >
                {isFull ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>
            ) : null}
          </div>
        </div>

        {/* 顶栏 2：按「视图 / 摄入 / 维护 / 导出」分组的核心动作，摄入与维护仅管理员可见 */}
        <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 dark:border-border bg-slate-50/70 dark:bg-background/70 px-2.5 py-1.5 text-xs">
          {/* 视图组（全员可用） */}
          <button
            type="button"
            onClick={() => openView('index')}
            title="查看当前课程 Wiki 总目录（index.md），点击任意词条即可跳转阅读"
            className={`flex items-center gap-1 rounded px-2 py-1 ${
              activeView.kind === 'index'
                ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>总目录</span>
          </button>

          <button
            type="button"
            onClick={() => openView('log')}
            title="查看知识库演进时间线：课件摄入、问答沉淀、一致性巡检的完整审计记录"
            className={`flex items-center gap-1 rounded px-2 py-1 ${
              activeView.kind === 'log'
                ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            <span>演进日志</span>
          </button>

          {/* 摄入台账 / 关联看板属管理观测能力：仅管理员 + manage 模式可见 */}
          {isAdmin && isManage && (
            <>
              <button
                type="button"
                onClick={toggleLedger}
                title="查看每份课件与视频笔记的摄入结果（成功 / 失败 / 未摄入），失败可定位原因"
                className={`flex items-center gap-1 rounded px-2 py-1 ${
                  showLedger
                    ? 'bg-violet-100 dark:bg-violet-500/10 font-semibold text-violet-800 dark:text-violet-400'
                    : 'text-slate-600 dark:text-muted-foreground hover:bg-slate-200/70 dark:hover:bg-accent/70'
                }`}
              >
                <ClipboardList className="h-3.5 w-3.5" />
                <span>摄入台账</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => fetchOverview()}
            title="刷新目录与词条列表"
            className="rounded border border-slate-200 dark:border-border bg-white dark:bg-card p-1.5 text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          {isAdmin && isManage && (
            <>
              <span className="ml-auto mr-0.5 h-4 w-px bg-slate-200 dark:bg-accent" />

              {/* 摄入组 */}
              <label
                title="批量上传 PDF/PPTX/MD/TXT 讲义，自动解析并编译为双链词条（不影响章节配套 PDF 绑定）"
                className="flex cursor-pointer items-center gap-1 rounded bg-emerald-600 px-2 py-1 font-medium text-white hover:bg-emerald-700"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>上传课件</span>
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
                title="将当前视频笔记正文提炼为双链词条写入课程 Wiki，无需 PDF 即可沉淀知识"
                className="flex items-center gap-1 rounded bg-violet-600 px-2 py-1 font-medium text-white hover:bg-violet-700 disabled:opacity-40"
              >
                <FilePlus2 className="h-3.5 w-3.5" />
                <span>笔记入库</span>
              </button>

              <button
                type="button"
                onClick={() => setAutoIngestToWiki(!autoIngestToWiki)}
                title="开启后，每章视频笔记生成完毕自动摄入所属课程 Wiki，无需手动操作"
                className={`rounded border px-2 py-1 font-medium transition-colors ${
                  autoIngestToWiki
                    ? 'border-emerald-300 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-500/10'
                    : 'border-slate-200 dark:border-border bg-white dark:bg-card text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent'
                }`}
              >
                {autoIngestToWiki ? '自动入库：开' : '自动入库：关'}
              </button>

              <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-accent" />

              {/* 维护组 */}
              <button
                type="button"
                onClick={handleRegenerateIndex}
                disabled={busy}
                title="重新扫描全部词条与原始课件，重建 index.md 总目录与计数"
                className="flex items-center gap-1 rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-40"
              >
                <ListTree className="h-3.5 w-3.5" />
                <span>重建索引</span>
              </button>

              {/* 历史词条归位：仅在存在 pages/ 词条时出现 */}
              {(overview.counts?.legacy || 0) > 0 && (
                <button
                  type="button"
                  onClick={handleMigrateLegacy}
                  disabled={busy}
                  title="将历史平铺 pages/ 词条按实体 / 概念 / 来源重新归位，恢复分层目录"
                  className="flex items-center gap-1 rounded border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 px-2 py-1 font-medium text-sky-700 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-500/10 disabled:opacity-40"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>迁移旧词条 ({overview.counts?.legacy || 0})</span>
                </button>
              )}

              <button
                type="button"
                onClick={runLint}
                disabled={busy || !!lintJob}
                title="调用大模型巡检 Wiki：修复前后矛盾、补齐悬空双链、合并重复词条（Lint）"
                className="flex items-center gap-1 rounded border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-2 py-1 font-medium text-amber-800 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-500/10 disabled:opacity-40"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>一致性巡检</span>
              </button>

              <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-accent" />

              {/* 导出组：带鉴权 fetch 下载，后端 export-zip 仅管理员 */}
              <button
                type="button"
                onClick={handleExportWiki}
                disabled={exporting}
                title="打包下载当前课程完整 Obsidian 知识包（index.md、log.md、全部词条与 raw 课件），仅管理员"
                className="flex items-center gap-1 rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-40"
              >
                {exporting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>{exporting ? '打包中…' : '导出整个 Wiki'}</span>
              </button>
            </>
          )}
        </div>

        {/* 一致性巡检进度：后台 job 阶段清单（因果序）+ 百分比进度条 + 明细消息 */}
        {lintJob && (
          <div className="border-b border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 px-3 py-2.5 text-xs">
            <div className="mb-1.5 flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              <span className="font-semibold text-amber-900 dark:text-amber-300">一致性巡检进行中</span>
              <span className="rounded bg-amber-100 dark:bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-400">
                {lintStageLabel(lintJob.stage)}
              </span>
              <span className="ml-auto font-mono text-amber-700 dark:text-amber-400">{lintJob.progress}%</span>
            </div>
            <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-amber-100 dark:bg-amber-500/10">
              <div
                className="h-full rounded-full bg-amber-500 transition-all duration-500"
                style={{ width: `${Math.max(2, lintJob.progress)}%` }}
              />
            </div>
            {/* 与视频笔记同款步进器：因果序阶段链，当前节点高亮、已过节点打勾 */}
            <TaskStageBar
              status={lintJob.stage}
              stages={LINT_STEPS}
              normalize={lintStageKey}
              badgeLabel={lintStageLabel}
              className="mb-1.5"
            />
            <div className="text-[11px] leading-4 text-amber-800/80 dark:text-amber-400">{lintJob.message}</div>
          </div>
        )}

        {/* 新手快速使用说明（点击右上角 ? 切换） */}
        {showHelp && (
          <div className="border-b border-blue-100 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-500/10 px-3 py-2.5 text-xs leading-5 text-slate-700 dark:text-foreground">
            <div className="mb-1 flex items-center justify-between font-semibold text-blue-900 dark:text-blue-300">
              <span className="inline-flex items-center gap-1.5">
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                课程演进 Wiki 使用指南
              </span>
              <button
                type="button"
                onClick={() => setShowHelp(false)}
                className="text-blue-500 hover:text-blue-800 dark:hover:text-blue-400"
              >
                收起
              </button>
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
              <li>
                <b>视图组</b>：「总目录」回到 index.md 全景；「演进日志」查看每次摄入 / 巡检的变更记录；「摄入台账」逐条列出每份课件与视频笔记的摄入结果（已摄入 / 失败 / 未摄入 / 进行中），失败附原因，可直接跳转生成的来源词条。
              </li>
              <li>
                <b>上传课件</b>（管理员）：批量上传 PDF/PPTX 讲义并自动摄入整理进本课程 Wiki（想把 PDF 绑定到当前章节独立阅读，请用上方「配套 PDF」选项卡）。
              </li>
              <li>
                <b>笔记入库 / 自动入库</b>（管理员）：把当前视频笔记正文提炼为 <code className="rounded bg-white dark:bg-card px-1">[[双链]]</code> 词条存入 Wiki，没有 PDF 的章节也能沉淀知识；打开「自动入库」后每章笔记生成完毕自动摄入，无需手动操作。
              </li>
              <li>
                <b>迁移旧词条</b>（管理员）：若左侧只看到一个「历史词条 pages」分组，说明这些是旧版平铺写入的词条；点一次即可按「实体 / 概念 / 来源」重新归位，侧边栏随即变成分层目录。
              </li>
              <li>
                <b>目录折叠</b>：点「实体 / 概念 / 来源」分组标题可折叠该组（条目多的分组默认折叠），右上角「折叠全部 / 展开全部」一键切换，选择会被记住。
              </li>
              <li>
                <b>跟随</b>：开启后播放视频时，讲到对应知识点会自动打开关联 Wiki 词条；点击正文紫色 <code className="rounded bg-white dark:bg-card px-1">[[词条]]</code> 可像 Obsidian 一样自由跳转。
              </li>
              <li>
                <b>重建索引 / 一致性巡检 / 导出整个 Wiki</b>（管理员）：「重建索引」重扫全部词条重建总目录；「一致性巡检」调用大模型修复矛盾、补齐悬空双链、合并重复词条；「导出整个 Wiki」打包完整 Obsidian 知识包（词条 + 课件），解压即可导入本地 Obsidian。
              </li>
            </ul>
          </div>
        )}

        {/* 摄入台账：课件 / 视频笔记逐条摄入结果 */}
        {showLedger && (
          <div className="max-h-72 overflow-y-auto border-b border-slate-200 dark:border-border bg-slate-50/80 dark:bg-background/80 px-3 py-2 text-xs">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="flex items-center gap-1 font-semibold text-slate-800 dark:text-foreground">
                <ClipboardList className="h-3.5 w-3.5" />
                摄入台账
                <span className="font-normal text-slate-500 dark:text-muted-foreground">
                  每份课件与视频笔记是否成功进入 Wiki
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={fetchLedger}
                  disabled={ledgerLoading}
                  title="重新拉取最新摄入结果"
                  className="flex items-center gap-1 rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-1.5 py-0.5 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-40"
                >
                  <RefreshCw className={`h-3 w-3 ${ledgerLoading ? 'animate-spin' : ''}`} />
                  刷新
                </button>
                <button
                  type="button"
                  onClick={() => setShowLedger(false)}
                  className="rounded px-1.5 py-0.5 text-[11px] text-slate-400 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
                >
                  收起
                </button>
              </div>
            </div>
            {ledgerError && (
              <div className="mb-1.5 rounded border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400">
                台账加载失败：{ledgerError}
              </div>
            )}
            {!ledgerError && ledger.length === 0 && !ledgerLoading && (
              <div className="py-2 text-center text-[11px] text-slate-400 dark:text-muted-foreground">
                本课程还没有课件或视频笔记，暂无摄入记录
              </div>
            )}
            {(['courseware', 'video-note'] as const).map(kind => {
              const group = ledger.filter(it => it.kind === kind)
              if (group.length === 0) return null
              return (
                <div key={kind} className="mb-1.5 last:mb-0">
                  <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-slate-500 dark:text-muted-foreground">
                    {kind === 'courseware'
                      ? <FileText className="h-3 w-3" aria-hidden="true" />
                      : <Video className="h-3 w-3" aria-hidden="true" />}
                    {kind === 'courseware' ? '课件' : '视频笔记'}（{group.length}）
                  </div>
                  <div className="space-y-1">
                    {group.map(item => {
                      const meta = LEDGER_STATUS_META[item.status]
                      const running = !meta && item.status !== 'queued'
                      return (
                        <div
                          key={`${item.kind}:${item.name}`}
                          className="rounded-lg border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1.5"
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.2 text-[10px] font-medium ${
                                meta
                                  ? meta.cls
                                  : running
                                    ? 'border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400'
                                    : 'border-slate-200 dark:border-border bg-slate-50 dark:bg-background text-slate-500 dark:text-muted-foreground'
                              }`}
                            >
                              {meta ? meta.label : running ? wikiStageLabel(item.status) : '排队中'}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-foreground" title={item.name}>
                              {item.name}
                            </span>
                            {item.source_page && (
                              <button
                                type="button"
                                onClick={() => loadSlug(item.source_page)}
                                title="打开该来源生成的 Wiki 词条"
                                className="shrink-0 rounded bg-violet-50 dark:bg-violet-500/10 px-1.5 py-0.2 text-[10px] font-medium text-violet-700 dark:text-violet-400 hover:bg-violet-100 dark:hover:bg-violet-500/10"
                              >
                                [[{item.source_page}]]
                              </button>
                            )}
                            {item.updated && (
                              <span className="shrink-0 font-mono text-[10px] text-slate-400 dark:text-muted-foreground">
                                {item.updated}
                              </span>
                            )}
                          </div>
                          {item.status === 'failed' && item.error && (
                            <div className="mt-1 rounded bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] leading-4 text-red-600 dark:text-red-400">
                              {item.error}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* 自动摄入进度任务条（仅管理员；仅显示未隐藏的任务，完成后 6 秒自动消失，也可手动关闭） */}
        {isAdmin && visibleJobs.length > 0 && (
          <div className="space-y-1.5 border-b border-slate-200 dark:border-border bg-slate-50/90 dark:bg-background/90 px-3 py-2 text-xs">
            {visibleJobs.map(job => (
              <div
                key={job.id}
                className="rounded-lg border border-slate-200 dark:border-border bg-white dark:bg-card px-2.5 py-2 shadow-2xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 font-medium text-slate-800 dark:text-foreground">
                    {job.stage === 'done' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : job.stage === 'failed' ? (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />
                    ) : job.stage === 'cancelled' ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-muted-foreground" />
                    ) : job.stage === 'paused' ? (
                      <Pause className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    ) : (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-600 dark:text-violet-400" />
                    )}
                    <span className="truncate">{job.filename}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isAdmin &&
                      isManage &&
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
                                : 'border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-500/10'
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
                            className="inline-flex items-center gap-0.5 rounded border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-100 dark:hover:bg-red-500/10"
                          >
                            <XCircle className="h-2.5 w-2.5" />
                            <span>取消摄入</span>
                          </button>
                        </>
                      )}
                    {isAdmin && isManage && job.stage === 'failed' && (
                      <button
                        type="button"
                        onClick={() => handleRetryJob(job)}
                        title="按原参数重新摄入该课件"
                        className="inline-flex items-center gap-0.5 rounded border border-violet-300 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-400 transition-colors hover:bg-violet-100 dark:hover:bg-violet-500/10"
                      >
                        <RefreshCw className="h-2.5 w-2.5" />
                        <span>重试</span>
                      </button>
                    )}
                    <span className="text-[11px] text-slate-500 dark:text-muted-foreground">
                      {wikiStageLabel(job.stage)}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-muted-foreground">
                      {job.progress}% · {job.updated_at}
                    </span>
                    {(job.stage === 'done' || job.stage === 'failed' || job.stage === 'cancelled') && (
                      <button
                        type="button"
                        onClick={() => setDismissedJobIds(prev => ({ ...prev, [job.id]: true }))}
                        title="关闭此进度条"
                        className="rounded p-0.5 text-slate-400 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
                        aria-label="关闭此进度条"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
                <div
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={job.progress}
                  aria-label={wikiStageLabel(job.stage)}
                  className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-muted"
                >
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
                {/* 与视频笔记同款步进器：解析课件→分析知识点→写入词条→整理目录→摄入完成 */}
                <TaskStageBar
                  status={job.stage}
                  stages={WIKI_INGEST_STEPS}
                  normalize={wikiIngestStageKey}
                  badgeLabel={wikiStageLabel}
                  className="mt-2"
                />
                <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-500 dark:text-muted-foreground">
                  <span className="truncate" title={job.message}>{job.message}</span>
                  {job.touched_pages.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {job.touched_pages.slice(0, 4).map(slug => (
                        <button
                          key={slug}
                          type="button"
                          onClick={() => loadSlug(slug)}
                          className="rounded bg-violet-50 dark:bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-400 transition-colors hover:bg-violet-100 dark:hover:bg-violet-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          [[{slug}]]
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {job.stage === 'failed' && job.error && (
                  <div className="mt-1 rounded bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] leading-4 text-red-600 dark:text-red-400">
                    {job.error}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* 自动跟随命中提示条 */}
        {autoFollow && followBanner && (
          <div className="flex items-center justify-between border-b border-violet-100 dark:border-violet-500/30 bg-violet-50/70 dark:bg-violet-500/10 px-3 py-1 text-[11px] text-violet-700 dark:text-violet-400">
            <span className="inline-flex min-w-0 items-center gap-1 truncate">
              <Crosshair className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{followBanner}</span>
            </span>
            <button
              type="button"
              onClick={() => setFollowBanner('')}
              className="ml-2 shrink-0 rounded p-0.5 text-violet-400 transition-colors hover:text-violet-700 dark:hover:text-violet-400"
              aria-label="关闭跟随提示"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* 内容区 */}
        {activeView.kind === 'raw' && activeView.filename.toLowerCase().endsWith('.pdf') ? (
          <div className="flex flex-1 flex-col overflow-hidden bg-slate-100 dark:bg-muted">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-border bg-white dark:bg-card px-3 py-1.5 text-xs text-slate-600 dark:text-muted-foreground">
              <span className="truncate font-medium">{activeView.filename}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}?${courseQs}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 rounded border border-slate-200 dark:border-border px-2 py-0.5 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>新窗口</span>
                </a>
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}?${courseQs}`}
                  download={activeView.filename}
                  className="flex items-center gap-1 rounded border border-slate-200 dark:border-border px-2 py-0.5 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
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
          <div className="flex-1 overflow-y-auto bg-slate-50/50 dark:bg-background/50 px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl space-y-3' : 'space-y-3'}>
              <div className="flex items-center justify-between border-b border-slate-200 dark:border-border pb-2">
                <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-800 dark:text-foreground">
                  <History className="h-4 w-4 text-violet-600 dark:text-violet-400" />
                  <span>知识库演进时间线</span>
                </h2>
                <span className="text-xs text-slate-400 dark:text-muted-foreground">
                  共 {logEntries.length} 条记录
                </span>
              </div>

              {logEntries.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400 dark:text-muted-foreground">暂无演进记录</div>
              ) : (
                <div className="relative space-y-3 before:absolute before:top-2 before:bottom-2 before:left-2.5 before:w-px before:bg-slate-200 dark:before:bg-accent">
                  {logEntries.map((entry, idx) => {
                    const badgeStyle =
                      entry.opType === 'INGEST'
                        ? { cls: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/30', label: '课件摄入' }
                        : entry.opType === 'EVOLVE'
                          ? { cls: 'bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-200 dark:border-violet-500/30', label: '问答演进' }
                          : entry.opType === 'LINT'
                            ? { cls: 'bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-400 border-amber-200 dark:border-amber-500/30', label: 'Lint 巡检' }
                            : entry.opType === 'DELETE-RAW'
                              ? { cls: 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-200 dark:border-rose-500/30', label: '删除课件' }
                              : { cls: 'bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-500/30', label: '重建索引' }

                    return (
                      <div key={idx} className="relative pl-7">
                        <span className="absolute top-3 left-1.5 h-2.5 w-2.5 rounded-full border-2 border-white bg-violet-500 shadow-2xs" />
                        <div className="rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card p-3 shadow-2xs transition-shadow hover:shadow-xs">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeStyle.cls}`}
                              >
                                {badgeStyle.label}
                              </span>
                              {entry.source && (
                                <span
                                  className="max-w-[220px] truncate text-xs font-medium text-slate-700 dark:text-foreground"
                                  title={entry.source}
                                >
                                  {entry.source}
                                </span>
                              )}
                            </div>
                            <span className="font-mono text-[10px] text-slate-400 dark:text-muted-foreground">
                              {entry.timestamp}
                            </span>
                          </div>

                          <p className="mt-2 text-xs leading-6 text-slate-600 dark:text-muted-foreground">{entry.summary}</p>

                          {entry.slugs.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1 border-t border-slate-100 dark:border-border pt-2">
                              {entry.slugs.map(slug => (
                                <button
                                  key={slug}
                                  type="button"
                                  onClick={() => loadSlug(slug)}
                                  className="rounded-full border border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-400 transition-colors hover:bg-violet-100 dark:hover:bg-violet-500/10"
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
          <div className="flex-1 overflow-y-auto bg-slate-50/50 dark:bg-background/50 px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl' : 'w-full'}>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-border pb-2">
                <div>
                  <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-800 dark:text-foreground">
                    <Settings2 className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                    <span>课程编排规范 (schema/config.md)</span>
                  </h2>
                  <p className="mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground">
                    这份规范会在每次摄入 / 合并 / 问答 / 巡检时注入大模型系统提示词，修改后立刻影响之后的编译结果。
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isAdmin && !schemaEditing && (
                    <>
                      <button
                        type="button"
                        onClick={() => setSchemaEditing(true)}
                        className="rounded border border-sky-300 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-500/10"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={resetSchema}
                        disabled={schemaSaving}
                        className="rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-40"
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
                        className="rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent disabled:opacity-40"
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
                    <span className="rounded bg-slate-100 dark:bg-muted px-2 py-1 text-[11px] text-slate-500 dark:text-muted-foreground">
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
                  className="h-[calc(100vh-15rem)] min-h-[420px] w-full resize-y rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card p-3 font-mono text-xs leading-6 text-slate-800 dark:text-foreground outline-none focus:border-sky-400 focus:ring-2 focus:ring-sky-400/20"
                />
              ) : (
                <article className="text-sm">
                  <WikiMarkdown content={schemaText || '（暂无编排规范）'} />
                </article>
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto px-4 py-4">
            <div className={isFull ? 'mx-auto max-w-3xl' : 'w-full'}>
              {loadingPage ? (
                <div className="py-12 text-center text-sm text-slate-400 dark:text-muted-foreground">正在加载词条...</div>
              ) : (
                <>
                  <article className="text-sm">
                    <WikiMarkdown
                      content={rawDisplayMd}
                      linkExists={target => pageSet.has(target)}
                      onLinkClick={target => loadSlug(target)}
                    />
                  </article>

                  {/* 矛盾记录页：管理员人工裁定面板（record 留档 / resolve 删页清引用） */}
                  {isAdmin && isManage && activeView.kind === 'page' && activeView.slug.startsWith('contradictions/') && (
                    <ContradictionResolvePanel
                      courseName={courseName}
                      pageRel={activeView.slug}
                      content={pageContent}
                      onOpenPage={slug => loadSlug(slug)}
                      onResolved={action => {
                        void fetchOverview()
                        if (action === 'resolve') {
                          setActiveView({ kind: 'index' })
                        } else {
                          void loadSlug(activeView.slug, false)
                        }
                      }}
                    />
                  )}

                  {outgoingLinks.length > 0 && activeView.kind !== 'index' && (
                    <div className="mt-6 border-t border-slate-200 dark:border-border pt-3">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-muted-foreground">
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
                                  ? 'rounded-full border border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-2.5 py-0.5 text-xs font-medium text-violet-700 dark:text-violet-400 hover:bg-violet-100 dark:hover:bg-violet-500/10'
                                  : 'rounded-full border border-dashed border-slate-300 dark:border-border bg-slate-50 dark:bg-background px-2.5 py-0.5 text-xs text-slate-400 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent'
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
      </div>
    </div>
  )
}
