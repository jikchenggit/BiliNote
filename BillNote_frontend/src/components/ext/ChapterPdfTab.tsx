import React, { useEffect, useState } from 'react'
import { Download, ExternalLink, FileText, Upload, Unlink, MoveHorizontal } from 'lucide-react'
import { useCourseStore } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import toast from 'react-hot-toast'
import { bindChapterPdfApi, unbindChapterPdfApi } from '@/services/chapter.ts'

interface ChapterPdfTabProps {
  taskId: string
  courseName?: string
  providerId?: string
  modelName?: string
  noteContext?: string
}

export const ChapterPdfTab: React.FC<ChapterPdfTabProps> = ({
  taskId,
  courseName = 'kcsm',
  providerId,
  modelName,
  noteContext = '',
}) => {
  const boundFile = useCourseStore(state => state.chapterPdfMap[taskId])
  const bindChapterPdf = useCourseStore(state => state.bindChapterPdf)
  const unbindChapterPdf = useCourseStore(state => state.unbindChapterPdf)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const [rawFiles, setRawFiles] = useState<string[]>([])
  const [uploading, setUploading] = useState(false)
  const [textPreview, setTextPreview] = useState('')
  const [fitReloadKey, setFitReloadKey] = useState(0)

  const courseQs = `course=${encodeURIComponent(courseName)}`

  const loadRawFiles = async () => {
    try {
      const res = await fetch(`/api/ext/wiki/overview?${courseQs}`)
      if (res.ok) {
        const d = await res.json()
        setRawFiles(d.raw_files || [])
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadRawFiles()
  }, [taskId, courseName])

  useEffect(() => {
    if (!boundFile || boundFile.toLowerCase().endsWith('.pdf')) {
      setTextPreview('')
      return
    }
    fetch(`/api/ext/wiki/raw-text/${encodeURIComponent(boundFile)}?${courseQs}`)
      .then(r => r.json())
      .then(d => setTextPreview(d.content || ''))
      .catch(() => setTextPreview('无法读取课件文本'))
  }, [boundFile, courseName])

  const handleUploadChapterPdf = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append('files', file)
    fd.append('course', courseName)
    if (providerId) fd.append('provider_id', providerId)
    if (modelName) fd.append('model_name', modelName)
    if (noteContext) fd.append('video_context', noteContext)

    setUploading(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest', {
        method: 'POST',
        headers: useAuthStore.getState().getAuthHeaders(),
        body: fd,
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`上传失败：${d.detail || res.statusText}`)
        return
      }
      const savedName = d.ingesting?.[0] || file.name
      bindChapterPdf(taskId, savedName)
      // 绑定必须落库，否则换设备/换浏览器就变回「未绑定」
      try {
        await bindChapterPdfApi(taskId, savedName)
      } catch {
        // 落库失败不阻塞本地展示，水合时会再补
      }
      await loadRawFiles()
    } finally {
      setUploading(false)
    }
  }

  if (!boundFile) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-slate-50 p-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
          <FileText className="h-6 w-6" />
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-800">本章节尚未绑定配套课件</p>
          <p className="mt-1 text-xs text-slate-500">
            上传本章节 PDF/PPTX 后可直接内嵌阅读，并自动结合视频笔记编译进课程 Wiki
          </p>
        </div>

        {isAdmin ? (
          <>
            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-emerald-700">
              <Upload className="h-3.5 w-3.5" />
              <span>{uploading ? '上传中...' : '上传本章节 PDF / PPTX'}</span>
              <input
                type="file"
                accept=".pdf,.pptx,.md,.txt"
                className="hidden"
                disabled={uploading}
                onChange={e => {
                  handleUploadChapterPdf(e.target.files)
                  e.target.value = ''
                }}
              />
            </label>

            {rawFiles.length > 0 && (
              <div className="w-full max-w-xs border-t border-slate-200 pt-4">
                <p className="mb-1.5 text-xs text-slate-500">或直接关联已上传的课件：</p>
                <select
                  defaultValue=""
                  onChange={e => {
                    const filename = e.target.value
                    if (!filename) return
                    bindChapterPdf(taskId, filename)
                    bindChapterPdfApi(taskId, filename).catch(() => {
                      // 水合时会以本地值为准补写，这里静默即可
                    })
                    e.target.value = ''
                  }}
                  className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                >
                  <option value="">选择已有课件...</option>
                  {rawFiles.map(name => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </>
        ) : (
          <p className="text-xs text-slate-400">请联系讲师/管理员上传本章节配套课件</p>
        )}
      </div>
    )
  }

  const fileUrl = `/api/ext/wiki/raw/${encodeURIComponent(boundFile)}?${courseQs}`
  const isPdf = boundFile.toLowerCase().endsWith('.pdf')
  const pdfEmbedUrl = `${fileUrl}#view=FitH&navpanes=0`

  return (
    <div className="flex h-full flex-col overflow-hidden bg-slate-100">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-slate-200 bg-white px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium text-slate-700" title={boundFile}>
          {boundFile}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {isPdf && (
            <button
              type="button"
              onClick={() => setFitReloadKey(k => k + 1)}
              title="重新适应当前窗口宽度"
              className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
            >
              <MoveHorizontal className="h-3 w-3" />
              <span>适应宽度</span>
            </button>
          )}
          <a
            href={fileUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
          >
            <ExternalLink className="h-3 w-3" />
            <span>新窗口</span>
          </a>
          <a
            href={fileUrl}
            download={boundFile}
            className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
          >
            <Download className="h-3 w-3" />
            <span>下载</span>
          </a>
          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                unbindChapterPdf(taskId)
                unbindChapterPdfApi(taskId).catch(() => {
                  toast.error('解绑未同步到服务器，刷新后可能恢复')
                })
              }}
              title="解绑/更换本章节课件"
              className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-500 hover:bg-slate-100 hover:text-red-600"
            >
              <Unlink className="h-3 w-3" />
              <span>更换</span>
            </button>
          )}
        </div>
      </div>

      {isPdf ? (
        <iframe
          key={`${boundFile}-${fitReloadKey}`}
          src={pdfEmbedUrl}
          title={boundFile}
          className="h-full w-full flex-1 border-0"
        />
      ) : (
        <pre className="flex-1 overflow-auto whitespace-pre-wrap bg-white p-4 text-xs leading-6 text-slate-700">
          {textPreview || '正在加载课件内容...'}
        </pre>
      )}
    </div>
  )
}

