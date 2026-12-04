import { useCallback, useEffect, useRef } from 'react'
import { useAuthStore } from '@/store/authStore'
import { useCourseStore } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
import {
  fetchClientState,
  pushClientState,
  extractConflict,
  type ClientStateSnapshot,
} from '@/services/clientState'

// 课程树跨域名/设备跟随账号：登录时拉取服务端快照水合（首登且本地非空则 seed），
// 之后订阅 courseStore/taskStore 变更防抖推送。笔记正文/转写不推送（task_status 回源）。
const PUSH_DEBOUNCE_MS = 1500

function buildPayload(): ClientStateSnapshot {
  const c = useCourseStore.getState()
  const t = useTaskStore.getState()
  return {
    course: {
      courses: c.courses,
      activeCourseId: c.activeCourseId,
      taskCourseMap: c.taskCourseMap,
      chapterPdfMap: c.chapterPdfMap,
      chapterPdfsMap: c.chapterPdfsMap,
      pdfUnbindTombstones: c.pdfUnbindTombstones,
      manualChapterOrder: c.manualChapterOrder,
      courseSortMode: c.courseSortMode,
      chapterSortMode: c.chapterSortMode,
      autoIngestToWiki: c.autoIngestToWiki,
      stagedVideos: c.stagedVideos,
      stagedCourseware: c.stagedCourseware,
    },
    // 只同步章节元数据，剔除 markdown/transcript（服务器 note_results 为权威）
    tasks: t.tasks.map(task => ({
      id: task.id,
      status: task.status,
      createdAt: task.createdAt,
      platform: (task as { platform?: string }).platform,
      audioMeta: task.audioMeta,
      formData: task.formData,
      queueClearedAt: task.queueClearedAt,
      videoReplacedAt: task.videoReplacedAt,
    })),
    currentTaskId: t.currentTaskId,
  }
}

function hasContent(p: ClientStateSnapshot): boolean {
  const c = p.course || {}
  return (
    (Array.isArray(p.tasks) && p.tasks.length > 0) ||
    (Array.isArray(c.courses) && c.courses.length > 1) ||
    Object.keys(c.taskCourseMap || {}).length > 0 ||
    Object.keys(c.chapterPdfsMap || {}).length > 0
  )
}

function applySnapshot(s: ClientStateSnapshot, hydratingRef: { current: boolean }) {
  hydratingRef.current = true
  try {
    if (s.course) useCourseStore.getState().hydrateFromServer(s.course)
    useTaskStore.getState().hydrateTasksMeta(s.tasks || [], s.currentTaskId ?? null)
  } finally {
    hydratingRef.current = false
  }
}

export function useClientStateSync() {
  const userId = useAuthStore(s => s.user?.id ?? null)
  const baseRef = useRef<string | null>(null)
  const readyRef = useRef(false)
  const hydratingRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const pushingRef = useRef(false)

  const doPush = useCallback(async () => {
    if (pushingRef.current) return
    if (!useAuthStore.getState().token) return
    const payload = buildPayload()
    if (!hasContent(payload) && baseRef.current == null) return
    pushingRef.current = true
    try {
      const res = await pushClientState(payload, baseRef.current)
      baseRef.current = res.updated_at
    } catch (e) {
      const conflict = extractConflict(e)
      if (conflict) {
        // 乐观冲突：合并服务器态后重试一次；仍冲突留待下次变更再推
        applySnapshot(conflict.state, hydratingRef)
        baseRef.current = conflict.updated_at
        try {
          const retry = await pushClientState(buildPayload(), baseRef.current)
          baseRef.current = retry.updated_at
        } catch {
          /* 忽略 */
        }
      }
      // 非冲突错误（离线/401）静默：保留本地，下次变更再推
    } finally {
      pushingRef.current = false
    }
  }, [])

  const schedulePush = useCallback(() => {
    if (!readyRef.current || hydratingRef.current) return
    if (!useAuthStore.getState().token) return
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void doPush()
    }, PUSH_DEBOUNCE_MS)
  }, [doPush])

  // 登录态变化：拉取远端水合；服务器无记录且本地非空 → seed 推送（存量迁移入口）
  useEffect(() => {
    readyRef.current = false
    baseRef.current = null
    if (userId == null) return
    let cancelled = false
    ;(async () => {
      hydratingRef.current = true
      try {
        const remote = await fetchClientState()
        if (cancelled) return
        if (remote && remote.state) {
          baseRef.current = remote.updated_at
          applySnapshot(remote.state, hydratingRef)
        } else {
          const payload = buildPayload()
          if (hasContent(payload)) {
            const res = await pushClientState(payload, null)
            if (!cancelled) baseRef.current = res.updated_at
          }
        }
      } catch {
        // 离线/未授权：保留本地，ready 后变更仍会尝试推
      } finally {
        if (!cancelled) {
          hydratingRef.current = false
          readyRef.current = true
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [userId])

  // 订阅两个 store 变更防抖推送（水合期间 hydratingRef 挡回声）
  useEffect(() => {
    const un1 = useCourseStore.subscribe(schedulePush)
    const un2 = useTaskStore.subscribe(schedulePush)
    return () => {
      un1()
      un2()
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
    }
  }, [schedulePush])
}