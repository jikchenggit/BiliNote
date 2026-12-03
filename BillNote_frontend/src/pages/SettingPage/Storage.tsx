import { useEffect, useRef, useState } from 'react'
import {
  FolderOpen,
  Copy,
  Save,
  RefreshCw,
  Database,
  BookOpen,
  Video,
  FileText,
  Image,
  Cpu,
  Eye,
  Sparkles,
  MessageSquare,
  Trash2,
  Download,
  Upload,
  Archive,
  RotateCcw,
  AlertTriangle,
  Loader2,
  CheckCircle2,
  XCircle,
  ShieldAlert,
  HelpCircle,
  ChevronDown,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import request from '@/utils/request'
import { useModelStore } from '@/store/modelStore'
import { useCourseStore } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
import { useAuthStore } from '@/store/authStore'
import { restartBackendService } from '@/services/system'
import { getMineruConfig, updateMineruConfig, testMineruConnection } from '@/services/mineru'
import toast from 'react-hot-toast'

interface DirStat {
  configured: string
  resolved: string
  exists: boolean
  file_count: number
  size_mb: number
}

interface StorageStatus {
  wiki_scope?: string
  uploads_dir: DirStat
  note_output_dir: DirStat
  wiki_store_dir: DirStat
  screenshots_dir: DirStat
  database_path: string
  working_dir: string
}

interface RolePair {
  provider_id: string
  model_name: string
}

interface AIRolesState {
  vlm: RolePair
  compile: RolePair
  chat: RolePair
}

type BackupScope = 'config' | 'courses' | 'all'

interface TrackedJobState {
  jobId: string
  label: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  progress: number
  message: string
  downloadUrl?: string
  extra?: Record<string, any>
}

interface BackupListItem {
  id?: string
  filename: string
  scope?: string
  size_mb?: number
  size_bytes?: number
  created_at?: string
  download_url?: string
}

const ITEMS: Array<{
  key: 'wiki_store_dir' | 'uploads_dir' | 'note_output_dir' | 'screenshots_dir'
  title: string
  desc: string
  badge: string
  icon: any
}> = [
  {
    key: 'wiki_store_dir',
    title: 'Wiki 知识库目录（raw / index.md / pages / log.md）',
    desc: '存放原始 PDF/PPTX 课件与自演进 Markdown 词条；可直接填你的 Obsidian 仓库子目录实现双向无缝浏览。',
    badge: '保存后立即生效',
    icon: BookOpen,
  },
  {
    key: 'uploads_dir',
    title: '课程视频目录（uploads）',
    desc: '存放通过网页上传的本地课程 .mp4 视频文件。',
    badge: '重启后端后生效',
    icon: Video,
  },
  {
    key: 'note_output_dir',
    title: '章节笔记目录（note_results）',
    desc: '存放每个视频章节生成的 Markdown 笔记与转写 JSON 结果。',
    badge: '重启后端后生效',
    icon: FileText,
  },
  {
    key: 'screenshots_dir',
    title: '视频截图目录（screenshots）',
    desc: '存放笔记中自动截取的视频关键帧图片。',
    badge: '重启后端后生效',
    icon: Image,
  },
]

const ROLE_META: Array<{
  key: keyof AIRolesState
  title: string
  desc: string
  icon: any
}> = [
  {
    key: 'vlm',
    title: '视觉框选看图模型（VLM）',
    desc: '用于「暂停框选提问」，建议选多模态视觉模型（如 qwen3-vl-plus / qwen-vl-max / gpt-4o），避免纯文本模型拒收图片。',
    icon: Eye,
  },
  {
    key: 'compile',
    title: 'Wiki 课件编译 & Lint 模型',
    desc: '用于将 PDF/PPTX 课件与章节笔记编译为双链词条及全局 Lint 巡检，建议选推理能力强的模型（如 qwen-max）。',
    icon: Sparkles,
  },
  {
    key: 'chat',
    title: 'Wiki 对话 & 演进反哺模型',
    desc: '用于右侧「AI 对话」与问答结果异步反哺写入 Wiki，建议选响应快的模型（如 qwen-plus / deepseek-chat）。',
    icon: MessageSquare,
  },
]

const SCOPE_OPTIONS: { value: BackupScope; label: string; desc: string }[] = [
  {
    value: 'config',
    label: '配置数据',
    desc: '模型供应商、AI 角色分工、存储路径与账号配置',
  },
  {
    value: 'courses',
    label: '课程数据',
    desc: '全部课程 Wiki、原始课件、上传视频、笔记与章节关联',
  },
  {
    value: 'all',
    label: '配置 + 课程全部',
    desc: '完整全量快照，适合跨机迁移或灾备还原',
  },
]

/** 区块帮助说明：折叠面板，逐条解释按钮语义与风险，默认收起不打扰操作 */
const SectionHelp = ({ items }: { items: { term: string; desc: string }[] }) => {
  const [open, setOpen] = useState(false)
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-muted/60"
      >
        <span className="flex items-center gap-1.5">
          <HelpCircle className="h-3.5 w-3.5 text-primary" />
          帮助说明：本区各功能的用途与风险
        </span>
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <dl className="space-y-2.5 border-t border-slate-100 px-3 py-3">
          {items.map(it => (
            <div key={it.term}>
              <dt className="text-xs font-semibold text-slate-700">{it.term}</dt>
              <dd className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{it.desc}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

/** 知识库管理区帮助文案 */
const KB_HELP_ITEMS = [
  {
    term: '清空课程 Wiki',
    desc: '仅删除所选课程的 wiki/ 词条、索引与日志并重建空目录；勾选「同时清空原始课件」才会连 raw/ 一起删。不影响视频、笔记与其他课程，操作不可撤销，建议先导出备份。',
  },
  {
    term: '导出单课程 / 导出全部课程',
    desc: '后台任务把课件、词条、笔记与视频打包为 .zip，完成后在进度条上点「下载压缩包」。可用于跨机迁移，或作为清空前的保底备份。',
  },
  {
    term: '导入知识包 (.zip)',
    desc: '上传本系统此前导出的知识库压缩包，后台做路径安全校验后合并进存储目录；同名文件以包内内容为准。',
  },
  {
    term: '清空全部课程数据（高危）',
    desc: '删除所有课程 Wiki、上传视频、笔记结果与截图并清空任务列表，保留模型供应商与账号配置。需输入确认词 CLEAR_ALL_KB，执行前务必先备份。',
  },
  {
    term: '与「应用备份」的区别',
    desc: '知识库导出只含课程知识资产；应用备份额外包含配置数据与前端课程编排状态（章节顺序、课件绑定、任务列表），还原后前端组织也能一并恢复。',
  },
]

/** 备份 / 还原 / 初始化区帮助文案 */
const BACKUP_HELP_ITEMS = [
  {
    term: '操作数据范围（三档）',
    desc: '配置数据＝供应商 / AI 角色 / 存储路径 / 账号；课程数据＝全部课程 Wiki、课件、视频、笔记与章节关联；全部＝两者叠加的完整快照。备份、还原与初始化共用当前所选范围。',
  },
  {
    term: '创建应用备份',
    desc: '按所选范围打包 .zip 存到服务器，并随包保存前端课程编排状态；完成后可立即下载，或稍后从历史备份列表下载。',
  },
  {
    term: '从备份包还原',
    desc: '上传备份 .zip 后后台安全解压（防目录穿越），按上传时所选范围覆盖还原；完成后建议刷新页面加载还原后的配置与课程编排。',
  },
  {
    term: '系统初始化（高危）',
    desc: '把所选范围重置为出厂状态，并重新写入默认管理员与内置供应商配置；需输入确认词 INIT_SYSTEM。课程范围初始化会同步清空本地课程列表。',
  },
  {
    term: '重启后端服务',
    desc: '先落盘进行中 / 排队中任务的断点，再重启后端进程；启动后自动续跑未完成任务，不会丢进度。前端以服务 boot_id 变化判定重启完成。',
  },
]

export default function StorageSettings() {
  const { modelList, loadEnabledModels } = useModelStore()
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [form, setForm] = useState({
    wiki_store_dir: '',
    uploads_dir: '',
    note_output_dir: '',
    screenshots_dir: '',
    wiki_scope: 'course' as 'course' | 'global',
  })
  const [roles, setRoles] = useState<AIRolesState>({
    vlm: { provider_id: '', model_name: '' },
    compile: { provider_id: '', model_name: '' },
    chat: { provider_id: '', model_name: '' },
  })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // ---- MinerU 文档转换配置（PDF→Markdown，摄入前置步骤；online 在线 API / local 自建服务）----
  const [mineru, setMineru] = useState({
    enabled: false,
    api_token: '',
    model_version: 'vlm',
    mode: 'online' as 'online' | 'local',
    local_base_url: 'http://127.0.0.1:8080',
    local_tier: 'standard',
  })
  const [mineruSaving, setMineruSaving] = useState(false)
  const [mineruTesting, setMineruTesting] = useState(false)

  // ---- 知识库管理状态 ----
  const defaultCourseName =
    courses.find(c => c.id === activeCourseId)?.name || courses[0]?.name || 'KCSM'
  const [targetCourseName, setTargetCourseName] = useState(defaultCourseName)
  const [clearIncludeRaw, setClearIncludeRaw] = useState(false)
  const [showClearAllKbConfirm, setShowClearAllKbConfirm] = useState(false)
  const [clearAllKbInput, setClearAllKbInput] = useState('')
  const [clearingAllKb, setClearingAllKb] = useState(false)
  const [kbJob, setKbJob] = useState<TrackedJobState | null>(null)
  const [mergingCourses, setMergingCourses] = useState(false)
  const kbImportInputRef = useRef<HTMLInputElement | null>(null)

  // ---- 备份 / 还原 / 初始化状态 ----
  const [scope, setScope] = useState<BackupScope>('all')
  const [backupList, setBackupList] = useState<BackupListItem[]>([])
  const [loadingBackups, setLoadingBackups] = useState(false)
  const [deletingBackup, setDeletingBackup] = useState<string | null>(null)
  const [backupJob, setBackupJob] = useState<TrackedJobState | null>(null)
  const [showInitConfirm, setShowInitConfirm] = useState(false)
  const [initConfirmInput, setInitConfirmInput] = useState('')
  const [restartingService, setRestartingService] = useState(false)
  const backupRestoreInputRef = useRef<HTMLInputElement | null>(null)

  const apiBase = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

  useEffect(() => {
    if (!courses.some(c => c.name === targetCourseName) && defaultCourseName) {
      setTargetCourseName(defaultCourseName)
    }
  }, [courses, defaultCourseName, targetCourseName])

  const fetchBackups = async () => {
    if (!isAdmin) return
    setLoadingBackups(true)
    try {
      const res = await fetch(`${apiBase}/api/admin/backup/list`, {
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      if (!res.ok) return
      const data = await res.json()
      const items = Array.isArray(data) ? data : Array.isArray(data?.backups) ? data.backups : []
      setBackupList(items)
    } catch {
      // ignore
    } finally {
      setLoadingBackups(false)
    }
  }

  const handleDeleteBackup = async (item: BackupListItem) => {
    const ok = window.confirm(`确认删除备份「${item.filename}」？\n删除后不可恢复，建议先下载留档。`)
    if (!ok) return
    setDeletingBackup(item.filename)
    try {
      const res = await fetch(`${apiBase}/api/admin/backup/file/${encodeURIComponent(item.filename)}`, {
        method: 'DELETE',
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.detail || `删除失败 (${res.status})`)
      toast.success('备份已删除')
      fetchBackups()
    } catch (e: any) {
      toast.error(e?.message || '删除备份失败，请稍后重试')
    } finally {
      setDeletingBackup(null)
    }
  }

  const fetchAll = async () => {
    setLoading(true)
    try {
      await loadEnabledModels()
      const [storageRes, rolesRes]: any = await Promise.all([
        request.get('/storage_paths'),
        request.get('/ai_roles'),
      ])
      if (storageRes) {
        setStatus(storageRes)
        setForm({
          wiki_store_dir: storageRes.wiki_store_dir?.configured || '',
          uploads_dir: storageRes.uploads_dir?.configured || '',
          note_output_dir: storageRes.note_output_dir?.configured || '',
          screenshots_dir: storageRes.screenshots_dir?.configured || '',
          wiki_scope: storageRes.wiki_scope === 'global' ? 'global' : 'course',
        })
      }
      if (rolesRes) {
        setRoles({
          vlm: rolesRes.vlm || { provider_id: '', model_name: '' },
          compile: rolesRes.compile || { provider_id: '', model_name: '' },
          chat: rolesRes.chat || { provider_id: '', model_name: '' },
        })
      }
      // MinerU 配置独立加载，失败不影响页面其余部分
      getMineruConfig()
        .then(cfg =>
          setMineru({
            enabled: cfg.enabled,
            api_token: cfg.api_token,
            model_version: cfg.model_version,
            mode: cfg.mode === 'local' ? 'local' : 'online',
            local_base_url: cfg.local_base_url || 'http://127.0.0.1:8080',
            local_tier: cfg.local_tier || 'standard',
          })
        )
        .catch(() => {})
      await fetchBackups()
    } catch {
      toast.error('加载存储与模型分工配置失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchAll()
  }, [])

  const handleMineruSave = async () => {
    if (mineru.enabled && mineru.mode === 'online' && !mineru.api_token.trim()) {
      toast.error('请填写 MinerU API Token，或关闭启用开关')
      return
    }
    if (mineru.enabled && mineru.mode === 'local' && !mineru.local_base_url.trim()) {
      toast.error('请填写本地 MinerU 服务地址，或关闭启用开关')
      return
    }
    setMineruSaving(true)
    try {
      const cfg = await updateMineruConfig({
        enabled: mineru.enabled,
        api_token: mineru.api_token.trim(),
        model_version: mineru.model_version,
        mode: mineru.mode,
        local_base_url: mineru.local_base_url.trim(),
        local_tier: mineru.local_tier,
      })
      setMineru({
        enabled: cfg.enabled,
        api_token: cfg.api_token,
        model_version: cfg.model_version,
        mode: cfg.mode === 'local' ? 'local' : 'online',
        local_base_url: cfg.local_base_url || 'http://127.0.0.1:8080',
        local_tier: cfg.local_tier || 'standard',
      })
      toast.success('MinerU 配置已保存，摄入 PDF 时立即生效')
    } catch {
      /* 拦截器已 toast */
    } finally {
      setMineruSaving(false)
    }
  }

  const handleMineruTest = async () => {
    if (mineru.mode === 'online' && !mineru.api_token.trim()) {
      toast.error('请先填写 API Token')
      return
    }
    if (mineru.mode === 'local' && !mineru.local_base_url.trim()) {
      toast.error('请先填写本地 MinerU 服务地址')
      return
    }
    setMineruTesting(true)
    try {
      // 测试的是输入框里当前配置：先保存再测，避免测到旧值
      await updateMineruConfig({
        enabled: mineru.enabled,
        api_token: mineru.api_token.trim(),
        model_version: mineru.model_version,
        mode: mineru.mode,
        local_base_url: mineru.local_base_url.trim(),
        local_tier: mineru.local_tier,
      })
      const res = await testMineruConnection()
      toast.success(
        mineru.mode === 'local'
          ? `本地 MinerU 连接成功${res?.version ? `（v${res.version}）` : ''}`
          : 'MinerU 连接成功，Token 有效'
      )
    } catch {
      /* 拦截器已 toast */
    } finally {
      setMineruTesting(false)
    }
  }

  /** 局域网 HTTP 兼容的剪贴板复制 */
  const handleCopy = async (text: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.left = '-9999px'
        document.body.appendChild(textarea)
        textarea.focus()
        textarea.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(textarea)
        if (!ok) throw new Error('execCommand failed')
      }
      toast.success('已复制路径')
    } catch {
      toast.error('复制失败')
    }
  }

  const handleSave = async () => {
    setSaving(true)
    const switchingToGlobal = form.wiki_scope === 'global' && status?.wiki_scope !== 'global'
    try {
      const storagePromise = request.post('/storage_paths', form) as Promise<any>
      const rolesPromise = request.post('/ai_roles', roles) as Promise<any>
      const [storageRes, rolesRes] = await Promise.allSettled([storagePromise, rolesPromise])
      if (storageRes.status === 'fulfilled') setStatus(storageRes.value)
      const failed = [storageRes, rolesRes].filter(r => r.status === 'rejected').length
      if (failed === 0) {
        toast.success('存储路径与模型角色分工已保存')
        if (switchingToGlobal) {
          toast('已切为全局共享：新课件与问答立即共享根库，存量课程库需执行合并')
        }
      } else {
        toast.error(`${failed} 项保存失败，请查看上方具体提示`)
      }
    } finally {
      setSaving(false)
    }
  }

  const encodeRoleValue = (pair: RolePair) =>
    pair.provider_id && pair.model_name ? `${pair.provider_id}::${pair.model_name}` : ''

  const handleRoleChange = (roleKey: keyof AIRolesState, encoded: string) => {
    if (!encoded) {
      setRoles(prev => ({ ...prev, [roleKey]: { provider_id: '', model_name: '' } }))
      return
    }
    const [provider_id, ...rest] = encoded.split('::')
    setRoles(prev => ({
      ...prev,
      [roleKey]: { provider_id, model_name: rest.join('::') },
    }))
  }

  /** 轮询后台任务中心直到指定 jobId 完成 */
  const pollCenterJob = async (
    jobId: string,
    label: string,
    setter: React.Dispatch<React.SetStateAction<TrackedJobState | null>>,
    onDone?: (job: any) => void,
    fallbackDownloadUrl?: string,
  ) => {
    setter({
      jobId,
      label,
      status: 'running',
      progress: 5,
      message: '任务已提交，正在后台执行...',
    })
    window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))

    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    for (let attempt = 0; attempt < 300; attempt++) {
      await sleep(1000)
      try {
        const res = await fetch(`${apiBase}/api/tasks/center`, {
          headers: useAuthStore.getState().getAuthHeaders(),
        })
        if (!res.ok) continue
        const data = await res.json()
        const found = (data?.tasks || []).find((t: any) => t.id === jobId)
        if (!found) continue

        const st = found.status as TrackedJobState['status']
        setter({
          jobId,
          label,
          status: st,
          progress: Math.max(0, Math.min(100, Math.round(found.progress || 0))),
          message: found.message || found.stage || '',
          downloadUrl: found.download_url || (st === 'done' ? fallbackDownloadUrl : undefined),
          extra: found.extra,
        })

        if (st === 'done') {
          onDone?.(found)
          window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))
          return
        }
        if (st === 'failed' || st === 'cancelled') {
          toast.error(`${label}失败：${found.message || '请检查后端日志'}`)
          return
        }
      } catch {
        // 忽略偶发轮询异常
      }
    }
  }

  /* ==================== 知识库管理操作 ==================== */

  /** 合并存量课程库进全局根库：先 dry_run 预览计划，确认后实跑并轮询任务中心 */
  const handleMergeCourses = async () => {
    setMergingCourses(true)
    try {
      const plan: any = await request.post('/ext/wiki/merge-courses', { dry_run: true })
      const summary =
        `待合并课程：${(plan?.courses || []).join('、') || '无'}\n` +
        `词条：移动 ${plan?.pages_moved?.length || 0}、改名 ${plan?.pages_renamed?.length || 0}、跳过 ${plan?.pages_skipped?.length || 0}\n` +
        `课件：移动 ${plan?.raw_moved?.length || 0}、改名 ${plan?.raw_renamed?.length || 0}、跳过 ${plan?.raw_skipped?.length || 0}`
      const ok = window.confirm(
        `合并计划预览：\n${summary}\n\n注意：合并为「移动」单向门（非复制），迁移后切回按课程模式时非默认课程为空壳，无自动逆迁移。确认执行？`,
      )
      if (!ok) return
      const res: any = await request.post('/ext/wiki/merge-courses', { dry_run: false })
      if (res?.job_id) {
        await pollCenterJob(res.job_id, '合并存量课程库', setKbJob, () => {
          toast.success('存量课程库已合并进全局知识库')
          fetchAll()
        })
      }
    } catch {
      /* 拦截器已 toast */
    } finally {
      setMergingCourses(false)
    }
  }

  const handleClearCourseWiki = async () => {
    if (!targetCourseName) return
    const ok = window.confirm(
      `确认清空课程「${targetCourseName}」的 Wiki 知识库${clearIncludeRaw ? '（含原始课件 raw/）' : ''}？此操作不可撤销。`,
    )
    if (!ok) return

    try {
      const res = await fetch(`${apiBase}/api/admin/wiki/clear`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify({
          course: targetCourseName,
          include_raw: clearIncludeRaw,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '清空课程 Wiki 失败')
        return
      }
      if (data?.job_id) {
        await pollCenterJob(data.job_id, `清空「${targetCourseName}」Wiki`, setKbJob, () => {
          toast.success(`已清空课程「${targetCourseName}」Wiki`)
          fetchAll()
        })
      } else {
        toast.success(`已清空课程「${targetCourseName}」Wiki`)
        fetchAll()
      }
    } catch {
      toast.error('网络错误，清空课程 Wiki 失败')
    }
  }

  const handleClearAllKb = async () => {
    if (clearAllKbInput.trim() !== 'CLEAR_ALL_KB') {
      toast.error('请输入确认词 CLEAR_ALL_KB')
      return
    }
    setClearingAllKb(true)
    try {
      const res = await fetch(`${apiBase}/api/admin/kb/clear`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify({ confirm: 'CLEAR_ALL_KB' }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '清空整个知识库失败')
        return
      }
      setShowClearAllKbConfirm(false)
      setClearAllKbInput('')
      setKbJob(null)
      useTaskStore.getState().clearTasks()
      useCourseStore.getState().resetAllCourseData()
      toast.success('已一键清空整个知识库并同步重置本地课程列表')
      window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))
      fetchAll()
    } catch {
      toast.error('网络错误，清空知识库失败')
    } finally {
      setClearingAllKb(false)
    }
  }

  const handleExportKb = async (singleCourse?: string) => {
    try {
      const res = await fetch(`${apiBase}/api/admin/kb/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify(singleCourse ? { course: singleCourse } : {}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '启动知识库导出失败')
        return
      }
      const jobId = data?.job_id
      if (jobId) {
        await pollCenterJob(
          jobId,
          singleCourse ? `导出「${singleCourse}」知识库` : '导出全部知识库',
          setKbJob,
          () => toast.success('知识库导出完成，可点击下方按钮下载'),
          `/api/admin/kb/download/${encodeURIComponent(jobId)}`,
        )
      }
    } catch {
      toast.error('网络错误，无法导出知识库')
    }
  }

  const handleImportKb = async (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    try {
      const res = await fetch(`${apiBase}/api/admin/kb/import`, {
        method: 'POST',
        headers: useAuthStore.getState().getAuthHeaders(),
        body: fd,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '启动知识库导入失败')
        return
      }
      if (data?.job_id) {
        await pollCenterJob(data.job_id, `导入知识库 (${file.name})`, setKbJob, () => {
          toast.success('知识库导入完成')
          fetchAll()
        })
      }
    } catch {
      toast.error('网络错误，知识库导入失败')
    }
  }

  /* ==================== 备份 / 还原 / 系统初始化 ==================== */

  const handleCreateBackup = async () => {
    const courseState = useCourseStore.getState()
    const taskState = useTaskStore.getState()
    const clientState = {
      courses: courseState.courses,
      activeCourseId: courseState.activeCourseId,
      taskCourseMap: courseState.taskCourseMap,
      chapterPdfsMap: courseState.chapterPdfsMap,
      chapterPdfMap: courseState.chapterPdfMap,
      manualChapterOrder: courseState.manualChapterOrder,
      tasks: taskState.tasks,
    }

    try {
      const res = await fetch(`${apiBase}/api/admin/backup/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify({
          scope,
          client_state: clientState,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '创建备份失败')
        return
      }
      const jobId = data?.job_id
      if (jobId) {
        await pollCenterJob(
          jobId,
          `创建应用备份 (${scope})`,
          setBackupJob,
          () => {
            toast.success('应用备份已完成，点击下方按钮立即下载')
            fetchBackups()
          },
          `/api/admin/backup/download/${encodeURIComponent(jobId)}`,
        )
      }
    } catch {
      toast.error('网络错误，创建备份失败')
    }
  }

  const handleRestoreBackup = async (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('scope', scope)

    try {
      const res = await fetch(`${apiBase}/api/admin/backup/restore`, {
        method: 'POST',
        headers: useAuthStore.getState().getAuthHeaders(),
        body: fd,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '还原备份失败')
        return
      }
      if (data?.job_id) {
        await pollCenterJob(
          data.job_id,
          `还原应用备份 (${file.name})`,
          setBackupJob,
          finishedJob => {
            const restoredClientState = finishedJob?.extra?.client_state
            if (restoredClientState && typeof restoredClientState === 'object') {
              useCourseStore.getState().restoreClientCourseState(restoredClientState)
              if (Array.isArray(restoredClientState.tasks)) {
                useTaskStore.setState({
                  tasks: restoredClientState.tasks,
                  currentTaskId: restoredClientState.tasks[0]?.id || null,
                })
              }
            }
            toast.success('备份已还原完成！建议刷新页面以加载最新配置与课程数据')
            fetchAll()
          },
        )
      }
    } catch {
      toast.error('网络错误，还原备份失败')
    }
  }

  const handleSystemInit = async () => {
    if (initConfirmInput.trim() !== 'INIT_SYSTEM') {
      toast.error('请输入确认词 INIT_SYSTEM')
      return
    }
    try {
      const res = await fetch(`${apiBase}/api/admin/system/init`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify({ scope, confirm: 'INIT_SYSTEM' }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.detail || data?.msg || '系统初始化失败')
        return
      }
      setShowInitConfirm(false)
      setInitConfirmInput('')

      const afterInit = () => {
        if (scope === 'courses' || scope === 'all') {
          useTaskStore.getState().clearTasks()
          useCourseStore.getState().resetAllCourseData()
        }
        toast.success(`系统初始化已完成（范围：${scope}），建议刷新页面`)
        fetchAll()
      }

      if (data?.job_id) {
        await pollCenterJob(data.job_id, `系统初始化 (${scope})`, setBackupJob, afterInit)
      } else {
        afterInit()
      }
    } catch {
      toast.error('网络错误，系统初始化失败')
    }
  }

  const resolveUrl = (url?: string) => {
    if (!url) return ''
    if (/^https?:\/\//i.test(url)) return url
    return `${apiBase}${url.startsWith('/') ? url : `/${url}`}`
  }

  /** 带管理员鉴权 Header 的压缩包下载 */
  const handleAuthDownload = async (url?: string, fallbackName = 'bilinote_archive.zip') => {
    if (!url) return
    try {
      const res = await fetch(resolveUrl(url), {
        headers: useAuthStore.getState().getAuthHeaders(),
      })
      if (!res.ok) {
        toast.error(`下载失败 (${res.status})`)
        return
      }
      const disp = res.headers.get('Content-Disposition') || ''
      const mUtf8 = disp.match(/filename\*=UTF-8''([^;]+)/i)
      const mPlain = disp.match(/filename="?([^";]+)"?/i)
      const filename = mUtf8
        ? decodeURIComponent(mUtf8[1])
        : mPlain
          ? mPlain[1]
          : fallbackName
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(objUrl)
    } catch {
      toast.error('下载失败，请检查网络连接')
    }
  }

  const renderInlineJobProgress = (job: TrackedJobState | null) => {
    if (!job) return null
    return (
      <div className="rounded-lg border border-primary/25 bg-primary-light/40 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            {job.status === 'running' && (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
            )}
            {job.status === 'done' && (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
            )}
            {(job.status === 'failed' || job.status === 'cancelled') && (
              <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
            )}
            <span className="truncate" title={job.label}>{job.label}</span>
          </div>
          <span className="shrink-0 font-mono font-semibold text-primary">{job.progress}%</span>
        </div>

        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={job.progress}
          aria-label={job.label}
          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-primary/10"
        >
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              job.status === 'done'
                ? 'bg-success'
                : job.status === 'failed'
                  ? 'bg-destructive'
                  : 'bg-primary'
            }`}
            style={{ width: `${job.progress}%` }}
          />
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <span
            className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
            title={job.message || (job.status === 'done' ? '执行完成' : '处理中...')}
          >
            {job.message || (job.status === 'done' ? '执行完成' : '处理中...')}
          </span>
          {job.status === 'done' && job.downloadUrl && (
            <button
              type="button"
              onClick={() => handleAuthDownload(job.downloadUrl, `${job.jobId}.zip`)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Download className="h-3 w-3" />
              <span>下载压缩包</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto bg-card p-6">
      <div className="mx-auto max-w-3xl space-y-8 pb-10">
        <div className="flex items-center justify-between border-b pb-4">
          <div>
            <h1 className="flex items-center gap-2 text-xl font-semibold text-foreground">
              <FolderOpen className="h-5 w-5 text-primary" />
              <span>存储路径、模型分工与备份维护</span>
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              管理视频、笔记、Wiki 知识库的本地存储目录，配置 AI 角色分工，并执行知识库清理或全量备份还原。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={fetchAll} disabled={loading}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </Button>
            <Button size="sm" onClick={handleSave} disabled={saving || loading}>
              <Save className="mr-1.5 h-3.5 w-3.5" />
              {saving ? '保存中...' : '保存全部设置'}
            </Button>
          </div>
        </div>

        {/* 区块一：多模型角色分工 */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-violet-600" />
            <h2 className="text-base font-semibold text-foreground">多模型角色分工（即时生效）</h2>
          </div>
          <div className="grid gap-3">
            {ROLE_META.map(meta => {
              const Icon = meta.icon
              return (
                <div
                  key={meta.key}
                  className="rounded-lg border border-border bg-violet-50/30 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon className="h-4 w-4 text-violet-600" />
                      <span className="text-sm font-semibold text-foreground">{meta.title}</span>
                    </div>
                    <select
                      value={encodeRoleValue(roles[meta.key])}
                      onChange={e => handleRoleChange(meta.key, e.target.value)}
                      className="min-w-[240px] rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                    >
                      <option value="">跟随当前章节所选模型（默认）</option>
                      {modelList.map(m => (
                        <option
                          key={`${m.provider_id}::${m.model_name}`}
                          value={`${m.provider_id}::${m.model_name}`}
                        >
                          {m.model_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">{meta.desc}</p>
                </div>
              )
            })}
          </div>
        </section>

        {/* 区块一·附：MinerU 文档转换（PDF→Markdown，Wiki 摄入前置步骤；在线 API / 本地自建服务） */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-amber-600" />
            <h2 className="text-base font-semibold text-foreground">PDF 文档转换（MinerU）</h2>
          </div>
          <div className="rounded-lg border border-border bg-amber-50/30 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-foreground">启用 MinerU 转换</span>
              <Switch
                checked={mineru.enabled}
                onCheckedChange={v => setMineru(prev => ({ ...prev, enabled: v }))}
              />
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              启用后 PDF 课件先经 MinerU 精准解析转成 Markdown 再摄入 Wiki（扫描件、表格、公式更完整）；
              未启用时回退本地文本提取。转换结果按内容缓存，同一课件重复摄入不重复解析。
              本地自建服务无每日配额与慢速队列限制，推荐局域网部署后使用。
            </p>
            <div className="mt-3 grid gap-2 sm:grid-cols-[200px_1fr]">
              <select
                value={mineru.mode}
                onChange={e => setMineru(prev => ({ ...prev, mode: e.target.value as 'online' | 'local' }))}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
              >
                <option value="online">在线 API（mineru.net）</option>
                <option value="local">本地自建服务（局域网）</option>
              </select>
              {mineru.mode === 'local' ? (
                <Input
                  value={mineru.local_base_url}
                  onChange={e => setMineru(prev => ({ ...prev, local_base_url: e.target.value }))}
                  placeholder="本地 MinerU 服务地址，如 http://192.168.10.166:8080"
                  className="bg-card font-mono text-xs"
                />
              ) : (
                <Input
                  type="password"
                  value={mineru.api_token}
                  onChange={e => setMineru(prev => ({ ...prev, api_token: e.target.value }))}
                  placeholder="API Token（mineru.net → API 管理页创建，有效期约 90 天）"
                  className="bg-card font-mono text-xs"
                />
              )}
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-[200px_1fr]">
              {mineru.mode === 'local' ? (
                <>
                  <select
                    value={mineru.local_tier}
                    onChange={e => setMineru(prev => ({ ...prev, local_tier: e.target.value }))}
                    className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                  >
                    <option value="standard">standard（VLM 精准，推荐）</option>
                    <option value="advanced">advanced（VLM 增强）</option>
                    <option value="basic">basic（混合管线）</option>
                    <option value="flash">flash（快速文本提取）</option>
                  </select>
                  <p className="self-center text-xs text-muted-foreground">
                    解析档位由本地服务提供；standard/advanced 走 VLM 模型，扫描件与表格效果更好。
                  </p>
                </>
              ) : (
                <>
                  <select
                    value={mineru.model_version}
                    onChange={e => setMineru(prev => ({ ...prev, model_version: e.target.value }))}
                    className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                  >
                    <option value="vlm">vlm（精准解析，推荐）</option>
                    <option value="pipeline">pipeline（传统管线）</option>
                  </select>
                  <p className="self-center text-xs text-muted-foreground">
                    在线 API 每日前 1000 页高优先级，超出后降级慢速队列；配额紧张时建议改用本地自建服务。
                  </p>
                </>
              )}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={handleMineruTest}
                disabled={mineruTesting || mineruSaving}
              >
                {mineruTesting ? '测试中…' : '测试连接'}
              </Button>
              <Button size="sm" onClick={handleMineruSave} disabled={mineruSaving || mineruTesting}>
                <Save className="mr-1.5 h-3.5 w-3.5" />
                {mineruSaving ? '保存中…' : '保存 MinerU 配置'}
              </Button>
              <span className="text-xs text-slate-400">配置仅存服务器本地配置文件，不进代码仓库</span>
            </div>
          </div>
        </section>

        {/* 区块二：存储路径管理 */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <FolderOpen className="h-4 w-4 text-primary" />
            <h2 className="text-base font-semibold text-foreground">知识资产存储目录</h2>
          </div>
          <div className="space-y-3">
            {ITEMS.map(item => {
              const Icon = item.icon
              const stat = status?.[item.key]
              return (
                <div
                  key={item.key}
                  className="rounded-lg border border-border bg-muted/40 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon className="h-4 w-4 text-primary" />
                      <span className="text-sm font-semibold text-foreground">{item.title}</span>
                      <span className="rounded-full bg-primary-light px-2 py-0.5 text-[11px] font-medium text-primary">
                        {item.badge}
                      </span>
                    </div>
                    {stat && (
                      <div className="text-xs text-muted-foreground">
                        {stat.file_count} 个文件 · {stat.size_mb} MB
                      </div>
                    )}
                  </div>

                  <p className="mt-1 text-xs text-muted-foreground">{item.desc}</p>

                  <div className="mt-3">
                    <Input
                      value={form[item.key]}
                      onChange={e => setForm(prev => ({ ...prev, [item.key]: e.target.value }))}
                      placeholder="填写相对路径或绝对路径，如 /data/obsidian/KCSM-Wiki"
                      className="bg-card font-mono text-xs"
                    />
                  </div>

                  {stat?.resolved && (
                    <div className="mt-2 flex items-center justify-between gap-2 rounded border border-border/80 bg-card px-2.5 py-1.5 text-xs">
                      <div
                        className="min-w-0 truncate font-mono text-slate-600"
                        title={stat.resolved}
                      >
                        <span className="mr-1.5 font-sans text-slate-400">当前实际位置:</span>
                        {stat.resolved}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopy(stat.resolved)}
                        className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-muted-foreground hover:bg-slate-100 hover:text-foreground"
                      >
                        <Copy className="h-3 w-3" />
                        <span>复制</span>
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* Wiki 知识库范围（按课程隔离 / 全局共享） */}
          <div className="rounded-lg border border-border bg-muted/40 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-foreground">Wiki 知识库范围</p>
                <p className="text-xs text-muted-foreground">
                  按课程隔离：每课程独立知识库；全局共享：所有课程共用根库，新课件与问答立即生效，存量课程库需执行合并。
                </p>
              </div>
              <select
                value={form.wiki_scope}
                onChange={e => setForm(prev => ({ ...prev, wiki_scope: e.target.value as 'course' | 'global' }))}
                className="rounded-md border border-input bg-card px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
              >
                <option value="course">按课程隔离</option>
                <option value="global">全局共享</option>
              </select>
            </div>
            {isAdmin && status?.wiki_scope === 'global' && (
              <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border/60 pt-3">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleMergeCourses}
                  disabled={mergingCourses || kbJob?.status === 'running'}
                  title="把 courses/* 存量课程库移动进全局根库（只移动不删除，冲突改名并改写双链）"
                >
                  {mergingCourses ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Archive className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  合并存量课程库
                </Button>
                <span className="text-xs text-muted-foreground">
                  移动单向门：迁移后切回按课程模式时非默认课程为空壳，无自动逆迁移；可幂等重跑。
                </span>
              </div>
            )}
          </div>
        </section>

        {status && (
          <div className="rounded-lg border border-border bg-muted/60 p-4 text-xs text-slate-600">
            <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-700">
              <Database className="h-4 w-4 text-muted-foreground" />
              <span>数据库与后端运行目录（只读）</span>
            </div>
            <div className="space-y-1.5 font-mono">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">SQLite 数据库：{status.database_path}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(status.database_path)}
                  className="shrink-0 text-primary hover:underline"
                >
                  复制
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">后端工作目录：{status.working_dir}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(status.working_dir)}
                  className="shrink-0 text-primary hover:underline"
                >
                  复制
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 区块三：知识库管理（Wiki 与课程文件清理 / 导入导出） */}
        <section className="space-y-3 border-t border-border pt-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-emerald-600" />
              <h2 className="text-base font-semibold text-foreground">
                知识库管理（Wiki 与课程文件清理 / 导入导出）
              </h2>
            </div>
            {!isAdmin && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-muted-foreground">
                仅管理员可操作
              </span>
            )}
          </div>

          {!isAdmin ? (
            <div className="rounded-lg border border-border bg-muted/60 p-4 text-xs text-muted-foreground">
              请使用管理员账号登录后执行知识库清理或导入导出操作。
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-border bg-muted/40 p-4">
              {/* 清空当前课程 Wiki */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3">
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">清空指定课程 Wiki</p>
                  <p className="text-xs text-muted-foreground">
                    删除磁盘上的词条、索引与日志并重新初始化空目录，可选择是否同时清理原始课件。
                  </p>
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <select
                      value={targetCourseName}
                      onChange={e => setTargetCourseName(e.target.value)}
                      className="rounded-md border border-input bg-card px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                    >
                      {courses.map(c => (
                        <option key={c.id} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
                      <input
                        type="checkbox"
                        checked={clearIncludeRaw}
                        onChange={e => setClearIncludeRaw(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300"
                      />
                      <span>同时清空原始课件 (raw/)</span>
                    </label>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleClearCourseWiki}
                  disabled={kbJob?.status === 'running' || status?.wiki_scope === 'global'}
                  className="border-amber-300 text-amber-700 hover:bg-amber-50"
                  title={
                    status?.wiki_scope === 'global'
                      ? '全局共享模式不支持按课程清空，请使用全量清理'
                      : '删除所选课程的词条、索引与日志；勾选后连原始课件一并清理，不可撤销'
                  }
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  清空课程 Wiki
                </Button>
              </div>

              {/* 导出 / 导入知识库 (.zip) */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-3">
                  <div>
                    <p className="text-sm font-medium text-foreground">导出知识库 (.zip)</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      打包导出全部课程 Wiki、笔记与上传视频，或仅导出当前所选课程。
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => handleExportKb(targetCourseName)}
                      disabled={kbJob?.status === 'running'}
                      title={`仅打包课程「${targetCourseName}」的课件、词条、笔记与视频`}
                    >
                      <Download className="mr-1.5 h-3.5 w-3.5" />
                      导出单课程
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => handleExportKb()}
                      disabled={kbJob?.status === 'running'}
                      title="打包全部课程的知识资产，适合跨机迁移或清空前保底"
                    >
                      <Download className="mr-1.5 h-3.5 w-3.5" />
                      导出全部课程
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-3">
                  <div>
                    <p className="text-sm font-medium text-foreground">导入知识库 (.zip)</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      上传之前导出的知识库压缩包，后台自动安全解压并合并到存储目录。
                    </p>
                  </div>
                  <div>
                    <input
                      ref={kbImportInputRef}
                      type="file"
                      accept=".zip"
                      className="hidden"
                      onChange={e => {
                        const f = e.target.files?.[0]
                        if (f) handleImportKb(f)
                        e.target.value = ''
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => kbImportInputRef.current?.click()}
                      disabled={kbJob?.status === 'running'}
                      title="上传本系统导出的知识库 .zip，后台安全解压并合并"
                    >
                      <Upload className="mr-1.5 h-3.5 w-3.5" />
                      导入知识包 (.zip)
                    </Button>
                  </div>
                </div>
              </div>

              {/* 一键清空整个知识库（高危二次确认） */}
              <div className="rounded-lg border border-red-200 bg-red-50/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-semibold text-red-700">
                      <AlertTriangle className="h-4 w-4" />
                      <span>一键清空整个知识库</span>
                    </p>
                    <p className="mt-0.5 text-xs text-red-600/80">
                      彻底删除磁盘上所有课程 Wiki、上传视频、笔记结果与截图，并清空任务列表（保留系统模型与账号配置）。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowClearAllKbConfirm(v => !v)}
                    disabled={kbJob?.status === 'running'}
                    title="高危：删除全部课程 Wiki、视频、笔记与截图，保留系统配置"
                  >
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    清空全部课程数据
                  </Button>
                </div>

                {showClearAllKbConfirm && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-red-200 pt-3">
                    <span className="text-xs text-red-700">
                      请输入 <code className="rounded bg-card px-1.5 py-0.5 font-mono font-bold">CLEAR_ALL_KB</code> 确认：
                    </span>
                    <Input
                      value={clearAllKbInput}
                      onChange={e => setClearAllKbInput(e.target.value)}
                      placeholder="CLEAR_ALL_KB"
                      className="h-8 w-44 bg-card font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={handleClearAllKb}
                      disabled={clearingAllKb || clearAllKbInput.trim() !== 'CLEAR_ALL_KB'}
                    >
                      {clearingAllKb ? '清空中...' : '确认彻底清空'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setShowClearAllKbConfirm(false)
                        setClearAllKbInput('')
                      }}
                    >
                      取消
                    </Button>
                  </div>
                )}
              </div>

              {renderInlineJobProgress(kbJob)}

              <SectionHelp items={KB_HELP_ITEMS} />
            </div>
          )}
        </section>

        {/* 区块四：应用备份、还原与系统初始化 */}
        <section className="space-y-3 border-t border-border pt-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Archive className="h-4 w-4 text-indigo-600" />
              <h2 className="text-base font-semibold text-foreground">
                应用备份、还原与系统初始化
              </h2>
            </div>
            {!isAdmin && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-muted-foreground">
                仅管理员可操作
              </span>
            )}
          </div>

          {!isAdmin ? (
            <div className="rounded-lg border border-border bg-muted/60 p-4 text-xs text-muted-foreground">
              请使用管理员账号登录后执行应用备份、还原或系统初始化操作。
            </div>
          ) : (
            <div className="space-y-4 rounded-xl border border-border bg-muted/40 p-4">
              {/* 3 档范围选择器 */}
              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700">选择操作数据范围：</p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {SCOPE_OPTIONS.map(opt => {
                    const selected = scope === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setScope(opt.value)}
                        className={`rounded-lg border p-3 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          selected
                            ? 'border-primary bg-primary-light/70 ring-1 ring-primary/20'
                            : 'border-border bg-card hover:border-slate-300'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-3 w-3 rounded-full border-2 ${
                              selected ? 'border-primary bg-primary' : 'border-slate-300'
                            }`}
                          />
                          <span className="text-xs font-semibold text-foreground">{opt.label}</span>
                        </div>
                        <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{opt.desc}</p>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 操作卡片：每个功能独立卡片（名称 + 专业说明 + 操作按钮） */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <Archive className="h-4 w-4 text-indigo-600" />
                      创建应用备份
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      按所选范围打包 .zip 存至服务器，随包保存前端课程编排状态，可立即下载或稍后从历史列表取回。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleCreateBackup}
                    disabled={backupJob?.status === 'running'}
                    title="打包当前所选范围的数据与前端课程编排状态"
                  >
                    <Archive className="mr-1.5 h-3.5 w-3.5" />
                    创建备份（{SCOPE_OPTIONS.find(o => o.value === scope)?.label}）
                  </Button>
                </div>

                <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-border bg-card p-3">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <Upload className="h-4 w-4 text-primary" />
                      从备份包还原
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      上传备份 .zip，后台安全解压后按所选范围覆盖还原；完成后建议刷新页面加载还原结果。
                    </p>
                  </div>
                  <input
                    ref={backupRestoreInputRef}
                    type="file"
                    accept=".zip"
                    className="hidden"
                    onChange={e => {
                      const f = e.target.files?.[0]
                      if (f) handleRestoreBackup(f)
                      e.target.value = ''
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => backupRestoreInputRef.current?.click()}
                    disabled={backupJob?.status === 'running'}
                    title="选择此前创建的备份 .zip 上传还原"
                  >
                    <Upload className="mr-1.5 h-3.5 w-3.5" />
                    上传备份包并还原
                  </Button>
                </div>

                <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-red-200 bg-red-50/30 p-3">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-medium text-red-700">
                      <RotateCcw className="h-4 w-4" />
                      系统初始化
                    </p>
                    <p className="mt-0.5 text-xs text-red-600/80">
                      将所选范围重置为出厂状态，并重写默认管理员与内置供应商配置；需输入确认词 INIT_SYSTEM。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setShowInitConfirm(v => !v)}
                    disabled={backupJob?.status === 'running'}
                    className="border-red-200 bg-card text-red-600 hover:bg-red-50 hover:text-red-700"
                    title="高危：按范围恢复出厂设置，二次确认后执行"
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                    按范围恢复出厂设置
                  </Button>
                </div>

                <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-amber-200 bg-amber-50/30 p-3">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-medium text-amber-800">
                      <RefreshCw className="h-4 w-4" />
                      重启服务（前后端）
                    </p>
                    <p className="mt-0.5 text-xs text-amber-700/80">
                      先落盘进行中与排队中任务的断点，再同时重启后端与前端服务，启动后自动续跑未完成任务，不丢进度。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={restartingService}
                    onClick={async () => {
                      const ok = window.confirm(
                        '确认重启前后端服务？\n当前进行中与排队中的视频/课件任务会自动保存断点，并在服务重启后自动恢复执行；前端页面服务也会一并重启。',
                      )
                      if (!ok) return
                      setRestartingService(true)
                      const lid = toast.loading('已保存任务断点，正在重启前后端服务...')
                      try {
                        const result = await restartBackendService(apiBase, useAuthStore.getState().getAuthHeaders())
                        const saved = result.videoSaved + result.wikiSaved
                        const scopeLabel = result.frontendStatus === 'restarting' ? '前后端服务' : '后端服务'
                        const feNote =
                          result.frontendStatus === 'restarting' && !result.frontendReady
                            ? '，前端仍在启动，请稍后刷新页面'
                            : result.frontendStatus === 'failed'
                              ? '，前端重启失败，请手动检查'
                              : ''
                        toast.success(
                          (saved > 0 ? `${scopeLabel}已重启，已自动恢复 ${saved} 个未完成任务` : `${scopeLabel}已重启`) + feNote,
                          { id: lid },
                        )
                        window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))
                        fetchAll()
                      } catch (e: any) {
                        toast.error(e?.message || '重启服务失败，请稍后重试', { id: lid })
                      } finally {
                        setRestartingService(false)
                      }
                    }}
                    className="border-amber-300 bg-card text-amber-700 hover:bg-amber-50"
                    title="保存断点后重启前后端进程，未完成任务自动恢复"
                  >
                    <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${restartingService ? 'animate-spin' : ''}`} />
                    {restartingService ? '正在重启服务...' : '重启服务（断点续跑）'}
                  </Button>
                </div>
              </div>

              {/* 系统初始化二次确认 */}
              {showInitConfirm && (
                <div className="rounded-lg border border-red-200 bg-red-50/50 p-3 text-xs">
                  <p className="flex items-center gap-1.5 font-semibold text-red-700">
                    <ShieldAlert className="h-4 w-4" />
                    <span>
                      即将按范围「{SCOPE_OPTIONS.find(o => o.value === scope)?.label}」恢复出厂设置
                    </span>
                  </p>
                  <p className="mt-1 text-red-600/80">
                    初始化后将重置所选范围的数据并重新写入默认管理员与内置供应商配置。请输入{' '}
                    <code className="rounded bg-card px-1.5 py-0.5 font-mono font-bold">
                      INIT_SYSTEM
                    </code>{' '}
                    确认：
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <Input
                      value={initConfirmInput}
                      onChange={e => setInitConfirmInput(e.target.value)}
                      placeholder="INIT_SYSTEM"
                      className="h-8 w-44 bg-card font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={handleSystemInit}
                      disabled={initConfirmInput.trim() !== 'INIT_SYSTEM'}
                    >
                      确认执行初始化
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setShowInitConfirm(false)
                        setInitConfirmInput('')
                      }}
                    >
                      取消
                    </Button>
                  </div>
                </div>
              )}

              {renderInlineJobProgress(backupJob)}

              <SectionHelp items={BACKUP_HELP_ITEMS} />

              {/* 历史备份列表 */}
              <div className="rounded-lg border border-border bg-card p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700">服务器已保存的历史备份</span>
                  <button
                    type="button"
                    onClick={fetchBackups}
                    disabled={loadingBackups}
                    className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingBackups ? 'animate-spin' : ''}`} />
                    刷新列表
                  </button>
                </div>
                {backupList.length === 0 ? (
                  <p className="py-3 text-center text-xs text-slate-400">暂无历史备份文件</p>
                ) : (
                  <div className="space-y-1.5">
                    {backupList.map((item, idx) => {
                      const dlUrl =
                        item.download_url ||
                        (item.id
                          ? `/api/admin/backup/download/${encodeURIComponent(item.id)}`
                          : `/api/admin/backup/download/${encodeURIComponent(item.filename)}`)
                      const sizeText =
                        typeof item.size_mb === 'number'
                          ? `${item.size_mb} MB`
                          : typeof item.size_bytes === 'number'
                            ? `${(item.size_bytes / (1024 * 1024)).toFixed(2)} MB`
                            : ''
                      return (
                        <div
                          key={`${item.filename}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-md border border-slate-100 bg-muted/60 px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <p
                              className="truncate font-mono text-[11px] font-medium text-foreground"
                              title={item.filename}
                            >
                              {item.filename}
                            </p>
                            <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                              {item.scope && <span>范围: {item.scope}</span>}
                              {sizeText && <span>{sizeText}</span>}
                              {item.created_at && <span>{item.created_at}</span>}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleAuthDownload(dlUrl, item.filename)}
                              className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-primary-light hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              <Download className="h-3 w-3" />
                              <span>下载</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteBackup(item)}
                              disabled={deletingBackup === item.filename}
                              className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-card px-2 py-1 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-50 hover:text-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                              title="删除该备份文件（不可恢复）"
                            >
                              <Trash2 className="h-3 w-3" />
                              <span>{deletingBackup === item.filename ? '删除中' : '删除'}</span>
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
