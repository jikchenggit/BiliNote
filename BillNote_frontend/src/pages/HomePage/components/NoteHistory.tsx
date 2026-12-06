import { FC, useMemo, useRef, useState, useEffect } from 'react'
import { useTaskStore } from '@/store/taskStore'
import {
  useCourseStore,
  sortCourses,
  sortChapters,
  extractChapterName,
  type SortMode,
} from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { cn } from '@/lib/utils.ts'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  ChevronsDown,
  ChevronsUp,
  FileText,
  GripVertical,
  Link2,
  Pencil,
  Trash,
  Video,
} from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import Fuse from 'fuse.js'
import toast from 'react-hot-toast'
import {
  bindChapterPdfApi,
  renameChapterApi,
  replacePdfApi,
  replaceVideoApi,
} from '@/services/chapter.ts'
import { autoBindCoursePdfs, refreshChapterBindings } from '@/utils/chapterBinding.ts'

const COURSE_BADGE_STYLES = [
  'bg-blue-600 text-white shadow-blue-200',
  'bg-indigo-600 text-white shadow-indigo-200',
  'bg-emerald-600 text-white shadow-emerald-200',
  'bg-amber-500 text-white shadow-amber-200',
  'bg-violet-600 text-white shadow-violet-200',
  'bg-rose-500 text-white shadow-rose-200',
]

function getChapterTitle(task: any): string {
  return extractChapterName(task) || '未命名章节'
}

interface NoteHistoryProps {
  onSelect: (taskId: string) => void
  selectedId: string | null
}

const NoteHistory: FC<NoteHistoryProps> = ({ onSelect, selectedId }) => {
  const tasks = useTaskStore(state => state.tasks)
  const removeTask = useTaskStore(state => state.removeTask)
  const updateTaskContent = useTaskStore(state => state.updateTaskContent)
  const markVideoReplaced = useTaskStore(state => state.markVideoReplaced)
  const retryTask = useTaskStore(state => state.retryTask)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  // 逐字段订阅，避免整店订阅导致任意课程状态变化都重渲染整个章节列表（卡顿根因）
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const chapterPdfMap = useCourseStore(state => state.chapterPdfMap)
  const bindChapterPdf = useCourseStore(state => state.bindChapterPdf)
  const unbindChapterPdf = useCourseStore(state => state.unbindChapterPdf)
  const remapChapterPdfFilenames = useCourseStore(state => state.remapChapterPdfFilenames)
  const courseSortMode = useCourseStore(state => state.courseSortMode)
  const chapterSortMode = useCourseStore(state => state.chapterSortMode)
  const manualChapterOrder = useCourseStore(state => state.manualChapterOrder)
  const assignTaskToCourse = useCourseStore(state => state.assignTaskToCourse)
  const setChapterSortMode = useCourseStore(state => state.setChapterSortMode)
  const reorderChapters = useCourseStore(state => state.reorderChapters)

  // 兼容多课件 N:M 绑定表（由 courseStore 扩展提供），未水合时自动回退单绑定 chapterPdfMap
  const chapterPdfsMap = useCourseStore(
    state => (state as any).chapterPdfsMap as Record<string, string[]> | undefined,
  )

  const [search, setSearch] = useState('')
  const [draggingChapter, setDraggingChapter] = useState<{ courseId: string; taskId: string } | null>(
    null,
  )
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  // 学习进度：taskId -> { completed, progress_ratio }
  const [studyProgress, setStudyProgress] = useState<
    Record<string, { completed: number; progress_ratio: number }>
  >({})

  // 拉取当前用户的学习进度
  const loadStudyProgress = async () => {
    try {
      const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
      const res = await fetch(`${base}/api/study-progress`, {
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      if (!res.ok) return
      const data = await res.json()
      setStudyProgress(data?.progress || {})
    } catch {
      // 忽略
    }
  }

  useEffect(() => {
    loadStudyProgress()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── 章节 ↔ 课件绑定：以后端为准 ──────────────────────────────────────────
  const syncingBindingsRef = useRef(false)
  const loadChapterBindings = async () => {
    if (syncingBindingsRef.current) return
    syncingBindingsRef.current = true
    try {
      const local = useCourseStore.getState().chapterPdfMap
      const snapshot = await refreshChapterBindings()
      if (!snapshot) return
      const known = new Set(snapshot.knownTaskIds)
      const localOnly = Object.entries(local).filter(
        ([tid]) => !snapshot.bindings[tid] && !known.has(tid),
      )
      if (localOnly.length > 0) {
        await Promise.allSettled(
          localOnly.map(([tid, filename]) => bindChapterPdfApi(tid, filename)),
        )
        await refreshChapterBindings()
      }
    } catch {
      // 绑定信息不是关键路径，失败静默
    } finally {
      syncingBindingsRef.current = false
    }
  }

  useEffect(() => {
    loadChapterBindings()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 一键自动关联：把该课程里还没绑定的章节按文件名前缀去 raw 目录配对
  const [autoBinding, setAutoBinding] = useState(false)
  const handleAutoBindPdfs = async (courseId: string, chapters: any[]) => {
    if (!isAdmin) return
    if (
      chapters.every(
        t => (chapterPdfsMap?.[t.id]?.length || 0) > 0 || Boolean(chapterPdfMap[t.id]),
      )
    ) {
      toast('本课程所有章节都已关联课件')
      return
    }
    setAutoBinding(true)
    try {
      const result = await autoBindCoursePdfs(courseId)
      if (result.matched > 0) {
        toast.success(`已自动关联 ${result.matched} 个课件`)
      } else {
        toast.error('没有匹配到课件，请确认文件名与章节名一致')
      }
    } catch {
      toast.error('自动关联失败')
    } finally {
      setAutoBinding(false)
    }
  }

  // 重命名章节：改显示名 + 同步重命名磁盘文件
  const startRename = (task: any) => {
    setRenamingTaskId(task.id)
    setRenameValue(extractChapterName(task))
  }

  const confirmRename = async (task: any) => {
    const newName = renameValue.trim()
    if (!newName || newName === extractChapterName(task)) {
      setRenamingTaskId(null)
      return
    }
    try {
      // course 传当前课程名：后端据此定位 raw 目录（不再硬编码 kcsm）
      const res: any = await renameChapterApi(task.id, newName, activeCourse.name || 'kcsm')
      // 后端已改写来源页/队列/其他章节绑定；本地同步重映射绑定表与视频 URL
      const renamed: Array<{ from: string; to: string }> = res?.renamed_files || []
      const pdfMapping: Record<string, string> = {}
      let nextVideoUrl = task.formData?.video_url || ''
      for (const r of renamed) {
        if (/\.(pdf|pptx|md|txt)$/i.test(r.to)) {
          pdfMapping[r.from] = r.to
        } else if (nextVideoUrl.endsWith(`/uploads/${r.from}`)) {
          nextVideoUrl = nextVideoUrl.slice(0, nextVideoUrl.length - r.from.length) + r.to
        }
      }
      if (Object.keys(pdfMapping).length > 0) remapChapterPdfFilenames(pdfMapping)
      updateTaskContent(task.id, {
        audioMeta: { ...task.audioMeta, title: newName },
        formData: { ...task.formData, video_url: nextVideoUrl },
      } as any)
      toast.success('已重命名，文件与引用已同步')
    } catch (e: any) {
      toast.error(e?.detail || e?.msg || '重命名失败')
    } finally {
      setRenamingTaskId(null)
    }
  }

  // 替换视频：上传新文件，只替换不自动重新生成；同步本地标题/URL 并打「待重生成」标记
  const handleReplaceVideo = (task: any) => {
    if (!isAdmin) return
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'video/*'
    input.onchange = async () => {
      const file = input.files?.[0]
      input.value = ''
      if (!file) return
      try {
        const res: any = await replaceVideoApi(task.id, file)
        if (res?.skipped) {
          toast('视频内容与原文件相同，已跳过替换')
          return
        }
        const newTitle = res?.display_name || task.audioMeta?.title
        updateTaskContent(task.id, {
          formData: { ...task.formData, video_url: res?.video_url || task.formData?.video_url },
          audioMeta: {
            ...task.audioMeta,
            title: newTitle,
            video_id: res?.display_name || task.audioMeta?.video_id,
          },
        } as any)
        markVideoReplaced(task.id, res?.video_replaced_at)
        toast.success('视频已替换，笔记待重新生成')
      } catch (e: any) {
        toast.error(e?.detail || e?.msg || '替换视频失败')
      }
    }
    input.click()
  }

  const sortedCourses = useMemo(
    () => sortCourses(courses, courseSortMode),
    [courses, courseSortMode],
  )

  const defaultCourseId = courses[0]?.id || 'kcsm'
  const activeCourseIdx = Math.max(
    0,
    sortedCourses.findIndex(c => c.id === activeCourseId),
  )
  const activeCourse = sortedCourses[activeCourseIdx] || courses[0] || { id: 'kcsm', name: 'KCSM' }
  const badgeStyle = COURSE_BADGE_STYLES[activeCourseIdx % COURSE_BADGE_STYLES.length]

  // 替换课件：两段式真替换（dry_run 预览资产清单 → 二次确认 → 解绑旧/绑新 + 后台摄入）
  const handleReplacePdf = (task: any) => {
    if (!isAdmin) return
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pdf,.pptx,.md,.txt'
    input.onchange = async () => {
      const file = input.files?.[0]
      input.value = ''
      if (!file) return
      try {
        // 后端 replace-pdf 的 course 是 Form 字段且按课程名划目录，
        // 必须传 name（与其余摄入入口一致），传 id 会落到错误课程目录。
        const courseKey = activeCourse.name || 'kcsm'
        const preview: any = await replacePdfApi(task.id, file, { course: courseKey, confirm: false })
        if (preview?.skipped) {
          toast('课件内容与原文件相同，已跳过替换')
          return
        }
        const lines = [
          `新课件：${preview?.new_name || file.name}`,
          preview?.old_raw ? `旧课件：${preview.old_raw}` : '旧课件：（无绑定）',
        ]
        if (preview?.old_source_slugs?.length) {
          lines.push(`旧来源词条（标 superseded，不删除）：${preview.old_source_slugs.join('、')}`)
        }
        const refs = preview?.other_refs || {}
        const otherCount =
          (refs.db_bindings?.length || 0) +
          (refs.source_pages?.length || 0) +
          (refs.queue_jobs?.length || 0)
        if (otherCount > 0) {
          lines.push(`旧课件仍有 ${otherCount} 处其他引用，将保留旧文件`)
        } else if (preview?.will_delete_old_raw) {
          lines.push('旧课件无其他引用，摄入完成后将删除旧文件')
        }
        lines.push('', '确认替换？')
        if (!window.confirm(lines.join('\n'))) return
        const res: any = await replacePdfApi(task.id, file, { course: courseKey, confirm: true })
        const savedName = res?.pdf_filename || preview?.new_name || file.name
        // DB 绑定后端已改；本地解绑旧/绑新，避免「替换实为追加」
        if (preview?.old_raw && preview.old_raw !== savedName) {
          unbindChapterPdf(task.id, preview.old_raw)
        }
        bindChapterPdf(task.id, savedName)
        toast.success('课件已替换，正在后台摄入新课件')
      } catch (e: any) {
        toast.error(e?.detail || e?.msg || '替换课件失败')
      }
    }
    input.click()
  }

  // 当前课程的全部章节（未过滤，用于学习进度统计）
  const courseAllChapters = useMemo(() => {
    const validIds = new Set(courses.map(c => c.id))
    const list = tasks.filter(t => {
      const cid = taskCourseMap[t.id]
      const targetId = cid && validIds.has(cid) ? cid : defaultCourseId
      return targetId === activeCourse.id
    })
    return sortChapters(list, chapterSortMode, manualChapterOrder[activeCourse.id])
  }, [
    courses,
    tasks,
    taskCourseMap,
    defaultCourseId,
    activeCourse.id,
    chapterSortMode,
    manualChapterOrder,
  ])

  const fuse = useMemo(
    () =>
      new Fuse(courseAllChapters, {
        keys: ['audioMeta.title', 'formData.video_url'],
        threshold: 0.4,
      }),
    [courseAllChapters],
  )

  const chapters = useMemo(() => {
    if (!search.trim()) return courseAllChapters
    return fuse.search(search).map(result => result.item)
  }, [search, fuse, courseAllChapters])

  const chapterIds = useMemo(() => chapters.map(t => t.id), [chapters])
  // 置顶/置底基于课程完整顺序（不受搜索过滤影响）
  const fullChapterIds = useMemo(() => courseAllChapters.map(t => t.id), [courseAllChapters])

  const moveChapterToEdge = (taskId: string, edge: 'top' | 'bottom') => {
    const rest = fullChapterIds.filter(id => id !== taskId)
    const next = edge === 'top' ? [taskId, ...rest] : [...rest, taskId]
    reorderChapters(activeCourse.id, next)
  }

  const handleDropChapter = (courseId: string, targetTaskId: string) => {
    if (!draggingChapter || draggingChapter.courseId !== courseId) return
    // 拖拽排序一律基于课程完整顺序写回，搜索过滤态下不丢未匹配章节的位置
    const fromIdx = fullChapterIds.indexOf(draggingChapter.taskId)
    const toIdx = fullChapterIds.indexOf(targetTaskId)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
    const next = [...fullChapterIds]
    const [moved] = next.splice(fromIdx, 1)
    next.splice(toIdx, 0, moved)
    reorderChapters(courseId, next)
    setDraggingChapter(null)
  }

  /** 上移/下移一位：搜索态下与「上一个/下一个可见章节」交换，但写回完整顺序 */
  const moveChapterVisible = (taskId: string, dir: 'up' | 'down') => {
    const idx = chapterIds.indexOf(taskId)
    const neighborId = dir === 'up' ? chapterIds[idx - 1] : chapterIds[idx + 1]
    if (!neighborId) return
    const rest = fullChapterIds.filter(id => id !== taskId)
    const nIdx = rest.indexOf(neighborId)
    if (nIdx < 0) return
    const next = [...rest]
    next.splice(dir === 'up' ? nIdx : nIdx + 1, 0, taskId)
    reorderChapters(activeCourse.id, next)
  }

  const doneCount = useMemo(
    () => courseAllChapters.filter(t => studyProgress[t.id]?.completed === 1).length,
    [courseAllChapters, studyProgress],
  )
  const progressPct =
    courseAllChapters.length > 0 ? Math.round((doneCount / courseAllChapters.length) * 100) : 0

  return (
    <div className="flex flex-col gap-2.5">
      {/* 当前激活课程卡片头：课程名 + 章节数 + 学习进度 + 一键自动关联 */}
      <div className="overflow-hidden rounded-xl border border-primary/25 bg-primary-light/60 p-2.5 shadow-2xs">
        <div className="flex items-center gap-2">
          <div
            className={cn(
              'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg shadow-xs',
              badgeStyle,
            )}
          >
            <BookOpen className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-bold text-primary">{activeCourse.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-muted-foreground">共 {courseAllChapters.length} 节章节</div>
          </div>
          {isAdmin && (
            <button
              type="button"
              disabled={autoBinding}
              onClick={() => handleAutoBindPdfs(activeCourse.id, courseAllChapters)}
              title="按文件名把 raw 目录里的课件自动关联到本课程各章节"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-200/80 dark:border-border bg-white/80 dark:bg-card/80 text-slate-500 dark:text-muted-foreground transition-colors hover:border-emerald-200 dark:hover:border-emerald-500/30 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 hover:text-emerald-700 dark:hover:text-emerald-400 disabled:opacity-40"
            >
              <Link2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {courseAllChapters.length > 0 && (
          <div className="mt-2">
            <div className="mb-1 flex items-center justify-between text-[10px] text-slate-500 dark:text-muted-foreground">
              <span>学习进度</span>
              <span className="font-medium text-primary">
                {doneCount} / {courseAllChapters.length}（{progressPct}%）
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/80 dark:bg-card/80">
              <div
                className="h-full rounded-full bg-primary transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 搜索 + 章节排序工具栏 */}
      <div className="flex flex-col gap-1.5">
        <input
          type="text"
          placeholder="搜索章节名称..."
          className="w-full rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        {isAdmin && (
          <label className="flex items-center gap-1.5 rounded-lg border border-slate-200/80 dark:border-border bg-slate-50/80 dark:bg-background/80 px-2 py-1 text-[11px] text-slate-600 dark:text-muted-foreground">
            <ArrowUpDown className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-muted-foreground" />
            <span className="shrink-0">章节排序:</span>
            <select
              value={chapterSortMode}
              onChange={e => setChapterSortMode(e.target.value as SortMode)}
              className="min-w-0 flex-1 rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-1.5 py-0.5 text-[11px] text-slate-700 dark:text-foreground outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
              title="切换章节排序方式（仅管理员）"
            >
              <option value="name_asc">文件名 A→Z</option>
              <option value="name_desc">文件名 Z→A</option>
              <option value="time_asc">时间 早→晚</option>
              <option value="time_desc">时间 晚→早</option>
              <option value="manual">手动排序</option>
            </select>
          </label>
        )}
      </div>

      {/* 当前课程章节列表 */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="divide-y divide-slate-100 dark:divide-border p-1.5">
          {chapters.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-400 dark:text-muted-foreground">
              {search.trim() ? '没有匹配的章节' : '当前课程暂无章节'}
            </div>
          ) : (
            chapters.map((task, idx) => {
              const boundPdfs = chapterPdfsMap?.[task.id]
              const boundPdf = chapterPdfMap[task.id]
              const pdfCount = boundPdfs?.length || (boundPdf ? 1 : 0)
              const pdfLabel =
                pdfCount > 1 ? `PDF ×${pdfCount}` : pdfCount === 1 ? 'PDF' : '未绑定'
              const pdfTooltipNames =
                boundPdfs && boundPdfs.length > 0 ? boundPdfs.join('、') : boundPdf || ''
              const selected = selectedId === task.id

              return (
                <div
                  key={task.id}
                  draggable={isAdmin}
                  onDragStart={e => {
                    e.stopPropagation()
                    if (isAdmin) setDraggingChapter({ courseId: activeCourse.id, taskId: task.id })
                  }}
                  onDragOver={e => {
                    if (
                      isAdmin &&
                      draggingChapter &&
                      draggingChapter.courseId === activeCourse.id &&
                      draggingChapter.taskId !== task.id
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                    }
                  }}
                  onDrop={e => {
                    e.preventDefault()
                    e.stopPropagation()
                    handleDropChapter(activeCourse.id, task.id)
                  }}
                  onDragEnd={() => setDraggingChapter(null)}
                  onClick={() => onSelect(task.id)}
                  className={cn(
                    'cursor-pointer rounded-md p-2 transition-colors',
                    selected ? 'bg-primary-light ring-1 ring-primary/25' : 'hover:bg-accent',
                    draggingChapter?.taskId === task.id && 'opacity-50',
                  )}
                >
                  <div className="flex items-start gap-1.5">
                    {isAdmin && (
                      <span title="拖拽调整章节顺序" className="mt-0.5 shrink-0 cursor-grab">
                        <GripVertical className="h-4 w-4 text-slate-300 dark:text-muted-foreground hover:text-slate-500 dark:hover:text-muted-foreground" />
                      </span>
                    )}
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-100 dark:bg-muted text-[11px] font-semibold text-slate-600 dark:text-muted-foreground">
                      {idx + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      {renamingTaskId === task.id ? (
                        <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={e => setRenameValue(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') confirmRename(task)
                              if (e.key === 'Escape') setRenamingTaskId(null)
                            }}
                            className="min-w-0 flex-1 rounded border border-primary/40 bg-white dark:bg-card px-1.5 py-0.5 text-xs outline-none focus:ring-1 focus:ring-primary/30"
                          />
                          <button
                            type="button"
                            onClick={() => confirmRename(task)}
                            className="shrink-0 rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-primary/90"
                          >
                            确定
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingTaskId(null)}
                            className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="group/name flex items-center gap-1">
                          <div className="line-clamp-2 text-[13px] font-medium leading-snug text-slate-800 dark:text-foreground">
                            {getChapterTitle(task)}
                          </div>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation()
                                startRename(task)
                              }}
                              title="重命名"
                              className="shrink-0 rounded p-0.5 text-slate-400 dark:text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/name:opacity-100"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                        {/* 视频按钮：管理员可点击替换视频，学员只读 */}
                        <button
                          type="button"
                          disabled={!isAdmin}
                          onClick={e => {
                            e.stopPropagation()
                            handleReplaceVideo(task)
                          }}
                          title={
                            isAdmin
                              ? '点击替换视频（只替换文件，不重新生成）'
                              : `视频状态：${task.status === 'SUCCESS' ? '已就绪' : task.status === 'FAILED' ? '失败' : task.status === 'PAUSED' ? '已暂停' : '生成中'}`
                          }
                          className={cn(
                            'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium text-white transition-opacity',
                            task.status === 'SUCCESS'
                              ? 'bg-primary'
                              : task.status === 'FAILED'
                                ? 'bg-red-500'
                                : task.status === 'PAUSED'
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500',
                            isAdmin && 'cursor-pointer hover:opacity-80',
                          )}
                        >
                          <Video className="h-3 w-3" />
                          {task.status === 'SUCCESS'
                            ? '已就绪'
                            : task.status === 'FAILED'
                              ? '失败'
                              : task.status === 'PAUSED'
                                ? '已暂停'
                                : '生成中'}
                        </button>
                        {/* PDF 按钮：支持多课件数量徽章（N:M），管理员可点击替换课件，学员只读 */}
                        <button
                          type="button"
                          disabled={!isAdmin}
                          onClick={e => {
                            e.stopPropagation()
                            handleReplacePdf(task)
                          }}
                          title={
                            isAdmin
                              ? `点击替换课件${pdfTooltipNames ? `（当前：${pdfTooltipNames}）` : ''}`
                              : pdfTooltipNames
                                ? `已绑定课件：${pdfTooltipNames}`
                                : '未绑定课件'
                          }
                          className={cn(
                            'inline-flex items-center gap-1 rounded-md px-2 py-1',
                            pdfCount > 0
                              ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 ring-1 ring-emerald-200'
                              : 'bg-slate-100 dark:bg-muted text-slate-500 dark:text-muted-foreground ring-1 ring-slate-200 dark:ring-border',
                            isAdmin && 'cursor-pointer hover:opacity-80',
                          )}
                        >
                          <FileText className="h-3 w-3" />
                          <span>{pdfLabel}</span>
                        </button>
                        {/* 视频已替换但笔记未重生成：独立状态徽章 + 显式重新生成入口 */}
                        {task.videoReplacedAt && task.status === 'SUCCESS' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-md bg-orange-50 dark:bg-orange-500/10 px-2 py-1 font-medium text-orange-700 dark:text-orange-400 ring-1 ring-orange-200"
                            title="视频已替换，当前笔记仍是旧视频生成的"
                          >
                            视频已替换 · 笔记待重新生成
                            {isAdmin && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation()
                                  retryTask(task.id)
                                  toast.success('已提交重新生成，完成后自动清除替换标记')
                                }}
                                className="ml-0.5 rounded bg-orange-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-orange-700"
                              >
                                重新生成
                              </button>
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {isAdmin && (
                    <div className="mt-1.5 flex items-center justify-between gap-1 pt-1">
                      {courses.length > 1 ? (
                        <select
                          value={taskCourseMap[task.id] || defaultCourseId}
                          onClick={e => e.stopPropagation()}
                          onChange={e => assignTaskToCourse(task.id, e.target.value)}
                          className="max-w-[92px] rounded border border-slate-200 dark:border-border bg-white dark:bg-card px-1 py-0.5 text-[11px] text-slate-500 dark:text-muted-foreground"
                          title="移动到其他课程"
                        >
                          {sortedCourses.map(c => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span />
                      )}

                      <div className="flex items-center gap-0.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={fullChapterIds[0] === task.id}
                          onClick={e => {
                            e.stopPropagation()
                            moveChapterToEdge(task.id, 'top')
                          }}
                          className="h-7 w-7 p-0 text-slate-400 dark:text-muted-foreground hover:text-primary disabled:opacity-30"
                          title="置顶：把本章节移到第一节"
                        >
                          <ChevronsUp className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={idx === 0}
                          onClick={e => {
                            e.stopPropagation()
                            moveChapterVisible(task.id, 'up')
                          }}
                          className="h-7 w-7 p-0 text-slate-400 dark:text-muted-foreground hover:text-slate-700 dark:hover:text-foreground disabled:opacity-30"
                          title="上移一位"
                        >
                          <ArrowUp className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={idx === chapters.length - 1}
                          onClick={e => {
                            e.stopPropagation()
                            moveChapterVisible(task.id, 'down')
                          }}
                          className="h-7 w-7 p-0 text-slate-400 dark:text-muted-foreground hover:text-slate-700 dark:hover:text-foreground disabled:opacity-30"
                          title="下移一位"
                        >
                          <ArrowDown className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={fullChapterIds[fullChapterIds.length - 1] === task.id}
                          onClick={e => {
                            e.stopPropagation()
                            moveChapterToEdge(task.id, 'bottom')
                          }}
                          className="h-7 w-7 p-0 text-slate-400 dark:text-muted-foreground hover:text-primary disabled:opacity-30"
                          title="置底：把本章节移到最后一节"
                        >
                          <ChevronsDown className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={e => {
                            e.stopPropagation()
                            removeTask(task.id)
                          }}
                          className="h-7 w-7 p-0 text-slate-400 dark:text-muted-foreground hover:text-red-500"
                          title="删除章节"
                        >
                          <Trash className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}

export default NoteHistory
