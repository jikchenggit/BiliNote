import React, { useEffect, useMemo, useState } from 'react'
import {
  Download,
  ExternalLink,
  FileText,
  Upload,
  MoveHorizontal,
  Plus,
  X,
  Link2,
  Check,
} from 'lucide-react'
import { useCourseStore, extractChapterName } from '@/store/courseStore'
import { useTaskStore } from '@/store/taskStore'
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
  const chapterPdfsMap = useCourseStore(state => state.chapterPdfsMap)
  const chapterPdfMap = useCourseStore(state => state.chapterPdfMap)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const bindChapterPdf = useCourseStore(state => state.bindChapterPdf)
  const unbindChapterPdf = useCourseStore(state => state.unbindChapterPdf)
  const bindPdfToChapters = useCourseStore(state => state.bindPdfToChapters)
  const tasks = useTaskStore(state => state.tasks)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const boundFiles = useMemo(() => {
    const list = chapterPdfsMap[taskId]
    if (Array.isArray(list) && list.length > 0) return list
    const single = chapterPdfMap[taskId]
    return single ? [single] : []
  }, [chapterPdfsMap, chapterPdfMap, taskId])

  const [activeFile, setActiveFile] = useState<string>('')
  const [rawFiles, setRawFiles] = useState<string[]>([])
  const [uploading, setUploading] = useState(false)
  const [textPreview, setTextPreview] = useState('')
  const [fitReloadKey, setFitReloadKey] = useState(0)
  const [targetPage, setTargetPage] = useState<number | null>(null)
  const [showAddPopover, setShowAddPopover] = useState(false)
  const [showMultiBindPopover, setShowMultiBindPopover] = useState(false)
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([])

  const courseQs = `course=${encodeURIComponent(courseName)}`

  // Current chapter's course id
  const currentCourseId = taskCourseMap[taskId] || activeCourseId

  // All chapters belonging to this course (for 1 PDF -> N videos binding)
  const courseChapters = useMemo(() => {
    return tasks.filter(t => (taskCourseMap[t.id] || activeCourseId) === currentCourseId)
  }, [tasks, taskCourseMap, activeCourseId, currentCourseId])

  // Keep activeFile valid when taskId or boundFiles changes
  useEffect(() => {
    if (boundFiles.length === 0) {
      setActiveFile('')
    } else if (!boundFiles.includes(activeFile)) {
      setActiveFile(boundFiles[0])
    }
  }, [taskId, boundFiles, activeFile])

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
    setShowAddPopover(false)
    setShowMultiBindPopover(false)
    setTargetPage(null)
  }, [taskId, courseName])

  // 支持句级溯源跳转 PDF 指定页码
  useEffect(() => {
    const onJumpPdf = (e: Event) => {
      const detail = (e as CustomEvent<{ filename?: string; page?: number }>).detail
      if (detail?.filename && boundFiles.includes(detail.filename)) {
        setActiveFile(detail.filename)
      }
      if (detail?.page && detail.page > 0) {
        setTargetPage(detail.page)
        setFitReloadKey(k => k + 1)
      }
    }
    window.addEventListener('bilinote-pdf-jump', onJumpPdf)
    return () => window.removeEventListener('bilinote-pdf-jump', onJumpPdf)
  }, [boundFiles])

  useEffect(() => {
    if (!activeFile || activeFile.toLowerCase().endsWith('.pdf')) {
      setTextPreview('')
      return
    }
    fetch(`/api/ext/wiki/raw-text/${encodeURIComponent(activeFile)}?${courseQs}`)
      .then(r => r.json())
      .then(d => setTextPreview(d.content || ''))
      .catch(() => setTextPreview('无法读取课件文本'))
  }, [activeFile, courseName])

  const handleUploadChapterPdf = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const fileArr = Array.from(files)
    const fd = new FormData()
    fileArr.forEach(f => fd.append('files', f))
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
        toast.error(`上传失败：${d.detail || res.statusText}`)
        return
      }
      const savedNames: string[] =
        Array.isArray(d.ingesting) && d.ingesting.length > 0
          ? d.ingesting
          : fileArr.map(f => f.name)
      for (const savedName of savedNames) {
        bindChapterPdf(taskId, savedName)
      }
      setActiveFile(savedNames[0])
      // 同步主绑定落库
      try {
        await bindChapterPdfApi(taskId, savedNames[0])
      } catch {
        // 落库失败不阻塞本地展示
      }
      await loadRawFiles()
      setShowAddPopover(false)
      toast.success(`已上传并关联 ${savedNames.length} 个课件`)
    } finally {
      setUploading(false)
    }
  }

  const handleBindExisting = (filename: string) => {
    if (!filename) return
    bindChapterPdf(taskId, filename)
    setActiveFile(filename)
    bindChapterPdfApi(taskId, filename).catch(() => {})
    setShowAddPopover(false)
    toast.success(`已关联课件：${filename}`)
  }

  const handleUnbindOne = (filename: string) => {
    const remaining = boundFiles.filter(f => f !== filename)
    unbindChapterPdf(taskId, filename)
    if (remaining.length === 0) {
      unbindChapterPdfApi(taskId).catch(() => {
        toast.error('解绑未同步到服务器，刷新后可能恢复')
      })
    } else {
      bindChapterPdfApi(taskId, remaining[0]).catch(() => {})
    }
  }

  const openMultiBindPopover = () => {
    if (!activeFile) return
    // Pre-select all chapters that already have activeFile bound
    const preselected = courseChapters
      .filter(ch => {
        const list = chapterPdfsMap[ch.id] || (chapterPdfMap[ch.id] ? [chapterPdfMap[ch.id]] : [])
        return list.includes(activeFile)
      })
      .map(ch => ch.id)
    setSelectedChapterIds(preselected)
    setShowAddPopover(false)
    setShowMultiBindPopover(v => !v)
  }

  const toggleChapterSelection = (cid: string) => {
    setSelectedChapterIds(prev =>
      prev.includes(cid) ? prev.filter(id => id !== cid) : [...prev, cid],
    )
  }

  const applyMultiBind = async () => {
    if (!activeFile) return
    // Bind to all selected chapters
    if (selectedChapterIds.length > 0) {
      bindPdfToChapters(activeFile, selectedChapterIds)
    }
    // Unbind from course chapters that were unchecked
    for (const ch of courseChapters) {
      if (!selectedChapterIds.includes(ch.id)) {
        const list = chapterPdfsMap[ch.id] || (chapterPdfMap[ch.id] ? [chapterPdfMap[ch.id]] : [])
        if (list.includes(activeFile)) {
          unbindChapterPdf(ch.id, activeFile)
        }
      }
    }
    // Best-effort sync to backend for newly bound chapters that had no primary PDF
    for (const cid of selectedChapterIds) {
      if (!chapterPdfMap[cid]) {
        bindChapterPdfApi(cid, activeFile).catch(() => {})
      }
    }
    setShowMultiBindPopover(false)
    toast.success(`已将「${activeFile}」关联到 ${selectedChapterIds.length} 节视频`)
  }

  const availableToAdd = useMemo(
    () => rawFiles.filter(f => !boundFiles.includes(f)),
    [rawFiles, boundFiles],
  )

  if (boundFiles.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-slate-50 dark:bg-background p-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
          <FileText className="h-6 w-6" />
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-800 dark:text-foreground">本章节尚未绑定配套课件</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-muted-foreground">
            上传本章节 PDF/PPTX 后可直接内嵌阅读（支持单节视频绑定多个课件，或单个课件关联多节视频）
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
                multiple
                className="hidden"
                disabled={uploading}
                onChange={e => {
                  handleUploadChapterPdf(e.target.files)
                  e.target.value = ''
                }}
              />
            </label>

            {rawFiles.length > 0 && (
              <div className="w-full max-w-xs border-t border-slate-200 dark:border-border pt-4">
                <p className="mb-1.5 text-xs text-slate-500 dark:text-muted-foreground">或直接关联已上传的课件：</p>
                <select
                  defaultValue=""
                  onChange={e => {
                    const filename = e.target.value
                    if (!filename) return
                    handleBindExisting(filename)
                    e.target.value = ''
                  }}
                  className="w-full rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2.5 py-1.5 text-xs text-slate-700 dark:text-foreground"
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
          <p className="text-xs text-slate-400 dark:text-muted-foreground">请联系讲师/管理员上传本章节配套课件</p>
        )}
      </div>
    )
  }

  const currentFile = activeFile || boundFiles[0]
  const fileUrl = `/api/ext/wiki/raw/${encodeURIComponent(currentFile)}?${courseQs}`
  const isPdf = currentFile.toLowerCase().endsWith('.pdf')
  const pdfEmbedUrl = targetPage
    ? `${fileUrl}#page=${targetPage}&view=FitH&navpanes=0`
    : `${fileUrl}#view=FitH&navpanes=0`

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-slate-100 dark:bg-muted">
      {/* 多课件 Pill 标签栏（支持 1 视频 ↔ 多课件切换与解绑） */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-200 dark:border-border bg-slate-50 dark:bg-background px-2.5 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {boundFiles.map(fn => {
            const isActive = fn === currentFile
            return (
              <div
                key={fn}
                className={`inline-flex max-w-[200px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  isActive
                    ? 'border-blue-500 bg-blue-600 text-white shadow-xs'
                    : 'border-slate-200 dark:border-border bg-white dark:bg-card text-slate-700 dark:text-foreground hover:border-blue-300 dark:hover:border-blue-500/30 hover:bg-blue-50 dark:hover:bg-blue-500/10'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveFile(fn)}
                  title={fn}
                  className="min-w-0 truncate text-left"
                >
                  {fn}
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation()
                      handleUnbindOne(fn)
                    }}
                    title="解除此课件关联"
                    className={`shrink-0 rounded-full p-0.5 transition-colors ${
                      isActive
                        ? 'text-blue-100 hover:bg-blue-700 hover:text-white'
                        : 'text-slate-400 dark:text-muted-foreground hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400'
                    }`}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            )
          })}

          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setShowMultiBindPopover(false)
                setShowAddPopover(v => !v)
              }}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-emerald-400 bg-emerald-50/70 dark:bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-500/10"
            >
              <Plus className="h-3 w-3" />
              <span>关联/上传更多课件</span>
            </button>
          )}
        </div>
      </div>

      {/* 工具栏：适应宽度 / 新窗口 / 下载 / 批量关联到多节视频 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-slate-200 dark:border-border bg-white dark:bg-card px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium text-slate-700 dark:text-foreground" title={currentFile}>
          {currentFile}
        </span>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {isAdmin && courseChapters.length > 0 && (
            <button
              type="button"
              onClick={openMultiBindPopover}
              title="将当前课件一键关联到多节视频章节"
              className={`flex items-center gap-1 rounded border px-2 py-0.5 transition-colors ${
                showMultiBindPopover
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400'
                  : 'border-slate-200 dark:border-border text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent'
              }`}
            >
              <Link2 className="h-3 w-3" />
              <span>批量关联到多节视频</span>
            </button>
          )}
          {isPdf && (
            <button
              type="button"
              onClick={() => setFitReloadKey(k => k + 1)}
              title="重新适应当前窗口宽度"
              className="flex items-center gap-1 rounded border border-slate-200 dark:border-border px-2 py-0.5 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
            >
              <MoveHorizontal className="h-3 w-3" />
              <span>适应宽度</span>
            </button>
          )}
          <a
            href={fileUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded border border-slate-200 dark:border-border px-2 py-0.5 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
          >
            <ExternalLink className="h-3 w-3" />
            <span>新窗口</span>
          </a>
          <a
            href={fileUrl}
            download={currentFile}
            className="flex items-center gap-1 rounded border border-slate-200 dark:border-border px-2 py-0.5 text-slate-700 dark:text-foreground hover:bg-slate-100 dark:hover:bg-accent"
          >
            <Download className="h-3 w-3" />
            <span>下载</span>
          </a>
        </div>
      </div>

      {/* 浮层 1：关联/上传更多课件 */}
      {showAddPopover && isAdmin && (
        <div className="absolute top-20 left-3 z-30 w-72 rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card p-3 shadow-lg">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-800 dark:text-foreground">为当前章节添加课件</span>
            <button
              type="button"
              onClick={() => setShowAddPopover(false)}
              className="rounded p-0.5 text-slate-400 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <label className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700">
            <Upload className="h-3.5 w-3.5" />
            <span>{uploading ? '上传中...' : '上传新课件 (PDF/PPTX/MD)'}</span>
            <input
              type="file"
              accept=".pdf,.pptx,.md,.txt"
              multiple
              className="hidden"
              disabled={uploading}
              onChange={e => {
                handleUploadChapterPdf(e.target.files)
                e.target.value = ''
              }}
            />
          </label>
          {availableToAdd.length > 0 && (
            <div className="mt-2.5 border-t border-slate-100 dark:border-border pt-2">
              <p className="mb-1 text-[11px] text-slate-500 dark:text-muted-foreground">或从本课程已有课件中关联：</p>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {availableToAdd.map(name => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => handleBindExisting(name)}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-slate-700 dark:text-foreground hover:bg-blue-50 dark:hover:bg-blue-500/10 hover:text-blue-700 dark:hover:text-blue-400"
                  >
                    <FileText className="h-3 w-3 shrink-0 text-slate-400 dark:text-muted-foreground" />
                    <span className="truncate">{name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 浮层 2：将当前课件批量关联到多节视频（1 课件 -> N 视频） */}
      {showMultiBindPopover && isAdmin && (
        <div className="absolute top-20 right-3 z-30 w-80 rounded-xl border border-slate-200 dark:border-border bg-white dark:bg-card p-3 shadow-lg">
          <div className="mb-2 flex items-center justify-between">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-800 dark:text-foreground">批量关联到多节视频</p>
              <p className="truncate text-[11px] text-slate-500 dark:text-muted-foreground" title={currentFile}>
                课件：{currentFile}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowMultiBindPopover(false)}
              className="rounded p-0.5 text-slate-400 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-700 dark:hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mb-1.5 flex items-center justify-between text-[11px]">
            <span className="text-slate-500 dark:text-muted-foreground">
              已选 {selectedChapterIds.length}/{courseChapters.length} 节视频
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setSelectedChapterIds(courseChapters.map(c => c.id))}
                className="text-blue-600 dark:text-blue-400 hover:underline"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setSelectedChapterIds([])}
                className="text-slate-500 dark:text-muted-foreground hover:underline"
              >
                清空
              </button>
            </div>
          </div>

          <div className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-slate-100 dark:border-border bg-slate-50/70 dark:bg-background/70 p-1.5">
            {courseChapters.map(ch => {
              const checked = selectedChapterIds.includes(ch.id)
              const title = extractChapterName(ch) || `章节 ${ch.id.slice(0, 8)}`
              return (
                <label
                  key={ch.id}
                  className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors ${
                    checked ? 'bg-blue-50 dark:bg-blue-500/10 text-blue-800 dark:text-blue-400' : 'text-slate-700 dark:text-foreground hover:bg-white dark:hover:bg-card'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleChapterSelection(ch.id)}
                    className="h-3.5 w-3.5 rounded border-slate-300 dark:border-border text-blue-600 dark:text-blue-400"
                  />
                  <span className="min-w-0 flex-1 truncate" title={title}>
                    {title}
                  </span>
                  {ch.id === taskId && (
                    <span className="shrink-0 rounded bg-slate-200 dark:bg-accent px-1 py-0.5 text-[10px] text-slate-600 dark:text-muted-foreground">
                      当前
                    </span>
                  )}
                </label>
              )
            })}
          </div>

          <div className="mt-2.5 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setShowMultiBindPopover(false)}
              className="rounded-md border border-slate-200 dark:border-border px-2.5 py-1 text-xs text-slate-600 dark:text-muted-foreground hover:bg-slate-50 dark:hover:bg-accent/60"
            >
              取消
            </button>
            <button
              type="button"
              onClick={applyMultiBind}
              className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700"
            >
              <Check className="h-3 w-3" />
              <span>确认关联</span>
            </button>
          </div>
        </div>
      )}

      {isPdf ? (
        <iframe
          key={`${currentFile}-${fitReloadKey}`}
          src={pdfEmbedUrl}
          title={currentFile}
          className="h-full w-full flex-1 border-0"
        />
      ) : (
        <pre className="flex-1 overflow-auto whitespace-pre-wrap bg-white dark:bg-card p-4 text-xs leading-6 text-slate-700 dark:text-foreground">
          {textPreview || '正在加载课件内容...'}
        </pre>
      )}
    </div>
  )
}
