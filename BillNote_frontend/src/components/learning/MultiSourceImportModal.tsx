import { useState } from 'react'
import { Globe, Mic, Upload, X, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { importAudioToWiki, importUrlToWiki } from '@/services/learning'

interface MultiSourceImportModalProps {
  open: boolean
  course: string
  onClose: () => void
  onImported?: () => void
}

export function MultiSourceImportModal({
  open,
  course,
  onClose,
  onImported,
}: MultiSourceImportModalProps) {
  const [tab, setTab] = useState<'url' | 'audio'>('url')
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [audioFile, setAudioFile] = useState<File | null>(null)
  const [audioTitle, setAudioTitle] = useState('')
  const [submitting, setSubmitting] = useState(false)

  if (!open) return null

  const handleImportUrl = async () => {
    if (!url.trim()) {
      toast.error('请输入网页或公众号文章链接')
      return
    }
    setSubmitting(true)
    try {
      const res = await importUrlToWiki({
        url: url.trim(),
        course,
        title: title.trim(),
        auto_ingest: true,
      })
      toast.success(`已抓取《${res.title}》并加入 Wiki 后台摄入队列`)
      setUrl('')
      setTitle('')
      onImported?.()
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导入失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleImportAudio = async () => {
    if (!audioFile) {
      toast.error('请先选择会议录音或音频文件')
      return
    }
    setSubmitting(true)
    try {
      const res = await importAudioToWiki(audioFile, course, audioTitle.trim())
      toast.success(`已提交转写任务《${res.title}》，可在任务中心查看进度`)
      setAudioFile(null)
      setAudioTitle('')
      onImported?.()
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '上传导入失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-border bg-card shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="text-sm font-semibold text-foreground">
            多源一键导入（目标课程：{course}）
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex gap-1 border-b border-border bg-muted/40 px-4 py-2 text-xs">
          <button
            type="button"
            onClick={() => setTab('url')}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors ${
              tab === 'url'
                ? 'bg-card text-primary shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>网页 / 公众号 URL</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('audio')}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors ${
              tab === 'audio'
                ? 'bg-card text-primary shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Mic className="h-3.5 w-3.5" />
            <span>会议录音 / 音频</span>
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          {tab === 'url' ? (
            <>
              <div>
                <label className="mb-1 block font-medium text-foreground">网页 / 技术文档 / 公众号链接</label>
                <input
                  value={url}
                  onChange={e => setUrl(e.target.value)}
                  placeholder="https://mp.weixin.qq.com/s/... 或技术文档 URL"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                />
              </div>
              <div>
                <label className="mb-1 block text-muted-foreground">自定义文档标题（可选，留空自动抓取）</label>
                <input
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="例如：PostgreSQL MVCC 深度解析"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                />
              </div>
              <p className="text-[11px] text-muted-foreground">
                服务端将安全抽取网页正文清洗为 Markdown 存入 raw/ 并自动触发 LLM Wiki 编译。
              </p>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={onClose}>
                  取消
                </Button>
                <Button size="sm" onClick={() => void handleImportUrl()} disabled={submitting}>
                  {submitting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                  <span>抓取并编入 Wiki</span>
                </Button>
              </div>
            </>
          ) : (
            <>
              <div>
                <label className="mb-1 block font-medium text-foreground">选择录音文件</label>
                <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-4 py-6 text-center hover:border-primary/50">
                  <Upload className="mb-2 h-6 w-6 text-primary/70" />
                  <span className="font-medium text-foreground">
                    {audioFile ? audioFile.name : '点击选择 .mp3 / .wav / .m4a / .ogg / .flac 音频'}
                  </span>
                  <span className="mt-1 text-[11px] text-muted-foreground">
                    后台自动 Faster-Whisper 转写时间轴文字稿并编入 Wiki
                  </span>
                  <input
                    type="file"
                    accept=".mp3,.wav,.m4a,.ogg,.flac,.webm,.aac,audio/*"
                    className="hidden"
                    onChange={e => setAudioFile(e.target.files?.[0] || null)}
                  />
                </label>
              </div>
              <div>
                <label className="mb-1 block text-muted-foreground">主题名称（可选）</label>
                <input
                  value={audioTitle}
                  onChange={e => setAudioTitle(e.target.value)}
                  placeholder="例如：架构评审会议纪要"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={onClose}>
                  取消
                </Button>
                <Button size="sm" onClick={() => void handleImportAudio()} disabled={submitting}>
                  {submitting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                  <span>上传并转写编入 Wiki</span>
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
