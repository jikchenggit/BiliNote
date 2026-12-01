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
  ChevronDown,
  ChevronRight,
  FileText,
  FolderPlus,
  GripVertical,
  Link2,
  Pencil,
  Trash,
  Trash2,
  Video,
} from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import Fuse from 'fuse.js'
import toast from 'react-hot-toast'
import {
  bindChapterPdfApi,
  renameChapterApi,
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
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const {
    courses,
    activeCourseId,
    taskCourseMap,
    chapterPdfMap,
    bindChapterPdf,
    courseSortMode,
    chapterSortMode,
    manualChapterOrder,
    addCourse,
    removeCourse,
    setActiveCourse,
    assignTaskToCourse,
    setCourseSortMode,
    setChapterSortMode,
    reorderCourses,
    moveCourse,
    reorderChapters,
    moveChapter,
  } = useCourseStore()

  const [search, setSearch] = useState('')
  const [creatingCourse, setCreatingCourse] = useState(false)
  const [newCourseName, setNewCourseName] = useState('')
  const [collapsedCourses, setCollapsedCourses] = useState<Record<string, boolean>>({})
  const [draggingCourseId, setDraggingCourseId] = useState<string | null>(null)
  const [draggingChapter, setDraggingChapter] = useState<{ courseId: string; taskId: string } | null>(
    null,
  )
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  // 学习进度：taskId -> { completed, progress_ratio }
  const [studyProgress, setStudyProgress] = useState<Record<string, { completed: number; progress_ratio: number }>>({})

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
  // chapterPdfMap 原来只写 localStorage，所以换浏览器/换设备后，后端 DB 里
  // 明明有 pdf_filename 也显示「未绑定」。这里做双向同步：
  // 1) 拉后端绑定覆盖本地；2) 仅存在于本地的旧绑定补写回后端。
  const syncingBindingsRef = useRef(false)
  const loadChapterBindings = async () => {
    if (syncingBindingsRef.current) return
    syncingBindingsRef.current = true
    try {
      // 先抓本地快照，再用后端真相整体覆盖 chapterPdfMap
      const local = useCourseStore.getState().chapterPdfMap
      const snapshot = await refreshChapterBindings()
      if (!snapshot) return
      const known = new Set(snapshot.knownTaskIds)
      // 只补写「后端完全没见过这条任务」的本地绑定（例如还在生成中就绑过）。
      // 后端已有行但 pdf_filename 为空 = 在别的设备上主动解绑过，不能复活。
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
    if (chapters.every(t => chapterPdfMap[t.id])) {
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
      await renameChapterApi(task.id, newName)
      // 本地同步：更新 audioMeta.title，让列表立即显示新名字
      updateTaskContent(task.id, {
        audioMeta: { ...task.audioMeta, title: newName },
      } as any)
      toast.success('已重命名')
    } catch {
      toast.error('重命名失败')
    } finally {
      setRenamingTaskId(null)
    }
  }

  // 替换视频：上传新文件，只替换不重新生成
  const handleReplaceVideo = (task: any) => {
    if (!isAdmin) return
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'video/*'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      try {
        const res = await replaceVideoApi(task.id, file)
        // 更新 video_url
        updateTaskContent(task.id, {
          formData: { ...task.formData, video_url: res?.video_url || task.formData?.video_url },
        } as any)
        toast.success('视频已替换')
      } catch {
        toast.error('替换视频失败')
      }
    }
    input.click()
  }

  // 替换 PDF：上传新课件并绑定到章节
  const handleReplacePdf = (task: any) => {
    if (!isAdmin) return
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pdf,.pptx,.md,.txt'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      try {
        const fd = new FormData()
        fd.append('files', file)
        fd.append('course', 'kcsm')
        const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
        const res = await fetch(`${base}/api/ext/wiki/ingest?course=${encodeURIComponent('kcsm')}`, {
          method: 'POST',
          headers: useAuthStore.getState().getAuthHeaders(),
          body: fd,
        })
        const d = await res.json()
        if (!res.ok) {
          toast.error(`上传失败：${d.detail || res.statusText}`)
          return
        }
        const savedName = d.ingesting?.[0] || file.name
        // 本地立即生效，后端落库保证换设备也能看到
        bindChapterPdf(task.id, savedName)
        await bindChapterPdfApi(task.id, savedName)
        toast.success('课件已替换并绑定')
      } catch {
        toast.error('替换课件失败')
      }
    }
    input.click()
  }

  const fuse = useMemo(
    () =>
      new Fuse(tasks, {
        keys: ['audioMeta.title', 'formData.video_url'],
        threshold: 0.4,
      }),
    [tasks],
  )

  const filteredTasks = search.trim()
    ? fuse.search(search).map(result => result.item)
    : tasks

  const sortedCourses = useMemo(
    () => sortCourses(courses, courseSortMode),
    [courses, courseSortMode],
  )

  const defaultCourseId = courses[0]?.id || 'kcsm'

  const grouped = useMemo(() => {
    const map: Record<string, typeof filteredTasks> = {}
    for (const c of courses) map[c.id] = []
    for (const t of filteredTasks) {
      const cid = taskCourseMap[t.id]
      const targetId = cid && map[cid] ? cid : defaultCourseId
      if (!map[targetId]) map[targetId] = []
      map[targetId].push(t)
    }
    for (const cid of Object.keys(map)) {
      map[cid] = sortChapters(map[cid], chapterSortMode, manualChapterOrder[cid])
    }
    return map
  }, [courses, filteredTasks, taskCourseMap, defaultCourseId, chapterSortMode, manualChapterOrder])

  const handleCreateCourse = () => {
    const name = newCourseName.trim()
    if (!name) return
    addCourse(name)
    setNewCourseName('')
    setCreatingCourse(false)
  }

  const handleDeleteCourse = (
    e: React.MouseEvent,
    course: { id: string; name: string },
    chapters: typeof tasks,
  ) => {
    e.stopPropagation()
    if (!isAdmin) return

    if (courses.length <= 1) {
      if (chapters.length === 0) {
        toast.error('至少需要保留一个默认课程')
        return
      }
      if (
        !window.confirm(
          `「${course.name}」是当前唯一课程，确定一键清空其下全部 ${chapters.length} 个章节吗？此操作不可恢复。`,
        )
      ) {
        return
      }
      chapters.forEach(t => removeTask(t.id))
      toast.success(`已清空课程「${course.name}」下的 ${chapters.length} 个章节`)
      return
    }

    const msg =
      chapters.length > 0
        ? `确定一键删除课程「${course.name}」及其下的 ${chapters.length} 个章节吗？此操作不可恢复。`
        : `确定删除课程「${course.name}」吗？`
    if (!window.confirm(msg)) return

    chapters.forEach(t => removeTask(t.id))
    removeCourse(course.id)
    toast.success(`已删除课程「${course.name}」`)
  }

  const handleDropChapter = (courseId: string, targetTaskId: string, orderedIds: string[]) => {
    if (!draggingChapter || draggingChapter.courseId !== courseId) return
    const fromIdx = orderedIds.indexOf(draggingChapter.taskId)
    const toIdx = orderedIds.indexOf(targetTaskId)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
    const next = [...orderedIds]
    const [moved] = next.splice(fromIdx, 1)
    next.splice(toIdx, 0, moved)
    reorderChapters(courseId, next)
    setDraggingChapter(null)
  }

  const sortedCourseIds = sortedCourses.map(c => c.id)

  return (
    <div className="flex flex-col gap-2.5">
      {/* 搜索 + 新建课程 */}
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          placeholder="搜索章节名称..."
          className="min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs outline-none focus:border-blue-500"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        {isAdmin && (
          <button
            type="button"
            onClick={() => setCreatingCourse(v => !v)}
            title="新建课程"
            className="flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <FolderPlus className="h-3.5 w-3.5 text-blue-600" />
            <span>课程</span>
          </button>
        )}
      </div>

      {/* 课程排序 & 章节排序工具栏 */}
      <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-200/80 bg-slate-50/80 p-1.5 text-[11px]">
        <label className="flex items-center gap-1 text-slate-600">
          <ArrowUpDown className="h-3 w-3 shrink-0 text-slate-400" />
          <span className="shrink-0">课程:</span>
          <select
            value={courseSortMode}
            onChange={e => setCourseSortMode(e.target.value as SortMode)}
            className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-1 py-0.5 text-[11px] text-slate-700 outline-none focus:border-blue-500"
            title="切换课程组排序方式"
          >
            <option value="manual">手动排序</option>
            <option value="name_asc">名称 A→Z</option>
            <option value="name_desc">名称 Z→A</option>
            <option value="time_asc">时间 早→晚</option>
            <option value="time_desc">时间 晚→早</option>
          </select>
        </label>

        <label className="flex items-center gap-1 text-slate-600">
          <ArrowUpDown className="h-3 w-3 shrink-0 text-slate-400" />
          <span className="shrink-0">章节:</span>
          <select
            value={chapterSortMode}
            onChange={e => setChapterSortMode(e.target.value as SortMode)}
            className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-1 py-0.5 text-[11px] text-slate-700 outline-none focus:border-blue-500"
            title="切换章节排序方式"
          >
            <option value="name_asc">文件名 A→Z</option>
            <option value="name_desc">文件名 Z→A</option>
            <option value="time_asc">时间 早→晚</option>
            <option value="time_desc">时间 晚→早</option>
            <option value="manual">手动排序</option>
          </select>
        </label>
      </div>

      {creatingCourse && (
        <div className="flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50/60 p-1.5">
          <input
            type="text"
            placeholder="输入课程名，如 KCSM"
            value={newCourseName}
            onChange={e => setNewCourseName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleCreateCourse()}
            className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs outline-none"
          />
          <button
            type="button"
            onClick={handleCreateCourse}
            className="rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-700"
          >
            确定
          </button>
        </div>
      )}

      {/* 课程 → 章节树 */}
      <div className="space-y-2.5">
        {sortedCourses.map((course, courseIdx) => {
          const chapters = grouped[course.id] || []
          const chapterIds = chapters.map(t => t.id)
          const isCollapsed = !!collapsedCourses[course.id]
          const isActiveCourse = activeCourseId === course.id
          const badgeStyle = COURSE_BADGE_STYLES[courseIdx % COURSE_BADGE_STYLES.length]

          return (
            <div
              key={course.id}
              draggable={isAdmin}
              onDragStart={() => {
                if (isAdmin) setDraggingCourseId(course.id)
              }}
              onDragOver={e => {
                if (isAdmin && draggingCourseId && draggingCourseId !== course.id) {
                  e.preventDefault()
                }
              }}
              onDrop={e => {
                if (isAdmin && draggingCourseId && draggingCourseId !== course.id) {
                  e.preventDefault()
                  reorderCourses(draggingCourseId, course.id)
                  setDraggingCourseId(null)
                }
              }}
              onDragEnd={() => setDraggingCourseId(null)}
              className={cn(
                'overflow-hidden rounded-xl border bg-card transition-all',
                isActiveCourse
                  ? 'border-primary/30 shadow-sm ring-1 ring-primary/15'
                  : 'border-border hover:border-border',
                draggingCourseId === course.id && 'opacity-50',
              )}
            >
              {/* 课程头 */}
              <div
                role="button"
                tabIndex={0}
                onClick={() => {
                  setActiveCourse(course.id)
                  setCollapsedCourses(prev => ({ ...prev, [course.id]: !prev[course.id] }))
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setActiveCourse(course.id)
                    setCollapsedCourses(prev => ({ ...prev, [course.id]: !prev[course.id] }))
                  }
                }}
                className={cn(
                  'flex w-full cursor-pointer items-center gap-2 px-2.5 py-2.5 text-left transition-colors select-none',
                  isActiveCourse
                    ? 'bg-primary-light text-primary'
                    : 'bg-muted/80 text-foreground hover:bg-accent',
                )}
              >
                {isAdmin && sortedCourses.length > 1 && (
                  <GripVertical
                    className="h-3.5 w-3.5 shrink-0 cursor-grab text-slate-300 hover:text-slate-500"
                    title="拖拽调整课程顺序"
                  />
                )}

                <div
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg shadow-xs',
                    badgeStyle,
                  )}
                >
                  <BookOpen className="h-4 w-4" />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-bold">{course.name}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] font-normal text-slate-500">
                    共 {chapters.length} 节章节
                  </div>
                  {chapters.length > 0 && (() => {
                    const doneCount = chapters.filter(
                      t => studyProgress[t.id]?.completed === 1,
                    ).length
                    const pct = Math.round((doneCount / chapters.length) * 100)
                    return (
                      <div className="mt-1.5">
                        <div className="mb-1 flex items-center justify-between text-[10px] text-slate-500">
                          <span>学习进度</span>
                          <span className="font-medium text-primary">
                            {doneCount} / {chapters.length}（{pct}%）
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            className="h-full rounded-full bg-primary transition-all duration-300"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    )
                  })()}
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  {isAdmin && sortedCourses.length > 1 && (
                    <>
                      <button
                        type="button"
                        disabled={courseIdx === 0}
                        onClick={e => {
                          e.stopPropagation()
                          moveCourse(course.id, 'up', sortedCourseIds)
                        }}
                        title="课程上移"
                        className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={courseIdx === sortedCourses.length - 1}
                        onClick={e => {
                          e.stopPropagation()
                          moveCourse(course.id, 'down', sortedCourseIds)
                        }}
                        title="课程下移"
                        className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      disabled={autoBinding}
                      onClick={e => {
                        e.stopPropagation()
                        handleAutoBindPdfs(course.id, chapters)
                      }}
                      title="按文件名把 raw 目录里的课件自动关联到本课程各章节"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-40"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={e => handleDeleteCourse(e, course, chapters)}
                      title={
                        courses.length <= 1
                          ? '清空当前课程所有章节（管理员）'
                          : '一键删除该课程及下属章节（管理员）'
                      }
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation()
                      setCollapsedCourses(prev => ({ ...prev, [course.id]: !prev[course.id] }))
                    }}
                    title={isCollapsed ? '展开课程' : '折叠课程'}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* 章节列表 */}
              {!isCollapsed && (
                <div className="divide-y divide-slate-100 p-1.5">
                  {chapters.length === 0 ? (
                    <div className="py-3 text-center text-xs text-slate-400">暂无章节</div>
                  ) : (
                    chapters.map((task, idx) => {
                      const boundPdf = chapterPdfMap[task.id]
                      const selected = selectedId === task.id
                      return (
                        <div
                          key={task.id}
                          draggable={isAdmin}
                          onDragStart={e => {
                            e.stopPropagation()
                            if (isAdmin) setDraggingChapter({ courseId: course.id, taskId: task.id })
                          }}
                          onDragOver={e => {
                            if (
                              isAdmin &&
                              draggingChapter &&
                              draggingChapter.courseId === course.id &&
                              draggingChapter.taskId !== task.id
                            ) {
                              e.preventDefault()
                              e.stopPropagation()
                            }
                          }}
                          onDrop={e => {
                            e.preventDefault()
                            e.stopPropagation()
                            handleDropChapter(course.id, task.id, chapterIds)
                          }}
                          onDragEnd={() => setDraggingChapter(null)}
                          onClick={() => onSelect(task.id)}
                          className={cn(
                            'cursor-pointer rounded-md p-2 transition-colors',
                            selected
                              ? 'bg-primary-light ring-1 ring-primary/25'
                              : 'hover:bg-accent',
                            draggingChapter?.taskId === task.id && 'opacity-50',
                          )}
                        >
                          <div className="flex items-start gap-1.5">
                            {isAdmin && (
                              <GripVertical
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-grab text-slate-300 hover:text-slate-500"
                                title="拖拽调整章节顺序"
                              />
                            )}
                            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded bg-slate-100 text-[10px] font-semibold text-slate-600">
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
                                    className="min-w-0 flex-1 rounded border border-primary/40 bg-white px-1.5 py-0.5 text-xs outline-none focus:ring-1 focus:ring-primary/30"
                                  />
                                  <button
                                    onClick={() => confirmRename(task)}
                                    className="shrink-0 rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-primary/90"
                                  >
                                    确定
                                  </button>
                                  <button
                                    onClick={() => setRenamingTaskId(null)}
                                    className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent"
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <div className="group/name flex items-center gap-1">
                                  <div className="line-clamp-2 text-xs font-medium text-slate-800">
                                    {getChapterTitle(task)}
                                  </div>
                                  {isAdmin && (
                                    <button
                                      onClick={e => {
                                        e.stopPropagation()
                                        startRename(task)
                                      }}
                                      title="重命名"
                                      className="shrink-0 rounded p-0.5 text-slate-400 opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/name:opacity-100"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                  )}
                                </div>
                              )}
                              <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px]">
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
                                    'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-white transition-opacity',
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
                                  <Video className="h-2.5 w-2.5" />
                                  {task.status === 'SUCCESS'
                                    ? '已就绪'
                                    : task.status === 'FAILED'
                                      ? '失败'
                                      : task.status === 'PAUSED'
                                        ? '已暂停'
                                        : '生成中'}
                                </button>
                                {/* PDF 按钮：管理员可点击替换课件，学员只读 */}
                                <button
                                  type="button"
                                  disabled={!isAdmin}
                                  onClick={e => {
                                    e.stopPropagation()
                                    handleReplacePdf(task)
                                  }}
                                  title={
                                    isAdmin
                                      ? `点击替换课件${boundPdf ? `（当前：${boundPdf}）` : ''}`
                                      : boundPdf
                                        ? `已绑定课件：${boundPdf}`
                                        : '未绑定课件'
                                  }
                                  className={cn(
                                    'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5',
                                    boundPdf
                                      ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                                      : 'bg-slate-100 text-slate-500 ring-1 ring-slate-200',
                                    isAdmin && 'cursor-pointer hover:opacity-80',
                                  )}
                                >
                                  <FileText className="h-2.5 w-2.5" />
                                  <span>{boundPdf ? 'PDF' : '未绑定'}</span>
                                </button>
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
                                  className="max-w-[110px] rounded border border-slate-200 bg-white px-1 py-0.5 text-[10px] text-slate-500"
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
                                  disabled={idx === 0}
                                  onClick={e => {
                                    e.stopPropagation()
                                    moveChapter(course.id, task.id, 'up', chapterIds)
                                  }}
                                  className="h-5 w-5 p-0 text-slate-400 hover:text-slate-700 disabled:opacity-30"
                                  title="章节上移"
                                >
                                  <ArrowUp className="h-3 w-3" />
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={idx === chapters.length - 1}
                                  onClick={e => {
                                    e.stopPropagation()
                                    moveChapter(course.id, task.id, 'down', chapterIds)
                                  }}
                                  className="h-5 w-5 p-0 text-slate-400 hover:text-slate-700 disabled:opacity-30"
                                  title="章节下移"
                                >
                                  <ArrowDown className="h-3 w-3" />
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={e => {
                                    e.stopPropagation()
                                    removeTask(task.id)
                                  }}
                                  className="h-5 w-5 p-0 text-slate-400 hover:text-red-500"
                                  title="删除章节"
                                >
                                  <Trash className="h-3 w-3" />
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default NoteHistory
