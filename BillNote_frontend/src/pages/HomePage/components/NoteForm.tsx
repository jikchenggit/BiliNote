/* NoteForm.tsx ---------------------------------------------------- */
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm, useWatch, type FieldErrors } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'

import { Info, Loader2, Plus, FileText, Video, X, Sparkles, Upload } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert.tsx'
import { generateNote } from '@/services/note.ts'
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
    // 若用户填写了在线视频链接则校验 URL 合法性；空值在 onSubmit 中结合暂存队列校验
    if (platform !== 'local' && video_url && video_url.trim()) {
      try {
        const url = new URL(withScheme(video_url.trim()))
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error()
      } catch {
        ctx.addIssue({ code: 'custom', message: '请输入正确的视频链接', path: ['video_url'] })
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

const FORM_DEFAULTS_KEY = 'knote-noteform-defaults'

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

/** 规范化文件名（去扩展名、转小写、去分隔符）用于自动配对相似度计算 */
function normalizeStem(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[\s_\-—()（）【】[\]]+/g, '')
}

/** 计算两个文件名的前缀/包含匹配分数 */
function nameMatchScore(videoName: string, pdfName: string): number {
  const vn = normalizeStem(videoName)
  const pn = normalizeStem(pdfName)
  if (!vn || !pn) return 0
  if (vn === pn) return 100
  if (vn.includes(pn) || pn.includes(vn)) {
    return 60 + Math.min(vn.length, pn.length)
  }
  // 公共前缀长度
  let prefix = 0
  const len = Math.min(vn.length, pn.length)
  while (prefix < len && vn[prefix] === pn[prefix]) prefix += 1
  if (prefix >= 2) return 20 + prefix * 3
  return 0
}

/** generateNote 实际返回：响应拦截器已解包为业务 payload（服务层类型声明仍是 AxiosResponse，此处断言对齐运行时） */
type GenerateNoteResult = {
  task_id: string
  skipped?: boolean
  reason?: string
  existing_title?: string
}

/* -------------------- 主组件 -------------------- */
const NoteForm = () => {
  const navigate = useNavigate()
  const [isUploading, setIsUploading] = useState(false)
  const [videoUploadProgress, setVideoUploadProgress] = useState<{
    current: number
    total: number
    percent: number
    phase: string
  } | null>(null)
  const [batchUploadPaused, setBatchUploadPaused] = useState(false)
  const batchUploadPausedRef = useRef(false)
  const videoInputRef = useRef<HTMLInputElement | null>(null)
  const coursewareInputRef = useRef<HTMLInputElement | null>(null)

  /* ---- 全局状态 ---- */
  const { addPendingTask, currentTaskId, setCurrentTask, getCurrentTask, retryTask } =
    useTaskStore()
  const { loadEnabledModels, modelList } = useModelStore()
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const setActiveCourse = useCourseStore(state => state.setActiveCourse)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const addCourse = useCourseStore(state => state.addCourse)
  const assignTaskToCourse = useCourseStore(state => state.assignTaskToCourse)
  const bindChapterPdf = useCourseStore(state => state.bindChapterPdf)
  const bindPdfToChapters = useCourseStore(state => state.bindPdfToChapters)
  const stagedVideosMap = useCourseStore(state => state.stagedVideos)
  const stagedCoursewareMap = useCourseStore(state => state.stagedCourseware)
  const addStagedVideo = useCourseStore(state => state.addStagedVideo)
  const removeStagedVideo = useCourseStore(state => state.removeStagedVideo)
  const addStagedCourseware = useCourseStore(state => state.addStagedCourseware)
  const removeStagedCourseware = useCourseStore(state => state.removeStagedCourseware)
  const clearCourseStaging = useCourseStore(state => state.clearCourseStaging)

  const activeCourseName = useMemo(
    () => courses.find(c => c.id === activeCourseId)?.name || 'kcsm',
    [courses, activeCourseId],
  )
  const stagedVideos = stagedVideosMap[activeCourseId] || []
  const stagedCourseware = stagedCoursewareMap[activeCourseId] || []

  const [addingCourse, setAddingCourse] = useState(false)
  const [newCourseName, setNewCourseName] = useState('')
  // 课件暂存上传进度
  const [pdfProgress, setPdfProgress] = useState<{
    current: number
    total: number
    percent: number
    phase: string
  } | null>(null)
  // 课程编排生成进度
  const [genProgress, setGenProgress] = useState<{
    current: number
    total: number
    percent: number
    phase: string
  } | null>(null)

  const savedDefaults = loadSavedDefaults()

  /* ---- 表单 ---- */
  const form = useForm<NoteFormValues>({
    resolver: zodResolver(formSchema) as any,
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

  /* ---- 派生状态 ---- */
  const platform = useWatch({ control: form.control, name: 'platform' }) as string
  const videoUnderstandingEnabled = useWatch({
    control: form.control,
    name: 'video_understanding',
  })
  const editing = Boolean(currentTask && currentTask.id)

  const goModelAdd = () => {
    navigate('/settings/model')
  }

  /* ---- 副作用 ---- */
  useEffect(() => {
    loadEnabledModels()
  }, [])

  useEffect(() => {
    if (!currentTask) return
    const { formData } = currentTask
    form.reset({
      platform: formData.platform || 'bilibili',
      video_url: formData.video_url || '',
      model_name: formData.model_name || modelList[0]?.model_name || '',
      style: formData.style || 'minimal',
      quality: (formData.quality as 'fast' | 'medium' | 'slow') || 'medium',
      extras: (formData as any).extras || '',
      screenshot: formData.screenshot ?? false,
      link: formData.link ?? false,
      video_understanding: (formData as any).video_understanding ?? false,
      video_interval: (formData as any).video_interval ?? 6,
      grid_size: (formData as any).grid_size ?? [2, 2],
      format: (formData as any).format ?? [],
    })
  }, [currentTaskId, modelList.length, currentTask?.formData])

  /* ---- 帮助函数 ---- */
  const isGenerating = () => !['SUCCESS', 'FAILED', undefined].includes(getCurrentTask()?.status)
  const generating = isGenerating()
  const apiBase = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

  /** XHR 上传单个视频到 /api/upload（带实时上传进度，不触发生成） */
  const uploadSingleVideoWithProgress = (
    file: File,
    index: number,
    total: number,
  ): Promise<{ url: string }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      const uploadUrl = apiBase ? `${apiBase}/api/upload` : '/api/upload'
      xhr.open('POST', uploadUrl)
      const authHeaders = useAuthStore.getState().getAuthHeaders()
      Object.entries(authHeaders).forEach(([k, v]) => xhr.setRequestHeader(k, v))

      let lastPct = -1
      xhr.upload.onprogress = e => {
        if (e.lengthComputable && e.total > 0) {
          const pct = Math.round(((index + e.loaded / e.total) / total) * 100)
          if (pct !== lastPct) {
            lastPct = pct
            setVideoUploadProgress({
              current: index + 1,
              total,
              percent: pct,
              phase: `上传视频 ${index + 1}/${total}：${file.name}`,
            })
          }
        }
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const body = JSON.parse(xhr.responseText)
            const url = body?.data?.url || body?.url
            if (url) resolve({ url })
            else reject(new Error('未返回视频路径'))
          } catch {
            reject(new Error('解析上传响应失败'))
          }
        } else {
          reject(new Error(`上传失败 (${xhr.status})`))
        }
      }
      xhr.onerror = () => reject(new Error('网络错误'))
      xhr.onabort = () => reject(new Error('上传已取消'))

      const fd = new FormData()
      fd.append('file', file)
      xhr.send(fd)
    })

  /** 批量上传多个本地视频：仅上传并暂存到当前课程缓存，不立即生成 */
  const handleBatchVideoUpload = async (fileList: FileList | File[], cb?: (url: string) => void) => {
    const files = Array.from(fileList)
    if (files.length === 0) return

    setIsUploading(true)
    let okCount = 0
    const targetCourseId = activeCourseId

    try {
      batchUploadPausedRef.current = false
      setBatchUploadPaused(false)
      for (let i = 0; i < files.length; i++) {
        while (batchUploadPausedRef.current) {
          setVideoUploadProgress({
            current: i,
            total: files.length,
            percent: Math.round((i / files.length) * 100),
            phase: `批量上传已暂停（已完成 ${i}/${files.length}），点击「继续上传」恢复`,
          })
          await new Promise(r => setTimeout(r, 400))
        }
        const file = files[i]
        setVideoUploadProgress({
          current: i + 1,
          total: files.length,
          percent: Math.round((i / files.length) * 100),
          phase: `上传视频 ${i + 1}/${files.length}：${file.name}`,
        })
        const uploaded = await uploadSingleVideoWithProgress(file, i, files.length)
        if (cb && i === files.length - 1) cb(uploaded.url)
        addStagedVideo(targetCourseId, {
          url: uploaded.url,
          name: file.name,
          platform: 'local',
        })
        okCount += 1
      }
      setVideoUploadProgress({
        current: files.length,
        total: files.length,
        percent: 100,
        phase: '视频已暂存，点击「生成课程」开始处理',
      })
      setTimeout(() => setVideoUploadProgress(null), 1500)
      toast.success(`已暂存 ${okCount} 个视频，点击「生成课程」后开始转写与生成`)
    } catch (err) {
      console.error('视频上传失败:', err)
      setVideoUploadProgress(null)
      toast.error(`视频上传中断（已完成 ${okCount}/${files.length} 个）`)
    } finally {
      setIsUploading(false)
    }
  }

  /** 批量上传课件到 raw/（仅上传暂存，不自动触发 Wiki 摄入；并发上限 3 提升大批量吞吐） */
  const handleCoursewareUpload = async (files: File[]) => {
    if (files.length === 0) return
    const authHeaders = useAuthStore.getState().getAuthHeaders()
    const targetCourseId = activeCourseId
    const targetCourseName = activeCourseName
    const totalBytes = files.reduce((acc, f) => acc + Math.max(f.size, 1), 0)
    const loadedByIndex = new Array<number>(files.length).fill(0)
    let finishedCount = 0
    let lastUploadPercent = -1

    const updateProgress = (_currentIdx: number, fileName: string) => {
      const loadedSum = loadedByIndex.reduce((acc, v) => acc + v, 0)
      const pct = Math.min(100, Math.round((loadedSum / Math.max(totalBytes, 1)) * 100))
      if (pct !== lastUploadPercent) {
        lastUploadPercent = pct
        setPdfProgress({
          current: Math.min(finishedCount + 1, files.length),
          total: files.length,
          percent: pct,
          phase: `上传课件 (${finishedCount}/${files.length})：${fileName}`,
        })
      }
    }

    const uploadOne = (file: File, index: number): Promise<string[]> =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', `${apiBase}/api/ext/wiki/upload-raw`)
        Object.entries(authHeaders).forEach(([k, v]) => xhr.setRequestHeader(k, v))

        xhr.upload.onprogress = e => {
          if (e.lengthComputable && e.total > 0) {
            loadedByIndex[index] = Math.round((e.loaded / e.total) * Math.max(file.size, 1))
            updateProgress(index, file.name)
          }
        }
        xhr.onload = () => {
          loadedByIndex[index] = Math.max(file.size, 1)
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const body = JSON.parse(xhr.responseText)
              const uploaded: string[] = Array.isArray(body?.uploaded) ? body.uploaded : [file.name]
              resolve(uploaded)
            } catch {
              resolve([file.name])
            }
          } else {
            reject(new Error(`上传失败 (${xhr.status})`))
          }
        }
        xhr.onerror = () => reject(new Error('网络错误'))
        xhr.onabort = () => reject(new Error('已取消'))

        const formData = new FormData()
        formData.append('course', targetCourseName)
        formData.append('files', file)
        xhr.send(formData)
      })

    setPdfProgress({
      current: 1,
      total: files.length,
      percent: 0,
      phase: `准备并发上传 ${files.length} 份课件...`,
    })

    const CONCURRENCY = Math.min(3, files.length)
    let cursor = 0
    let okFiles = 0
    let count = 0
    const failedNames: string[] = []

    const worker = async () => {
      while (true) {
        const idx = cursor
        cursor += 1
        if (idx >= files.length) break
        const file = files[idx]
        try {
          const savedNames = await uploadOne(file, idx)
          for (const name of savedNames) {
            addStagedCourseware(targetCourseId, name)
            count += 1
          }
          okFiles += 1
        } catch (err) {
          console.error(`课件上传失败 (${file.name}):`, err)
          failedNames.push(file.name)
        } finally {
          finishedCount += 1
          updateProgress(idx, file.name)
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))

    if (okFiles > 0) {
      setPdfProgress({
        current: files.length,
        total: files.length,
        percent: 100,
        phase:
          failedNames.length === 0
            ? '课件已暂存，点击「生成课程」后开始入库与关联'
            : `已暂存 ${count} 个课件，${failedNames.length} 个失败`,
      })
      setTimeout(() => setPdfProgress(null), 1500)
      if (failedNames.length === 0) {
        toast.success(`已暂存 ${count} 个课件，点击「生成课程」后自动入库并关联章节`)
      } else {
        toast.error(`已暂存 ${count} 个课件，但有 ${failedNames.length} 个失败：${failedNames[0]}`)
      }
    } else {
      setPdfProgress(null)
      toast.error('课件上传失败，请确认管理员登录状态与文件格式')
    }
  }

  /** 自动建立 N:M 视频 ↔ 课件关联 */
  const autoAssociateCourseware = async (
    createdVideos: { taskId: string; name: string }[],
    pdfNames: string[],
  ) => {
    if (createdVideos.length === 0 || pdfNames.length === 0) return

    const taskIds = createdVideos.map(v => v.taskId)

    // 规则 1：1 份课件 + N 个视频 → 1 对多全部关联
    if (pdfNames.length === 1) {
      bindPdfToChapters(pdfNames[0], taskIds)
    }
    // 规则 2：1 个视频 + M 份课件 → 1 对多全部关联
    else if (createdVideos.length === 1) {
      for (const pdf of pdfNames) {
        bindChapterPdf(createdVideos[0].taskId, pdf)
      }
    }
    // 规则 3：N 个视频 + M 份课件 → 按文件名前缀/包含相似度匹配
    else {
      for (const vid of createdVideos) {
        let bestPdf = ''
        let bestScore = 0
        for (const pdf of pdfNames) {
          const score = nameMatchScore(vid.name, pdf)
          if (score > bestScore) {
            bestScore = score
            bestPdf = pdf
          }
        }
        if (bestPdf && bestScore >= 20) {
          bindChapterPdf(vid.taskId, bestPdf)
        }
      }
    }

    // 同步调用后端批量绑定接口落库（静默兜底）
    try {
      const { batchBindPdfApi, bindChapterPdfApi } = await import('@/services/chapter.ts')
      if (pdfNames.length === 1) {
        for (const tid of taskIds) {
          bindChapterPdfApi(tid, pdfNames[0]).catch(() => {})
        }
      } else {
        const videoNames = createdVideos.map(v => v.name.replace(/\.[^.]+$/, ''))
        await batchBindPdfApi(taskIds, pdfNames, activeCourseName, videoNames)
      }
    } catch {
      // 落库失败不阻塞主流程
    }
  }

  /** 触发暂存课件进入 LLM Wiki 摄入 */
  const ingestStagedCourseware = async (
    filenames: string[],
    matchedModel?: { provider_id: string; model_name: string },
  ) => {
    if (filenames.length === 0) return
    const res = await fetch(`${apiBase}/api/ext/wiki/ingest-staged`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...useAuthStore.getState().getAuthHeaders(),
      },
      body: JSON.stringify({
        course: activeCourseName,
        filenames,
        provider_id: matchedModel?.provider_id || undefined,
        model_name: matchedModel?.model_name || undefined,
      }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(err?.detail || err?.msg || `课件入库失败 (${res.status})`)
    }
  }

  /** 快捷动作：仅摄入暂存课件 */
  const handleIngestCoursewareOnly = async () => {
    if (stagedCourseware.length === 0) return
    const values = form.getValues()
    const matchedModel = modelList.find(m => m.model_name === values.model_name) || modelList[0]
    try {
      setGenProgress({
        current: 1,
        total: 1,
        percent: 50,
        phase: `正在提交 ${stagedCourseware.length} 个暂存课件入库 Wiki...`,
      })
      await ingestStagedCourseware(stagedCourseware, matchedModel)
      // 仅清空课件暂存，保留视频暂存
      for (const fn of [...stagedCourseware]) {
        removeStagedCourseware(activeCourseId, fn)
      }
      setGenProgress({ current: 1, total: 1, percent: 100, phase: '课件已提交至后台入库队列' })
      setTimeout(() => setGenProgress(null), 1200)
      toast.success('暂存课件已提交至 Wiki 后台入库')
      window.dispatchEvent(new CustomEvent('bilinote-open-task-center'))
    } catch (e: any) {
      setGenProgress(null)
      toast.error(e?.message || '提交课件入库失败')
    }
  }

  /** 快捷动作：仅处理暂存视频 */
  const handleGenerateVideosOnly = async () => {
    if (stagedVideos.length === 0) return
    const values = form.getValues()
    saveFormDefaults(values)
    const matchedModel = modelList.find(m => m.model_name === values.model_name) || modelList[0]
    if (!matchedModel) {
      toast.error('请先选择可用模型')
      return
    }
    try {
      const vids = [...stagedVideos]
      let skipped = 0
      for (let i = 0; i < vids.length; i++) {
        setGenProgress({
          current: i + 1,
          total: vids.length,
          percent: Math.round(((i + 1) / vids.length) * 100),
          phase: `提交视频 ${i + 1}/${vids.length}：${vids[i].name}`,
        })
        const payload: any = {
          ...values,
          platform: vids[i].platform || 'local',
          video_url: vids[i].url,
          model_name: matchedModel.model_name,
          provider_id: matchedModel.provider_id,
          // 新建任务不传 task_id（后端校验器拒绝空串，省略即走新建 uuid 分支）
        }
        const data = (await generateNote(payload, { silent: true })) as unknown as GenerateNoteResult
        // 幂等跳过：后端判定同一视频已有成功笔记，复用旧 task_id，不新建任务
        if (data.skipped) {
          skipped += 1
          toast.success(data.reason || '已存在，已跳过重复生成')
        }
        if (!useTaskStore.getState().tasks.some(t => t.id === data.task_id)) {
          addPendingTask(data.task_id, payload.platform, payload)
        }
        assignTaskToCourse(data.task_id, activeCourseId)
        removeStagedVideo(activeCourseId, vids[i].url)
      }
      setTimeout(() => setGenProgress(null), 1200)
      toast.success(
        skipped > 0
          ? `课程「${activeCourseName}」：已提交 ${vids.length} 节视频（${skipped} 节已存在成功笔记，跳过生成）`
          : `课程「${activeCourseName}」：已提交 ${vids.length} 节视频生成任务`,
      )
      window.dispatchEvent(new CustomEvent('bilinote-open-task-center'))
    } catch (e) {
      console.error('提交视频任务失败', e)
      setGenProgress(null)
      toast.error('提交视频任务失败，请重试')
    }
  }

  /** 编排生成课程：提交所有暂存视频 + 暂存课件 Wiki 入库 + N:M 自动关联 + 清空暂存 */
  const runCourseGeneration = async (values: NoteFormValues, matchedModel: any) => {
    const vids = [...stagedVideos]
    const pdfs = [...stagedCourseware]
    const totalSteps = vids.length + (pdfs.length > 0 ? 1 : 0)
    const createdVideos: { taskId: string; name: string }[] = []
    let skippedVideos = 0

    try {
      // 1. 提交所有暂存视频
      for (let i = 0; i < vids.length; i++) {
        setGenProgress({
          current: i + 1,
          total: Math.max(totalSteps, 1),
          percent: Math.round((i / Math.max(totalSteps, 1)) * 85),
          phase: `提交视频任务 ${i + 1}/${vids.length}：${vids[i].name}`,
        })
        const payload: any = {
          ...values,
          platform: vids[i].platform || 'local',
          video_url: vids[i].url,
          model_name: matchedModel.model_name,
          provider_id: matchedModel.provider_id,
          // 新建任务不传 task_id（后端校验器拒绝空串，省略即走新建 uuid 分支）
        }
        const data = (await generateNote(payload, { silent: true })) as unknown as GenerateNoteResult
        // 幂等跳过：复用已有成功任务；跳过生成不等于跳过关联，仍参与 N:M 绑定
        if (data.skipped) {
          skippedVideos += 1
          toast.success(data.reason || '已存在，已跳过重复生成')
        }
        if (!useTaskStore.getState().tasks.some(t => t.id === data.task_id)) {
          addPendingTask(data.task_id, payload.platform, payload)
        }
        assignTaskToCourse(data.task_id, activeCourseId)
        createdVideos.push({ taskId: data.task_id, name: vids[i].name })
      }

      // 2. 提交所有暂存课件入库 Wiki
      if (pdfs.length > 0) {
        setGenProgress({
          current: totalSteps,
          total: Math.max(totalSteps, 1),
          percent: 88,
          phase: `提交 ${pdfs.length} 份课件入库课程 Wiki...`,
        })
        await ingestStagedCourseware(pdfs, matchedModel)
      }

      // 3. 自动建立 N:M 视频 ↔ 课件关联
      if (createdVideos.length > 0 && pdfs.length > 0) {
        setGenProgress({
          current: totalSteps,
          total: Math.max(totalSteps, 1),
          percent: 95,
          phase: '正在自动关联视频与课件...',
        })
        await autoAssociateCourseware(createdVideos, pdfs)
      }

      setGenProgress({
        current: totalSteps,
        total: Math.max(totalSteps, 1),
        percent: 100,
        phase: '课程任务已全部提交至后台',
      })
      setTimeout(() => setGenProgress(null), 1200)

      // 4. 清空当前课程暂存缓存并通知后台任务中心
      clearCourseStaging(activeCourseId)
      toast.success(
        `课程「${activeCourseName}」已生成：${createdVideos.length} 节视频${pdfs.length ? `、${pdfs.length} 份课件` : ''}${
          skippedVideos > 0 ? `（${skippedVideos} 节视频已存在，跳过生成）` : ''
        }`,
      )
      window.dispatchEvent(new CustomEvent('bilinote-open-task-center'))
    } catch (e: any) {
      console.error('生成课程失败', e)
      setGenProgress(null)
      toast.error(e?.message || '生成课程中断，请重试')
    }
  }

  const onSubmit = async (values: NoteFormValues) => {
    saveFormDefaults(values)
    const matchedModel = modelList.find(m => m.model_name === values.model_name) || modelList[0]
    if (!matchedModel) {
      toast.error('请先选择可用模型')
      return
    }

    // 存在已暂存的视频或课件 → 走完整「生成课程」编排
    if (stagedVideos.length > 0 || stagedCourseware.length > 0) {
      await runCourseGeneration(values, matchedModel)
      return
    }

    // 否则按单条视频链接/路径校验并提交
    const rawUrl = (values.video_url || '').trim()
    if (!rawUrl) {
      form.setError('video_url', {
        type: 'manual',
        message: values.platform === 'local' ? '请上传视频或填写本地路径' : '请输入视频链接',
      })
      return
    }

    const payload: any = {
      ...values,
      video_url: values.platform === 'local' ? rawUrl : withScheme(rawUrl),
      provider_id: matchedModel.provider_id,
      // 仅重试时携带 task_id，新建省略（后端校验器拒绝空串）
      ...(currentTaskId ? { task_id: currentTaskId } : {}),
    }
    if (currentTaskId) {
      retryTask(currentTaskId, payload)
      return
    }

    try {
      const data = (await generateNote(payload)) as unknown as GenerateNoteResult
      if (data.skipped) {
        toast.success(data.reason || '已存在，已跳过重复生成')
      }
      if (!useTaskStore.getState().tasks.some(t => t.id === data.task_id)) {
        addPendingTask(data.task_id, values.platform, payload)
      }
      assignTaskToCourse(data.task_id, activeCourseId)
      window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))
    } catch (e: any) {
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
      console.error('提交任务失败：', e)
    }
  }

  const onInvalid = (errors: FieldErrors<NoteFormValues>) => {
    console.warn('表单校验失败：', errors)
  }

  const handleCreateNew = () => {
    setCurrentTask(null)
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

  /** 切换归属课程：当前任务不属于目标课程时退出编辑态，
   *  否则平台/视频输入被锁灰、主按钮误显示「重新生成」。 */
  const handleSwitchCourse = (nextId: string) => {
    setActiveCourse(nextId)
    if (!currentTask?.id) return
    const owner = taskCourseMap[currentTask.id] || courses[0]?.id
    if (owner !== nextId) setCurrentTask(null)
  }

  /** 表单内新建课程：新课程没有任何章节，必须清空旧任务编辑态 */
  const handleAddCourseInline = () => {
    const name = newCourseName.trim()
    if (!name) return
    addCourse(name)
    setNewCourseName('')
    setAddingCourse(false)
    setCurrentTask(null)
  }

  const stagedSummary = useMemo(() => {
    const parts: string[] = []
    if (stagedVideos.length > 0) parts.push(`${stagedVideos.length} 视频`)
    if (stagedCourseware.length > 0) parts.push(`${stagedCourseware.length} 课件`)
    return parts.join(' / ')
  }, [stagedVideos.length, stagedCourseware.length])

  const FormButton = () => {
    const label = generating
      ? '正在生成…'
      : genProgress
        ? `提交中 ${genProgress.current}/${genProgress.total}`
        : stagedSummary
          ? `生成课程（${stagedSummary}）`
          : editing
            ? '重新生成'
            : '生成课程'

    return (
      <div className="space-y-1.5">
        <div className="flex gap-2">
          <Button
            type="submit"
            className={(!editing ? 'w-full' : 'w-2/3' + ' bg-primary') + ' min-w-0'}
            disabled={generating || isUploading || !!pdfProgress || !!genProgress}
          >
            {(generating || genProgress) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {!generating && !genProgress && <Sparkles className="mr-1.5 h-4 w-4" />}
            <span className="truncate">{label}</span>
          </Button>

          {editing && (
            <Button type="button" variant="outline" className="w-1/3 min-w-0" onClick={handleCreateNew}>
              <Plus className="mr-1 h-4 w-4" />
              <span className="truncate">新建章节</span>
            </Button>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleSaveDefaults}
          className="h-6 w-full text-xs text-slate-500 dark:text-muted-foreground hover:text-slate-800 dark:hover:text-foreground"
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
        <form onSubmit={form.handleSubmit(onSubmit as any, onInvalid)} className="space-y-4">
          {/* 顶部「生成课程」主按钮 */}
          <FormButton />

          {/* 归属课程选择 */}
          <div className="rounded-lg border border-blue-100 dark:border-blue-500/30 bg-blue-50/50 dark:bg-blue-500/10 p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-blue-900 dark:text-blue-300">
              <span>归属课程组</span>
              <button
                type="button"
                onClick={() => setAddingCourse(v => !v)}
                className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
              >
                {addingCourse ? '取消' : '+ 新建课程'}
              </button>
            </div>
            <select
              value={activeCourseId}
              onChange={e => handleSwitchCourse(e.target.value)}
              className="w-full rounded-md border border-blue-200 dark:border-blue-500/30 bg-white dark:bg-card px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-foreground outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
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
                      handleAddCourseInline()
                    }
                  }}
                  placeholder="输入新课程名，如 K8s"
                  className="min-w-0 flex-1 rounded border border-slate-300 dark:border-border bg-white dark:bg-card px-2 py-1 text-xs outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
                />
                <button
                  type="button"
                  onClick={handleAddCourseInline}
                  className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
                >
                  创建
                </button>
              </div>
            )}
          </div>

          {/* 区域一：视频上传 / 视频链接 */}
          <div>
            <SectionHeader title="视频上传 / 视频链接" tip="支持本地批量上传（先暂存）或 B 站、YouTube 等在线链接" />
            <div className="flex gap-2">
              <FormField
                control={form.control}
                name="platform"
                render={({ field }) => (
                  <FormItem>
                    <Select
                      disabled={editing}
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

              <FormField
                control={form.control}
                name="video_url"
                render={({ field }) => (
                  <FormItem className="min-w-0 flex-1">
                    {platform === 'local' ? (
                      <Input disabled={editing} placeholder="本地视频路径（可下方拖拽上传）" {...field} />
                    ) : (
                      <Input disabled={editing} placeholder="请输入视频网站链接" {...field} />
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
                <FormItem className="min-w-0 flex-1">
                  {platform === 'local' && (
                    <>
                      <input
                        ref={videoInputRef}
                        type="file"
                        accept="video/*"
                        multiple
                        className="hidden"
                        onChange={e => {
                          const files = e.target.files
                          if (files?.length) handleBatchVideoUpload(files, field.onChange)
                          e.target.value = ''
                        }}
                      />
                      <div
                        className="hover:border-primary mt-2 flex h-36 cursor-pointer flex-col items-center justify-center rounded-md border-2 border-dashed border-blue-300 dark:border-blue-500/30 bg-blue-50/20 dark:bg-blue-500/10 px-4 transition-colors"
                        onDragOver={e => {
                          e.preventDefault()
                          e.stopPropagation()
                        }}
                        onDrop={e => {
                          e.preventDefault()
                          e.stopPropagation()
                          if (e.dataTransfer.files?.length) {
                            handleBatchVideoUpload(e.dataTransfer.files, field.onChange)
                          }
                        }}
                        onClick={() => {
                          if (!isUploading) videoInputRef.current?.click()
                        }}
                      >
                        {videoUploadProgress ? (
                          <div className="flex w-full flex-col items-center gap-2">
                            <div className="flex w-full items-center justify-between text-[11px]">
                              <span className="min-w-0 flex-1 truncate text-blue-700 dark:text-blue-400">
                                {videoUploadProgress.phase}
                              </span>
                              <span className="ml-2 shrink-0 font-semibold tabular-nums text-blue-700 dark:text-blue-400">
                                {videoUploadProgress.percent}%
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-blue-500/10">
                              <div
                                className="h-full rounded-full bg-blue-600 transition-[width] duration-200"
                                style={{ width: `${videoUploadProgress.percent}%` }}
                              />
                            </div>
                            {isUploading && (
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
                                    : 'border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-500/10'
                                }`}
                              >
                                {batchUploadPaused ? '继续上传队列' : '暂停后续上传'}
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="flex flex-col items-center gap-1 text-center">
                            <Upload className="h-5 w-5 text-blue-500" />
                            <p className="text-sm text-slate-600 dark:text-muted-foreground">拖拽单个或多个视频到这里上传</p>
                            <span className="text-xs text-slate-400 dark:text-muted-foreground">
                              仅上传并暂存至当前课程，点击「生成课程」后统一处理
                            </span>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          {/* 区域二：课件上传（仅上传至 raw/ 暂存，不自动触发 Wiki 摄入） */}
          <div className="space-y-2">
            <SectionHeader
              title="课件上传"
              tip="批量上传 PDF / PPTX / MD 课件暂存至当前课程，点击「生成课程」后入库 Wiki 并自动关联章节"
            />
            <input
              ref={coursewareInputRef}
              type="file"
              accept=".pdf,.pptx,.md,.txt"
              multiple
              className="hidden"
              onChange={e => {
                const files = Array.from(e.target.files || [])
                if (files.length > 0) handleCoursewareUpload(files)
                e.target.value = ''
              }}
            />
            <div
              className="hover:border-primary flex h-24 cursor-pointer items-center justify-center rounded-md border-2 border-dashed border-gray-300 dark:border-border bg-slate-50/40 dark:bg-background/40 transition-colors"
              onDragOver={e => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onDrop={e => {
                e.preventDefault()
                e.stopPropagation()
                if (e.dataTransfer.files?.length) {
                  handleCoursewareUpload(Array.from(e.dataTransfer.files))
                }
              }}
              onClick={() => {
                if (!pdfProgress) coursewareInputRef.current?.click()
              }}
            >
              {pdfProgress ? (
                <div className="flex w-full flex-col items-center gap-2 px-4">
                  <div className="flex w-full items-center justify-between text-[11px]">
                    <span className="min-w-0 flex-1 truncate text-primary">{pdfProgress.phase}</span>
                    <span className="ml-2 shrink-0 font-semibold tabular-nums text-primary">
                      {pdfProgress.percent}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-gray-100 dark:bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-200"
                      style={{ width: `${pdfProgress.percent}%` }}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-1 text-center">
                  <FileText className="h-6 w-6 text-gray-400 dark:text-muted-foreground" />
                  <p className="text-sm text-gray-500 dark:text-muted-foreground">
                    拖拽多个课件到这里上传 <br />
                    <span className="text-xs text-gray-400 dark:text-muted-foreground">
                      支持 PDF / PPTX / MD，上传后暂存等待「生成课程」
                    </span>
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* 已暂存课程素材列表 + 快捷操作 */}
          {(stagedVideos.length > 0 || stagedCourseware.length > 0 || genProgress) && (
            <div className="space-y-2.5 rounded-lg border border-blue-200 dark:border-blue-500/30 bg-blue-50/40 dark:bg-blue-500/10 p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-blue-900 dark:text-blue-300">
                  已暂存课程素材（{activeCourseName}）
                </span>
                {(stagedVideos.length > 0 || stagedCourseware.length > 0) && !genProgress && (
                  <button
                    type="button"
                    onClick={() => clearCourseStaging(activeCourseId)}
                    className="text-[11px] text-slate-500 dark:text-muted-foreground hover:text-red-600 dark:hover:text-red-400"
                  >
                    清空暂存
                  </button>
                )}
              </div>

              {stagedVideos.length > 0 && (
                <div className="space-y-1 text-xs">
                  <div className="font-medium text-slate-700 dark:text-foreground">
                    已暂存视频（{stagedVideos.length} 节）：
                  </div>
                  <div className="space-y-1">
                    {stagedVideos.map((v, idx) => (
                      <div
                        key={`${v.url}-${idx}`}
                        className="flex items-center justify-between gap-2 rounded-md bg-white dark:bg-card px-2.5 py-1.5 text-xs text-slate-700 dark:text-foreground ring-1 ring-slate-200 dark:ring-border"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Video className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                          <span className="truncate" title={v.name}>
                            {v.name}
                          </span>
                          <span className="shrink-0 rounded bg-blue-50 dark:bg-blue-500/10 px-1.5 py-0.5 text-[11px] text-blue-600 dark:text-blue-400">
                            已暂存
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeStagedVideo(activeCourseId, idx)}
                          title="移除此暂存视频"
                          className="shrink-0 rounded p-1 text-slate-400 dark:text-muted-foreground hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {stagedCourseware.length > 0 && (
                <div className="space-y-1 text-xs">
                  <div className="font-medium text-slate-700 dark:text-foreground">
                    已暂存课件（{stagedCourseware.length} 份）：
                  </div>
                  <div className="space-y-1">
                    {stagedCourseware.map(fn => (
                      <div
                        key={fn}
                        className="flex items-center justify-between gap-2 rounded-md bg-white dark:bg-card px-2.5 py-1.5 text-xs text-slate-700 dark:text-foreground ring-1 ring-slate-200 dark:ring-border"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          <span className="truncate" title={fn}>
                            {fn}
                          </span>
                          <span className="shrink-0 rounded bg-emerald-50 dark:bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                            已暂存
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeStagedCourseware(activeCourseId, fn)}
                          title="移除此暂存课件"
                          className="shrink-0 rounded p-1 text-slate-400 dark:text-muted-foreground hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 可选单步快捷按钮 */}
              {!genProgress && (stagedVideos.length > 0 || stagedCourseware.length > 0) && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {stagedVideos.length > 0 && stagedCourseware.length > 0 && (
                    <button
                      type="button"
                      onClick={handleGenerateVideosOnly}
                      title="只提交暂存视频生成笔记，课件留待后续摄入"
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200 dark:border-blue-500/30 bg-white dark:bg-card px-2.5 py-1.5 text-xs font-medium text-blue-700 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-500/10"
                    >
                      <Video className="h-3.5 w-3.5" />
                      仅处理暂存视频
                    </button>
                  )}
                  {stagedCourseware.length > 0 && (
                    <button
                      type="button"
                      onClick={handleIngestCoursewareOnly}
                      title="只把暂存课件摄入知识库，不生成视频笔记"
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-200 dark:border-emerald-500/30 bg-white dark:bg-card px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      仅摄入暂存课件
                    </button>
                  )}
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
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/80 dark:bg-card/80">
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
            {modelList.length > 0 ? (
              <FormField
                control={form.control}
                name="model_name"
                render={({ field }) => (
                  <FormItem>
                    <SectionHeader title="模型选择" tip="不同模型效果不同，建议自行测试" />
                    <Select
                      onOpenChange={() => {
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
              />
            ) : (
              <FormItem>
                <SectionHeader title="模型选择" tip="不同模型效果不同，建议自行测试" />
                <Button type="button" variant="outline" onClick={goModelAdd}>
                  请先添加模型
                </Button>
                <FormMessage />
              </FormItem>
            )}

            {/* 笔记风格 */}
            <FormField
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
              render={() => (
                <FormItem>
                  <div className="flex items-center gap-2">
                    <FormLabel>启用</FormLabel>
                    <Checkbox
                      checked={videoUnderstandingEnabled}
                      onCheckedChange={v => form.setValue('video_understanding', Boolean(v))}
                    />
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid grid-cols-2 gap-4">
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
