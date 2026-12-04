import { useEffect, useRef } from 'react'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { useNotificationStore } from '@/store/notificationStore'
import { get_task_status } from '@/services/note.ts'
import { stripThinking } from '@/utils/thinking'

const AUTO_INGESTED_KEY = 'bilinote-auto-ingested-tasks'
const TRANSCRIPT_REFRESH_KEY = 'bilinote-transcript-refresh-v1'

// 在途去重：改为「提交成功才标记」后，重叠的两轮轮询可能同时看到 SUCCESS
// 各自提交；模块级 Set 挡住重复提交（localStorage 标记只在 r.ok 后写）。
const inflightAutoIngest = new Set<string>()
// 补触发对账每会话只跑一次；拉取失败时复位，下次加载再试
let autoIngestReconciled = false

function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function hasBeenAutoIngested(taskId: string): boolean {
  try {
    const raw = localStorage.getItem(AUTO_INGESTED_KEY)
    if (!raw) return false
    const arr: string[] = JSON.parse(raw)
    return arr.includes(taskId)
  } catch {
    return false
  }
}

function markAutoIngested(taskId: string): void {
  try {
    const raw = localStorage.getItem(AUTO_INGESTED_KEY)
    const arr: string[] = raw ? JSON.parse(raw) : []
    if (!arr.includes(taskId)) {
      arr.push(taskId)
      if (arr.length > 500) arr.splice(0, arr.length - 500)
      localStorage.setItem(AUTO_INGESTED_KEY, JSON.stringify(arr))
    }
  } catch {
    // ignore
  }
}

function unmarkAutoIngested(taskId: string): void {
  try {
    const raw = localStorage.getItem(AUTO_INGESTED_KEY)
    if (!raw) return
    const arr: string[] = JSON.parse(raw)
    localStorage.setItem(AUTO_INGESTED_KEY, JSON.stringify(arr.filter(id => id !== taskId)))
  } catch {
    // ignore
  }
}

interface AutoIngestPayload {
  taskId: string
  title: string
  markdown: string
  courseName: string
  providerId?: string
  modelName?: string
}

/**
 * 提交视频笔记自动入库。只有后端真正受理（r.ok）才写 localStorage 标记；
 * 失败/拒绝不标记，留给台账对账补触发重试（旧版先标记后提交，
 * 请求失败会把笔记永久挡在 Wiki 外）。
 */
function submitAutoIngest(p: AutoIngestPayload, opts?: { force?: boolean }): void {
  if (inflightAutoIngest.has(p.taskId)) return
  if (!opts?.force && hasBeenAutoIngested(p.taskId)) return
  inflightAutoIngest.add(p.taskId)
  fetch('/api/ext/wiki/ingest-note', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...useAuthStore.getState().getAuthHeaders(),
    },
    body: JSON.stringify({
      title: p.title,
      content: p.markdown,
      course: p.courseName,
      provider_id: p.providerId || undefined,
      model_name: p.modelName || undefined,
    }),
  })
    .then(r => {
      if (r.ok) {
        markAutoIngested(p.taskId)
        useNotificationStore.getState().addNotification({
          kind: 'wiki',
          title: `已提交自动入库「${p.courseName}」Wiki：${p.title}`,
          detail: '视频笔记已加入课件 Wiki 后台编译队列',
          course: p.courseName,
          taskId: p.taskId,
          dedupeKey: `wiki-auto:${p.taskId}`,
        })
      } else {
        console.warn(`⚠️ 自动入库 Wiki 被拒绝（HTTP ${r.status}），不标记，等待补触发：`, p.taskId)
      }
    })
    .catch(err => console.warn('自动入库 Wiki 失败（不标记，下次加载对账补提交）：', err))
    .finally(() => inflightAutoIngest.delete(p.taskId))
}

export const useTaskPolling = (interval = 3000) => {
  const tasks = useTaskStore(state => state.tasks)
  const updateTaskContent = useTaskStore(state => state.updateTaskContent)
  const updateTaskStatus = useTaskStore(state => state.updateTaskStatus)
  const removeTask = useTaskStore(state => state.removeTask)

  const tasksRef = useRef(tasks)

  // 每次 tasks 更新，把最新的 tasks 同步进去
  useEffect(() => {
    tasksRef.current = tasks
  }, [tasks])

  // 云同步水合后的 SUCCESS 章节正文为空：按需经 task_status 回源填充（不追加版本）。
  // 独立于转写繁→简回源门控；每个任务本轮只尝试一次，失败保留空态不刷屏。
  const markdownFilledRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const missing = tasks.filter(
      t =>
        t.status === 'SUCCESS' &&
        (!t.markdown || (Array.isArray(t.markdown) && t.markdown.length === 0)) &&
        !markdownFilledRef.current.has(t.id),
    )
    if (missing.length === 0) return
    missing.forEach(t => markdownFilledRef.current.add(t.id))
    ;(async () => {
      await Promise.allSettled(
        missing.map(async t => {
          try {
            const res = await get_task_status(t.id)
            if (res?.status === 'SUCCESS' && res.result) {
              useTaskStore.getState().setTaskResultFromServer(t.id, res.result)
            }
          } catch {
            // 回源失败保留空态，下次加载再试
          }
        }),
      )
    })()
  }, [tasks])

  // 一次性回源：服务器磁盘转写统一繁→简后，浏览器旧缓存里的繁体副本
  // 按 SUCCESS 任务回源替换一次（think 已由 taskStore migrate 清洗）
  const transcriptRefreshedRef = useRef(false)
  useEffect(() => {
    if (transcriptRefreshedRef.current) return
    try {
      if (localStorage.getItem(TRANSCRIPT_REFRESH_KEY)) return
    } catch {
      return
    }
    const successTasks = tasks.filter(t => t.status === 'SUCCESS')
    if (successTasks.length === 0) return
    transcriptRefreshedRef.current = true
    ;(async () => {
      await Promise.allSettled(
        successTasks.map(async t => {
          try {
            const res = await get_task_status(t.id)
            if (res?.status === 'SUCCESS' && res.result?.transcript) {
              useTaskStore.getState().refreshTaskTranscript(t.id, res.result.transcript)
            }
          } catch (e) {
            console.warn(`⚠️ 任务 ${t.id} 转写回源失败，保留本地副本：`, e)
          }
        }),
      )
      try {
        localStorage.setItem(TRANSCRIPT_REFRESH_KEY, '1')
      } catch {
        // ignore
      }
    })()
  }, [tasks])

  // 台账对账补触发（每会话一次）：已 SUCCESS 但台账里没有任何入库记录的笔记
  // （旧版 mark-before-fetch 失败残留 / 提交前页面关闭）清除陈旧标记并补提交。
  // 台账已有记录（含 failed/cancelled）的不自动重提，由用户在任务中心显式重试。
  const reconcileStartedRef = useRef(false)
  useEffect(() => {
    if (autoIngestReconciled || reconcileStartedRef.current) return
    const courseState = useCourseStore.getState()
    if (!courseState.autoIngestToWiki) return
    if (useAuthStore.getState().user?.role !== 'admin') return
    const candidates = tasks.filter(
      t => t.status === 'SUCCESS' && typeof t.markdown === 'string' && t.markdown.trim().length >= 10,
    )
    if (candidates.length === 0) return
    const courseNameOf = (t: (typeof candidates)[number]) => {
      const cid = courseState.taskCourseMap[t.id] || courseState.activeCourseId
      return (
        courseState.courses.find(c => c.id === cid)?.name ||
        courseState.courses[0]?.name ||
        'KCSM'
      )
    }
    reconcileStartedRef.current = true
    ;(async () => {
      try {
        // global 模式台账一次返回全部课程；course 模式按候选任务所属课程逐库拉取
        let isGlobal = false
        try {
          const scopeRes = await fetch('/api/ext/wiki/scope')
          if (scopeRes.ok) isGlobal = (await scopeRes.json())?.wiki_scope === 'global'
        } catch {
          // 范围拉取失败按 course 模式处理
        }
        const courseNames = isGlobal
          ? ['kcsm']
          : Array.from(new Set(candidates.map(courseNameOf)))
        const covered = new Set<string>()
        for (const cn of courseNames) {
          const res = await fetch(`/api/ext/wiki/ingest-ledger?course=${encodeURIComponent(cn)}`)
          if (!res.ok) throw new Error(`ingest-ledger HTTP ${res.status}`)
          const d = await res.json()
          for (const it of Array.isArray(d.items) ? d.items : []) {
            if (it.kind === 'video-note' && it.match_key) covered.add(normWs(String(it.match_key)))
          }
        }
        autoIngestReconciled = true
        for (const t of candidates) {
          const title = t.audioMeta?.title || '视频笔记'
          const keys = [
            normWs(`视频笔记-${title}`),
            normWs(`视频笔记-${extractChapterName(t) || ''}`),
          ]
          if (keys.some(k => covered.has(k))) continue
          unmarkAutoIngested(t.id)
          submitAutoIngest(
            {
              taskId: t.id,
              title,
              markdown: typeof t.markdown === 'string' ? t.markdown.trim() : '',
              courseName: courseNameOf(t),
              providerId: t.formData?.provider_id,
              modelName: t.formData?.model_name,
            },
            { force: true },
          )
        }
      } catch (e) {
        reconcileStartedRef.current = false
        console.warn('⚠️ 自动入库对账补触发失败，下次加载重试：', e)
      }
    })()
  }, [tasks])

  useEffect(() => {
    const timer = setInterval(async () => {
      const pendingTasks = tasksRef.current.filter(
        task => task.status != 'SUCCESS' && task.status != 'FAILED'
      )

      // 无活跃任务时跳过轮询
      if (pendingTasks.length === 0) return

      await Promise.allSettled(
        pendingTasks.map(async task => {
          try {
            const res = await get_task_status(task.id)
            const { status } = res

            if (status && status !== task.status) {
              if (status === 'SUCCESS') {
                const { markdown: rawMarkdown, transcript, audio_meta } = res.result
                // 入库/入缓存/自动入 Wiki 前统一剥离思考块（与后端同口径）
                const markdown =
                  typeof rawMarkdown === 'string' ? stripThinking(rawMarkdown) : rawMarkdown
                const courseState = useCourseStore.getState()
                const cid = courseState.taskCourseMap[task.id] || courseState.activeCourseId
                const courseName =
                  courseState.courses.find(c => c.id === cid)?.name ||
                  courseState.courses[0]?.name ||
                  'KCSM'
                const videoTitle = audio_meta?.title || '未命名视频'

                useNotificationStore.getState().addNotification({
                  kind: 'video',
                  title: `笔记生成成功：${videoTitle}`,
                  detail: '已完成音视频转写与 AI 笔记总结，点击可在任务中心定位该任务',
                  course: courseName,
                  taskId: task.id,
                  dedupeKey: `video:${task.id}`,
                })

                updateTaskContent(task.id, {
                  status,
                  markdown,
                  transcript,
                  audioMeta: audio_meta,
                })

                // 视频笔记生成完成后自动入库到所属课程的演进 Wiki（提交成功才标记）
                const mdText = typeof markdown === 'string' ? markdown.trim() : ''
                if (courseState.autoIngestToWiki && mdText.length >= 10) {
                  submitAutoIngest({
                    taskId: task.id,
                    title: audio_meta?.title || '视频笔记',
                    markdown: mdText,
                    courseName,
                    providerId: task.formData?.provider_id,
                    modelName: task.formData?.model_name,
                  })
                }
              } else if (status === 'FAILED') {
                updateTaskContent(task.id, { status })
                // 失败也要进消息中心（与成功同口径）：带后端持久化真因，
                // 点击跳任务中心定位重试；dedupeKey 与任务中心轮询共用防重复。
                const courseState = useCourseStore.getState()
                const cid = courseState.taskCourseMap[task.id] || courseState.activeCourseId
                const courseName =
                  courseState.courses.find(c => c.id === cid)?.name ||
                  courseState.courses[0]?.name ||
                  'KCSM'
                useNotificationStore.getState().addNotification({
                  kind: 'video',
                  failed: true,
                  title: `笔记生成失败：${extractChapterName(task) || '未命名视频'}`,
                  detail: (res as any).message || '后端未记录失败原因，可在任务中心查看并重试',
                  course: courseName,
                  taskId: task.id,
                  dedupeKey: `video-failed:${task.id}`,
                })
                console.warn(`⚠️ 任务 ${task.id} 失败`)
              } else {
                updateTaskContent(task.id, { status })
              }
            }
          } catch (e) {
            // 批量上传大文件时偶尔网络抖动，不误判任务为 FAILED，等下轮继续轮询
            console.warn(`⚠️ 任务 ${task.id} 轮询暂时失败，下轮重试：`, e)
          }
        })
      )
    }, interval)

    return () => clearInterval(timer)
  }, [interval])
}
