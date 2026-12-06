import { compatStorage } from '../persistCompat'
import { PERSIST_KEYS } from '@/config/brand'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface CourseItem {
  id: string
  name: string
  createdAt?: number
}

export interface StagedVideoItem {
  url: string
  name: string
  platform: string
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

function buildLegacyPdfMap(pdfsMap: Record<string, string[]>): Record<string, string> {
  const legacy: Record<string, string> = {}
  for (const [tid, list] of Object.entries(pdfsMap)) {
    if (Array.isArray(list) && list.length > 0 && list[0]) {
      legacy[tid] = list[0]
    }
  }
  return legacy
}

function normalizeChapterPdfsMap(
  rawPdfsMap: Record<string, string[]> | undefined,
  rawLegacyMap: Record<string, string> | undefined,
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  if (rawPdfsMap && typeof rawPdfsMap === 'object') {
    for (const [tid, list] of Object.entries(rawPdfsMap)) {
      if (Array.isArray(list)) {
        const cleaned = Array.from(new Set(list.filter(Boolean)))
        if (cleaned.length > 0) result[tid] = cleaned
      }
    }
  }
  if (rawLegacyMap && typeof rawLegacyMap === 'object') {
    for (const [tid, fn] of Object.entries(rawLegacyMap)) {
      if (!fn) continue
      const existing = result[tid] || []
      if (!existing.includes(fn)) {
        result[tid] = [fn, ...existing]
      }
    }
  }
  return result
}

export function migrateCourseStateV1(persistedState: any): any {
  if (!persistedState || typeof persistedState !== 'object') return persistedState
  const chapterPdfsMap = normalizeChapterPdfsMap(
    persistedState.chapterPdfsMap,
    persistedState.chapterPdfMap,
  )
  return {
    ...persistedState,
    chapterPdfsMap,
    chapterPdfMap: buildLegacyPdfMap(chapterPdfsMap),
    pdfUnbindTombstones: persistedState.pdfUnbindTombstones || {},
    stagedVideos: persistedState.stagedVideos || {},
    stagedCourseware: persistedState.stagedCourseware || {},
  }
}

interface CourseState {
  courses: CourseItem[]
  activeCourseId: string
  /** taskId -> courseId */
  taskCourseMap: Record<string, string>
  /** Legacy single-file map: taskId -> primary raw filename (kept in sync with chapterPdfsMap) */
  chapterPdfMap: Record<string, string>
  /** N:M map: taskId -> raw filenames[] (1 video -> many PDFs, 1 PDF -> many videos) */
  chapterPdfsMap: Record<string, string[]>
  /** 用户显式解绑过的章节：自动关联不得复活这些章节（手动重新绑定即清除） */
  pdfUnbindTombstones: Record<string, boolean>
  /** Course staging cache: courseId -> uploaded videos waiting for「生成课程」 */
  stagedVideos: Record<string, StagedVideoItem[]>
  /** Course staging cache: courseId -> uploaded raw courseware filenames waiting for「生成课程」 */
  stagedCourseware: Record<string, string[]>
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
  /** Append deduplicated filename to taskId's bound courseware list */
  bindChapterPdf: (taskId: string, filename: string) => void
  /** Remove a specific filename from taskId, or all if filename is omitted */
  unbindChapterPdf: (taskId: string, filename?: string) => void
  /** Bind one courseware filename to multiple video chapters (1 -> N) */
  bindPdfToChapters: (filename: string, taskIds: string[]) => void
  /** Get all courseware filenames bound to a video chapter */
  getChapterPdfs: (taskId: string) => string[]
  /** 用后端返回的绑定表水合本地状态（兼容单文件与多文件） */
  hydrateChapterPdfMap: (map: Record<string, string | string[]>) => void
  /** 迁移改名映射：把本地绑定中的旧 raw 文件名重映射为新名（幂等，无命中不改状态） */
  remapChapterPdfFilenames: (mapping: Record<string, string>) => void

  addStagedVideo: (courseId: string, video: StagedVideoItem) => void
  removeStagedVideo: (courseId: string, indexOrUrl: number | string) => void
  addStagedCourseware: (courseId: string, filename: string) => void
  removeStagedCourseware: (courseId: string, filename: string) => void
  clearCourseStaging: (courseId: string) => void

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
  /** Clear all courses/bindings/staging back to default course (for KB clear / init) */
  resetAllCourseData: () => void
  /** Restore courses & bindings from backup client_state snapshot */
  restoreClientCourseState: (snapshot: Partial<CourseState>) => void
  /** 云同步水合：整体替换课程域字段（含暂存/排序/自动入库开关） */
  hydrateFromServer: (snapshot: any) => void
}

const DEFAULT_COURSE: CourseItem = { id: 'kcsm', name: 'KCSM', createdAt: 1 }

export const useCourseStore = create<CourseState>()(
  persist(
    (set, get) => ({
      courses: [DEFAULT_COURSE],
      activeCourseId: DEFAULT_COURSE.id,
      taskCourseMap: {},
      chapterPdfMap: {},
      chapterPdfsMap: {},
      pdfUnbindTombstones: {},
      stagedVideos: {},
      stagedCourseware: {},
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
          const { [id]: _m, ...nextManual } = state.manualChapterOrder
          const { [id]: _sv, ...nextStagedVideos } = state.stagedVideos
          const { [id]: _sc, ...nextStagedCourseware } = state.stagedCourseware
          return {
            courses: remaining,
            activeCourseId: state.activeCourseId === id ? fallbackId : state.activeCourseId,
            taskCourseMap: nextMap,
            manualChapterOrder: nextManual,
            stagedVideos: nextStagedVideos,
            stagedCourseware: nextStagedCourseware,
          }
        })
      },

      setActiveCourse: (id: string) => set({ activeCourseId: id }),

      assignTaskToCourse: (taskId: string, courseId: string) =>
        set(state => ({
          taskCourseMap: { ...state.taskCourseMap, [taskId]: courseId },
        })),

      bindChapterPdf: (taskId: string, filename: string) => {
        if (!taskId || !filename) return
        set(state => {
          const prevList =
            state.chapterPdfsMap[taskId] ||
            (state.chapterPdfMap[taskId] ? [state.chapterPdfMap[taskId]] : [])
          const nextList = prevList.includes(filename) ? prevList : [...prevList, filename]
          const nextPdfsMap = { ...state.chapterPdfsMap, [taskId]: nextList }
          const nextTomb = { ...state.pdfUnbindTombstones }
          delete nextTomb[taskId]
          return {
            chapterPdfsMap: nextPdfsMap,
            chapterPdfMap: { ...state.chapterPdfMap, [taskId]: nextList[0] },
            pdfUnbindTombstones: nextTomb,
          }
        })
      },

      unbindChapterPdf: (taskId: string, filename?: string) => {
        if (!taskId) return
        set(state => {
          const prevList =
            state.chapterPdfsMap[taskId] ||
            (state.chapterPdfMap[taskId] ? [state.chapterPdfMap[taskId]] : [])
          const nextList = filename ? prevList.filter(f => f !== filename) : []
          const nextPdfsMap = { ...state.chapterPdfsMap }
          const nextLegacy = { ...state.chapterPdfMap }
          if (nextList.length === 0) {
            delete nextPdfsMap[taskId]
            delete nextLegacy[taskId]
          } else {
            nextPdfsMap[taskId] = nextList
            nextLegacy[taskId] = nextList[0]
          }
          // 显式解绑留下墓碑：自动关联（上传课件/一键关联）不再复活该章节
          const nextTomb = { ...state.pdfUnbindTombstones, [taskId]: true }
          return {
            chapterPdfsMap: nextPdfsMap,
            chapterPdfMap: nextLegacy,
            pdfUnbindTombstones: nextTomb,
          }
        })
      },

      bindPdfToChapters: (filename: string, taskIds: string[]) => {
        if (!filename || !Array.isArray(taskIds) || taskIds.length === 0) return
        set(state => {
          const nextPdfsMap = { ...state.chapterPdfsMap }
          const nextLegacy = { ...state.chapterPdfMap }
          const nextTomb = { ...state.pdfUnbindTombstones }
          for (const taskId of taskIds) {
            if (!taskId) continue
            const prevList =
              nextPdfsMap[taskId] || (nextLegacy[taskId] ? [nextLegacy[taskId]] : [])
            const nextList = prevList.includes(filename) ? prevList : [...prevList, filename]
            nextPdfsMap[taskId] = nextList
            nextLegacy[taskId] = nextList[0]
            delete nextTomb[taskId]
          }
          return {
            chapterPdfsMap: nextPdfsMap,
            chapterPdfMap: nextLegacy,
            pdfUnbindTombstones: nextTomb,
          }
        })
      },

      getChapterPdfs: (taskId: string) => {
        const state = get()
        const list = state.chapterPdfsMap[taskId]
        if (Array.isArray(list) && list.length > 0) return list
        const single = state.chapterPdfMap[taskId]
        return single ? [single] : []
      },

      hydrateChapterPdfMap: (map: Record<string, string | string[]>) => {
        set(state => {
          const nextPdfsMap: Record<string, string[]> = { ...state.chapterPdfsMap }
          for (const [tid, val] of Object.entries(map || {})) {
            const incoming = Array.isArray(val) ? val.filter(Boolean) : val ? [val] : []
            if (incoming.length === 0) continue
            const existing = nextPdfsMap[tid] || []
            const merged = Array.from(new Set([...incoming, ...existing]))
            nextPdfsMap[tid] = merged
          }
          return {
            chapterPdfsMap: nextPdfsMap,
            chapterPdfMap: buildLegacyPdfMap(nextPdfsMap),
          }
        })
      },

      remapChapterPdfFilenames: (mapping: Record<string, string>) => {
        if (!mapping || Object.keys(mapping).length === 0) return
        set(state => {
          let changed = false
          const nextPdfsMap: Record<string, string[]> = {}
          for (const [tid, list] of Object.entries(state.chapterPdfsMap)) {
            const prev = Array.isArray(list) ? list : []
            const remapped = Array.from(new Set(prev.map(f => mapping[f] || f)))
            if (remapped.length !== prev.length || remapped.some((f, i) => f !== prev[i])) {
              changed = true
            }
            nextPdfsMap[tid] = remapped
          }
          // 兼容旧版单文件 map：legacy 值可能存在于 chapterPdfMap 而不在 N:M map 里
          const nextLegacy = { ...state.chapterPdfMap }
          for (const [tid, fn] of Object.entries(state.chapterPdfMap)) {
            const nn = fn ? mapping[fn] : undefined
            if (nn && nn !== fn) {
              changed = true
              nextLegacy[tid] = nn
            }
          }
          if (!changed) return state
          return {
            chapterPdfsMap: nextPdfsMap,
            chapterPdfMap: { ...nextLegacy, ...buildLegacyPdfMap(nextPdfsMap) },
          }
        })
      },

      addStagedVideo: (courseId: string, video: StagedVideoItem) => {
        if (!courseId || !video?.url) return
        set(state => {
          const prev = state.stagedVideos[courseId] || []
          if (prev.some(v => v.url === video.url)) return state
          return {
            stagedVideos: {
              ...state.stagedVideos,
              [courseId]: [...prev, video],
            },
          }
        })
      },

      removeStagedVideo: (courseId: string, indexOrUrl: number | string) => {
        if (!courseId) return
        set(state => {
          const prev = state.stagedVideos[courseId] || []
          const next =
            typeof indexOrUrl === 'number'
              ? prev.filter((_, idx) => idx !== indexOrUrl)
              : prev.filter(v => v.url !== indexOrUrl)
          return {
            stagedVideos: {
              ...state.stagedVideos,
              [courseId]: next,
            },
          }
        })
      },

      addStagedCourseware: (courseId: string, filename: string) => {
        if (!courseId || !filename) return
        set(state => {
          const prev = state.stagedCourseware[courseId] || []
          if (prev.includes(filename)) return state
          return {
            stagedCourseware: {
              ...state.stagedCourseware,
              [courseId]: [...prev, filename],
            },
          }
        })
      },

      removeStagedCourseware: (courseId: string, filename: string) => {
        if (!courseId) return
        set(state => {
          const prev = state.stagedCourseware[courseId] || []
          return {
            stagedCourseware: {
              ...state.stagedCourseware,
              [courseId]: prev.filter(f => f !== filename),
            },
          }
        })
      },

      clearCourseStaging: (courseId: string) => {
        if (!courseId) return
        set(state => {
          const nextVideos = { ...state.stagedVideos }
          const nextCourseware = { ...state.stagedCourseware }
          delete nextVideos[courseId]
          delete nextCourseware[courseId]
          return {
            stagedVideos: nextVideos,
            stagedCourseware: nextCourseware,
          }
        })
      },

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
            ? (visibleOrderedIds
                .map(id => state.courses.find(c => c.id === id))
                .filter(Boolean) as CourseItem[])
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

      resetAllCourseData: () =>
        set({
          courses: [DEFAULT_COURSE],
          activeCourseId: DEFAULT_COURSE.id,
          taskCourseMap: {},
          chapterPdfMap: {},
          chapterPdfsMap: {},
          stagedVideos: {},
          stagedCourseware: {},
          manualChapterOrder: {},
        }),

      restoreClientCourseState: (snapshot: Partial<CourseState>) => {
        if (!snapshot || typeof snapshot !== 'object') return
        const nextPdfsMap = normalizeChapterPdfsMap(
          snapshot.chapterPdfsMap,
          snapshot.chapterPdfMap,
        )
        const nextCourses =
          Array.isArray(snapshot.courses) && snapshot.courses.length > 0
            ? snapshot.courses
            : [DEFAULT_COURSE]
        const nextActive =
          snapshot.activeCourseId && nextCourses.some(c => c.id === snapshot.activeCourseId)
            ? snapshot.activeCourseId
            : nextCourses[0].id
        set({
          courses: nextCourses,
          activeCourseId: nextActive,
          taskCourseMap: snapshot.taskCourseMap || {},
          chapterPdfsMap: nextPdfsMap,
          chapterPdfMap: buildLegacyPdfMap(nextPdfsMap),
          stagedVideos: {},
          stagedCourseware: {},
          pdfUnbindTombstones: snapshot.pdfUnbindTombstones || {},
          manualChapterOrder: snapshot.manualChapterOrder || {},
        })
      },

      hydrateFromServer: (snapshot: any) => {
        if (!snapshot || typeof snapshot !== 'object') return
        const nextPdfsMap = normalizeChapterPdfsMap(
          snapshot.chapterPdfsMap,
          snapshot.chapterPdfMap,
        )
        const nextCourses =
          Array.isArray(snapshot.courses) && snapshot.courses.length > 0
            ? snapshot.courses
            : [DEFAULT_COURSE]
        const nextActive =
          snapshot.activeCourseId && nextCourses.some((c: any) => c.id === snapshot.activeCourseId)
            ? snapshot.activeCourseId
            : nextCourses[0].id
        set({
          courses: nextCourses,
          activeCourseId: nextActive,
          taskCourseMap: snapshot.taskCourseMap || {},
          chapterPdfsMap: nextPdfsMap,
          chapterPdfMap: buildLegacyPdfMap(nextPdfsMap),
          pdfUnbindTombstones: snapshot.pdfUnbindTombstones || {},
          manualChapterOrder: snapshot.manualChapterOrder || {},
          courseSortMode: snapshot.courseSortMode || get().courseSortMode,
          chapterSortMode: snapshot.chapterSortMode || get().chapterSortMode,
          autoIngestToWiki:
            typeof snapshot.autoIngestToWiki === 'boolean'
              ? snapshot.autoIngestToWiki
              : get().autoIngestToWiki,
          stagedVideos: snapshot.stagedVideos || {},
          stagedCourseware: snapshot.stagedCourseware || {},
        })
      },
    }),
    {
      name: PERSIST_KEYS.course, storage: compatStorage(),
      version: 2,
      migrate: (persistedState: any, version: number) => {
        if (version < 2) {
          return migrateCourseStateV1(persistedState)
        }
        return migrateCourseStateV1(persistedState)
      },
    },
  ),
)
