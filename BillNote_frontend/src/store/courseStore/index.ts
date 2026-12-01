import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface CourseItem {
  id: string
  name: string
  createdAt?: number
}

export type SortMode = 'manual' | 'name_asc' | 'name_desc' | 'time_asc' | 'time_desc'

export function extractChapterName(task: any): string {
  if (task?.audioMeta?.title) return String(task.audioMeta.title)
  const rawUrl = String(task?.formData?.video_url || '')
  if (rawUrl) {
    const seg = rawUrl.split('/').pop() || rawUrl
    try {
      return decodeURIComponent(seg).replace(/\.[^/.]+$/, '')
    } catch {
      return seg.replace(/\.[^/.]+$/, '')
    }
  }
  return ''
}

export function sortCourses(courses: CourseItem[], mode: SortMode): CourseItem[] {
  if (mode === 'manual') return courses
  const list = [...courses]
  if (mode === 'name_asc') {
    return list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  }
  if (mode === 'name_desc') {
    return list.sort((a, b) => b.name.localeCompare(a.name, 'zh-CN', { numeric: true }))
  }
  if (mode === 'time_asc') {
    return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
  }
  if (mode === 'time_desc') {
    return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  }
  return list
}

export function sortChapters<T extends { id: string; createdAt?: string }>(
  chapters: T[],
  mode: SortMode,
  manualOrder?: string[],
): T[] {
  const list = [...chapters]
  if (mode === 'manual') {
    if (!manualOrder || manualOrder.length === 0) return list
    const pos = new Map(manualOrder.map((id, idx) => [id, idx]))
    return list.sort((a, b) => {
      const pa = pos.has(a.id) ? pos.get(a.id)! : Number.MAX_SAFE_INTEGER
      const pb = pos.has(b.id) ? pos.get(b.id)! : Number.MAX_SAFE_INTEGER
      return pa - pb
    })
  }
  if (mode === 'name_asc') {
    return list.sort((a, b) =>
      extractChapterName(a).localeCompare(extractChapterName(b), 'zh-CN', { numeric: true }),
    )
  }
  if (mode === 'name_desc') {
    return list.sort((a, b) =>
      extractChapterName(b).localeCompare(extractChapterName(a), 'zh-CN', { numeric: true }),
    )
  }
  if (mode === 'time_asc') {
    return list.sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime(),
    )
  }
  if (mode === 'time_desc') {
    return list.sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
    )
  }
  return list
}

interface CourseState {
  courses: CourseItem[]
  activeCourseId: string
  /** taskId -> courseId */
  taskCourseMap: Record<string, string>
  /** taskId -> raw filename (e.g. "01-迁移信息搜集.pdf") */
  chapterPdfMap: Record<string, string>
  /** 视频笔记生成完成后自动入库 Wiki（默认开启） */
  autoIngestToWiki: boolean
  /** 课程排序方式 */
  courseSortMode: SortMode
  /** 章节排序方式（默认按文件名自然升序） */
  chapterSortMode: SortMode
  /** 手动章节排序表：courseId -> taskId[] */
  manualChapterOrder: Record<string, string[]>

  addCourse: (name: string) => string
  removeCourse: (id: string) => void
  setActiveCourse: (id: string) => void
  assignTaskToCourse: (taskId: string, courseId: string) => void
  bindChapterPdf: (taskId: string, filename: string) => void
  unbindChapterPdf: (taskId: string) => void
  /** 用后端返回的绑定表整体覆盖（任务启动时水合） */
  hydrateChapterPdfMap: (map: Record<string, string>) => void
  setAutoIngestToWiki: (enabled: boolean) => void
  setCourseSortMode: (mode: SortMode) => void
  setChapterSortMode: (mode: SortMode) => void
  reorderCourses: (fromId: string, toId: string) => void
  moveCourse: (courseId: string, dir: 'up' | 'down', visibleOrderedIds?: string[]) => void
  reorderChapters: (courseId: string, orderedTaskIds: string[]) => void
  moveChapter: (
    courseId: string,
    taskId: string,
    dir: 'up' | 'down',
    currentOrderedIds: string[],
  ) => void
}

const DEFAULT_COURSE: CourseItem = { id: 'kcsm', name: 'KCSM', createdAt: 1 }

export const useCourseStore = create<CourseState>()(
  persist(
    (set, get) => ({
      courses: [DEFAULT_COURSE],
      activeCourseId: DEFAULT_COURSE.id,
      taskCourseMap: {},
      chapterPdfMap: {},
      autoIngestToWiki: true,
      courseSortMode: 'manual',
      chapterSortMode: 'name_asc',
      manualChapterOrder: {},

      addCourse: (rawName: string) => {
        const name = rawName.trim()
        if (!name) return get().activeCourseId
        const existing = get().courses.find(c => c.name === name)
        if (existing) {
          set({ activeCourseId: existing.id })
          return existing.id
        }
        const id = `course-${Date.now().toString(36)}`
        set(state => ({
          courses: [...state.courses, { id, name, createdAt: Date.now() }],
          activeCourseId: id,
        }))
        return id
      },

      removeCourse: (id: string) => {
        set(state => {
          if (state.courses.length <= 1) return state
          const remaining = state.courses.filter(c => c.id !== id)
          const fallbackId = remaining[0].id
          const nextMap: Record<string, string> = {}
          for (const [tid, cid] of Object.entries(state.taskCourseMap)) {
            nextMap[tid] = cid === id ? fallbackId : cid
          }
          const { [id]: _, ...nextManual } = state.manualChapterOrder
          return {
            courses: remaining,
            activeCourseId: state.activeCourseId === id ? fallbackId : state.activeCourseId,
            taskCourseMap: nextMap,
            manualChapterOrder: nextManual,
          }
        })
      },

      setActiveCourse: (id: string) => set({ activeCourseId: id }),

      assignTaskToCourse: (taskId: string, courseId: string) =>
        set(state => ({
          taskCourseMap: { ...state.taskCourseMap, [taskId]: courseId },
        })),

      bindChapterPdf: (taskId: string, filename: string) =>
        set(state => ({
          chapterPdfMap: { ...state.chapterPdfMap, [taskId]: filename },
        })),

      unbindChapterPdf: (taskId: string) =>
        set(state => {
          const { [taskId]: _, ...rest } = state.chapterPdfMap
          return { chapterPdfMap: rest }
        }),

      hydrateChapterPdfMap: (map: Record<string, string>) => set({ chapterPdfMap: map }),

      setAutoIngestToWiki: (enabled: boolean) => set({ autoIngestToWiki: enabled }),

      setCourseSortMode: (mode: SortMode) => set({ courseSortMode: mode }),

      setChapterSortMode: (mode: SortMode) => set({ chapterSortMode: mode }),

      reorderCourses: (fromId: string, toId: string) => {
        if (fromId === toId) return
        set(state => {
          const list = sortCourses(state.courses, state.courseSortMode)
          const fromIdx = list.findIndex(c => c.id === fromId)
          const toIdx = list.findIndex(c => c.id === toId)
          if (fromIdx < 0 || toIdx < 0) return state
          const [moved] = list.splice(fromIdx, 1)
          list.splice(toIdx, 0, moved)
          return { courses: list, courseSortMode: 'manual' }
        })
      },

      moveCourse: (courseId: string, dir: 'up' | 'down', visibleOrderedIds?: string[]) => {
        set(state => {
          const base = visibleOrderedIds
            ? visibleOrderedIds
                .map(id => state.courses.find(c => c.id === id))
                .filter(Boolean) as CourseItem[]
            : sortCourses(state.courses, state.courseSortMode)
          const idx = base.findIndex(c => c.id === courseId)
          const target = dir === 'up' ? idx - 1 : idx + 1
          if (idx < 0 || target < 0 || target >= base.length) return state
          const next = [...base]
          ;[next[idx], next[target]] = [next[target], next[idx]]
          return { courses: next, courseSortMode: 'manual' }
        })
      },

      reorderChapters: (courseId: string, orderedTaskIds: string[]) => {
        set(state => ({
          chapterSortMode: 'manual',
          manualChapterOrder: {
            ...state.manualChapterOrder,
            [courseId]: orderedTaskIds,
          },
        }))
      },

      moveChapter: (
        courseId: string,
        taskId: string,
        dir: 'up' | 'down',
        currentOrderedIds: string[],
      ) => {
        const idx = currentOrderedIds.indexOf(taskId)
        const target = dir === 'up' ? idx - 1 : idx + 1
        if (idx < 0 || target < 0 || target >= currentOrderedIds.length) return
        const next = [...currentOrderedIds]
        ;[next[idx], next[target]] = [next[target], next[idx]]
        set(state => ({
          chapterSortMode: 'manual',
          manualChapterOrder: {
            ...state.manualChapterOrder,
            [courseId]: next,
          },
        }))
      },
    }),
    { name: 'bilinote-course-storage' },
  ),
)
