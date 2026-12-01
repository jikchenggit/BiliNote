import { useEffect, useState } from 'react'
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
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import request from '@/utils/request'
import { useModelStore } from '@/store/modelStore'
import toast from 'react-hot-toast'

interface DirStat {
  configured: string
  resolved: string
  exists: boolean
  file_count: number
  size_mb: number
}

interface StorageStatus {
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

export default function StorageSettings() {
  const { modelList, loadEnabledModels } = useModelStore()

  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [form, setForm] = useState({
    wiki_store_dir: '',
    uploads_dir: '',
    note_output_dir: '',
    screenshots_dir: '',
  })
  const [roles, setRoles] = useState<AIRolesState>({
    vlm: { provider_id: '', model_name: '' },
    compile: { provider_id: '', model_name: '' },
    chat: { provider_id: '', model_name: '' },
  })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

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
        })
      }
      if (rolesRes) {
        setRoles({
          vlm: rolesRes.vlm || { provider_id: '', model_name: '' },
          compile: rolesRes.compile || { provider_id: '', model_name: '' },
          chat: rolesRes.chat || { provider_id: '', model_name: '' },
        })
      }
    } catch {
      toast.error('加载存储与模型分工配置失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchAll()
  }, [])

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success('已复制路径')
    } catch {
      toast.error('复制失败')
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      // 拦截器已经把响应换成 `data` 本体，但 axios 的类型仍是 AxiosResponse，
      // 这里显式断言成 any，避免真实构建时 setStatus(...) 的类型不匹配。
      const storagePromise = request.post('/storage_paths', form) as Promise<any>
      const rolesPromise = request.post('/ai_roles', roles) as Promise<any>
      // 两个保存互相独立：用 allSettled，避免「角色分工失败」被误报成「目录权限问题」
      const [storageRes, rolesRes] = await Promise.allSettled([storagePromise, rolesPromise])
      if (storageRes.status === 'fulfilled') setStatus(storageRes.value)
      const failed = [storageRes, rolesRes].filter(r => r.status === 'rejected').length
      if (failed === 0) {
        toast.success('存储路径与模型角色分工已保存')
      } else {
        // 具体失败原因已由请求拦截器逐条提示，这里只补一句汇总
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

  return (
    <div className="h-full overflow-y-auto bg-white p-6">
      <div className="mx-auto max-w-3xl space-y-8">
        <div className="flex items-center justify-between border-b pb-4">
          <div>
            <h1 className="flex items-center gap-2 text-xl font-semibold text-slate-900">
              <FolderOpen className="h-5 w-5 text-blue-600" />
              <span>存储路径与模型分工</span>
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              管理视频、笔记、Wiki 知识库的本地存储目录，并为 VLM 看图与 Wiki 编译指定专属模型。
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
            <h2 className="text-base font-semibold text-slate-800">多模型角色分工（即时生效）</h2>
          </div>
          <div className="grid gap-3">
            {ROLE_META.map(meta => {
              const Icon = meta.icon
              return (
                <div
                  key={meta.key}
                  className="rounded-lg border border-slate-200 bg-violet-50/30 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon className="h-4 w-4 text-violet-600" />
                      <span className="text-sm font-semibold text-slate-800">{meta.title}</span>
                    </div>
                    <select
                      value={encodeRoleValue(roles[meta.key])}
                      onChange={e => handleRoleChange(meta.key, e.target.value)}
                      className="min-w-[240px] rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-violet-500"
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
                  <p className="mt-1 text-xs text-slate-500">{meta.desc}</p>
                </div>
              )
            })}
          </div>
        </section>

        {/* 区块二：存储路径管理 */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <FolderOpen className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold text-slate-800">知识资产存储目录</h2>
          </div>
          <div className="space-y-3">
            {ITEMS.map(item => {
              const Icon = item.icon
              const stat = status?.[item.key]
              return (
                <div
                  key={item.key}
                  className="rounded-lg border border-slate-200 bg-slate-50/50 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon className="h-4 w-4 text-blue-600" />
                      <span className="text-sm font-semibold text-slate-800">{item.title}</span>
                      <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700">
                        {item.badge}
                      </span>
                    </div>
                    {stat && (
                      <div className="text-xs text-slate-500">
                        {stat.file_count} 个文件 · {stat.size_mb} MB
                      </div>
                    )}
                  </div>

                  <p className="mt-1 text-xs text-slate-500">{item.desc}</p>

                  <div className="mt-3">
                    <Input
                      value={form[item.key]}
                      onChange={e => setForm(prev => ({ ...prev, [item.key]: e.target.value }))}
                      placeholder="填写相对路径或绝对路径，如 /data/obsidian/KCSM-Wiki"
                      className="bg-white font-mono text-xs"
                    />
                  </div>

                  {stat?.resolved && (
                    <div className="mt-2 flex items-center justify-between gap-2 rounded border border-slate-200/80 bg-white px-2.5 py-1.5 text-xs">
                      <div className="min-w-0 truncate font-mono text-slate-600" title={stat.resolved}>
                        <span className="mr-1.5 font-sans text-slate-400">当前实际位置:</span>
                        {stat.resolved}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopy(stat.resolved)}
                        className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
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
        </section>

        {status && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
            <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-700">
              <Database className="h-4 w-4 text-slate-500" />
              <span>数据库与后端运行目录（只读）</span>
            </div>
            <div className="space-y-1.5 font-mono">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">SQLite 数据库：{status.database_path}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(status.database_path)}
                  className="shrink-0 text-blue-600 hover:underline"
                >
                  复制
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">后端工作目录：{status.working_dir}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(status.working_dir)}
                  className="shrink-0 text-blue-600 hover:underline"
                >
                  复制
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
