import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  X,
  RefreshCw,
  ZoomIn,
  ZoomOut,
  Maximize,
  Video,
  FileText,
  ExternalLink,
  Activity,
  AlertCircle,
  Pencil,
  Link2,
  RotateCcw,
  Search,
  Upload,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { extractMarkdownText } from '@/utils/markdown'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
import { wikiStageLabel, videoStageInfo } from '@/utils/taskProgress'
import toast from 'react-hot-toast'
import { bindChapterPdfApi, unbindChapterPdfApi, replaceVideoApi, replacePdfAssetApi } from '@/services/chapter.ts'

/**
 * 视频（章节）↔ 课件（PDF）N:M 关联看板。
 *
 * 数据源（不新建本地状态）：
 * - 绑定关系：courseStore.chapterPdfsMap（N:M 主数据源，兼容旧版单文件 map）
 * - 课件摄入状态：GET /api/ext/wiki/ingest-ledger（后端逐源台账）
 * - 视频/入库实时进度：GET /api/tasks/center（统一任务中心，学员 401 时静默降级为本机任务状态）
 *
 * 交互边界：默认只读「查看 + 定位」；管理员可开启「编辑关联」模式：
 * 视频节点拖拽到课件节点建立绑定、点击连线二次确认解除、详情面板勾选多选；
 * 绑定主数据源仍为 courseStore.chapterPdfsMap，落库复用既有 bind/unbind 接口。
 * 失败节点展示后端持久化 error，并可跳转来源词条或任务中心。
 */

interface CenterTask {
  id: string
  kind: string
  title: string
  course?: string
  stage?: string
  status: string
  progress: number
  message?: string
  extra?: Record<string, any>
}

interface LedgerItem {
  kind: 'courseware' | 'video-note'
  name: string
  match_key?: string
  status: string
  source_page: string
  error: string
  touched_pages: string[]
  updated: string
  /** 课程归属（来源页 course:* 标签；无标签历史页为空串） */
  course?: string
  skipped?: boolean
  skip_reason?: string
}

type VideoState = 'no_note' | 'note_ready' | 'ingested' | 'ingest_failed' | 'video_replaced'
type PdfState = 'not_ingested' | 'ingesting' | 'ingested' | 'failed'

interface BoardNode {
  id: string
  side: 'video' | 'pdf'
  label: string
  state: VideoState | PdfState
  stateLabel: string
  /** 失败原因 / 进行中阶段提示（来自后端持久化字段） */
  detail: string
  sourcePage: string
  orphan: boolean
  /** 关联对端节点 id 列表 */
  links: string[]
}

interface BoardEdge {
  videoId: string
  pdfId: string
}

// SVG 填充用 CSS 变量（:root 取原 hex 保浅色不变，.dark 换暗色）；var() 在 presentation attribute 无效，须经 style prop
const VIDEO_STATE_META: Record<VideoState, { label: string; fill: string; stroke: string; text: string }> = {
  no_note: { label: '笔记未生成', fill: 'var(--board-neutral-fill)', stroke: 'var(--board-neutral-stroke)', text: 'var(--board-neutral-text)' },
  note_ready: { label: '已生成未入库', fill: 'var(--board-warning-fill)', stroke: 'var(--board-warning-stroke)', text: 'var(--board-warning-text)' },
  ingested: { label: '入库成功', fill: 'var(--board-success-fill)', stroke: 'var(--board-success-stroke)', text: 'var(--board-success-text)' },
  ingest_failed: { label: '入库失败', fill: 'var(--board-danger-fill)', stroke: 'var(--board-danger-stroke)', text: 'var(--board-danger-text)' },
  video_replaced: { label: '视频已替换', fill: 'var(--board-replaced-fill)', stroke: 'var(--board-replaced-stroke)', text: 'var(--board-replaced-text)' },
}

const PDF_STATE_META: Record<PdfState, { label: string; fill: string; stroke: string; text: string }> = {
  not_ingested: { label: '未摄入', fill: 'var(--board-neutral-fill)', stroke: 'var(--board-neutral-stroke)', text: 'var(--board-neutral-text)' },
  ingesting: { label: '摄入中', fill: 'var(--board-violet-fill)', stroke: 'var(--board-violet-stroke)', text: 'var(--board-violet-text)' },
  ingested: { label: '已摄入', fill: 'var(--board-success-fill)', stroke: 'var(--board-success-stroke)', text: 'var(--board-success-text)' },
  failed: { label: '摄入失败', fill: 'var(--board-danger-fill)', stroke: 'var(--board-danger-stroke)', text: 'var(--board-danger-text)' },
}

const RUNNING_LEDGER_STAGES = new Set(['queued', 'parsing', 'compiling', 'analyzing', 'writing', 'organizing', 'paused'])

/** 全局共享模式下的「全部课程」哨兵值（course 模式不会出现） */
const ALL_COURSES = '__all__'

/** 课程归一化键（与后端 ledger.course_key 同口径）：台账 course 可能是目录名 kcsm 或显示名 KCSM，全等比较会失配 */
function courseKey(name?: string): string {
  const n = (name || '').trim().toLowerCase()
  return !n || n === 'default' || n === 'kcsm' ? 'kcsm' : n
}

const NODE_W = 250
const NODE_H = 54
const ROW_GAP = 70
const COL_VIDEO_X = 40
const COL_PDF_X = 620
const TOP_PAD = 56

function nodeMeta(node: BoardNode) {
  return node.side === 'video'
    ? VIDEO_STATE_META[node.state as VideoState]
    : PDF_STATE_META[node.state as PdfState]
}

function truncateLabel(s: string, max = 18): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

// 上传文件名可能带尾空格/多空格（如「V0.46 .mp4」），章节标题与台账 match_key
// 两侧空白不一致会把「已入库」误判成「已生成未入库」，比较前统一归一化
function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** 节点拖拽位置按课程持久化（仅本地视图态，不写绑定数据） */
function posStorageKey(course: string): string {
  return `bn-board-pos:${courseKey(course)}`
}

function readSavedPos(course: string): Record<string, { x: number; y: number }> {
  try {
    const raw = localStorage.getItem(posStorageKey(course))
    const d = raw ? JSON.parse(raw) : null
    return d && typeof d === 'object' ? (d as Record<string, { x: number; y: number }>) : {}
  } catch {
    return {}
  }
}

interface CourseBindingBoardProps {
  courseName: string
  onClose: () => void
  /** 跳转打开 Wiki 来源词条（由 KarpathyWikiTab 提供 loadSlug） */
  onOpenPage: (slug: string) => void
}

export const CourseBindingBoard: React.FC<CourseBindingBoardProps> = ({
  courseName,
  onClose,
  onOpenPage,
}) => {
  const courses = useCourseStore(state => state.courses)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const chapterPdfsMap = useCourseStore(state => state.chapterPdfsMap)
  const chapterPdfMap = useCourseStore(state => state.chapterPdfMap)
  const tasks = useTaskStore(state => state.tasks)
  const retryTask = useTaskStore(state => state.retryTask)

  const [course, setCourse] = useState(courseName || courses[0]?.name || 'KCSM')
  const [wikiScope, setWikiScope] = useState<'course' | 'global'>('course')
  const [ledger, setLedger] = useState<LedgerItem[]>([])
  const [centerTasks, setCenterTasks] = useState<CenterTask[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  // ── 编辑关联模式（仅管理员）：与只读手势隔离，退出即清空编辑态 ──
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const bindChapterPdf = useCourseStore(state => state.bindChapterPdf)
  const unbindChapterPdf = useCourseStore(state => state.unbindChapterPdf)
  const [editMode, setEditMode] = useState(false)
  const [selectedEdge, setSelectedEdge] = useState<BoardEdge | null>(null)
  const [confirmUnbind, setConfirmUnbind] = useState(false)
  const [linkDrag, setLinkDrag] = useState<{
    fromId: string
    fromSide: 'video' | 'pdf'
    x: number
    y: number
    startClientX: number
    startClientY: number
  } | null>(null)
  const linkDragRef = useRef(linkDrag)
  linkDragRef.current = linkDrag

  // ── 画布自由布局：节点 body 拖拽移动，位置按课程落 localStorage ──
  const [savedPos, setSavedPos] = useState<Record<string, { x: number; y: number }>>(() =>
    readSavedPos(course),
  )
  const savedPosRef = useRef(savedPos)
  savedPosRef.current = savedPos
  const nodeDragRef = useRef<{
    id: string
    startX: number
    startY: number
    baseX: number
    baseY: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)
  // 任务中心首轮拉取成功后才判定「记录已被清理」，避免加载期误报
  const [centerLoaded, setCenterLoaded] = useState(false)
  const [resubmitBusy, setResubmitBusy] = useState(false)
  const [replaceBusy, setReplaceBusy] = useState(false)
  // ── 搜索定位 + 状态过滤（仅视图态，不持久化）──
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'isolated' | 'failed' | 'active' | 'replaced'>('all')

  const containerRef = useRef<HTMLDivElement | null>(null)
  const panRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view

  const apiBase = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

  const fetchAll = useCallback(
    async (showSpinner = false) => {
      if (showSpinner) setLoading(true)
      // 先拉知识库范围（仅决定全貌视图的课件过滤口径）；默认始终展示当前课程的关联
      try {
        const res = await fetch('/api/ext/wiki/scope')
        if (res.ok) {
          const d = await res.json()
          setWikiScope(d?.wiki_scope === 'global' ? 'global' : 'course')
        }
      } catch {
        // 静默：范围拉取失败时保持 course 模式旧行为
      }
      const qs = `course=${encodeURIComponent(course === ALL_COURSES ? 'kcsm' : course)}`
      try {
        const res = await fetch(`/api/ext/wiki/ingest-ledger?${qs}`)
        if (res.ok) {
          const d = await res.json()
          setLedger(Array.isArray(d.items) ? d.items : [])
        }
      } catch {
        // 静默忽略轮询网络抖动
      }
      try {
        const res = await fetch(`${apiBase}/api/tasks/center`, {
          headers: useAuthStore.getState().getAuthHeaders(),
        })
        // 学员/未登录 401：静默降级为仅本机任务状态 + 台账
        if (res.ok) {
          const d = await res.json()
          setCenterTasks(Array.isArray(d.tasks) ? d.tasks : [])
          setCenterLoaded(true)
        }
      } catch {
        // 静默
      } finally {
        if (showSpinner) setLoading(false)
      }
    },
    [course, apiBase],
  )

  // 打开即拉取 + 5 秒轮询（随任务进度刷新）
  useEffect(() => {
    fetchAll(true)
    const timer = window.setInterval(() => fetchAll(), 5000)
    return () => window.clearInterval(timer)
  }, [fetchAll])

  // 切课程重读该课程的拖拽位置
  useEffect(() => {
    setSavedPos(readSavedPos(course))
  }, [course])

  // ── 节点与连线派生（全部来自主数据源，不落本地状态）──
  const chapters = useMemo(() => {
    if (course === ALL_COURSES) return tasks
    const defaultCourseId = courses[0]?.id || 'kcsm'
    return tasks.filter(t => {
      const cid = taskCourseMap[t.id]
      const resolved = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
      return courses.find(c => c.id === resolved)?.name === course
    })
  }, [tasks, taskCourseMap, courses, course])

  const pdfsOf = useCallback(
    (taskId: string): string[] => {
      const list = chapterPdfsMap[taskId]
      if (Array.isArray(list) && list.length > 0) return list.filter(Boolean)
      const single = chapterPdfMap[taskId]
      return single ? [single] : []
    },
    [chapterPdfsMap, chapterPdfMap],
  )

  /** 乐观更新 + 失败回滚：本地先改 chapterPdfsMap，再调既有接口落库主绑定 */
  const doBind = useCallback(
    async (taskId: string, filename: string) => {
      const prev = pdfsOf(taskId)
      if (prev.includes(filename)) {
        toast.success('该关联已存在，无需重复绑定')
        return
      }
      bindChapterPdf(taskId, filename)
      try {
        await bindChapterPdfApi(taskId, filename)
        toast.success(`已建立关联：${filename}`)
      } catch {
        // 回滚：先清空再按原顺序重建，保证主绑定（legacy 首项）不变
        unbindChapterPdf(taskId)
        prev.forEach(f => bindChapterPdf(taskId, f))
        toast.error('绑定未同步到服务器，已回滚本地改动')
      }
    },
    [pdfsOf, bindChapterPdf, unbindChapterPdf],
  )

  const doUnbind = useCallback(
    async (taskId: string, filename: string) => {
      const prev = pdfsOf(taskId)
      if (!prev.includes(filename)) return
      const remaining = prev.filter(f => f !== filename)
      unbindChapterPdf(taskId, filename)
      try {
        // 与 ChapterPdfTab 同语义：还有剩余绑定则同步首项为主绑定，否则整体解绑
        if (remaining.length > 0) await bindChapterPdfApi(taskId, remaining[0])
        else await unbindChapterPdfApi(taskId)
        toast.success(`已解除关联：${filename}`)
      } catch {
        unbindChapterPdf(taskId)
        prev.forEach(f => bindChapterPdf(taskId, f))
        toast.error('解绑未同步到服务器，已回滚本地改动')
      }
    },
    [pdfsOf, bindChapterPdf, unbindChapterPdf],
  )

  /** 屏幕坐标 → 画布内容坐标（拖拽命中判定用） */
  const toContent = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect()
    const v = viewRef.current
    const sx = clientX - (rect?.left || 0)
    const sy = clientY - (rect?.top || 0)
    return { x: (sx - v.x) / v.k, y: (sy - v.y) / v.k }
  }

  const { nodes, edges } = useMemo(() => {
    const videoNodes: BoardNode[] = []
    const edgeList: BoardEdge[] = []
    const pdfNames = new Set<string>()
    const isGlobal = wikiScope === 'global'
    const defaultCourseId = courses[0]?.id || 'kcsm'

    for (const t of chapters) {
      const title = extractChapterName(t) || t.id
      const matchKey = normWs(`视频笔记-${title}`)
      const cid = taskCourseMap[t.id]
      const resolvedCid = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
      const taskCourseName = courses.find(c => c.id === resolvedCid)?.name || ''
      const cv = centerTasks.find(c => c.kind === 'video' && c.id === t.id)
      const noteCandidates = ledger.filter(
        i =>
          i.kind === 'video-note' &&
          (normWs(i.match_key || '') === matchKey || normWs(i.name || '') === normWs(title)),
      )
      // 跨课程同名章节 match_key 歧义：先按课程归属匹配（归一化比较），无 course 条目回退旧行为
      const noteItem =
        noteCandidates.find(i => i.course && courseKey(i.course) === courseKey(taskCourseName)) ||
        noteCandidates.find(i => !i.course) ||
        (isGlobal ? undefined : noteCandidates[0])
      const noteGenerated = t.status === 'SUCCESS' || cv?.status === 'done'

      let state: VideoState = 'no_note'
      let detail = ''
      let sourcePage = ''
      if (noteItem?.status === 'done') {
        state = 'ingested'
        sourcePage = noteItem.source_page || ''
      } else if (noteItem?.status === 'failed') {
        state = 'ingest_failed'
        detail = noteItem.error || '后端未记录失败原因'
      } else if (noteGenerated) {
        state = 'note_ready'
        if (noteItem && RUNNING_LEDGER_STAGES.has(noteItem.status)) {
          detail = `笔记入库中：${wikiStageLabel(noteItem.status)}`
        }
      } else if (cv?.status === 'failed') {
        detail = cv.message || '后端未记录失败原因'
      } else if (cv && (cv.status === 'running' || cv.status === 'queued' || cv.status === 'paused')) {
        detail = `笔记生成中：${videoStageInfo(cv.stage).label} ${Math.round(cv.progress || 0)}%`
      }

      // 视频已替换但笔记未重生成：独立状态覆盖「已生成未入库/已入库」，
      // 避免旧笔记被误判为当前视频的有效产物；重生成中（非 SUCCESS）仍走原进度展示
      if (t.videoReplacedAt && t.status === 'SUCCESS') {
        state = 'video_replaced'
        detail = '视频已替换，笔记待重新生成'
      }

      const bound = pdfsOf(t.id)
      bound.forEach(fn => {
        pdfNames.add(fn)
        edgeList.push({ videoId: t.id, pdfId: fn })
      })
      videoNodes.push({
        id: t.id,
        side: 'video',
        label: title,
        state,
        stateLabel: VIDEO_STATE_META[state].label,
        detail,
        sourcePage,
        orphan: bound.length === 0,
        links: bound,
      })
    }

    // 课件全集 = 后端台账 raw/ 目录 ∪ 本地绑定引用（台账缺失时绑定仍可见）
    for (const i of ledger) {
      if (i.kind !== 'courseware') continue
      // global 单课程视图：只显示归属该课程 ∪ 已绑定到该课程视频的课件；无标签历史课件仅全貌视图
      if (
        isGlobal &&
        course !== ALL_COURSES &&
        (!i.course || courseKey(i.course) !== courseKey(course)) &&
        !pdfNames.has(i.name)
      )
        continue
      pdfNames.add(i.name)
    }
    const pdfNodes: BoardNode[] = []
    for (const fn of Array.from(pdfNames).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))) {
      const item = ledger.find(i => i.kind === 'courseware' && i.name === fn)
      let state: PdfState = 'not_ingested'
      let detail = ''
      if (item) {
        if (item.status === 'done') {
          state = 'ingested'
          if (item.skipped) {
            detail = `已存在，已跳过：${item.skip_reason || '内容哈希一致，重复上传未重复摄入'}`
          }
        } else if (item.status === 'failed') {
          state = 'failed'
          detail = item.error || '后端未记录失败原因'
        } else if (RUNNING_LEDGER_STAGES.has(item.status)) {
          state = 'ingesting'
          detail = `摄入中：${wikiStageLabel(item.status)}`
        }
      }
      const links = edgeList.filter(e => e.pdfId === fn).map(e => e.videoId)
      pdfNodes.push({
        id: fn,
        side: 'pdf',
        label: fn,
        state,
        stateLabel: PDF_STATE_META[state].label,
        detail,
        sourcePage: item?.source_page || '',
        orphan: links.length === 0,
        links,
      })
    }

    // 只保留两端都存在的连线（课件被删除等历史绑定不画）
    const videoIds = new Set(videoNodes.map(n => n.id))
    const validEdges = edgeList.filter(e => videoIds.has(e.videoId) && pdfNames.has(e.pdfId))
    return { nodes: [...videoNodes, ...pdfNodes], edges: validEdges }
  }, [chapters, ledger, centerTasks, pdfsOf, wikiScope, course, courses, taskCourseMap])

  // ── 自动布局：双列 + barycenter 排序减少连线交叉 ──
  const layout = useMemo(() => {
    let videos = nodes.filter(n => n.side === 'video')
    let pdfs = nodes.filter(n => n.side === 'pdf')
    const edgeSet = edges
    for (let pass = 0; pass < 3; pass++) {
      const vPos = new Map(videos.map((n, i) => [n.id, i] as const))
      pdfs = [...pdfs].sort((a, b) => {
        const bary = (n: BoardNode, pos: Map<string, number>, fallback: number) => {
          const idx = edgeSet
            .filter(e => e.pdfId === n.id)
            .map(e => pos.get(e.videoId))
            .filter((x): x is number => x !== undefined)
          return idx.length ? idx.reduce((s, x) => s + x, 0) / idx.length : fallback
        }
        return bary(a, vPos, videos.length) - bary(b, vPos, videos.length)
      })
      const pPos = new Map(pdfs.map((n, i) => [n.id, i] as const))
      videos = [...videos].sort((a, b) => {
        const bary = (n: BoardNode, pos: Map<string, number>, fallback: number) => {
          const idx = edgeSet
            .filter(e => e.videoId === n.id)
            .map(e => pos.get(e.pdfId))
            .filter((x): x is number => x !== undefined)
          return idx.length ? idx.reduce((s, x) => s + x, 0) / idx.length : fallback
        }
        return bary(a, pPos, pdfs.length) - bary(b, pPos, pdfs.length)
      })
    }
    const pos = new Map<string, { x: number; y: number }>()
    videos.forEach((n, i) => pos.set(n.id, { x: COL_VIDEO_X, y: TOP_PAD + i * ROW_GAP }))
    pdfs.forEach((n, i) => pos.set(n.id, { x: COL_PDF_X, y: TOP_PAD + i * ROW_GAP }))
    // 用户拖拽过的位置覆盖自动布局（仅覆盖仍存在的节点）
    for (const [id, p] of Object.entries(savedPos)) {
      if (pos.has(id) && p && typeof p.x === 'number' && typeof p.y === 'number') pos.set(id, p)
    }
    let maxX = COL_PDF_X + NODE_W
    let maxY = TOP_PAD
    pos.forEach(p => {
      maxX = Math.max(maxX, p.x + NODE_W)
      maxY = Math.max(maxY, p.y + NODE_H)
    })
    const contentW = maxX + 40
    const contentH = Math.max(TOP_PAD + Math.max(videos.length, pdfs.length) * ROW_GAP + 30, maxY + 30)
    return { videos, pdfs, pos, contentW, contentH }
  }, [nodes, edges, savedPos])

  // 拖拽悬停命中的对侧节点（高亮提示落点）
  const dragTargetId = useMemo(() => {
    if (!linkDrag) return null
    const pool = linkDrag.fromSide === 'video' ? layout.pdfs : layout.videos
    const hit = pool.find(n => {
      const p = layout.pos.get(n.id)
      return (
        p &&
        linkDrag.x >= p.x &&
        linkDrag.x <= p.x + NODE_W &&
        linkDrag.y >= p.y &&
        linkDrag.y <= p.y + NODE_H
      )
    })
    return hit?.id || null
  }, [linkDrag, layout])

  const resetView = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const cw = el.clientWidth
    const ch = el.clientHeight
    const k = Math.min(cw / layout.contentW, ch / layout.contentH, 1)
    setView({ x: (cw - layout.contentW * k) / 2, y: 12, k })
  }, [layout.contentW, layout.contentH])

  // 数据/课程变化后自适应视图（首次打开、切课程、节点数变化）；
  // 不依赖 resetView identity：拖拽改边界时不应重置视图
  useEffect(() => {
    resetView()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [course, nodes.length])

  // 滚轮缩放（native listener 才能 preventDefault，React onWheel 是 passive）
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      const v = viewRef.current
      const factor = Math.exp(-e.deltaY * 0.0012)
      const k = Math.max(0.25, Math.min(3, v.k * factor))
      const scale = k / v.k
      setView({ k, x: cx - (cx - v.x) * scale, y: cy - (cy - v.y) * scale })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const zoomBy = (factor: number) => {
    const el = containerRef.current
    if (!el) return
    const cx = el.clientWidth / 2
    const cy = el.clientHeight / 2
    const v = viewRef.current
    const k = Math.max(0.25, Math.min(3, v.k * factor))
    const scale = k / v.k
    setView({ k, x: cx - (cx - v.x) * scale, y: cy - (cy - v.y) * scale })
  }

  const selected = nodes.find(n => n.id === selectedId) || null
  const orphanCount = nodes.filter(n => n.orphan).length
  const failedCount = nodes.filter(n => n.state === 'ingest_failed' || n.state === 'failed').length

  const edgeFailed = (e: BoardEdge) => {
    const v = nodes.find(n => n.id === e.videoId)
    const p = nodes.find(n => n.id === e.pdfId)
    return v?.state === 'ingest_failed' || p?.state === 'failed'
  }

  // ── 搜索 + 状态过滤：未命中节点淡出（两条件 AND）──
  const isActiveNode = (n: BoardNode) =>
    n.side === 'pdf'
      ? n.state === 'ingesting'
      : centerTasks.some(
          c => c.kind === 'video' && c.id === n.id && (c.status === 'running' || c.status === 'paused' || c.status === 'queued'),
        )

  const filterCounts = useMemo(
    () => ({
      isolated: nodes.filter(n => n.orphan).length,
      failed: nodes.filter(n => n.state === 'ingest_failed' || n.state === 'failed').length,
      active: nodes.filter(isActiveNode).length,
      replaced: nodes.filter(n => n.state === 'video_replaced').length,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nodes, centerTasks],
  )

  const dimmedIds = useMemo(() => {
    const q = query.trim().toLowerCase()
    const pass = (n: BoardNode) => {
      if (q && !n.label.toLowerCase().includes(q)) return false
      switch (statusFilter) {
        case 'isolated':
          return n.orphan
        case 'failed':
          return n.state === 'ingest_failed' || n.state === 'failed'
        case 'active':
          return isActiveNode(n)
        case 'replaced':
          return n.state === 'video_replaced'
        default:
          return true
      }
    }
    return new Set(nodes.filter(n => !pass(n)).map(n => n.id))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, query, statusFilter, centerTasks])

  const matchCount = nodes.length - dimmedIds.size

  /** 节点中心对齐容器中心（沿用当前缩放） */
  const centerOnNode = (id: string) => {
    const el = containerRef.current
    const p = layout.pos.get(id)
    if (!el || !p) return
    const v = viewRef.current
    setView({
      ...v,
      x: el.clientWidth / 2 - (p.x + NODE_W / 2) * v.k,
      y: el.clientHeight / 2 - (p.y + NODE_H / 2) * v.k,
    })
  }

  const locateFirstMatch = () => {
    const hit = nodes.find(n => !dimmedIds.has(n.id))
    if (!hit) {
      toast('无命中节点：请调整关键词或过滤条件')
      return
    }
    centerOnNode(hit.id)
    setSelectedId(hit.id)
  }

  // 已清理任务兜底：台账终态但任务中心无记录 → 看板内直接重新提交
  const selectedCleaned = useMemo(() => {
    if (!selected || !isAdmin || !centerLoaded) return false
    const hasWikiTitle = (title: string) =>
      centerTasks.some(c => c.kind === 'wiki' && normWs(c.title || '') === normWs(title))
    if (selected.side === 'video') {
      const hasVideo = centerTasks.some(c => c.kind === 'video' && c.id === selected.id)
      return (
        !hasVideo &&
        !hasWikiTitle(`视频笔记-${selected.label}`) &&
        (selected.state === 'ingested' ||
          selected.state === 'ingest_failed' ||
          selected.state === 'note_ready')
      )
    }
    const item = ledger.find(i => i.kind === 'courseware' && i.name === selected.id)
    const terminal = item?.status === 'done' || item?.status === 'failed'
    return terminal && !hasWikiTitle(selected.id)
  }, [selected, isAdmin, centerLoaded, centerTasks, ledger])

  const handleResubmit = async () => {
    if (!selected || resubmitBusy) return
    const headers = {
      'Content-Type': 'application/json',
      ...useAuthStore.getState().getAuthHeaders(),
    }
    if (selected.side === 'pdf') {
      if (!window.confirm(`重新摄入《${selected.label}》？将强制重跑（绕过重复跳过）。`)) return
      setResubmitBusy(true)
      try {
        const item = ledger.find(i => i.kind === 'courseware' && i.name === selected.id)
        const targetCourse = course === ALL_COURSES ? item?.course || 'kcsm' : course
        const res = await fetch(`${apiBase}/api/ext/wiki/ingest-staged`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ filenames: [selected.id], course: targetCourse, force: true }),
        })
        const d = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(d.detail || res.statusText || `HTTP ${res.status}`)
        toast.success('已重新提交摄入，可在任务中心跟踪进度')
        void fetchAll(true)
      } catch (err) {
        toast.error(`重新摄入失败：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setResubmitBusy(false)
      }
      return
    }
    // 视频节点：本地笔记内容重新入库（与自动入库入口同口径）
    const t = tasks.find(x => x.id === selected.id)
    const content = extractMarkdownText(t?.markdown)
    if (content.length < 10) {
      toast.error('本地无有效笔记内容，请先在笔记页打开该章节后再重新入库')
      return
    }
    const cid = taskCourseMap[selected.id]
    const resolved = cid && courses.some(c => c.id === cid) ? cid : courses[0]?.id || 'kcsm'
    const videoCourse = courses.find(c => c.id === resolved)?.name || course
    setResubmitBusy(true)
    try {
      const res = await fetch(`${apiBase}/api/ext/wiki/ingest-note`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: selected.label, content, course: videoCourse }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.detail || res.statusText || `HTTP ${res.status}`)
      toast.success('已重新提交入库，可在任务中心跟踪进度')
      void fetchAll(true)
    } catch (err) {
      toast.error(`重新入库失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setResubmitBusy(false)
    }
  }

  // Delete 直接解绑选中连线 / Esc 取消选中（输入框与输入法组合期间忽略）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (
        t &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      )
        return
      if (e.isComposing) return
      if (e.key === 'Escape') {
        setSelectedEdge(null)
        setConfirmUnbind(false)
        setSelectedId(null)
        return
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && editMode && isAdmin && selectedEdge) {
        e.preventDefault()
        const edge = selectedEdge
        setSelectedEdge(null)
        setConfirmUnbind(false)
        void doUnbind(edge.videoId, edge.pdfId)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editMode, isAdmin, selectedEdge, doUnbind])

  // ── 替换入口：内容哈希相同直接跳过，不同才走替换流程 ──
  const pickFile = (accept: string, onPick: (file: File) => void) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.onchange = () => {
      const file = input.files?.[0]
      input.value = ''
      if (file) onPick(file)
    }
    input.click()
  }

  const handleReplaceVideo = () => {
    if (!selected || selected.side !== 'video' || replaceBusy) return
    const taskId = selected.id
    pickFile('video/*', async file => {
      setReplaceBusy(true)
      try {
        const res: any = await replaceVideoApi(taskId, file)
        if (res?.skipped) {
          toast('视频内容与原文件相同，已跳过替换')
          return
        }
        const t = useTaskStore.getState().tasks.find(x => x.id === taskId)
        useTaskStore.getState().updateTaskContent(taskId, {
          formData: { ...t?.formData, video_url: res?.video_url || t?.formData?.video_url },
          audioMeta: {
            ...t?.audioMeta,
            title: res?.display_name || t?.audioMeta?.title,
            video_id: res?.display_name || t?.audioMeta?.video_id,
          },
        } as any)
        useTaskStore.getState().markVideoReplaced(taskId, res?.video_replaced_at)
        toast.success('视频已替换，笔记待重新生成')
        void fetchAll(true)
      } catch (e: any) {
        toast.error(e?.detail || e?.msg || '替换视频失败')
      } finally {
        setReplaceBusy(false)
      }
    })
  }

  const handleReplacePdf = () => {
    if (!selected || selected.side !== 'pdf' || replaceBusy) return
    const oldName = selected.id
    const item = ledger.find(i => i.kind === 'courseware' && i.name === oldName)
    const targetCourse = course === ALL_COURSES ? item?.course || 'kcsm' : course
    pickFile('.pdf,.pptx,.md,.txt', async file => {
      setReplaceBusy(true)
      try {
        const res: any = await replacePdfAssetApi(oldName, file, targetCourse)
        if (res?.skipped) {
          toast('课件内容与原文件相同，已跳过替换')
          return
        }
        const saved = res?.pdf_filename || oldName
        if (saved !== oldName) {
          // 资产级替换：DB 绑定后端已 remap，本地全部绑定跟随迁移
          const tids = new Set([...Object.keys(chapterPdfsMap), ...Object.keys(chapterPdfMap)])
          for (const tid of tids) {
            if (pdfsOf(tid).includes(oldName)) {
              unbindChapterPdf(tid, oldName)
              bindChapterPdf(tid, saved)
            }
          }
          if (selectedId === oldName) setSelectedId(saved)
        }
        toast.success(`课件已替换为《${saved}》，正在后台摄入`)
        void fetchAll(true)
      } catch (e: any) {
        toast.error(e?.detail || e?.msg || '替换课件失败')
      } finally {
        setReplaceBusy(false)
      }
    })
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div className="flex h-full max-h-[860px] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card shadow-xl">
        {/* Header */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 dark:border-border px-4 py-2.5">
          <Activity className="h-4 w-4 text-violet-600 dark:text-violet-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-foreground">视频 ↔ 课件关联看板</h2>
          <select
            value={course}
            onChange={e => {
              setCourse(e.target.value)
              setSelectedId(null)
            }}
            className="rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-xs text-slate-700 dark:text-foreground focus:outline-none focus:ring-2 focus:ring-violet-300"
            title="切换课程查看绑定全貌"
          >
            {wikiScope === 'global' && <option value={ALL_COURSES}>全部课程</option>}
            {courses.map(c => (
              <option key={c.id} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <span className="text-[11px] text-slate-500 dark:text-muted-foreground">
            {layout.videos.length} 节视频 · {layout.pdfs.length} 份课件 · {edges.length} 条绑定
            {orphanCount > 0 && <span className="ml-1 text-amber-600 dark:text-amber-400">· {orphanCount} 个孤立</span>}
            {failedCount > 0 && <span className="ml-1 text-red-600 dark:text-red-400">· {failedCount} 个失败</span>}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {isAdmin && (
              <button
                type="button"
                onClick={() => {
                  setEditMode(v => !v)
                  setSelectedEdge(null)
                  setConfirmUnbind(false)
                  setLinkDrag(null)
                }}
                title={editMode ? '退出编辑关联模式' : '进入编辑关联模式：拖拽建立绑定 / 点击连线解除'}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors ${
                  editMode
                    ? 'bg-violet-600 text-white hover:bg-violet-700'
                    : 'border border-slate-200 dark:border-border text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent'
                }`}
              >
                <Pencil className="h-3.5 w-3.5" />
                编辑关联
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setSavedPos({})
                try {
                  localStorage.removeItem(posStorageKey(course))
                } catch {
                  // 隐私模式等写入受限场景忽略
                }
              }}
              title="清除当前课程的拖拽位置，恢复自动布局"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => zoomBy(1.25)}
              title="放大"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => zoomBy(0.8)}
              title="缩小"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={resetView}
              title="重置视图（自适应画布）"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <Maximize className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => fetchAll(true)}
              title="刷新绑定与摄入状态"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭看板"
              className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 搜索定位 + 状态过滤：未命中节点淡出，Enter/定位按钮居中首个命中 */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-200 dark:border-border bg-slate-50/60 dark:bg-background/60 px-4 py-1.5">
          <div className="flex items-center gap-1 rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1">
            <Search className="h-3 w-3 text-slate-400 dark:text-muted-foreground" />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') locateFirstMatch()
              }}
              placeholder="搜索节点，Enter 定位"
              className="w-40 bg-transparent text-[11px] text-slate-700 dark:text-foreground outline-none placeholder:text-slate-400 dark:placeholder:text-muted-foreground"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="text-slate-400 dark:text-muted-foreground hover:text-slate-600 dark:hover:text-muted-foreground"
                title="清除关键词"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          {(
            [
              ['all', '全部', nodes.length],
              ['isolated', '孤立', filterCounts.isolated],
              ['failed', '失败', filterCounts.failed],
              ['active', '进行中', filterCounts.active],
              ['replaced', '已替换', filterCounts.replaced],
            ] as const
          ).map(([k, label, count]) => (
            <button
              key={k}
              type="button"
              onClick={() => setStatusFilter(k)}
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                statusFilter === k
                  ? 'border-violet-600 bg-violet-600 text-white'
                  : 'border-slate-200 dark:border-border bg-white dark:bg-card text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent'
              }`}
            >
              {label} {count}
            </button>
          ))}
          {(query || statusFilter !== 'all') && (
            <span className="text-[10px] text-slate-500 dark:text-muted-foreground">{matchCount} 命中</span>
          )}
          <button
            type="button"
            onClick={locateFirstMatch}
            title="居中并选中首个命中节点"
            className="ml-auto rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent"
          >
            定位
          </button>
        </div>

        {/* 编辑态视觉提示：与只读态明确区分 */}
        {editMode && isAdmin && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-4 py-1.5 text-[11px] text-violet-700 dark:text-violet-400">
            <Pencil className="h-3 w-3 shrink-0" />
            <span>
              编辑关联模式：节点可自由拖拽布局；从节点边缘连接点拖到对侧节点建立绑定；点击连线选中后可解除（Delete 快捷解绑 · Esc 取消）；详情面板支持勾选多选。
            </span>
            <button
              type="button"
              onClick={() => {
                setEditMode(false)
                setSelectedEdge(null)
                setConfirmUnbind(false)
                setLinkDrag(null)
              }}
              className="ml-auto rounded border border-violet-300 dark:border-violet-500/30 bg-white dark:bg-card px-2 py-0.5 font-medium hover:bg-violet-100 dark:hover:bg-violet-500/10"
            >
              退出编辑
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1">
          {/* 画布 */}
          <div
            ref={containerRef}
            className="relative min-w-0 flex-1 cursor-grab touch-none overflow-hidden bg-slate-50 dark:bg-background active:cursor-grabbing"
            onPointerDown={e => {
              // 确认条按钮等交互元素：不平移不捕获，否则 click 被指针捕获吞掉
              if ((e.target as Element).closest('button, input, select, a')) return
              panRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                baseX: viewRef.current.x,
                baseY: viewRef.current.y,
              }
              ;(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId)
            }}
            onPointerMove={e => {
              const nd = nodeDragRef.current
              if (nd) {
                const k = viewRef.current.k || 1
                const dx = (e.clientX - nd.startX) / k
                const dy = (e.clientY - nd.startY) / k
                if (Math.hypot(e.clientX - nd.startX, e.clientY - nd.startY) > 3) nd.moved = true
                setSavedPos(prev => ({ ...prev, [nd.id]: { x: nd.baseX + dx, y: nd.baseY + dy } }))
                return
              }
              const d = linkDragRef.current
              if (d) {
                const pt = toContent(e.clientX, e.clientY)
                setLinkDrag({ ...d, x: pt.x, y: pt.y })
                return
              }
              const p = panRef.current
              if (!p) return
              setView(v => ({ ...v, x: p.baseX + (e.clientX - p.startX), y: p.baseY + (e.clientY - p.startY) }))
            }}
            onPointerUp={e => {
              const nd = nodeDragRef.current
              if (nd) {
                nodeDragRef.current = null
                if (nd.moved) {
                  suppressClickRef.current = true
                  try {
                    localStorage.setItem(posStorageKey(course), JSON.stringify(savedPosRef.current))
                  } catch {
                    // 写入受限忽略：本次会话内位置仍生效
                  }
                }
                return
              }
              const d = linkDragRef.current
              if (d) {
                setLinkDrag(null)
                // 位移极小视为点击（连接点上的选中入口）
                const moved = Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY)
                if (moved < 4) {
                  setSelectedId(prev => (prev === d.fromId ? null : d.fromId))
                  return
                }
                const pt = toContent(e.clientX, e.clientY)
                const pool = d.fromSide === 'video' ? layout.pdfs : layout.videos
                const target = pool.find(n => {
                  const p = layout.pos.get(n.id)
                  return (
                    p &&
                    pt.x >= p.x &&
                    pt.x <= p.x + NODE_W &&
                    pt.y >= p.y &&
                    pt.y <= p.y + NODE_H
                  )
                })
                if (target) {
                  const videoId = d.fromSide === 'video' ? d.fromId : target.id
                  const pdfId = d.fromSide === 'video' ? target.id : d.fromId
                  void doBind(videoId, pdfId)
                }
                return
              }
              panRef.current = null
            }}
            onPointerCancel={() => {
              panRef.current = null
              nodeDragRef.current = null
              setLinkDrag(null)
            }}
          >
            {nodes.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-slate-400 dark:text-muted-foreground">
                <Activity className="h-8 w-8 text-slate-300 dark:text-muted-foreground" />
                <p>当前课程还没有视频章节或课件</p>
                <p>先在「课程与章节」上传视频 / 课件并生成课程</p>
              </div>
            ) : (
              <svg className="h-full w-full select-none" role="img" aria-label="视频与课件绑定关系图">
                <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
                  {/* 列标题 */}
                  <text x={COL_VIDEO_X + NODE_W / 2} y={30} textAnchor="middle" fontSize={13} fontWeight={600} style={{ fill: 'var(--board-col-header)' }}>
                    视频（章节）
                  </text>
                  <text x={COL_PDF_X + NODE_W / 2} y={30} textAnchor="middle" fontSize={13} fontWeight={600} style={{ fill: 'var(--board-col-header)' }}>
                    课件（PDF）
                  </text>

                  {/* 连线（先画线再画节点，节点覆盖线端） */}
                  {edges.map(e => {
                    const a = layout.pos.get(e.videoId)
                    const b = layout.pos.get(e.pdfId)
                    if (!a || !b) return null
                    const x1 = a.x + NODE_W
                    const y1 = a.y + NODE_H / 2
                    const x2 = b.x
                    const y2 = b.y + NODE_H / 2
                    const mx = (x1 + x2) / 2
                    const highlighted = selectedId === e.videoId || selectedId === e.pdfId
                    const failed = edgeFailed(e)
                    const isSelectedEdge =
                      selectedEdge?.videoId === e.videoId && selectedEdge?.pdfId === e.pdfId
                    const d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
                    return (
                      <React.Fragment key={`${e.videoId}::${e.pdfId}`}>
                        <path
                          d={d}
                          fill="none"
                          style={{
                            stroke: isSelectedEdge
                              ? 'var(--board-edge-selected)'
                              : failed
                                ? 'var(--board-danger-stroke)'
                                : highlighted
                                  ? 'var(--board-select-stroke)'
                                  : 'var(--board-violet-stroke)',
                          }}
                          strokeWidth={isSelectedEdge ? 3 : highlighted ? 2.5 : 1.5}
                          opacity={
                            dimmedIds.has(e.videoId) || dimmedIds.has(e.pdfId)
                              ? 0.15
                              : selectedId && !highlighted && !isSelectedEdge
                                ? 0.3
                                : 0.9
                          }
                        />
                        {/* 编辑态加宽透明热区：点击连线选中（与节点/平移手势隔离） */}
                        {editMode && (
                          <path
                            d={d}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={14}
                            style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                            onPointerDown={ev => ev.stopPropagation()}
                            onClick={() => {
                              setSelectedEdge(e)
                              setConfirmUnbind(false)
                              setSelectedId(null)
                            }}
                          />
                        )}
                      </React.Fragment>
                    )
                  })}

                  {/* 节点 */}
                  {nodes.map(n => {
                    const p = layout.pos.get(n.id)
                    if (!p) return null
                    const meta = nodeMeta(n)
                    const isSel = selectedId === n.id
                    const isFailed = n.state === 'ingest_failed' || n.state === 'failed'
                    return (
                      <g
                        key={`${n.side}:${n.id}`}
                        transform={`translate(${p.x},${p.y})`}
                        opacity={dimmedIds.has(n.id) ? 0.25 : 1}
                        className="cursor-move"
                        onPointerDown={e => {
                          e.stopPropagation()
                          // body 拖拽=移动节点（只读/编辑态均可）；连线走边缘连接点
                          nodeDragRef.current = {
                            id: n.id,
                            startX: e.clientX,
                            startY: e.clientY,
                            baseX: p.x,
                            baseY: p.y,
                            moved: false,
                          }
                          containerRef.current?.setPointerCapture(e.pointerId)
                        }}
                        onClick={() => {
                          if (suppressClickRef.current) {
                            suppressClickRef.current = false
                            return
                          }
                          setSelectedId(isSel ? null : n.id)
                        }}
                      >
                        <rect
                          width={NODE_W}
                          height={NODE_H}
                          rx={10}
                          style={{
                            fill: meta.fill,
                            stroke: dragTargetId === n.id || isSel ? 'var(--board-select-stroke)' : meta.stroke,
                          }}
                          strokeWidth={dragTargetId === n.id || isSel ? 2.5 : isFailed ? 2 : 1.2}
                          strokeDasharray={dragTargetId === n.id ? '5 3' : undefined}
                        />
                        {/* 类型图标位（用简单图形区分视频/课件） */}
                        <circle cx={16} cy={NODE_H / 2} r={5} style={{ fill: meta.stroke }} />
                        <text x={30} y={22} fontSize={11.5} fontWeight={600} style={{ fill: 'var(--board-node-title)' }}>
                          {truncateLabel(n.label)}
                        </text>
                        <text x={30} y={40} fontSize={10} style={{ fill: meta.text }}>
                          {n.stateLabel}
                          {n.orphan ? ' · 孤立' : ''}
                        </text>
                        {n.orphan && (
                          <g transform={`translate(${NODE_W - 40}, 8)`}>
                            <rect width={32} height={16} rx={8} fill="#fef3c7" stroke="#fcd34d" strokeWidth={0.8} />
                            <text x={16} y={11.5} textAnchor="middle" fontSize={9} fill="#b45309">
                              孤立
                            </text>
                          </g>
                        )}
                        {isFailed && (
                          <g transform={`translate(${NODE_W - 18}, ${NODE_H - 18})`}>
                            <circle cx={7} cy={7} r={7} fill="#ef4444" />
                            <text x={7} y={11} textAnchor="middle" fontSize={10} fontWeight={700} fill="#fff">
                              !
                            </text>
                          </g>
                        )}
                        <title>{`${n.label}\n${n.stateLabel}${n.detail ? `\n${n.detail}` : ''}`}</title>
                        {/* 编辑态连接点：从圆点拖出连线到对侧节点=建立真实绑定 */}
                        {editMode && isAdmin && (
                          <circle
                            cx={n.side === 'video' ? NODE_W : 0}
                            cy={NODE_H / 2}
                            r={6}
                            fill="#7c3aed"
                            stroke="#fff"
                            strokeWidth={1.5}
                            className="cursor-crosshair"
                            onPointerDown={e => {
                              e.stopPropagation()
                              const pt = toContent(e.clientX, e.clientY)
                              setLinkDrag({
                                fromId: n.id,
                                fromSide: n.side,
                                x: pt.x,
                                y: pt.y,
                                startClientX: e.clientX,
                                startClientY: e.clientY,
                              })
                              containerRef.current?.setPointerCapture(e.pointerId)
                            }}
                            onClick={e => e.stopPropagation()}
                          />
                        )}
                      </g>
                    )
                  })}

                  {/* 连线拖拽临时线（编辑态） */}
                  {linkDrag &&
                    (() => {
                      const a = layout.pos.get(linkDrag.fromId)
                      if (!a) return null
                      const sx = linkDrag.fromSide === 'video' ? a.x + NODE_W : a.x
                      return (
                        <path
                          d={`M ${sx} ${a.y + NODE_H / 2} L ${linkDrag.x} ${linkDrag.y}`}
                          fill="none"
                          style={{ stroke: 'var(--board-select-stroke)' }}
                          strokeWidth={2}
                          strokeDasharray="6 4"
                        />
                      )
                    })()}
                </g>
              </svg>
            )}

            {/* 连线选中确认条：二次确认后才真正解绑 */}
            {selectedEdge && editMode && (
              <div className="absolute left-1/2 top-2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-violet-200 dark:border-violet-500/30 bg-white dark:bg-card px-3 py-2 text-xs shadow-md">
                <Link2 className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                <span
                  className="max-w-[280px] truncate text-slate-700 dark:text-foreground"
                  title={`${selectedEdge.videoId} ↔ ${selectedEdge.pdfId}`}
                >
                  {nodes.find(n => n.id === selectedEdge.videoId)?.label || selectedEdge.videoId}
                  {' ↔ '}
                  {nodes.find(n => n.id === selectedEdge.pdfId)?.label || selectedEdge.pdfId}
                </span>
                {confirmUnbind ? (
                  <>
                    <span className="font-medium text-red-600 dark:text-red-400">确认解除该条关联？</span>
                    <button
                      type="button"
                      onClick={() => {
                        const edge = selectedEdge
                        setSelectedEdge(null)
                        setConfirmUnbind(false)
                        void doUnbind(edge.videoId, edge.pdfId)
                      }}
                      className="rounded-md bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-700"
                    >
                      确认解除
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmUnbind(false)}
                      className="rounded-md border border-slate-200 dark:border-border px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent"
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirmUnbind(true)}
                      className="rounded-md border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] font-medium text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-500/10"
                    >
                      解除绑定
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedEdge(null)}
                      className="rounded-md border border-slate-200 dark:border-border px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent"
                    >
                      取消
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-white/85 dark:bg-card/85 px-2 py-1 text-[10px] text-slate-400 dark:text-muted-foreground">
              {editMode
                ? '编辑态：拖节点自由布局 · 连接点拖到对侧节点建绑定 · 点击连线解除（Delete 快捷解绑 · Esc 取消） · 空白处拖拽平移'
                : '拖节点自由布局 · 空白处拖拽平移 · 滚轮缩放 · 点击节点查看详情'}
            </div>
          </div>

          {/* 详情面板 */}
          {selected && (
            <div className="w-72 shrink-0 overflow-y-auto border-l border-slate-200 dark:border-border bg-white dark:bg-card p-3 text-xs">
              <div className="mb-2 flex items-start justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 font-semibold text-slate-800 dark:text-foreground">
                  {selected.side === 'video' ? (
                    <Video className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span className="break-all">{selected.label}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  className="shrink-0 rounded p-1 text-slate-400 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
                  title="关闭详情"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                <span
                  className="rounded border px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: nodeMeta(selected).fill,
                    borderColor: nodeMeta(selected).stroke,
                    color: nodeMeta(selected).text,
                  }}
                >
                  {selected.stateLabel}
                </span>
                {selected.orphan && (
                  <span className="rounded border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                    孤立：{selected.side === 'video' ? '未绑定任何课件' : '未绑定任何视频'}
                  </span>
                )}
              </div>

              {selected.detail && (
                <div
                  className={`mb-2 rounded-md border px-2 py-1.5 text-[11px] leading-4 ${
                    selected.state === 'ingest_failed' || selected.state === 'failed'
                      ? 'border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400'
                      : 'border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400'
                  }`}
                >
                  {(selected.state === 'ingest_failed' || selected.state === 'failed') && (
                    <span className="mb-0.5 flex items-center gap-1 font-semibold">
                      <AlertCircle className="h-3 w-3" /> 失败原因（后端记录）
                    </span>
                  )}
                  <span className="whitespace-pre-wrap break-words">{selected.detail}</span>
                </div>
              )}

              {selectedCleaned && (
                <div className="mb-2 rounded-md border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-2 py-1.5 text-[11px] leading-4 text-amber-800 dark:text-amber-400">
                  <span className="mb-0.5 flex items-center gap-1 font-semibold">
                    <AlertCircle className="h-3 w-3" /> 任务中心记录已被清理
                  </span>
                  绑定与台账不受影响，可在此直接重新提交。
                  <button
                    type="button"
                    disabled={resubmitBusy}
                    onClick={() => void handleResubmit()}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-amber-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                  >
                    <RefreshCw className="h-3 w-3" />
                    {selected.side === 'pdf' ? '重新摄入' : '重新入库'}
                  </button>
                </div>
              )}

              <div className="mb-2">
                <p className="mb-1 font-medium text-slate-500 dark:text-muted-foreground">
                  {selected.side === 'video' ? '绑定的课件' : '绑定的视频'}（{selected.links.length}）
                  {editMode && isAdmin && (
                    <span className="ml-1 font-normal text-violet-600 dark:text-violet-400">· 勾选即改绑</span>
                  )}
                </p>
                {editMode && isAdmin ? (
                  /* 编辑态：对端全集多选列表（拖拽不便时的等价入口）；
                     取消勾选走与连线解除同一条二次确认链路 */
                  <ul className="space-y-1">
                    {(selected.side === 'video' ? layout.pdfs : layout.videos).map(other => {
                      const checked = selected.links.includes(other.id)
                      const videoId = selected.side === 'video' ? selected.id : other.id
                      const pdfId = selected.side === 'video' ? other.id : selected.id
                      return (
                        <li key={other.id}>
                          <label className="flex cursor-pointer items-center gap-1.5 rounded bg-slate-50 dark:bg-background px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-violet-50 dark:hover:bg-violet-500/10">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                if (checked) {
                                  setSelectedEdge({ videoId, pdfId })
                                  setConfirmUnbind(true)
                                } else {
                                  void doBind(videoId, pdfId)
                                }
                              }}
                              className="h-3 w-3 shrink-0 cursor-pointer accent-violet-600"
                            />
                            <span className="truncate" title={other.label}>
                              {other.label}
                            </span>
                            <span className="ml-auto shrink-0 text-[10px] text-slate-400 dark:text-muted-foreground">
                              {other.stateLabel}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                    {(selected.side === 'video' ? layout.pdfs : layout.videos).length === 0 && (
                      <li className="text-[11px] text-slate-400 dark:text-muted-foreground">
                        当前课程暂无{selected.side === 'video' ? '课件' : '视频'}节点
                      </li>
                    )}
                  </ul>
                ) : selected.links.length === 0 ? (
                  <p className="text-[11px] text-slate-400 dark:text-muted-foreground">
                    暂无绑定，可在「课程与章节 → 配套 PDF」中补齐关联
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {selected.links.map(id => {
                      const other = nodes.find(n => n.id === id)
                      return (
                        <li key={id}>
                          <button
                            type="button"
                            onClick={() => setSelectedId(id)}
                            className="w-full truncate rounded bg-slate-50 dark:bg-background px-2 py-1 text-left text-[11px] text-slate-600 dark:text-muted-foreground hover:bg-violet-50 dark:hover:bg-violet-500/10 hover:text-violet-700 dark:hover:text-violet-400"
                            title={other?.label || id}
                          >
                            {other?.label || id}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                {isAdmin && (
                  <button
                    type="button"
                    disabled={replaceBusy}
                    onClick={selected.side === 'video' ? handleReplaceVideo : handleReplacePdf}
                    title={
                      selected.side === 'video'
                        ? '上传新视频：内容相同跳过，不同则替换并打待重生成标记'
                        : '上传新课件：内容相同跳过，不同则迁移全部绑定并重摄入'
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-2 py-1.5 text-[11px] font-medium text-violet-700 dark:text-violet-400 hover:bg-violet-100 dark:hover:bg-violet-500/10 disabled:opacity-50"
                  >
                    <Upload className="h-3 w-3" />
                    {selected.side === 'video' ? '替换视频' : '替换课件'}
                  </button>
                )}
                {selected.side === 'video' && selected.state === 'video_replaced' && isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      // 显式 task_id 重试绕过 dedup；成功后 updateTaskContent 自动清除替换标记
                      retryTask(selected.id)
                      toast.success('已提交重新生成，完成后自动清除替换标记')
                    }}
                    className="inline-flex items-center gap-1 rounded-md bg-orange-600 px-2 py-1.5 text-[11px] font-medium text-white hover:bg-orange-700"
                  >
                    <RefreshCw className="h-3 w-3" />
                    重新生成笔记
                  </button>
                )}
                {selected.sourcePage && (
                  <button
                    type="button"
                    onClick={() => onOpenPage(selected.sourcePage)}
                    className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2 py-1.5 text-[11px] font-medium text-white hover:bg-violet-700"
                  >
                    <ExternalLink className="h-3 w-3" />
                    打开来源词条 [[{selected.sourcePage}]]
                  </button>
                )}
                {/* 任务中心仅管理员：学员不展示跳转按钮（避免死按钮） */}
                {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    // 携带定位信息：任务中心自动切页签、滚动到目标行并高亮；
                    // 视频节点在入库相关状态（已入库/已生成未入库/入库失败）时
                    // 指明入库段；视频任务被清理时用「视频笔记-{章节}」标题兜底。
                    const detail =
                      selected.side === 'video'
                        ? {
                            taskId: selected.id,
                            taskTitle: `视频笔记-${selected.label}`,
                            segKind:
                              selected.state === 'note_ready' ||
                              selected.state === 'ingest_failed' ||
                              selected.state === 'ingested'
                                ? ('wiki' as const)
                                : ('video' as const),
                          }
                        : { taskTitle: selected.label }
                    window.dispatchEvent(
                      new CustomEvent('bilinote-open-task-center', { detail }),
                    )
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1.5 text-[11px] font-medium text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent"
                >
                  <Activity className="h-3 w-3" />
                  在任务中心查看 / 重试
                </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* 图例 */}
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200 dark:border-border bg-slate-50/70 dark:bg-background/70 px-4 py-2 text-[10px] text-slate-500 dark:text-muted-foreground">
          <span className="font-medium text-slate-600 dark:text-muted-foreground">视频状态:</span>
          {(Object.keys(VIDEO_STATE_META) as VideoState[]).map(k => (
            <span key={k} className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 rounded-sm border"
                style={{ backgroundColor: VIDEO_STATE_META[k].fill, borderColor: VIDEO_STATE_META[k].stroke }}
              />
              {VIDEO_STATE_META[k].label}
            </span>
          ))}
          <span className="ml-2 font-medium text-slate-600 dark:text-muted-foreground">课件状态:</span>
          {(Object.keys(PDF_STATE_META) as PdfState[]).map(k => (
            <span key={k} className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 rounded-sm border"
                style={{ backgroundColor: PDF_STATE_META[k].fill, borderColor: PDF_STATE_META[k].stroke }}
              />
              {PDF_STATE_META[k].label}
            </span>
          ))}
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-sm border border-amber-300 dark:border-amber-500/30 bg-amber-100 dark:bg-amber-500/10" />
            孤立（无绑定）
          </span>
          <span className="ml-auto">绑定以课程 N:M 绑定表为准 · 状态以后端台账与任务中心为准 · 每 5 秒自动刷新</span>
        </div>
      </div>
    </div>
  )
}

export default CourseBindingBoard