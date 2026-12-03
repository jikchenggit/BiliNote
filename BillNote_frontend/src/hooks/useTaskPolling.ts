import { useEffect, useRef } from 'react'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { useNotificationStore } from '@/store/notificationStore'
import { get_task_status } from '@/services/note.ts'
import { stripThinking } from '@/utils/thinking'

const AUTO_INGESTED_KEY = 'bilinote-auto-ingested-tasks'
const TRANSCRIPT_REFRESH_KEY = 'bilinote-transcript-refresh-v1'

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
                  detail: '已完成音视频转写与 AI 笔记总结，点击可查看章节',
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

                // 视频笔记生成完成后自动入库到所属课程的演进 Wiki
                const mdText = typeof markdown === 'string' ? markdown.trim() : ''
                if (
                  courseState.autoIngestToWiki &&
                  mdText.length >= 10 &&
                  !hasBeenAutoIngested(task.id)
                ) {
                  markAutoIngested(task.id)
                  fetch('/api/ext/wiki/ingest-note', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      ...useAuthStore.getState().getAuthHeaders(),
                    },
                    body: JSON.stringify({
                      title: audio_meta?.title || '视频笔记',
                      content: mdText,
                      course: courseName,
                      provider_id: task.formData?.provider_id || undefined,
                      model_name: task.formData?.model_name || undefined,
                    }),
                  })
                    .then(r => {
                      if (r.ok) {
                        useNotificationStore.getState().addNotification({
                          kind: 'wiki',
                          title: `已提交自动入库「${courseName}」Wiki：${videoTitle}`,
                          detail: '视频笔记已加入课件 Wiki 后台编译队列',
                          course: courseName,
                          taskId: task.id,
                          dedupeKey: `wiki-auto:${task.id}`,
                        })
                      }
                    })
                    .catch(err => console.warn('自动入库 Wiki 失败：', err))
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
