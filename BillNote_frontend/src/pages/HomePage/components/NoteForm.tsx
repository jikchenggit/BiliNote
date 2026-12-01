/* NoteForm.tsx ---------------------------------------------------- */
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form.tsx'
import { useEffect, useRef, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'

import { Info, Loader2, Plus, FileText, Video } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert.tsx'
import { generateNote } from '@/services/note.ts'
import { uploadFile } from '@/services/upload.ts'
import { useTaskStore } from '@/store/taskStore'
import { useModelStore } from '@/store/modelStore'
import { useCourseStore } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip.tsx'
import { Checkbox } from '@/components/ui/checkbox.tsx'
import { ScrollArea } from '@/components/ui/scroll-area.tsx'
import { Button } from '@/components/ui/button.tsx'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select.tsx'
import { Input } from '@/components/ui/input.tsx'
import { Textarea } from '@/components/ui/textarea.tsx'
import { noteStyles, noteFormats, videoPlatforms } from '@/constant/note.ts'
import { fetchModels } from '@/services/model.ts'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'

/* -------------------- 校验 Schema -------------------- */
/** 用户粘贴的链接常缺协议头（如 bilibili.com/...），无任何 scheme 时自动补 https:// */
const withScheme = (url: string) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`)

const formSchema = z
  .object({
    video_url: z.string().optional(),
    platform: z.string().nonempty('请选择平台'),
    quality: z.enum(['fast', 'medium', 'slow']),
    screenshot: z.boolean().optional(),
    link: z.boolean().optional(),
    model_name: z.string().nonempty('请选择模型'),
    format: z.array(z.string()).default([]),
    style: z.string().nonempty('请选择笔记生成风格'),
    extras: z.string().optional(),
    video_understanding: z.boolean().optional(),
    video_interval: z.coerce.number().min(1).max(30).default(6).optional(),
    grid_size: z
      .tuple([z.coerce.number().min(1).max(10), z.coerce.number().min(1).max(10)])
      .default([2, 2])
      .optional(),
  })
  .superRefine(({ video_url, platform }, ctx) => {
    if (platform === 'local') {
      if (!video_url) {
        ctx.addIssue({ code: 'custom', message: '本地视频路径不能为空', path: ['video_url'] })
      }
    }
    else {
      if (!video_url) {
        ctx.addIssue({ code: 'custom', message: '视频链接不能为空', path: ['video_url'] })
      }
      else {
        try {
          const url = new URL(withScheme(video_url))
          if (!['http:', 'https:'].includes(url.protocol))
            throw new Error()
        }
        catch {
          ctx.addIssue({ code: 'custom', message: '请输入正确的视频链接', path: ['video_url'] })
        }
      }
    }
  })

export type NoteFormValues = z.infer<typeof formSchema>

/* -------------------- 可复用子组件 -------------------- */
const SectionHeader = ({ title, tip }: { title: string; tip?: string }) => (
  <div className="my-3 flex items-center justify-between">
    <h2 className="block">{title}</h2>
    {tip && (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Info className="hover:text-primary h-4 w-4 cursor-pointer text-neutral-400" />
          </TooltipTrigger>
          <TooltipContent className="text-xs">{tip}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )}
  </div>
)

const CheckboxGroup = ({
  value = [],
  onChange,
  disabledMap,
}: {
  value?: string[]
  onChange: (v: string[]) => void
  disabledMap: Record<string, boolean>
}) => (
  <div className="flex flex-wrap space-x-1.5">
    {noteFormats.map(({ label, value: v }) => (
      <label key={v} className="flex items-center space-x-2">
        <Checkbox
          checked={value.includes(v)}
          disabled={disabledMap[v]}
          onCheckedChange={checked =>
            onChange(checked ? [...value, v] : value.filter(x => x !== v))
          }
        />
        <span>{label}</span>
      </label>
    ))}
  </div>
)

const FORM_DEFAULTS_KEY = 'bilinote-noteform-defaults'

function loadSavedDefaults(): Partial<NoteFormValues> {
  try {
    const raw = localStorage.getItem(FORM_DEFAULTS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function saveFormDefaults(values: Partial<NoteFormValues>) {
  try {
    const toSave = {
      platform: values.platform,
      quality: values.quality,
      model_name: values.model_name,
      style: values.style,
      format: values.format,
      extras: values.extras,
      video_understanding: values.video_understanding,
      video_interval: values.video_interval,
      grid_size: values.grid_size,
    }
    localStorage.setItem(FORM_DEFAULTS_KEY, JSON.stringify(toSave))
  } catch {
    // ignore
  }
}

/* -------------------- 主组件 -------------------- */
const NoteForm = () => {
  const navigate = useNavigate();
  const [isUploading, setIsUploading] = useState(false)
  const [uploadProgressText, setUploadProgressText] = useState('')
  const [uploadSuccess, setUploadSuccess] = useState(false)
  const [batchUploadPaused, setBatchUploadPaused] = useState(false)
  const batchUploadPausedRef = useRef(false)
  /* ---- 全局状态 ---- */
  const { addPendingTask, currentTaskId, setCurrentTask, getCurrentTask, retryTask } =
    useTaskStore()
  const { loadEnabledModels, modelList, showFeatureHint, setShowFeatureHint } = useModelStore()
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const setActiveCourse = useCourseStore(state => state.setActiveCourse)
  const addCourse = useCourseStore(state => state.addCourse)
  const assignTaskToCourse = useCourseStore(state => state.assignTaskToCourse)
  const [addingCourse, setAddingCourse] = useState(false)
  const [newCourseName, setNewCourseName] = useState('')
  // 课件批量上传进度
  const [pdfProgress, setPdfProgress] = useState<{
    current: number
    total: number
    percent: number
    phase: string
  } | null>(null)
  // 两阶段流程：待生成的视频队列 + 已上传的课件列表
  const [pendingVideos, setPendingVideos] = useState<{ url: string; name: string }[]>([])
  const [pendingPdfs, setPendingPdfs] = useState<string[]>([])
  // 批量生成进度
  const [genProgress, setGenProgress] = useState<{
    current: number
    total: number
    percent: number
    phase: string
  } | null>(null)

  const savedDefaults = loadSavedDefaults()

  /* ---- 表单 ---- */
  const form = useForm<NoteFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      platform: savedDefaults.platform || 'local',
      quality: savedDefaults.quality || 'medium',
      model_name: savedDefaults.model_name || modelList[0]?.model_name || '',
      style: savedDefaults.style || 'minimal',
      video_interval: savedDefaults.video_interval ?? 6,
      grid_size: savedDefaults.grid_size || [2, 2],
      format: savedDefaults.format || [],
      extras: savedDefaults.extras || '',
      video_understanding: savedDefaults.video_understanding ?? false,
    },
  })
  const currentTask = getCurrentTask()

  /* ---- 派生状态（只 watch 一次，提高性能） ---- */
  const platform = useWatch({ control: form.control, name: 'platform' }) as string
  const videoUnderstandingEnabled = useWatch({ control: form.control, name: 'video_understanding' })
  const editing = currentTask && currentTask.id

  const goModelAdd = () => {
    navigate("/settings/model");
  };
  /* ---- 副作用 ---- */
  useEffect(() => {
    loadEnabledModels()

    return
  }, [])
  useEffect(() => {
    if (!currentTask) return
    const { formData } = currentTask

    console.log('currentTask.formData.platform:', formData.platform)

    form.reset({
      platform: formData.platform || 'bilibili',
      video_url: formData.video_url || '',
      model_name: formData.model_name || modelList[0]?.model_name || '',
      style: formData.style || 'minimal',
      quality: formData.quality || 'medium',
      extras: formData.extras || '',
      screenshot: formData.screenshot ?? false,
      link: formData.link ?? false,
      video_understanding: formData.video_understanding ?? false,
      video_interval: formData.video_interval ?? 6,
      grid_size: formData.grid_size ?? [2, 2],
      format: formData.format ?? [],
    })
  }, [
    // 当下面任意一个变了，就重新 reset
    currentTaskId,
    // modelList 用来兜底 model_name
    modelList.length,
    // 还要加上 formData 的各字段，或者直接 currentTask
    currentTask?.formData,
  ])

  /* ---- 帮助函数 ---- */
  const isGenerating = () => !['SUCCESS', 'FAILED', undefined].includes(getCurrentTask()?.status)
  const generating = isGenerating()
  const handleFileUpload = async (file: File, cb: (url: string) => void) => {
    const formData = new FormData()
    formData.append('file', file)
    setIsUploading(true)
    setUploadProgressText(`正在上传：${file.name}`)
    setUploadSuccess(false)

    try {
      const data = await uploadFile(formData)
      cb(data.url)
      // 加入待生成队列（不立即生成）
      setPendingVideos(prev => [...prev, { url: data.url, name: file.name }])
      setUploadSuccess(true)
    } catch (err) {
      console.error('上传失败:', err)
      toast.error(`上传失败：${file.name}`)
    } finally {
      setIsUploading(false)
      setUploadProgressText('')
    }
  }

  /** 批量上传多个本地视频：只上传文件并加入待生成队列，不立即生成 */
  const handleBatchUpload = async (fileList: FileList | File[], cb: (url: string) => void) => {
    const files = Array.from(fileList)
    if (files.length === 0) return
    if (files.length === 1) {
      await handleFileUpload(files[0], cb)
      return
    }

    setIsUploading(true)
    setUploadSuccess(false)
    let okCount = 0

    try {
      batchUploadPausedRef.current = false
      setBatchUploadPaused(false)
      for (let i = 0; i < files.length; i++) {
        while (batchUploadPausedRef.current) {
          setUploadProgressText(`批量上传已暂停（已完成 ${i}/${files.length}），点击「继续上传」恢复`)
          await new Promise(r => setTimeout(r, 400))
        }
        const file = files[i]
        setUploadProgressText(`上传视频 (${i + 1}/${files.length})：${file.name}`)
        const fd = new FormData()
        fd.append('file', file)
        const uploaded = await uploadFile(fd)
        // 加入待生成队列（不立即生成笔记）
        setPendingVideos(prev => [...prev, { url: uploaded.url, name: file.name }])
        okCount += 1
      }
      setUploadSuccess(true)
      toast.success(`已上传 ${okCount} 个视频，点击「生成笔记」开始批量生成`)
    } catch (err) {
      console.error('批量上传失败:', err)
      toast.error(`批量上传中断（已完成 ${okCount}/${files.length} 个）`)
    } finally {
      setIsUploading(false)
      setUploadProgressText('')
    }
  }

  // 批量上传课件（PDF），带上传+解析两段进度；上传完成后加入待绑定队列
  const runPdfUpload = async (files: File[]) => {
    if (files.length === 0) return

    const pdfNames = files.map(f => f.name)
    const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
    const authHeaders = useAuthStore.getState().getAuthHeaders()
    // 上传进度节流：记录上次整数百分比，避免高频 setState 抖动
    let lastUploadPercent = -1

    const uploadOne = (file: File, index: number): Promise<string> =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', `${base}/api/ext/wiki/ingest?course=${encodeURIComponent('kcsm')}`)
        Object.entries(authHeaders).forEach(([k, v]) => xhr.setRequestHeader(k, v))

        xhr.upload.onprogress = e => {
          if (e.lengthComputable && e.total > 0) {
            const filePct = e.loaded / e.total
            const overall = ((index + filePct) / files.length) * 60
            const percent = Math.round(overall)
            // 只在整数百分比变化时更新，避免高频 setState 抖动
            if (percent !== lastUploadPercent) {
              lastUploadPercent = percent
              setPdfProgress({
                current: index + 1,
                total: files.length,
                percent,
                phase: `上传课件 ${index + 1}/${files.length}：${file.name}`,
              })
            }
          }
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const body = JSON.parse(xhr.responseText)
              resolve(body?.job_ids?.[0] || '')
            } catch {
              resolve('')
            }
          } else {
            reject(new Error(`上传失败 ${xhr.status}`))
          }
        }
        xhr.onerror = () => reject(new Error('网络错误'))
        xhr.onabort = () => reject(new Error('已取消'))

        const formData = new FormData()
        formData.append('files', file)
        xhr.send(formData)
      })

    const pollJobs = async (jobIds: string[], stopSignal: { done: boolean }): Promise<void> => {
      const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
      let lastPercent = -1
      while (!stopSignal.done) {
        try {
          const res = await fetch(
            `${base}/api/ext/wiki/jobs?course=${encodeURIComponent('kcsm')}`,
            { headers: authHeaders },
          )
          if (!res.ok) break
          const data = await res.json()
          const jobs = (data?.jobs || []) as any[]
          const mine = jobs.filter(j => jobIds.includes(j.id))

          if (mine.length === 0) {
            await sleep(800)
            continue
          }

          const done = mine.filter(
            j => j.stage === 'done' || j.stage === 'cancelled' || j.stage === 'failed' || j.error,
          )
          const avg = mine.reduce((acc, j) => acc + (j.progress || 0), 0) / mine.length
          const overall = 60 + Math.round((avg / 100) * 30)
          const percent = Math.min(overall, 90)

          // 只在进度变化时才更新，避免频繁 setState 导致界面抖动
          if (percent !== lastPercent) {
            lastPercent = percent
            setPdfProgress({
              current: files.length,
              total: files.length,
              percent,
              phase: `正在解析课件（${Math.round(avg)}%）...`,
            })
          }

          if (done.length === mine.length) stopSignal.done = true
        } catch {
          // 忽略轮询错误
        }
        await sleep(800)
      }
    }

    try {
      const jobIds: string[] = []
      for (let i = 0; i < files.length; i++) {
        setPdfProgress({
          current: i + 1,
          total: files.length,
          percent: Math.round((i / files.length) * 60),
          phase: `上传课件 ${i + 1}/${files.length}：${files[i].name}`,
        })
        const jobId = await uploadOne(files[i], i)
        jobIds.push(jobId)
      }

      setPdfProgress({
        current: files.length,
        total: files.length,
        percent: 62,
        phase: '课件已上传，正在解析入库...',
      })
      const stopSignal = { done: false }
      if (jobIds.some(id => id)) {
        await pollJobs(jobIds.filter(Boolean), stopSignal)
      }

      setPdfProgress({
        current: files.length,
        total: files.length,
        percent: 100,
        phase: '完成',
      })
      setTimeout(() => setPdfProgress(null), 1200)

      // 课件已上传，加入待绑定队列（不立即配对，等点「生成」时统一绑定）
      setPendingPdfs(prev => [...prev, ...pdfNames])
      toast.success(`已上传 ${files.length} 个课件，点击「生成笔记」后自动绑定`)
    } catch (e) {
      console.error('批量上传课件失败', e)
      setPdfProgress(null)
      toast.error('批量上传课件失败，请检查文件格式')
    }
  }

  // 点击打开文件选择器
  const handleBatchBindPdf = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = '.pdf,.pptx,.md,.txt'
    input.onchange = () => {
      runPdfUpload(Array.from(input.files || []))
    }
    input.click()
  }

  // 批量生成笔记（针对待生成队列中的视频）+ 绑定 PDF
  const runBatchGenerate = async (values: NoteFormValues, matchedModel: any) => {
    const vids = pendingVideos
    if (vids.length === 0) return

    const total = vids.length
    const newTaskIds: string[] = []

    try {
      for (let i = 0; i < vids.length; i++) {
        setGenProgress({
          current: i + 1,
          total,
          percent: Math.round((i / total) * 90),
          phase: `生成笔记 ${i + 1}/${total}：${vids[i].name}`,
        })
        const payload: any = {
          ...values,
          platform: 'local',
          video_url: vids[i].url,
          model_name: matchedModel.model_name,
          provider_id: matchedModel.provider_id,
          task_id: '',
        }
        const data = await generateNote(payload)
        addPendingTask(data.task_id, 'local', payload)
        assignTaskToCourse(data.task_id, activeCourseId)
        newTaskIds.push(data.task_id)
      }

      // 生成完成后，绑定 PDF
      if (pendingPdfs.length > 0) {
        setGenProgress({
          current: total,
          total,
          percent: 95,
          phase: '正在绑定课件 PDF...',
        })
        const { batchBindPdfApi, getChapterBindings } = await import('@/services/chapter.ts')
        // 传视频名（去扩展名）给后端做匹配，避免依赖后端反查
        const videoNames = vids.map(v => v.name.replace(/\.[^.]+$/, ''))
        await batchBindPdfApi(newTaskIds, pendingPdfs, undefined, videoNames)
        // 把后端刚写入的绑定同步进本地 store，列表立刻显示「PDF」而不是「未绑定」
        try {
          const data: any = await getChapterBindings()
          if (data?.bindings) {
            useCourseStore.getState().hydrateChapterPdfMap(data.bindings)
          }
        } catch {
          // 水合失败不影响主流程
        }
      }

      setGenProgress({
        current: total,
        total,
        percent: 100,
        phase: '完成',
      })
      setTimeout(() => setGenProgress(null), 1200)

      // 清空队列
      setPendingVideos([])
      setPendingPdfs([])
      setUploadSuccess(false)
      toast.success(`已生成 ${total} 节笔记${pendingPdfs.length ? '并绑定课件' : ''}`)
    } catch (e) {
      console.error('批量生成失败', e)
      setGenProgress(null)
      toast.error('批量生成中断，请重试')
    }
  }

  const onSubmit = async (values: NoteFormValues) => {
    saveFormDefaults(values)
    const matchedModel = modelList.find(m => m.model_name === values.model_name) || modelList[0]
    if (!matchedModel) {
      toast.error('请先选择可用模型')
      return
    }

    // 有待生成队列 → 走批量生成 + 绑定
    if (pendingVideos.length > 0) {
      await runBatchGenerate(values, matchedModel)
      return
    }

    const payload: any = {
      ...values,
      video_url:
        values.platform === 'local' ? values.video_url : withScheme(values.video_url || ''),
      provider_id: matchedModel.provider_id,
      task_id: currentTaskId || '',
    }
    if (currentTaskId) {
      retryTask(currentTaskId, payload)
      return
    }

    try {
      const data = await generateNote(payload)
      addPendingTask(data.task_id, values.platform, payload)
      assignTaskToCourse(data.task_id, activeCourseId)
    } catch (e: any) {
      // 就绪门禁：本地转写模型还没下载好。后端返回 reason='transcriber_model_not_ready'，
      // 引导用户去「设置 → 音频转写配置」下载，而不是留一个静默失败的任务。
      if (e?.data?.reason === 'transcriber_model_not_ready') {
        const downloading = e?.data?.downloading
        toast.error(
          downloading
            ? '转写模型正在下载中，请稍候再提交'
            : '转写模型尚未下载，请先去「音频转写配置」页下载',
        )
        if (!downloading) navigate('/settings/transcriber')
        return
      }
      // 其余错误：axios 拦截器已经弹过 toast，这里只兜底不让 promise 变成未处理 rejection
      console.error('提交任务失败：', e)
    }
  }
  const onInvalid = (errors: FieldErrors<NoteFormValues>) => {
    console.warn('表单校验失败：', errors)
    // message.error('请完善所有必填项后再提交')
  }
  const handleCreateNew = () => {
    setCurrentTask(null)
    setUploadSuccess(false)
    const saved = loadSavedDefaults()
    form.reset({
      platform: saved.platform || 'local',
      video_url: '',
      quality: saved.quality || 'medium',
      model_name: saved.model_name || modelList[0]?.model_name || '',
      style: saved.style || 'minimal',
      video_interval: saved.video_interval ?? 6,
      grid_size: saved.grid_size || [2, 2],
      format: saved.format || [],
      extras: saved.extras || '',
      video_understanding: saved.video_understanding ?? false,
    })
  }

  const handleSaveDefaults = () => {
    saveFormDefaults(form.getValues())
    toast.success('已保存为默认参数')
  }

  const FormButton = () => {
    const label = generating
      ? '正在生成…'
      : genProgress
        ? `生成中 ${genProgress.current}/${genProgress.total}`
        : pendingVideos.length > 0
          ? `生成笔记（${pendingVideos.length} 节）`
          : editing
            ? '重新生成'
            : '生成笔记'

    return (
      <div className="space-y-1.5">
        <div className="flex gap-2">
          <Button
            type="submit"
            className={!editing ? 'w-full' : 'w-2/3' + ' bg-primary'}
            disabled={generating || isUploading || !!genProgress}
          >
            {(generating || genProgress) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {label}
          </Button>

          {editing && (
            <Button type="button" variant="outline" className="w-1/3" onClick={handleCreateNew}>
              <Plus className="mr-1 h-4 w-4" />
              新建章节
            </Button>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleSaveDefaults}
          className="h-6 w-full text-xs text-slate-500 hover:text-slate-800"
        >
          保存当前选项为默认设置
        </Button>
      </div>
    )
  }

  /* -------------------- 渲染 -------------------- */
  return (
    <div className="h-full w-full">
      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit, onInvalid)} className="space-y-4">
          {/* 顶部按钮 */}
          <FormButton></FormButton>

          {/* 归属课程选择（明确当前新建/批量上传章节归属的课程组） */}
          <div className="rounded-lg border border-blue-100 bg-blue-50/50 p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-blue-900">
              <span>归属课程组</span>
              <button
                type="button"
                onClick={() => setAddingCourse(v => !v)}
                className="text-[11px] font-medium text-blue-600 hover:underline"
              >
                {addingCourse ? '取消' : '+ 新建课程'}
              </button>
            </div>
            <select
              value={activeCourseId}
              onChange={e => setActiveCourse(e.target.value)}
              className="w-full rounded-md border border-blue-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-blue-500"
            >
              {courses.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {addingCourse && (
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  type="text"
                  value={newCourseName}
                  onChange={e => setNewCourseName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      if (newCourseName.trim()) {
                        addCourse(newCourseName.trim())
                        setNewCourseName('')
                        setAddingCourse(false)
                      }
                    }
                  }}
                  placeholder="输入新课程名，如 K8s"
                  className="min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!newCourseName.trim()) return
                    addCourse(newCourseName.trim())
                    setNewCourseName('')
                    setAddingCourse(false)
                  }}
                  className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
                >
                  创建
                </button>
              </div>
            )}
          </div>

          {/* 视频链接 & 平台 */}
          <SectionHeader title="视频链接" tip="支持 B 站、YouTube 等平台" />
          <div className="flex gap-2">
            {/* 平台选择 */}

            <FormField
              control={form.control}
              name="platform"
              render={({ field }) => (
                <FormItem>
                  <Select
                    disabled={!!editing}
                    value={field.value}
                    onValueChange={field.onChange}
                    defaultValue={field.value}
                  >
                    <FormControl>
                      <SelectTrigger className="w-32">
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {videoPlatforms?.map(p => (
                        <SelectItem key={p.value} value={p.value}>
                          <div className="flex items-center justify-center gap-2">
                            <div className="h-4 w-4">{p.logo()}</div>
                            <span>{p.label}</span>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage style={{ display: 'none' }} />
                </FormItem>
              )}
            />
            {/* 链接输入 / 上传框 */}
            <FormField
              control={form.control}
              name="video_url"
              render={({ field }) => (
                <FormItem className="flex-1">
                  {platform === 'local' ? (
                    <>
                      <Input disabled={!!editing} placeholder="请输入本地视频路径" {...field} />
                    </>
                  ) : (
                    <Input disabled={!!editing} placeholder="请输入视频网站链接" {...field} />
                  )}
                  <FormMessage style={{ display: 'none' }} />
                </FormItem>
              )}
            />
          </div>

          <FormField
            control={form.control}
            name="video_url"
            render={({ field }) => (
              <FormItem className="flex-1">
                {platform === 'local' && (
                  <>
                    <div
                      className="hover:border-primary mt-2 flex h-40 cursor-pointer items-center justify-center rounded-md border-2 border-dashed border-gray-300 transition-colors"
                      onDragOver={e => {
                        e.preventDefault()
                        e.stopPropagation()
                      }}
                      onDrop={e => {
                        e.preventDefault()
                        if (e.dataTransfer.files?.length) {
                          handleBatchUpload(e.dataTransfer.files, field.onChange)
                        }
                      }}
                      onClick={() => {
                        const input = document.createElement('input')
                        input.type = 'file'
                        input.accept = 'video/*'
                        input.multiple = true
                        input.onchange = e => {
                          const files = (e.target as HTMLInputElement).files
                          if (files?.length) handleBatchUpload(files, field.onChange)
                        }
                        input.click()
                      }}
                    >
                      {isUploading ? (
                        <div className="flex flex-col items-center gap-2 px-3 text-center">
                          <p className="text-xs text-blue-600">
                            {uploadProgressText || '上传中，请稍候…'}
                          </p>
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation()
                              const next = !batchUploadPausedRef.current
                              batchUploadPausedRef.current = next
                              setBatchUploadPaused(next)
                            }}
                            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              batchUploadPaused
                                ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                : 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                            }`}
                          >
                            {batchUploadPaused ? '继续上传队列' : '暂停后续上传'}
                          </button>
                        </div>
                      ) : uploadSuccess ? (
                        <p className="text-center text-sm text-green-600">上传成功！支持继续拖入多个视频</p>
                      ) : (
                        <p className="text-center text-sm text-gray-500">
                          拖拽单个或多个视频到这里上传 <br />
                          <span className="text-xs text-gray-400">支持多选自动排队生成章节笔记</span>
                        </p>
                      )}
                    </div>
                  </>
                )}
                <FormMessage />
              </FormItem>
            )}
          />

          {/* 课件上传（第二个上传对话框）：批量上传 PDF/PPTX 并按文件名自动配对 */}
          <div className="space-y-2">
            <SectionHeader title="课件上传" tip="批量上传 PDF/PPTX 课件，按文件名自动配对到章节" />
            <div
              className="hover:border-primary flex h-24 cursor-pointer items-center justify-center rounded-md border-2 border-dashed border-gray-300 transition-colors"
              onDragOver={e => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onDrop={e => {
                e.preventDefault()
                e.stopPropagation()
                if (e.dataTransfer.files?.length) {
                  runPdfUpload(Array.from(e.dataTransfer.files))
                }
              }}
              onClick={() => handleBatchBindPdf()}
            >
              {pdfProgress ? (
                <div className="flex w-full flex-col items-center gap-2 px-4">
                  <div className="flex w-full items-center justify-between text-[11px]">
                    <span className="min-w-0 flex-1 truncate text-primary">{pdfProgress.phase}</span>
                    <span className="ml-2 shrink-0 font-semibold tabular-nums text-primary">
                      {pdfProgress.percent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-gray-100">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-200"
                      style={{ width: `${pdfProgress.percent}%` }}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-1 text-center">
                  <FileText className="h-6 w-6 text-gray-400" />
                  <p className="text-sm text-gray-500">
                    拖拽多个课件到这里上传 <br />
                    <span className="text-xs text-gray-400">支持 PDF / PPTX，按文件名自动配对章节</span>
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* 待生成队列 + 批量生成进度 */}
          {(pendingVideos.length > 0 || pendingPdfs.length > 0 || genProgress) && (
            <div className="space-y-2 rounded-lg border border-primary/20 bg-primary-light/40 p-2.5">
              {pendingVideos.length > 0 && (
                <div className="text-xs">
                  <div className="mb-1 font-medium text-foreground">
                    待生成视频（{pendingVideos.length} 节）：
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {pendingVideos.map((v, i) => (
                      <span
                        key={i}
                        className="inline-flex max-w-full items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-600 ring-1 ring-slate-200"
                      >
                        <Video className="h-2.5 w-2.5 shrink-0 text-primary" />
                        <span className="truncate">{v.name}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {pendingPdfs.length > 0 && (
                <div className="text-xs">
                  <div className="mb-1 font-medium text-foreground">
                    待绑定课件（{pendingPdfs.length} 个）：
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {pendingPdfs.map((p, i) => (
                      <span
                        key={i}
                        className="inline-flex max-w-full items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-600 ring-1 ring-slate-200"
                      >
                        <FileText className="h-2.5 w-2.5 shrink-0 text-emerald-600" />
                        <span className="truncate">{p}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {genProgress && (
                <div className="text-xs">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="min-w-0 flex-1 truncate text-primary">{genProgress.phase}</span>
                    <span className="ml-2 shrink-0 font-semibold tabular-nums text-primary">
                      {genProgress.percent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/80">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-200"
                      style={{ width: `${genProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {/* 模型选择 */}
            {

             modelList.length>0?(     <FormField
               className="w-full"
               control={form.control}
               name="model_name"
               render={({ field }) => (
                 <FormItem>
                   <SectionHeader title="模型选择" tip="不同模型效果不同，建议自行测试" />
                   <Select
                     onOpenChange={()=>{
                       loadEnabledModels()
                     }}
                     value={field.value}
                     onValueChange={field.onChange}
                     defaultValue={field.value}
                   >
                     <FormControl>
                       <SelectTrigger className="w-full min-w-0 truncate">
                         <SelectValue />
                       </SelectTrigger>
                     </FormControl>
                     <SelectContent>
                       {modelList.map(m => (
                         <SelectItem key={m.id} value={m.model_name}>
                           {m.model_name}
                         </SelectItem>
                       ))}
                     </SelectContent>
                   </Select>
                   <FormMessage />
                 </FormItem>
               )}
             />): (
               <FormItem>
                 <SectionHeader title="模型选择" tip="不同模型效果不同，建议自行测试" />
                  <Button type={'button'} variant={
                    'outline'
                  } onClick={()=>{goModelAdd()}}>请先添加模型</Button>
                 <FormMessage />
               </FormItem>
             )
            }

            {/* 笔记风格 */}
            <FormField
              className="w-full"
              control={form.control}
              name="style"
              render={({ field }) => (
                <FormItem>
                  <SectionHeader title="笔记风格" tip="选择生成笔记的呈现风格" />
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    defaultValue={field.value}
                  >
                    <FormControl>
                      <SelectTrigger className="w-full min-w-0 truncate">
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {noteStyles.map(({ label, value }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          {/* 视频理解 */}
          <SectionHeader title="视频理解" tip="将视频截图发给多模态模型辅助分析" />
          <div className="flex flex-col gap-2">
            <FormField
              control={form.control}
              name="video_understanding"
              render={({ field }) => (
                <FormItem>
                  <div className="flex items-center gap-2">
                    <FormLabel>启用</FormLabel>
                    <Checkbox
                      checked={videoUnderstandingEnabled}
                      onCheckedChange={v => form.setValue('video_understanding', v)}
                    />
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid grid-cols-2 gap-4">
              {/* 采样间隔 */}
              <FormField
                control={form.control}
                name="video_interval"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>采样间隔（秒）</FormLabel>
                    <Input disabled={!videoUnderstandingEnabled} type="number" {...field} />
                    <FormMessage />
                  </FormItem>
                )}
              />
              {/* 拼图大小 */}
              <FormField
                control={form.control}
                name="grid_size"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>拼图尺寸（列 × 行）</FormLabel>
                    <div className="flex items-center space-x-2">
                      <Input
                        disabled={!videoUnderstandingEnabled}
                        type="number"
                        value={field.value?.[0] || 3}
                        onChange={e => field.onChange([+e.target.value, field.value?.[1] || 3])}
                        className="w-16"
                      />
                      <span>x</span>
                      <Input
                        disabled={!videoUnderstandingEnabled}
                        type="number"
                        value={field.value?.[1] || 3}
                        onChange={e => field.onChange([field.value?.[0] || 3, +e.target.value])}
                        className="w-16"
                      />
                    </div>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            <Alert variant="warning" className="text-sm">
              <AlertDescription>
                <strong>提示：</strong>视频理解功能必须使用多模态模型。
              </AlertDescription>
            </Alert>
          </div>

          {/* 笔记格式 */}
          <FormField
            control={form.control}
            name="format"
            render={({ field }) => (
              <FormItem>
                <SectionHeader title="笔记格式" tip="选择要包含的笔记元素" />
                <CheckboxGroup
                  value={field.value}
                  onChange={field.onChange}
                  disabledMap={{
                    link: platform === 'local',
                    screenshot: !videoUnderstandingEnabled,
                  }}
                />
                <FormMessage />
              </FormItem>
            )}
          />

          {/* 备注 */}
          <FormField
            control={form.control}
            name="extras"
            render={({ field }) => (
              <FormItem>
                <SectionHeader title="备注" tip="可在 Prompt 结尾附加自定义说明" />
                <Textarea placeholder="笔记需要罗列出 xxx 关键点…" {...field} />
                <FormMessage />
              </FormItem>
            )}
          />
        </form>
      </Form>
    </div>
  )
}

export default NoteForm
