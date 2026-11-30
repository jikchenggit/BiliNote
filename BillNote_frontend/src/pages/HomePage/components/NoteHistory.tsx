import { FC, useMemo, useState } from 'react'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { cn } from '@/lib/utils.ts'
import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderPlus,
  Trash,
  Video,
} from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import Fuse from 'fuse.js'

interface NoteHistoryProps {
  onSelect: (taskId: string) => void
  selectedId: string | null
}

const NoteHistory: FC<NoteHistoryProps> = ({ onSelect, selectedId }) => {
  const tasks = useTaskStore(state => state.tasks)
  const removeTask = useTaskStore(state => state.removeTask)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const {
    courses,
    activeCourseId,
    taskCourseMap,
    chapterPdfMap,
    addCourse,
    setActiveCourse,
    assignTaskToCourse,
  } = useCourseStore()

  const [search, setSearch] = useState('')
  const [creatingCourse, setCreatingCourse] = useState(false)
  const [newCourseName, setNewCourseName] = useState('')
  const [collapsedCourses, setCollapsedCourses] = useState<Record<string, boolean>>({})

  const fuse = useMemo(
    () =>
      new Fuse(tasks, {
        keys: ['audioMeta.title'],
        threshold: 0.4,
      }),
    [tasks],
  )

  const filteredTasks = search.trim()
    ? fuse.search(search).map(result => result.item)
    : tasks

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
    return map
  }, [courses, filteredTasks, taskCourseMap, defaultCourseId])

  const handleCreateCourse = () => {
    const name = newCourseName.trim()
    if (!name) return
    addCourse(name)
    setNewCourseName('')
    setCreatingCourse(false)
  }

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
      <div className="space-y-2">
        {courses.map(course => {
          const chapters = grouped[course.id] || []
          const isCollapsed = !!collapsedCourses[course.id]
          const isActiveCourse = activeCourseId === course.id

          return (
            <div
              key={course.id}
              className="overflow-hidden rounded-lg border border-slate-200 bg-white"
            >
              {/* 课程头 */}
              <button
                type="button"
                onClick={() => {
                  setActiveCourse(course.id)
                  setCollapsedCourses(prev => ({ ...prev, [course.id]: !prev[course.id] }))
                }}
                className={cn(
                  'flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-semibold transition-colors',
                  isActiveCourse ? 'bg-blue-50/80 text-blue-800' : 'bg-slate-50 text-slate-700 hover:bg-slate-100',
                )}
              >
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                )}
                <BookMarked className="h-3.5 w-3.5 shrink-0 text-blue-600" />
                <span className="truncate">{course.name}</span>
                <span className="ml-auto rounded-full bg-white px-1.5 py-0.5 text-[10px] font-normal text-slate-500 shadow-2xs">
                  {chapters.length} 节
                </span>
              </button>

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
                          onClick={() => onSelect(task.id)}
                          className={cn(
                            'cursor-pointer rounded-md p-2 transition-colors',
                            selected
                              ? 'bg-blue-50 ring-1 ring-blue-300'
                              : 'hover:bg-slate-50',
                          )}
                        >
                          <div className="flex items-start gap-2">
                            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded bg-slate-100 text-[10px] font-semibold text-slate-600">
                              {idx + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="line-clamp-2 text-xs font-medium text-slate-800">
                                {task.audioMeta.title || '未命名章节'}
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px]">
                                <span
                                  className={cn(
                                    'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-white',
                                    task.status === 'SUCCESS'
                                      ? 'bg-blue-600'
                                      : task.status === 'FAILED'
                                        ? 'bg-red-500'
                                        : 'bg-emerald-500',
                                  )}
                                >
                                  <Video className="h-2.5 w-2.5" />
                                  {task.status === 'SUCCESS'
                                    ? '已就绪'
                                    : task.status === 'FAILED'
                                      ? '失败'
                                      : '生成中'}
                                </span>
                                {boundPdf && (
                                  <span
                                    title={boundPdf}
                                    className="inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700 ring-1 ring-emerald-200"
                                  >
                                    <FileText className="h-2.5 w-2.5" />
                                    <span>PDF</span>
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
                                  className="max-w-[120px] rounded border border-slate-200 bg-white px-1 py-0.5 text-[10px] text-slate-500"
                                  title="移动到其他课程"
                                >
                                  {courses.map(c => (
                                    <option key={c.id} value={c.id}>
                                      {c.name}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span />
                              )}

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
