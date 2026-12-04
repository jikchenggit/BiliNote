import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { delete_task, generateNote } from '@/services/note.ts'
import { v4 as uuidv4 } from 'uuid'
import toast from 'react-hot-toast'
import { get, set, del } from 'idb-keyval'
import { cleanNoteMarkdown, stripThinking } from '@/utils/thinking'


export type TaskStatus = 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILD'

export interface AudioMeta {
  cover_url: string
  duration: number
  file_path: string
  platform: string
  raw_info: any
  title: string
  video_id: string
}

export interface Segment {
  start: number
  end: number
  text: string
}

export interface Transcript {
  full_text: string
  language: string
  raw: any
  segments: Segment[]
}
export interface Markdown {
  ver_id: string
  content: string
  style: string
  model_name: string
  created_at: string
}

export interface Task {
  id: string
  markdown: string|Markdown [] //为了兼容之前的笔记
  transcript: Transcript
  status: TaskStatus
  audioMeta: AudioMeta
  createdAt: string
  // 队列清理标记：仅表示「已移出批量队列视图」，笔记/章节数据不动；重试时清除
  queueClearedAt?: string
  // 视频替换标记：旧笔记仍是旧视频生成的，待用户手动重新生成；重新生成成功时清除
  videoReplacedAt?: string
  formData: {
    video_url: string
    link: undefined | boolean
    screenshot: undefined | boolean
    platform: string
    quality: string
    model_name: string
    provider_id: string
  }
}

interface TaskStore {
  tasks: Task[]
  currentTaskId: string | null
  addPendingTask: (taskId: string, platform: string) => void
  updateTaskContent: (id: string, data: Partial<Omit<Task, 'id' | 'createdAt'>>) => void
  removeTask: (id: string) => void
  markTasksQueueCleared: (ids: string[]) => void
  markVideoReplaced: (id: string, at?: string) => void
  clearTasks: () => void
  setCurrentTask: (taskId: string | null) => void
  getCurrentTask: () => Task | null
  retryTask: (id: string) => void
  refreshTaskTranscript: (id: string, transcript: Transcript) => void
}

export const useTaskStore = create<TaskStore>()(
  persist(
    (set, get) => ({
      tasks: [],
      currentTaskId: null,

      addPendingTask: (taskId: string, platform: string, formData: any) =>

        set(state => ({
          tasks: [
            {
              formData: formData,
              id: taskId,
              status: 'PENDING',
              markdown: '',
              platform: platform,
              transcript: {
                full_text: '',
                language: '',
                raw: null,
                segments: [],
              },
              createdAt: new Date().toISOString(),
              audioMeta: {
                cover_url: '',
                duration: 0,
                file_path: '',
                platform: '',
                raw_info: null,
                title: '',
                video_id: '',
              },
            },
            ...state.tasks,
          ],
          currentTaskId: taskId, // 默认设置为当前任务
        })),

      updateTaskContent: (id, data) =>
          set(state => ({
            tasks: state.tasks.map(task => {
              if (task.id !== id) return task

              if (task.status === 'SUCCESS' && data.status === 'SUCCESS') return task

              // 写入时统一剥离思考块（与后端入库同口径），不让 think 进缓存与版本历史
              if (data.markdown !== undefined) {
                data = { ...data, markdown: cleanNoteMarkdown(data.markdown) }
              }

              // 如果是 markdown 字符串，封装为版本
              if (typeof data.markdown === 'string') {
                const prev = task.markdown
                const newVersion: Markdown = {
                  ver_id: `${task.id}-${uuidv4()}`,
                  content: data.markdown,
                  style: task.formData.style || '',
                  model_name: task.formData.model_name || '',
                  created_at: new Date().toISOString(),
                }

                let updatedMarkdown: Markdown[]
                if (Array.isArray(prev)) {
                  updatedMarkdown = [newVersion, ...prev]
                } else {
                  updatedMarkdown = [
                    newVersion,
                    ...(typeof prev === 'string' && prev
                        ? [{
                          ver_id: `${task.id}-${uuidv4()}`,
                          content: stripThinking(prev),
                          style: task.formData.style || '',
                          model_name: task.formData.model_name || '',
                          created_at: new Date().toISOString(),
                        }]
                        : []),
                  ]
                }

                return {
                  ...task,
                  ...data,
                  markdown: updatedMarkdown,
                  // 重新生成成功：清除「视频已替换待重生成」标记
                  ...(data.status === 'SUCCESS' ? { videoReplacedAt: undefined } : {}),
                }
              }

              return {
                ...task,
                ...data,
                ...(data.status === 'SUCCESS' ? { videoReplacedAt: undefined } : {}),
              }
            }),
          })),


      getCurrentTask: () => {
        const currentTaskId = get().currentTaskId
        return get().tasks.find(task => task.id === currentTaskId) || null
      },
      retryTask: async (id: string, payload?: any) => {

        if (!id){
          toast.error('任务不存在')
          return
        }
        const task = get().tasks.find(task => task.id === id)
        console.log('retry',task)
        if (!task) return

        const newFormData = payload || task.formData
        try {
          await generateNote({
            ...newFormData,
            task_id: id,
          })
        } catch (e: any) {
          // 就绪门禁：转写模型未下载好。不要把任务标成 PENDING（会一直转），
          // 给提示让用户先去下载。
          if (e?.data?.reason === 'transcriber_model_not_ready') {
            toast.error(
              e?.data?.downloading
                ? '转写模型正在下载中，请稍候再重试'
                : '转写模型尚未下载，请先去「设置 → 音频转写配置」页下载',
            )
            return
          }
          console.error('重试任务失败：', e)
          return
        }

        set(state => ({
          tasks: state.tasks.map(t =>
              t.id === id
                  ? {
                    ...t,
                    formData: newFormData, // ✅ 显式更新 formData
                    status: 'PENDING',
                    queueClearedAt: undefined, // 重试后重新回到批量队列视图
                  }
                  : t
          ),
        }))
      },


      removeTask: async id => {
        const task = get().tasks.find(t => t.id === id)

        // 更新 Zustand 状态
        set(state => ({
          tasks: state.tasks.filter(task => task.id !== id),
          currentTaskId: state.currentTaskId === id ? null : state.currentTaskId,
        }))

        // 调用后端删除接口（按 task_id 精确清理数据库记录与磁盘文件）
        await delete_task({
          task_id: id,
          video_id: task?.audioMeta?.video_id,
          platform: task?.formData?.platform || 'local',
        })
      },

      // 仅对终态任务打队列清理标记（隐藏于批量队列视图），
      // 不调 delete_task、不动笔记与章节数据
      markTasksQueueCleared: ids =>
        set(state => {
          const idSet = new Set(ids)
          const now = new Date().toISOString()
          return {
            tasks: state.tasks.map(t =>
              // 历史状态字符串含 FAILED（TaskStatus 联合类型有遗留拼写 FAILD），按字符串比较
              idSet.has(t.id) && (String(t.status) === 'SUCCESS' || String(t.status) === 'FAILED')
                ? { ...t, queueClearedAt: now }
                : t,
            ),
          }
        }),

      clearTasks: () => set({ tasks: [], currentTaskId: null }),

      // 替换视频后打标记：列表/看板展示「视频已替换，笔记待重新生成」独立状态
      markVideoReplaced: (id, at) =>
        set(state => ({
          tasks: state.tasks.map(t =>
            t.id === id ? { ...t, videoReplacedAt: at || new Date().toISOString() } : t,
          ),
        })),

      setCurrentTask: taskId => set({ currentTaskId: taskId }),

      // 存量缓存回源专用：SUCCESS 任务不再轮询，繁→简清理后需强制替换转写副本，
      // 不走 updateTaskContent（其对 SUCCESS→SUCCESS 早退且会追加版本）
      refreshTaskTranscript: (id, transcript) =>
        set(state => ({
          tasks: state.tasks.map(t => (t.id === id ? { ...t, transcript } : t)),
        })),
    }),
    {
      name: 'task-storage',
      version: 3,
      // v0→v1：剥离缓存笔记里混入的思考块（think）。服务器磁盘清理后
      // 浏览器旧副本仍会渲染 think 前缀，必须在 rehydrate 时同步清洗。
      // v1→v2：新增可选字段 queueClearedAt（队列清理标记），旧数据无需转换。
      // v2→v3：新增可选字段 videoReplacedAt（视频替换标记），旧数据无需转换。
      migrate: (persisted: any, version: number) => {
        if (version < 1 && persisted && Array.isArray(persisted.tasks)) {
          persisted.tasks = persisted.tasks.map((t: any) =>
            t && t.markdown !== undefined
              ? { ...t, markdown: cleanNoteMarkdown(t.markdown) }
              : t,
          )
        }
        return persisted
      },
      storage: createJSONStorage(() => ({
        getItem: async (name: string): Promise<string | null> => {
          const value = await get(name)
          return value ?? null
        },
        setItem: async (name: string, value: string): Promise<void> => {
          await set(name, value)
        },
        removeItem: async (name: string): Promise<void> => {
          await del(name)
        },
      })),
    }
  )
)
