import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
import { batchBindPdfApi, getChapterBindings } from '@/services/chapter.ts'

/**
 * 课程内章节（按与 NoteHistory 相同的分组规则推导）。
 *
 * 课程归属存在前端 localStorage 的 `taskCourseMap` 里，后端不知道
 * 「哪个 task 属于哪门课」，所以这一切只能在浏览器侧算。
 */
export function chaptersOfCourse(courseId: string) {
  const tasks = useTaskStore.getState().tasks as any[]
  const { courses, taskCourseMap } = useCourseStore.getState()
  const fallbackId = courses[0]?.id || 'kcsm'
  return tasks.filter(t => (taskCourseMap[t.id] || fallbackId) === courseId)
}

/** 把后端最新绑定表水合进本地 store（列表靠它判断是否显示「PDF」）。 */
export async function refreshChapterBindings() {
  try {
    const data: any = await getChapterBindings()
    // 迁移改名映射：服务器主绑定已在合并时改写，本地 N:M 额外项由此对齐（幂等）
    try {
      const res = await fetch('/api/ext/wiki/merge-rename-map')
      if (res.ok) {
        const d = await res.json()
        const raw: Record<string, any> = d?.rename_map || {}
        const mapping: Record<string, string> = {}
        for (const [oldName, v] of Object.entries(raw)) {
          const newName = typeof v === 'string' ? v : v?.new
          if (newName && newName !== oldName) mapping[oldName] = newName
        }
        useCourseStore.getState().remapChapterPdfFilenames(mapping)
      }
    } catch {
      // 静默：映射拉取失败不阻塞水合
    }
    if (data?.bindings) {
      useCourseStore.getState().hydrateChapterPdfMap(data.bindings)
    }
    return {
      bindings: (data?.bindings || {}) as Record<string, string>,
      knownTaskIds: (data?.known_task_ids || []) as string[],
    }
  } catch {
    return null
  }
}

export interface AutoBindResult {
  /** 本次新配对成功的章节数 */
  matched: number
  /** 本次参与配对的章节数（已绑定的会被跳过） */
  attempted: number
  /** 因为已绑定而跳过的章节数 */
  skipped: number
}

/**
 * 按文件名把 raw 目录里的课件自动关联到某门课程下尚未绑定的章节。
 *
 * 注意 course 固定传 `kcsm`：所有课件上传接口都写进默认课程的 raw 目录，
 * 传课程 id 会指到 `courses/<slug>/raw` 空目录，一个都匹配不上。
 */
export async function autoBindCoursePdfs(courseId: string): Promise<AutoBindResult> {
  const chapters = chaptersOfCourse(courseId)
  const { chapterPdfMap: bound, pdfUnbindTombstones: tombstones } = useCourseStore.getState()
  // 用户显式解绑过的章节（墓碑）不参与自动配对，避免「解绑后又自动关联」
  const targets = chapters.filter(t => !bound[t.id] && !tombstones?.[t.id])
  const skipped = chapters.length - targets.length

  if (targets.length === 0) {
    return { matched: 0, attempted: 0, skipped }
  }

  const data: any = await batchBindPdfApi(
    targets.map(t => t.id),
    [],
    'kcsm',
    targets.map(t => extractChapterName(t)),
  )

  await refreshChapterBindings()
  return {
    matched: Number(data?.total_matched || 0),
    attempted: targets.length,
    skipped,
  }
}
