import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  X,
  Pause,
  Play,
  Ban,
  Download,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Loader2,
  Clock,
  Trash2,
  Power,
  Video,
  BookOpen,
  Database,
  Archive,
  Settings2,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuthStore } from '@/store/authStore'
import { useNotificationStore } from '@/store/notificationStore'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { pause_task, resume_task } from '@/services/note.ts'
import { restartBackendService } from '@/services/system'
import TaskStageBar from '@/components/ext/TaskStageBar'
import {
  videoStageInfo,
  wikiStageLabel,
  wikiIngestStageKey,
  WIKI_INGEST_STEPS,
  lintStageLabel,
  lintStageKey,
  LINT_STEPS,
} from '@/utils/taskProgress'
import {
  buildPipelineRows,
  isVideoNoteWikiTask,
  segStageLabel,
  type CenterTaskItem,
  type CenterTaskKind,
  type CenterTaskStatus,
} from '@/utils/taskPipeline'

export type { CenterTaskItem, CenterTaskKind, CenterTaskStatus }

type FilterKey = 'all' | 'video' | 'wiki' | 'kb' | 'backup'

// 「查看任务」精确跳转请求：入口事件携带 detail，打开后自动切页签、
// 滚动定位目标行并短暂高亮；segKind 指明流水线中的目标段（如入库段）。
interface TaskFocusRequest {
  taskId?: string
  taskTitle?: string
  segKind?: 'video' | 'wiki'
}

const FILTER_TABS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '视频' },
  { key: 'wiki', label: '课件Wiki' },
  { key: 'kb', label: '知识库' },
  { key: 'backup', label: '备份还原' },
]

// 状态筛选：每个分类页签通用，按聚合行整体状态过滤（不拆流水线段）。
// 口径：进行中=running/queued/paused；已完成=done+cancelled（终态）；已失败=failed。
type StatusFilter = 'all' | 'active' | 'done' | 'failed'

const STATUS_FILTERS: { key: StatusFilter; label: string; idle: string; active: string }[] = [
  {
    key: 'all',
    label: '全部状态',
    idle: 'bg-slate-100 dark:bg-muted text-slate-700 dark:text-foreground ring-1 ring-slate-200 dark:ring-border hover:bg-slate-200 dark:hover:bg-accent',
    active: 'bg-slate-800 text-white',
  },
  {
    key: 'active',
    label: '进行中',
    idle: 'bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400 ring-1 ring-blue-200 hover:bg-blue-100 dark:hover:bg-blue-500/10',
    active: 'bg-blue-600 text-white',
  },
  {
    key: 'done',
    label: '已完成',
    idle: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 ring-1 ring-emerald-200 hover:bg-emerald-100 dark:hover:bg-emerald-500/10',
    active: 'bg-emerald-600 text-white',
  },
  {
    key: 'failed',
    label: '已失败',
    idle: 'bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 ring-1 ring-red-200 hover:bg-red-100 dark:hover:bg-red-500/10',
    active: 'bg-red-600 text-white',
  },
]

const statusBucket = (s: CenterTaskStatus): Exclude<StatusFilter, 'all'> =>
  s === 'failed' ? 'failed' : s === 'done' || s === 'cancelled' ? 'done' : 'active'

const KIND_META: Record<
  CenterTaskKind,
  { label: string; badgeClass: string; icon: React.ComponentType<{ className?: string }> }
> = {
  video: { label: '视频笔记', badgeClass: 'bg-primary-light text-primary', icon: Video },
  wiki: { label: '课件 Wiki', badgeClass: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400', icon: BookOpen },
  kb: { label: '知识库', badgeClass: 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400', icon: Database },
  backup: { label: '备份还原', badgeClass: 'bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-400', icon: Archive },
  system: { label: '系统任务', badgeClass: 'bg-slate-100 dark:bg-muted text-slate-700 dark:text-foreground', icon: Settings2 },
}

const STATUS_META: Record<CenterTaskStatus, { label: string; className: string; barColor: string }> =
  {
    running: {
      label: '进行中',
      className: 'bg-primary-light text-primary',
      barColor: 'bg-primary',
    },
    queued: {
      label: '排队中',
      className: 'bg-slate-100 dark:bg-muted text-slate-600 dark:text-muted-foreground',
      barColor: 'bg-slate-400',
    },
    paused: {
      label: '已暂停',
      className: 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400',
      barColor: 'bg-amber-500',
    },
    done: {
      label: '已完成',
      className: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
      barColor: 'bg-emerald-500',
    },
    failed: {
      label: '失败',
      className: 'bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400',
      barColor: 'bg-red-500',
    },
    cancelled: {
      label: '已取消',
      className: 'bg-slate-100 dark:bg-muted text-slate-500 dark:text-muted-foreground',
      barColor: 'bg-slate-400',
    },
  }

// 状态组排序权重：活跃组（进行中/排队/已暂停）同权置顶——暂停↔继续只在组内
// 切换状态，不触发跨组移动，操作时目标行位置不变；失败次之，终态沉底，
// 避免已完成任务占满首屏导致找不到正在执行的任务。
const STATUS_RANK: Record<CenterTaskStatus, number> = {
  running: 0,
  queued: 0,
  paused: 0,
  failed: 1,
  done: 2,
  cancelled: 3,
}

// 按对象聚合的流水线行纯逻辑已抽到 utils/taskPipeline（无 React 依赖，可离线自测）：
// 视频生成与其「视频笔记-{章节}」入库任务合并为一行；课件按 (课程, 文件名) 去重取最新。
// 后端任务模型、断点落盘与暂停/继续/取消/重试端点全部不变。

export const BackgroundTaskCenterButton: React.FC<{ collapsed?: boolean }> = ({
  collapsed = false,
}) => {
  const [open, setOpen] = useState(false)
  // 定位态（看板跳转唤起）：提升到 z-70 盖住看板（z-60），关闭时复位
  const [elevated, setElevated] = useState(false)
  const closeCenter = () => {
    setOpen(false)
    setElevated(false)
  }
  const [tasks, setTasks] = useState<CenterTaskItem[]>([])
  const [activeCount, setActiveCount] = useState(0)
  const [filter, setFilter] = useState<FilterKey>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [loading, setLoading] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const localTasks = useTaskStore(state => state.tasks)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const courses = useCourseStore(state => state.courses)
  const prevTaskStatusRef = useRef<Map<string, CenterTaskStatus>>(new Map())
  const initializedRef = useRef(false)
  // 精确定位状态：focusScrolledRef 保证只滚动一次，3 秒轮询重渲染不反复跳动；
  // 高亮态（focusRowKey）存在时定位 effect 短路，不重置计时器。
  const focusRequestRef = useRef<TaskFocusRequest | null>(null)
  const focusScrolledRef = useRef(false)
  const focusTimerRef = useRef<number | null>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const [focusRowKey, setFocusRowKey] = useState<string | null>(null)
  const [focusSegId, setFocusSegId] = useState<string | null>(null)

  const apiBase = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

  const fetchCenterTasks = useCallback(
    async (showSpinner = false) => {
      if (showSpinner) setLoading(true)
      try {
        const res = await fetch(`${apiBase}/api/tasks/center`, {
          headers: useAuthStore.getState().getAuthHeaders(),
        })
        if (!res.ok) return
        const data = await res.json()
        const list: CenterTaskItem[] = Array.isArray(data?.tasks) ? data.tasks : []

        // 首次加载只建立状态快照，避免历史已完成任务重复弹窗/入消息中心
        if (initializedRef.current) {
          const prevMap = prevTaskStatusRef.current
          const notifyStore = useNotificationStore.getState()
          for (const t of list) {
            const prevStatus = prevMap.get(t.id)
            if (
              t.kind === 'wiki' &&
              t.status === 'done' &&
              prevMap.has(t.id) &&
              prevStatus !== 'done'
            ) {
              notifyStore.addNotification({
                kind: 'wiki',
                title: `课件摄入完成：${t.title}`,
                detail: t.message || '已完成 Wiki 词条编译与更新',
                course: t.course,
                taskId: t.id,
                dedupeKey: `wiki-done:${t.id}`,
              })
            }
            // 失败同样进消息中心（与成功同口径）：视频生成 / 课件摄入 / 视频笔记
            // 入库在失败转变时发红色通知带真因；视频笔记入库归视频页签约定。
            // dedupeKey 与 useTaskPolling 的 video-failed 共用，双通道不重复弹窗。
            if (
              t.status === 'failed' &&
              prevMap.has(t.id) &&
              prevStatus !== 'failed' &&
              (t.kind === 'video' || t.kind === 'wiki')
            ) {
              const isNote = isVideoNoteWikiTask(t)
              const noteTitle = t.title.trim().replace(/^视频笔记-/, '')
              notifyStore.addNotification({
                kind: t.kind === 'video' || isNote ? 'video' : 'wiki',
                failed: true,
                title:
                  t.kind === 'video'
                    ? `笔记生成失败：${t.title}`
                    : isNote
                      ? `笔记入库失败：${noteTitle}`
                      : `课件摄入失败：${t.title}`,
                detail: String(
                  t.extra?.error || t.message || '后端未记录失败原因，可在任务中心重试',
                ),
                course: t.course,
                taskId: t.id,
                dedupeKey: `${t.kind}-failed:${t.id}`,
              })
            }
          }
        } else {
          initializedRef.current = true
        }
        const nextMap = new Map<string, CenterTaskStatus>()
        for (const t of list) nextMap.set(t.id, t.status)
        prevTaskStatusRef.current = nextMap

        // 锁定已见任务的相对位置：后端按 updated_at/状态组排序，进度刷新会改变
        // 排序键，直接 setTasks 会让卡片跳来跳去。这里只更新状态不重排，
        // 新任务按后端顺序插到最前；状态组间的先后由行层 STATUS_RANK 稳定排序决定。
        setTasks(prev => {
          if (!prev.length) return list
          const pos = new Map(prev.map((t, i) => [t.id, i] as const))
          const kept = list.filter(t => pos.has(t.id))
          kept.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0))
          const fresh = list.filter(t => !pos.has(t.id))
          return [...fresh, ...kept]
        })
        const count =
          typeof data?.active_count === 'number'
            ? data.active_count
            : list.filter(
                t => t.status === 'running' || t.status === 'queued' || t.status === 'paused',
              ).length
        setActiveCount(count)
      } catch {
        // 静默忽略轮询网络抖动
      } finally {
        if (showSpinner) setLoading(false)
      }
    },
    [apiBase],
  )

  // 本机章节标题表：视频任务 id → 章节名，用于匹配「视频笔记-{章节}」入库任务
  const chapterTitleById = useMemo(
    () => new Map(localTasks.map(t => [t.id, extractChapterName(t)] as const)),
    [localTasks],
  )
  const courseNameOf = useCallback(
    (taskId: string) => courses.find(c => c.id === taskCourseMap[taskId])?.name || '',
    [courses, taskCourseMap],
  )

  // 本地 taskStore 视频任务并入唯一任务面板：center 未覆盖的任务（含前端
  // 本地排队态）合成视频行补齐；已打队列清理标记的不复活。终态只保留最近
  // 3 小时（与原批量队列同口径）。顺序沿用 store（新任务在前），center
  // 任务保持轮询锁序，两段拼接后进度刷新不跳动。
  const localExtraTasks = useMemo(() => {
    const centerIds = new Set(tasks.map(t => t.id))
    const cutoff = Date.now() - 3 * 60 * 60 * 1000
    const extras: CenterTaskItem[] = []
    for (const t of localTasks) {
      if (centerIds.has(t.id) || t.queueClearedAt) continue
      // 历史状态字符串含遗留拼写 FAILD，按字符串比较
      const st = String(t.status).toUpperCase()
      const terminal = st === 'SUCCESS' || st === 'FAILED' || st === 'FAILD'
      if (terminal) {
        const ts = t.createdAt ? new Date(t.createdAt).getTime() : 0
        if (ts < cutoff) continue
      }
      const status: CenterTaskStatus =
        st === 'SUCCESS'
          ? 'done'
          : st === 'FAILED' || st === 'FAILD'
            ? 'failed'
            : st === 'PAUSED'
              ? 'paused'
              : st === 'PENDING'
                ? 'queued'
                : 'running'
      extras.push({
        id: t.id,
        kind: 'video',
        title: extractChapterName(t) || t.audioMeta?.title || `任务 ${t.id.slice(0, 8)}`,
        course: courseNameOf(t.id),
        stage: status === 'failed' ? 'FAILED' : st,
        status,
        progress: status === 'failed' ? 100 : videoStageInfo(st).pct,
        created_at: t.createdAt,
        updated_at: t.createdAt,
        extra: { local: true },
      })
    }
    return extras
  }, [tasks, localTasks, courseNameOf])
  const mergedTasks = useMemo(() => [...localExtraTasks, ...tasks], [localExtraTasks, tasks])
  // 徽标合并口径：center 活跃数 + 本地未覆盖的未终态任务（进行中/排队/已暂停）
  const extraActiveCount = useMemo(
    () =>
      localExtraTasks.filter(
        t => t.status === 'running' || t.status === 'queued' || t.status === 'paused',
      ).length,
    [localExtraTasks],
  )
  const badgeActiveCount = activeCount + extraActiveCount

  // 初始拉取 + 监听全局事件
  useEffect(() => {
    fetchCenterTasks()
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<TaskFocusRequest | undefined>).detail
      if (detail && (detail.taskId || detail.taskTitle)) {
        focusRequestRef.current = detail
        focusScrolledRef.current = false
        setFocusRowKey(null)
        setFocusSegId(null)
        setElevated(true)
        if (focusTimerRef.current) {
          window.clearTimeout(focusTimerRef.current)
          focusTimerRef.current = null
        }
      }
      setOpen(true)
      fetchCenterTasks(true)
    }
    const onRefresh = () => {
      fetchCenterTasks()
    }
    // 旧「批量生成队列」入口事件保留为别名：打开任务中心并切视频页签
    const onOpenQueue = () => {
      setFilter('video')
      setOpen(true)
      fetchCenterTasks(true)
    }
    window.addEventListener('bilinote-open-task-center', onOpen)
    window.addEventListener('bilinote-refresh-task-center', onRefresh)
    window.addEventListener('bilinote-open-queue-panel', onOpenQueue)
    return () => {
      window.removeEventListener('bilinote-open-task-center', onOpen)
      window.removeEventListener('bilinote-refresh-task-center', onRefresh)
      window.removeEventListener('bilinote-open-queue-panel', onOpenQueue)
    }
  }, [fetchCenterTasks])

  // 有活跃任务（含本地未覆盖任务）或抽屉打开时每 3 秒轮询，空闲时 15 秒轻量检查
  useEffect(() => {
    const intervalMs = open || badgeActiveCount > 0 ? 3000 : 15000
    const timer = window.setInterval(() => {
      fetchCenterTasks()
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [open, badgeActiveCount, fetchCenterTasks])

  const filteredTasks = useMemo(() => {
    if (filter === 'all') return mergedTasks
    if (filter === 'backup') {
      return mergedTasks.filter(t => t.kind === 'backup' || t.kind === 'system')
    }
    if (filter === 'video') {
      return mergedTasks.filter(t => t.kind === 'video' || isVideoNoteWikiTask(t))
    }
    if (filter === 'wiki') {
      return mergedTasks.filter(t => t.kind === 'wiki' && !isVideoNoteWikiTask(t))
    }
    return mergedTasks.filter(t => t.kind === filter)
  }, [mergedTasks, filter])

  // 当前页签汇总：仅平均总进度（状态计数已由状态筛选 pill 承担，不再重复展示）
  const tabStats = useMemo(() => {
    const total = filteredTasks.length
    const pct = total
      ? Math.round(
          filteredTasks.reduce(
            (acc, t) =>
              acc +
              (t.status === 'failed' || t.status === 'cancelled'
                ? 100
                : Math.max(0, Math.min(100, t.progress || 0))),
            0,
          ) / total,
        )
      : 0
    return { total, pct }
  }, [filteredTasks])

  // 展示层聚合：行在首个成员位置输出；再按状态组稳定排序（组内保持锁定顺序，
  // 进度刷新与暂停/继续都不跳动；自然完成/失败时行随组移动沉底）。
  // 后端任务本身不删不改，批量操作/轮询/通知仍基于原始任务列表。
  const pipelineRows = useMemo(() => {
    const rows = buildPipelineRows(filteredTasks, chapterTitleById, courseNameOf)
    return rows.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status])
  }, [filteredTasks, chapterTitleById, courseNameOf])

  // 状态筛选作用于聚合后的行：视频+入库流水线保持完整不拆段；
  // 徽标计数与批量操作范围仍按分类全量（tabStats/pausableTasks 不变）。
  const statusCounts = useMemo(() => {
    const c: Record<StatusFilter, number> = { all: pipelineRows.length, active: 0, done: 0, failed: 0 }
    for (const r of pipelineRows) c[statusBucket(r.status)] += 1
    return c
  }, [pipelineRows])
  const visibleRows = useMemo(
    () =>
      statusFilter === 'all'
        ? pipelineRows
        : pipelineRows.filter(r => statusBucket(r.status) === statusFilter),
    [pipelineRows, statusFilter],
  )

  // 精确跳转定位：等首轮拉取完成后解析目标 → 切到所属页签（「视频笔记-」
  // 入库任务归视频页签，与 filteredTasks 既有约定一致）→ 滚动到行并高亮。
  // 目标不在列表（被 dismiss / 已清理）时明确提示，不静默无反应。
  useEffect(() => {
    const req = focusRequestRef.current
    if (!req || !open || loading || focusRowKey) return
    const norm = (s: string) => (s || '').trim()
    let target = req.taskId ? mergedTasks.find(t => t.id === req.taskId) : undefined
    if (!target && req.taskTitle) {
      target = mergedTasks.find(t => norm(t.title) === norm(req.taskTitle || ''))
    }
    if (!target) {
      focusRequestRef.current = null
      toast('未找到目标任务：可能已被忽略或清理，请在「全部」页签手动查找', { id: 'task-focus-missing' })
      return
    }
    const found = target
    const desired: FilterKey =
      found.kind === 'video' || isVideoNoteWikiTask(found)
        ? 'video'
        : found.kind === 'wiki'
          ? 'wiki'
          : found.kind === 'kb'
            ? 'kb'
            : 'backup'
    if (filter !== desired) {
      setFilter(desired)
      return
    }
    // 状态筛选可能把目标行藏掉，定位前重置为全部状态
    if (statusFilter !== 'all') {
      setStatusFilter('all')
      return
    }
    const row = pipelineRows.find(r => r.segments.some(s => s.id === found.id))
    if (!row) {
      focusRequestRef.current = null
      toast('目标任务未在当前列表展示，请切换「全部」页签查看', { id: 'task-focus-missing' })
      return
    }
    const seg = req.segKind ? row.segments.find(s => s.kind === req.segKind) : undefined
    if (req.segKind === 'wiki' && !seg) {
      toast('该笔记暂无入库任务记录：可能尚未提交入库或记录已被清理', { id: 'task-focus-missing' })
    }
    setFocusRowKey(row.key)
    setFocusSegId(seg?.id || null)
    const el = rowRefs.current.get(row.key)
    if (el && !focusScrolledRef.current) {
      focusScrolledRef.current = true
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => {
      setFocusRowKey(null)
      setFocusSegId(null)
      focusRequestRef.current = null
      focusScrolledRef.current = false
      focusTimerRef.current = null
    }, 2600)
  }, [open, loading, mergedTasks, filter, statusFilter, pipelineRows, focusRowKey])

  // 卸载时清理高亮计时器
  useEffect(
    () => () => {
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current)
    },
    [],
  )

  // 可暂停/恢复的任务（管理员 + 视频/Wiki + 未终态），供多选与一键操作圈定范围
  const isPausable = useCallback(
    (t: CenterTaskItem) =>
      isAdmin &&
      (t.kind === 'video' || t.kind === 'wiki') &&
      (t.status === 'running' || t.status === 'queued' || t.status === 'paused'),
    [isAdmin],
  )
  const pausableTasks = useMemo(() => filteredTasks.filter(isPausable), [filteredTasks, isPausable])
  const failedTasks = useMemo(
    () => filteredTasks.filter(t => t.status === 'failed'),
    [filteredTasks],
  )
  // 清理范围：终态行（done/failed/cancelled）支持多选清理；
  // 与可暂停任务共用 selectedIds：暂停/恢复只认可暂停子集，清理只认终态子集
  const finishedRows = useMemo(
    () =>
      pipelineRows.filter(
        r => r.status === 'done' || r.status === 'failed' || r.status === 'cancelled',
      ),
    [pipelineRows],
  )
  const selectableIds = useMemo(
    () => [
      ...pausableTasks.map(t => t.id),
      ...finishedRows.flatMap(r => r.segments.map(s => s.id)),
    ],
    [pausableTasks, finishedRows],
  )
  const selectedTerminalRows = useMemo(
    () => finishedRows.filter(r => r.segments.every(s => selectedIds.has(s.id))),
    [finishedRows, selectedIds],
  )
  const selectedTargets = useMemo(
    () => pausableTasks.filter(t => selectedIds.has(t.id)),
    [pausableTasks, selectedIds],
  )
  const allSelected = selectableIds.length > 0 && selectableIds.every(id => selectedIds.has(id))
  const someSelected = selectableIds.some(id => selectedIds.has(id)) && !allSelected

  const toggleAll = () =>
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (selectableIds.every(id => prev.has(id))) {
        selectableIds.forEach(id => next.delete(id))
      } else {
        selectableIds.forEach(id => next.add(id))
      }
      return next
    })

  // 批量暂停/恢复：有勾选按勾选，否则一键作用于当前分类全部可操作任务。
  // 逐条调用轻量状态接口：视频 pause_all_tasks 即使传 ids 也会扫描暂停全部
  // 未完成任务，不能用于「仅暂停勾选」；Wiki 单条 pause/resume 无副作用。
  const handleBulk = async (action: 'pause' | 'resume') => {
    const scope = selectedTargets.length ? selectedTargets : pausableTasks
    const targets = scope.filter(t =>
      action === 'pause' ? t.status !== 'paused' : t.status === 'paused',
    )
    if (!targets.length) {
      toast(action === 'pause' ? '没有可暂停的任务' : '没有已暂停的任务')
      return
    }
    setBulkBusy(true)
    try {
      const results = await Promise.allSettled(
        targets.map(async t => {
          if (t.kind === 'video') {
            const r = action === 'pause' ? await pause_task(t.id) : await resume_task(t.id)
            // 本地 store 同步置态：center 轮询覆盖前也能立即反映暂停/继续
            useTaskStore
              .getState()
              .updateTaskContent(t.id, { status: (action === 'pause' ? 'PAUSED' : 'PENDING') as any })
            return r
          }
          const res = await fetch(
            `${apiBase}/api/ext/wiki/jobs/${encodeURIComponent(t.id)}/${action}`,
            { method: 'POST', headers: useAuthStore.getState().getAuthHeaders() },
          )
          if (!res.ok) {
            const d = await res.json().catch(() => null)
            throw new Error(d?.detail || '操作失败')
          }
          return res.json()
        }),
      )
      const failed = results.filter(r => r.status === 'rejected').length
      const ok = targets.length - failed
      if (ok > 0) {
        toast.success(
          action === 'pause' ? `已暂停 ${ok} 个任务，停止消耗模型额度` : `已恢复 ${ok} 个任务`,
        )
      }
      if (failed > 0) toast.error(`${failed} 个任务操作失败，请刷新后重试`)
      setSelectedIds(new Set())
      fetchCenterTasks()
    } finally {
      setBulkBusy(false)
    }
  }

  // 终态行多选清理：dismiss 后端已落盘，清理后重启不复活；
  // 本机视频任务同步打队列清理标记（与批量面板同口径），笔记与课件全部保留。
  const handleClearHistoryRows = async (rows: typeof finishedRows) => {
    if (!rows.length || bulkBusy) return
    const ids = rows.flatMap(r => r.segments.map(s => s.id))
    const ok = window.confirm(
      `确认清除 ${rows.length} 条已完成/失败的历史任务记录？\n仅移除任务中心与批量队列记录，不会删除已生成的笔记与课件。`,
    )
    if (!ok) return
    setBulkBusy(true)
    try {
      const localVideoIds = ids.filter(id =>
        useTaskStore
          .getState()
          .tasks.some(
            t =>
              t.id === id &&
              // 历史状态字符串含 FAILED（TaskStatus 联合类型有遗留拼写 FAILD），按字符串比较
              (String(t.status) === 'SUCCESS' || String(t.status) === 'FAILED'),
          ),
      )
      if (localVideoIds.length) useTaskStore.getState().markTasksQueueCleared(localVideoIds)
      const results = await Promise.allSettled(
        ids.map(async id => {
          const res = await fetch(
            `${apiBase}/api/tasks/center/${encodeURIComponent(id)}/dismiss`,
            { method: 'POST', headers: useAuthStore.getState().getAuthHeaders() },
          )
          if (!res.ok) throw new Error('dismiss failed')
        }),
      )
      const failed = results.filter(r => r.status === 'rejected').length
      const okCount = ids.length - failed
      if (okCount > 0) toast.success(`已清除 ${okCount} 条历史记录（笔记与课件已保留）`)
      if (failed > 0) toast.error(`${failed} 条清除失败，请重试`)
      const idSet = new Set(ids)
      setTasks(prev => prev.filter(t => !idSet.has(t.id)))
      setSelectedIds(prev => {
        const next = new Set(prev)
        ids.forEach(id => next.delete(id))
        return next
      })
    } finally {
      setBulkBusy(false)
    }
  }

  const handlePauseResume = async (task: CenterTaskItem) => {
    const isPaused = task.status === 'paused'
    try {
      if (task.kind === 'video') {
        if (isPaused) {
          await resume_task(task.id)
          toast.success('已恢复视频任务')
        } else {
          await pause_task(task.id)
          toast.success('已暂停视频任务')
        }
        useTaskStore
          .getState()
          .updateTaskContent(task.id, { status: (isPaused ? 'PENDING' : 'PAUSED') as any })
      } else if (task.kind === 'wiki') {
        const action = isPaused ? 'resume' : 'pause'
        const res = await fetch(
          `${apiBase}/api/ext/wiki/jobs/${encodeURIComponent(task.id)}/${action}`,
          {
            method: 'POST',
            headers: useAuthStore.getState().getAuthHeaders(),
          },
        )
        if (!res.ok) throw new Error('failed')
        toast.success(isPaused ? '已恢复课件入库任务' : '已暂停课件入库任务')
      }
      fetchCenterTasks()
    } catch {
      toast.error('操作失败，请稍后重试')
    }
  }

  const handleCancelWiki = async (task: CenterTaskItem) => {
    try {
      const res = await fetch(
        `${apiBase}/api/ext/wiki/jobs/${encodeURIComponent(task.id)}/cancel`,
        {
          method: 'POST',
          headers: useAuthStore.getState().getAuthHeaders(),
        },
      )
      if (!res.ok) throw new Error('failed')
      toast.success('已取消该课件任务')
      fetchCenterTasks()
    } catch {
      toast.error('取消失败')
    }
  }

  const handleRetryWiki = async (task: CenterTaskItem) => {
    try {
      const res = await fetch(
        `${apiBase}/api/ext/wiki/jobs/${encodeURIComponent(task.id)}/retry`,
        {
          method: 'POST',
          headers: useAuthStore.getState().getAuthHeaders(),
        },
      )
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error(data?.detail || 'failed')
      toast.success('已重新加入摄入队列')
      fetchCenterTasks()
    } catch (e: any) {
      toast.error(e?.message || '重试失败')
    }
  }

  // 视频失败重试：复用 taskStore.retryTask（原参数 + 同 task_id 重新 generate_note），
  // 不新增后端端点；本机无该任务记录时诚实提示去工作区重新发起。
  const handleRetryVideo = async (task: CenterTaskItem) => {
    const local = useTaskStore.getState().tasks.find(t => t.id === task.id)
    if (!local?.formData) {
      toast.error('该任务不在本机记录中，请到学习工作区重新发起生成')
      return
    }
    await useTaskStore.getState().retryTask(task.id)
    const after = useTaskStore.getState().tasks.find(t => t.id === task.id)
    if (after?.status === 'PENDING') {
      toast.success('已按原参数重新发起视频笔记生成')
      fetchCenterTasks()
    } else {
      toast.error('重试未生效，请检查转写模型与供应商配置后重试')
    }
  }

  const handleDismiss = async (taskId: string) => {
    try {
      await fetch(`${apiBase}/api/tasks/center/${encodeURIComponent(taskId)}/dismiss`, {
        method: 'POST',
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      // 本地终态视频记录同步打队列清理标记，避免 center 移除后合成行复活
      // （markTasksQueueCleared 内部只认 SUCCESS/FAILED，wiki id 自动无操作）
      useTaskStore.getState().markTasksQueueCleared([taskId])
      setTasks(prev => prev.filter(t => t.id !== taskId))
    } catch {
      toast.error('移除记录失败')
    }
  }

  const resolveDownloadUrl = (url: string) => {
    if (/^https?:\/\//i.test(url)) return url
    return `${apiBase}${url.startsWith('/') ? url : `/${url}`}`
  }

  /** 带管理员鉴权 Header 的文件下载（避免 <a href> 丢失 Authorization） */
  const handleAuthenticatedDownload = async (url: string, fallbackName = 'download.zip') => {
    try {
      const res = await fetch(resolveDownloadUrl(url), {
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      if (!res.ok) {
        toast.error(`下载失败 (${res.status})`)
        return
      }
      const disp = res.headers.get('Content-Disposition') || ''
      const mUtf8 = disp.match(/filename\*=UTF-8''([^;]+)/i)
      const mPlain = disp.match(/filename="?([^";]+)"?/i)
      const filename = mUtf8
        ? decodeURIComponent(mUtf8[1])
        : mPlain
          ? mPlain[1]
          : fallbackName
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(objUrl)
    } catch {
      toast.error('下载失败，请稍后重试')
    }
  }

  const handleRestartService = async () => {
    if (restarting) return
    const ok = window.confirm(
      '确认重启前后端服务？\n当前进行中与排队中的视频/课件任务会自动保存断点，并在服务重启后自动恢复执行；前端页面服务也会一并重启。',
    )
    if (!ok) return
    setRestarting(true)
    const loadingId = toast.loading('已保存任务断点，正在重启前后端服务...')
    try {
      const result = await restartBackendService(apiBase, useAuthStore.getState().getAuthHeaders())
      const saved = result.videoSaved + result.wikiSaved
      const scopeLabel = result.frontendStatus === 'restarting' ? '前后端服务' : '后端服务'
      const feNote =
        result.frontendStatus === 'restarting' && !result.frontendReady
          ? '，前端仍在启动，请稍后刷新页面'
          : result.frontendStatus === 'failed'
            ? '，前端重启失败，请手动检查'
            : ''
      toast.success(
        (saved > 0 ? `${scopeLabel}已重启，已自动恢复 ${saved} 个未完成任务` : `${scopeLabel}已重启`) + feNote,
        { id: loadingId },
      )
      fetchCenterTasks(true)
    } catch (e: any) {
      toast.error(e?.message || '重启服务失败，请稍后重试', { id: loadingId })
    } finally {
      setRestarting(false)
    }
  }

  return (
    <>
      {/* 侧边栏入口按钮 */}
      {collapsed ? (
        <button
          type="button"
          onClick={() => {
            setOpen(true)
            fetchCenterTasks(true)
          }}
          className="relative flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-900 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          title="任务中心（视频/课件Wiki/知识库/备份还原）"
        >
          <Activity
            className={`h-[18px] w-[18px] ${badgeActiveCount > 0 ? 'animate-pulse text-primary' : 'text-slate-500 dark:text-muted-foreground'}`}
          />
          {badgeActiveCount > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-[16px] items-center justify-center rounded-full bg-primary px-1 py-0 text-[9px] leading-4 font-semibold text-white">
              {badgeActiveCount > 99 ? '99+' : badgeActiveCount}
            </span>
          ) : mergedTasks.length > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-[16px] items-center justify-center rounded-full bg-slate-200 dark:bg-accent px-1 py-0 text-[9px] leading-4 font-medium text-slate-700 dark:text-foreground">
              {mergedTasks.length > 99 ? '99+' : mergedTasks.length}
            </span>
          ) : null}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => {
            setOpen(true)
            fetchCenterTasks(true)
          }}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          title="查看视频生成、课件入库与备份还原的实时后台进度"
        >
          <span className="flex items-center gap-2">
            <Activity
              className={`h-4 w-4 ${badgeActiveCount > 0 ? 'animate-pulse text-primary' : 'text-slate-500 dark:text-muted-foreground'}`}
            />
            <span>任务中心</span>
          </span>
          {badgeActiveCount > 0 ? (
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-white">
              {badgeActiveCount}
            </span>
          ) : mergedTasks.length > 0 ? (
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-slate-200 dark:bg-accent px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:text-muted-foreground">
              {mergedTasks.length}
            </span>
          ) : null}
        </button>
      )}

      {/* 右侧滑出抽屉 */}
      {open && (
        <div className={`fixed inset-0 ${elevated ? 'z-[70]' : 'z-50'} flex justify-end bg-slate-900/25 backdrop-blur-[1px]`}>
          <div className="flex-1" onClick={closeCenter} />
          <div className="flex h-full w-full max-w-md flex-col border-l border-slate-200 dark:border-border bg-white dark:bg-card shadow-lg">
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 dark:border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-primary" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-foreground">任务中心</h2>
                {badgeActiveCount > 0 && (
                  <span className="rounded-full bg-primary-light px-2 py-0.5 text-[11px] font-medium text-primary">
                    {badgeActiveCount} 个运行中
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {isAdmin && (
                  <button
                    type="button"
                    disabled={restarting}
                    onClick={handleRestartService}
                    title="保存任务断点并重启前后端服务"
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-border px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-muted-foreground transition-colors hover:border-amber-300 dark:hover:border-amber-500/30 hover:bg-amber-50 dark:hover:bg-amber-500/10 hover:text-amber-700 dark:hover:text-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                  >
                    <Power className="h-3 w-3" />
                    <span>{restarting ? '重启中' : '重启服务'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => fetchCenterTasks(true)}
                  title="刷新任务列表"
                  className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={closeCenter}
                  title="关闭"
                  className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Filter tabs */}
            <div className="flex shrink-0 flex-wrap gap-1 border-b border-slate-100 dark:border-border bg-slate-50/70 dark:bg-background/70 px-3 py-2">
              {FILTER_TABS.map(tab => {
                const active = filter === tab.key
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setFilter(tab.key)}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground shadow-xs'
                        : 'bg-white dark:bg-card text-slate-600 dark:text-muted-foreground ring-1 ring-slate-200 dark:ring-border hover:bg-slate-100 dark:hover:bg-accent'
                    }`}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>

            {/* 状态筛选：分类页签通用，按聚合行整体状态过滤 */}
            <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-100 dark:border-border bg-white dark:bg-card px-3 py-1.5">
              {STATUS_FILTERS.map(sf => {
                const active = statusFilter === sf.key
                return (
                  <button
                    key={sf.key}
                    type="button"
                    onClick={() => setStatusFilter(sf.key)}
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      active ? sf.active : sf.idle
                    }`}
                  >
                    {sf.label} {statusCounts[sf.key]}
                  </button>
                )
              })}
            </div>

            {/* 当前页签汇总：仅总进度（状态计数见上方筛选 pill） */}
            {tabStats.total > 0 && (
              <div className="shrink-0 border-b border-slate-100 dark:border-border bg-white dark:bg-card px-3 py-2">
                <div className="flex items-center justify-end text-[10px] font-medium">
                  <span className="rounded-full bg-slate-100 dark:bg-muted px-2 py-0.5 font-semibold text-slate-700 dark:text-foreground">
                    总进度 {tabStats.pct}%
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-muted">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-blue-500 via-indigo-500 to-emerald-500 transition-all duration-500"
                    style={{ width: `${tabStats.pct}%` }}
                  />
                </div>
              </div>
            )}

            {/* 批量控制：多选 + 一键暂停/恢复，避免计费窗口内烧完模型额度 */}
            {isAdmin && (pausableTasks.length > 0 || failedTasks.length > 0 || finishedRows.length > 0) && (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-100 dark:border-border bg-white dark:bg-card px-3 py-2">
                {selectableIds.length > 0 && (
                  <>
                    <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        ref={el => {
                          if (el) el.indeterminate = someSelected
                        }}
                        onChange={toggleAll}
                        className="h-3.5 w-3.5 accent-primary"
                      />
                      全选
                    </label>
                    <button
                      type="button"
                      disabled={bulkBusy}
                      onClick={() => handleBulk('pause')}
                      title="暂停当前分类全部未完成任务（或勾选任务），停止消耗模型额度"
                      className="inline-flex items-center gap-1 rounded-md border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-400 transition-colors hover:bg-amber-100 dark:hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                    >
                      <Pause className="h-3 w-3" />
                      {selectedTargets.length ? `暂停勾选 (${selectedTargets.length})` : '一键暂停'}
                    </button>
                    <button
                      type="button"
                      disabled={bulkBusy}
                      onClick={() => handleBulk('resume')}
                      title="恢复当前分类全部已暂停任务（或勾选任务）"
                      className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white transition-colors hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                    >
                      <Play className="h-3 w-3" />
                      {selectedTargets.length ? `恢复勾选 (${selectedTargets.length})` : '一键恢复'}
                    </button>
                    {selectedTargets.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedIds(new Set())}
                        className="rounded-md px-1.5 py-1 text-[11px] text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
                      >
                        清除勾选
                      </button>
                    )}
                  </>
                )}
                {finishedRows.length > 0 && (
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() =>
                      handleClearHistoryRows(
                        selectedTerminalRows.length ? selectedTerminalRows : finishedRows,
                      )
                    }
                    title="仅移除任务中心与批量队列记录，不会删除已生成的笔记与课件；清理后重启不再复活"
                    className="inline-flex items-center gap-1 rounded-md border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-100 dark:hover:bg-red-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    {selectedTerminalRows.length
                      ? `清理勾选 (${selectedTerminalRows.length})`
                      : `清理已完成 (${finishedRows.length})`}
                  </button>
                )}
                <span className="ml-auto text-[10px] text-slate-400 dark:text-muted-foreground">暂停即停额度消耗，可随时恢复</span>
              </div>
            )}

            {/* Task list */}
            <div className="flex-1 overflow-y-auto p-3">
              {visibleRows.length === 0 ? (
                <div className="flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-slate-400 dark:text-muted-foreground">
                  <Activity className="h-8 w-8 text-slate-300 dark:text-muted-foreground" />
                  <p>{pipelineRows.length === 0 ? '当前分类下暂无后台任务' : '当前分类下暂无该状态任务'}</p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {visibleRows.map(row => {
                    const primary = row.primary
                    const isPipeline = row.segments.length > 1
                    const kindMeta =
                      isPipeline || primary.kind === 'video'
                        ? KIND_META.video
                        : isVideoNoteWikiTask(primary)
                          ? { label: '笔记入库', badgeClass: 'bg-primary-light text-primary', icon: Video }
                          : KIND_META[primary.kind] || KIND_META.system
                    const statusMeta = STATUS_META[row.status] || STATUS_META.running
                    const pct = Math.max(0, Math.min(100, Math.round(row.progress || 0)))
                    const pausableSegs = row.segments.filter(isPausable)
                    const rowFinished =
                      row.status === 'done' || row.status === 'failed' || row.status === 'cancelled'
                    const selectableSegs = rowFinished
                      ? [...pausableSegs, ...row.segments]
                      : pausableSegs
                    const rowSelected =
                      selectableSegs.length > 0 && selectableSegs.every(s => selectedIds.has(s.id))
                    const activeSeg = row.segments.find(
                      s => s.status === 'running' || s.status === 'queued' || s.status === 'paused',
                    )
                    // 步进器跟随当前活跃段：视频已完成但入库段在跑时显示入库阶段链，
                    // 而非整条置蓝的已完成视频链（空心未达 + 高亮当前，进度可读）
                    const stepperSeg = activeSeg || primary
                    const canPauseResume =
                      isAdmin &&
                      !!activeSeg &&
                      (activeSeg.kind === 'video' || activeSeg.kind === 'wiki')
                    const cancelSeg = isAdmin
                      ? row.segments.find(
                          s =>
                            s.kind === 'wiki' &&
                            (s.status === 'running' || s.status === 'queued' || s.status === 'paused'),
                        )
                      : undefined
                    const failedSeg = row.failedSegment
                    // 幂等跳过段：后端 extra.skipped 裁定，展示「已存在，已跳过」而非普通完成
                    const skippedSeg = row.segments.find(s => s.extra?.skipped)
                    const rowSkipped = !!skippedSeg && row.status === 'done'
                    const canRetryFailed =
                      isAdmin && !!failedSeg && (failedSeg.kind === 'wiki' || failedSeg.kind === 'video')
                    const isFinished =
                      row.status === 'done' || row.status === 'failed' || row.status === 'cancelled'
                    const stageText = segStageLabel(primary)
                    const messageText = skippedSeg
                      ? skippedSeg.message ||
                        String(skippedSeg.extra?.skip_reason || '') ||
                        '已存在，已跳过'
                      : primary.message || stageText || (row.status === 'done' ? '处理完成' : '')
                    const failedLabel = failedSeg
                      ? failedSeg.kind === 'video'
                        ? '笔记生成失败'
                        : isVideoNoteWikiTask(failedSeg)
                          ? '笔记入库失败'
                          : '课件摄入失败'
                      : '任务失败'
                    const KindIcon = kindMeta.icon

                    return (
                      <div
                        key={row.key}
                        ref={el => {
                          if (el) rowRefs.current.set(row.key, el)
                          else rowRefs.current.delete(row.key)
                        }}
                        className={`rounded-xl border p-3 shadow-xs transition-colors ${
                          row.status === 'failed'
                            ? 'border-red-300 dark:border-red-500/30 bg-red-50/40 dark:bg-red-500/10'
                            : 'border-slate-200 dark:border-border bg-white dark:bg-card hover:border-slate-300 dark:hover:border-border'
                        }${focusRowKey === row.key ? ' ring-2 ring-primary/60' : ''}`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          {selectableSegs.length > 0 && (
                            <input
                              type="checkbox"
                              checked={rowSelected}
                              onChange={() =>
                                setSelectedIds(prev => {
                                  const next = new Set(prev)
                                  selectableSegs.forEach(s =>
                                    rowSelected ? next.delete(s.id) : next.add(s.id),
                                  )
                                  return next
                                })
                              }
                              aria-label={`选择任务 ${row.title || row.key}`}
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-primary"
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="mb-1 flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${kindMeta.badgeClass}`}
                              >
                                <KindIcon className="h-2.5 w-2.5" />
                                {kindMeta.label}
                              </span>
                              {row.course && (
                                <span className="rounded bg-slate-100 dark:bg-muted px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-muted-foreground">
                                  {row.course}
                                </span>
                              )}
                              <span
                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  rowSkipped ? 'bg-slate-100 dark:bg-muted text-slate-600 dark:text-muted-foreground' : statusMeta.className
                                }`}
                              >
                                {row.status === 'running' && (
                                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                )}
                                {row.status === 'queued' && <Clock className="h-2.5 w-2.5" />}
                                {row.status === 'done' && <CheckCircle2 className="h-2.5 w-2.5" />}
                                {row.status === 'failed' && <XCircle className="h-2.5 w-2.5" />}
                                {rowSkipped ? '已存在，已跳过' : statusMeta.label}
                              </span>
                            </div>
                            <p
                              className="truncate text-xs font-semibold text-slate-800 dark:text-foreground"
                              title={row.title}
                            >
                              {row.title || row.key}
                            </p>
                          </div>

                          <span className="shrink-0 font-mono text-xs font-semibold text-slate-700 dark:text-foreground">
                            {pct}%
                          </span>
                        </div>

                        {/* 总进度条（视频流水线为复合进度） */}
                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={pct}
                          aria-label={stageText || statusMeta.label}
                          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-muted"
                        >
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${statusMeta.barColor} ${
                              row.status === 'running' ? 'animate-pulse' : ''
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        {/* 流水线当前段标注：步进器跟随活跃段切换，标明属于哪段避免误读 */}
                        {isPipeline && !rowFinished && (stepperSeg.kind === 'video' || stepperSeg.kind === 'wiki') && (
                          <p className="mt-2 text-[10px] font-medium text-slate-400 dark:text-muted-foreground">
                            {stepperSeg.kind === 'video' ? '笔记生成阶段' : '笔记入库阶段'}
                          </p>
                        )}

                        {/* 视频段步进器（本地合成行与 center 行同口径）：仅当活跃段为视频时显示 */}
                        {!rowFinished && stepperSeg.kind === 'video' && (
                          <div className="mt-2">
                            <TaskStageBar status={stepperSeg.stage} />
                          </div>
                        )}

                        {/* 课件 Wiki / 笔记入库段（含流水线入库段）：与视频同款摄入步进器 */}
                        {!rowFinished && stepperSeg.kind === 'wiki' && (
                          <div className="mt-2">
                            <TaskStageBar
                              status={stepperSeg.stage}
                              stages={WIKI_INGEST_STEPS}
                              normalize={wikiIngestStageKey}
                              badgeLabel={wikiStageLabel}
                            />
                          </div>
                        )}

                        {/* 一致性巡检行：因果序阶段步进器 */}
                        {primary.kind === 'kb' && primary.title === 'Wiki 一致性巡检' && !rowFinished && (
                          <div className="mt-2">
                            <TaskStageBar
                              status={primary.stage}
                              stages={LINT_STEPS}
                              normalize={lintStageKey}
                              badgeLabel={lintStageLabel}
                            />
                          </div>
                        )}

                        {/* 流水线阶段链：笔记生成 → 笔记入库，同屏可见各段阶段与进度 */}
                        {isPipeline && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {row.segments.map((s, i) => (
                              <span
                                key={s.id}
                                title={s.message || segStageLabel(s)}
                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  s.status === 'failed'
                                    ? 'bg-red-100 dark:bg-red-500/10 text-red-700 dark:text-red-400'
                                    : s.extra?.skipped
                                      ? 'bg-slate-100 dark:bg-muted text-slate-600 dark:text-muted-foreground'
                                      : s.status === 'done'
                                        ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                                        : s.status === 'running'
                                          ? 'bg-primary-light text-primary'
                                          : s.status === 'paused'
                                            ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400'
                                            : 'bg-slate-100 dark:bg-muted text-slate-500 dark:text-muted-foreground'
                                }${focusSegId === s.id ? ' ring-2 ring-primary/70' : ''}`}
                              >
                                {i === 0 ? '笔记生成' : '笔记入库'} ·{' '}
                                {s.extra?.skipped ? '已跳过' : segStageLabel(s)}{' '}
                                {Math.max(0, Math.min(100, Math.round(s.progress || 0)))}%
                              </span>
                            ))}
                          </div>
                        )}

                        {/* 失败真因：直接展示后端持久化的 error/message，不猜测不吞掉 */}
                        {row.status === 'failed' && (
                          <div className="mt-2 rounded-md border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-2 py-1.5 text-[11px] leading-4 text-red-700 dark:text-red-400">
                            <span className="font-semibold">{failedLabel}：</span>
                            <span className="whitespace-pre-wrap break-words">
                              {row.errorText || '后端未记录失败原因'}
                            </span>
                          </div>
                        )}

                        {/* Message & Actions */}
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <p
                            className="min-w-0 flex-1 truncate text-[11px] text-slate-500 dark:text-muted-foreground"
                            title={messageText}
                          >
                            {row.status === 'failed' ? '' : messageText}
                          </p>

                          <div className="flex shrink-0 items-center gap-1">
                            {canPauseResume && activeSeg && (
                              <button
                                type="button"
                                onClick={() => handlePauseResume(activeSeg)}
                                title={activeSeg.status === 'paused' ? '恢复执行该任务' : '暂停该任务，可随时恢复'}
                                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                                  activeSeg.status === 'paused'
                                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                    : 'border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-500/10'
                                }`}
                              >
                                {activeSeg.status === 'paused' ? (
                                  <>
                                    <Play className="h-3 w-3" />
                                    继续
                                  </>
                                ) : (
                                  <>
                                    <Pause className="h-3 w-3" />
                                    暂停
                                  </>
                                )}
                              </button>
                            )}

                            {cancelSeg && (
                              <button
                                type="button"
                                onClick={() => handleCancelWiki(cancelSeg)}
                                title="彻底取消该任务（不再写入 Wiki）"
                                className="inline-flex items-center gap-1 rounded-md border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-2 py-1 text-[11px] font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-100 dark:hover:bg-red-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                              >
                                <Ban className="h-3 w-3" />
                                取消
                              </button>
                            )}

                            {canRetryFailed && failedSeg && (
                              <button
                                type="button"
                                onClick={() =>
                                  failedSeg.kind === 'wiki'
                                    ? handleRetryWiki(failedSeg)
                                    : handleRetryVideo(failedSeg)
                                }
                                title={
                                  failedSeg.kind === 'wiki'
                                    ? '按原参数重新摄入'
                                    : '按原参数重新发起视频笔记生成'
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary-light px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                              >
                                <RefreshCw className="h-3 w-3" />
                                重试
                              </button>
                            )}

                            {/* 看章节诉求由行内「查看笔记」承担（消息点击一律跳任务中心） */}
                            {primary.kind === 'video' &&
                              row.status === 'done' &&
                              localTasks.some(t => t.id === primary.id) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    useTaskStore.getState().setCurrentTask(primary.id)
                                    closeCenter()
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white transition-colors hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                                >
                                  <BookOpen className="h-3 w-3" />
                                  查看笔记
                                </button>
                              )}

                            {primary.download_url && row.status === 'done' && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleAuthenticatedDownload(
                                    primary.download_url!,
                                    `${primary.id || 'archive'}.zip`,
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                              >
                                <Download className="h-3 w-3" />
                                下载
                              </button>
                            )}

                            {isAdmin && isFinished && (
                              <button
                                type="button"
                                onClick={() => row.segments.forEach(s => handleDismiss(s.id))}
                                title="清除此条记录（含流水线内各段任务）"
                                className="rounded-md p-1.5 text-slate-400 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
