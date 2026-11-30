import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface CourseItem {
  id: string
  name: string
}

interface CourseState {
  courses: CourseItem[]
  activeCourseId: string
  /** taskId -> courseId */
  taskCourseMap: Record<string, string>
  /** taskId -> raw filename (e.g. "01-迁移信息搜集.pdf") */
  chapterPdfMap: Record<string, string>

  addCourse: (name: string) => string
  removeCourse: (id: string) => void
  setActiveCourse: (id: string) => void
  assignTaskToCourse: (taskId: string, courseId: string) => void
  bindChapterPdf: (taskId: string, filename: string) => void
  unbindChapterPdf: (taskId: string) => void
}

const DEFAULT_COURSE: CourseItem = { id: 'kcsm', name: 'KCSM' }

export const useCourseStore = create<CourseState>()(
  persist(
    (set, get) => ({
      courses: [DEFAULT_COURSE],
      activeCourseId: DEFAULT_COURSE.id,
      taskCourseMap: {},
      chapterPdfMap: {},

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
          courses: [...state.courses, { id, name }],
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
          return {
            courses: remaining,
            activeCourseId: state.activeCourseId === id ? fallbackId : state.activeCourseId,
            taskCourseMap: nextMap,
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
    }),
    { name: 'bilinote-course-storage' },
  ),
)

