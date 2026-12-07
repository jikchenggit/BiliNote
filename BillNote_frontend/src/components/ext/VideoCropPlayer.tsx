import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import {
  Video,
  FolderOpen,
  Maximize2,
  Minimize2,
  BrainCircuit,
  ChevronDown,
  Expand,
  Shrink,
  Repeat,
  BookmarkPlus,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { createAnnotation } from '@/services/learning'
import { FrameCropOverlay } from '@/components/ext/FrameCropOverlay'
import MarkmapEditor from '@/pages/HomePage/components/MarkmapComponent.tsx'
import { useAuthStore } from '@/store/authStore'
import type { Transcript } from '@/store/taskStore'

interface VideoCropPlayerProps {
  videoUrl?: string
  platform?: string
  lessonTitle: string
  courseName?: string
  taskId?: string
  providerId?: string
  modelName?: string
  transcript?: Transcript
  markdown?: string
  onAnswer: (question: string, answer: string, previewB64: string) => void
  continuousPlay?: boolean
  onToggleContinuousPlay?: () => void
  autoPlay?: boolean
  onVideoEnded?: () => void
}

function resolvePlayableUrl(videoUrl?: string, platform?: string): string {
  if (!videoUrl) return ''
  // 本地上传文件：保持同源路径（/uploads/...），避免 canvas 裁切跨域污染
  if (videoUrl.startsWith('/uploads/')) return videoUrl
  if (videoUrl.startsWith('uploads/')) return `/${videoUrl}`
  if (platform === 'local' && !/^https?:\/\//i.test(videoUrl)) {
    const clean = videoUrl.replace(/^\.?\//, '')
    return clean.startsWith('uploads/') ? `/${clean}` : `/uploads/${clean}`
  }
  if (/\.(mp4|webm|ogg|mov)(\?.*)?$/i.test(videoUrl)) return videoUrl
  return ''
}

export const VideoCropPlayer: React.FC<VideoCropPlayerProps> = ({
  videoUrl,
  platform,
  lessonTitle,
  courseName = 'kcsm',
  taskId,
  providerId,
  modelName,
  transcript,
  markdown = '',
  onAnswer,
  continuousPlay = false,
  onToggleContinuousPlay,
  autoPlay = false,
  onVideoEnded,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const lastEmitRef = useRef<number>(0)
  const progressReportedRef = useRef(false)
  const prevSrcRef = useRef<string | null>(null)
  const prevAutoPlayRef = useRef<boolean | null>(null)
  const [localBlobUrl, setLocalBlobUrl] = useState('')
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [showMiniMap, setShowMiniMap] = useState(true)
  const [miniMapLarge, setMiniMapLarge] = useState(false)
  const [miniMapTranslucent, setMiniMapTranslucent] = useState(true)
  const [bookmarkOpen, setBookmarkOpen] = useState(false)
  const [bookmarkNote, setBookmarkNote] = useState('')
  const [bookmarkSec, setBookmarkSec] = useState(0)

  // 播放进度达到 90% 时上报「已学完」（每个 task 只上报一次）
  const reportStudyProgress = useCallback(
    (ratio: number) => {
      if (!taskId || progressReportedRef.current) return
      if (ratio < 0.9) return
      progressReportedRef.current = true
      try {
        const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
        fetch(`${base}/api/study-progress/report`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...useAuthStore.getState().getAuthHeaders(),
          },
          body: JSON.stringify({ task_id: taskId, completed: true, progress_ratio: ratio }),
        }).catch(() => {})
      } catch {
        // 忽略上报失败
      }
    },
    [taskId],
  )

  // 切换 task 时重置上报标记
  useEffect(() => {
    progressReportedRef.current = false
  }, [taskId])

  const resolvedUrl = useMemo(() => resolvePlayableUrl(videoUrl, platform), [videoUrl, platform])
  const playableSrc = localBlobUrl || resolvedUrl

  useEffect(() => {
    const onFsChange = () => {
      const fsEl = document.fullscreenElement
      setIsFullscreen(Boolean(fsEl && containerRef.current && fsEl === containerRef.current))
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  const toggleContainerFullscreen = async () => {
    const el = containerRef.current
    if (!el) return
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen()
      } else {
        await el.requestFullscreen()
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    const onSeek = (e: Event) => {
      const sec = Number((e as CustomEvent<number>).detail)
      const v = videoRef.current
      if (!v || Number.isNaN(sec)) return
      v.currentTime = Math.max(0, sec)
      v.play().catch(() => {})
    }
    window.addEventListener('bilinote-video-seek', onSeek)
    return () => window.removeEventListener('bilinote-video-seek', onSeek)
  }, [])

  useEffect(() => {
    return () => {
      if (localBlobUrl) URL.revokeObjectURL(localBlobUrl)
    }
  }, [localBlobUrl])

  // 连播：开启后切换章节（src 变化）或刚打开连播时自动播放；首次挂载不自动播放，
  // 避免浏览器无用户手势时拦截 autoplay 报错。
  useEffect(() => {
    const v = videoRef.current
    const srcChanged = prevSrcRef.current !== null && prevSrcRef.current !== playableSrc
    const autoPlayToggledOn = prevAutoPlayRef.current === false && autoPlay === true
    prevSrcRef.current = playableSrc
    prevAutoPlayRef.current = autoPlay
    if (!v || !playableSrc) return
    if (autoPlay && (srcChanged || autoPlayToggledOn)) {
      v.play().catch(() => {})
    }
  }, [playableSrc, autoPlay])

  const getNearbySubtitle = (sec: number): string => {
    const segments = transcript?.segments
    if (!segments?.length) return ''
    return segments
      .filter(s => s.end >= sec - 30 && s.start <= sec + 30)
      .map(
        s =>
          `[${Math.floor(s.start / 60)}:${String(Math.floor(s.start % 60)).padStart(2, '0')}] ${s.text}`,
      )
      .join('\n')
  }

  const handlePickLocalVideo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (localBlobUrl) URL.revokeObjectURL(localBlobUrl)
    setLocalBlobUrl(URL.createObjectURL(file))
  }

  return (
    <div ref={containerRef} className="flex h-full w-full flex-col bg-slate-950 text-white">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-slate-100">
          <Video className="h-4 w-4 shrink-0 text-amber-500" />
          <span className="truncate">{lessonTitle || '视频播放器 & 暂停框选视觉问答 (VLM)'}</span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {playableSrc && (
            <button
              type="button"
              onClick={toggleContainerFullscreen}
              title={
                isFullscreen
                  ? '退出全屏 (Esc)'
                  : '进入全屏模式并在右下角同步展示跟随式思维导图（也可双击视频画面）'
              }
              className={`flex items-center gap-1 rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                isFullscreen
                  ? 'border-primary bg-primary text-white hover:bg-primary/90'
                  : 'border-primary/50 bg-primary/20 text-blue-200 hover:bg-primary/40'
              }`}
            >
              {isFullscreen ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  <span>退出全屏</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" />
                  <span>全屏+导图</span>
                </>
              )}
            </button>
          )}

          {onToggleContinuousPlay && (
            <button
              type="button"
              onClick={onToggleContinuousPlay}
              title={
                continuousPlay
                  ? '连播已开启：本章播放结束后自动跳到下一章继续播放'
                  : '开启连播：本章播放结束后自动跳到下一章继续播放'
              }
              className={`flex items-center gap-1 rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                continuousPlay
                  ? 'border-emerald-500 bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              <Repeat className="h-3.5 w-3.5" />
              <span>{continuousPlay ? '连播开' : '连播'}</span>
            </button>
          )}

          <label className="flex shrink-0 cursor-pointer items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700">
            <FolderOpen className="h-3.5 w-3.5" />
            <span>{playableSrc ? '切换本地视频' : '加载本地视频'}</span>
            <input
              type="file"
              accept="video/*"
              className="hidden"
              onChange={handlePickLocalVideo}
            />
          </label>

          {playableSrc && taskId && (
            <button
              type="button"
              onClick={() => {
                const sec = videoRef.current?.currentTime || 0
                setBookmarkSec(sec)
                setBookmarkNote('')
                setBookmarkOpen(v => !v)
              }}
              title="在当前播放时间点添加学习书签"
              className="flex shrink-0 items-center gap-1 rounded border border-amber-500/50 bg-amber-500/20 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-amber-500/30"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              <span>打书签</span>
            </button>
          )}
        </div>
      </div>

      {bookmarkOpen && (
        <div className="flex items-center gap-2 border-b border-slate-800 bg-slate-900 px-3 py-1.5 text-xs text-slate-200">
          <span className="shrink-0 text-amber-400">
            @{Math.floor(bookmarkSec / 60)}:{String(Math.floor(bookmarkSec % 60)).padStart(2, '0')}
          </span>
          <input
            value={bookmarkNote}
            onChange={e => setBookmarkNote(e.target.value)}
            onKeyDown={async e => {
              if (e.key === 'Enter' && bookmarkNote.trim()) {
                await createAnnotation({
                  kind: 'bookmark',
                  target_type: 'video',
                  task_id: taskId,
                  course: courseName,
                  timestamp_sec: bookmarkSec,
                  quote: lessonTitle,
                  note: bookmarkNote.trim(),
                })
                toast.success('视频书签已保存')
                setBookmarkOpen(false)
              }
            }}
            placeholder="输入此刻的想法或重点备注（回车保存）…"
            className="flex-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-white outline-none focus:border-amber-400"
          />
          <button
            type="button"
            onClick={async () => {
              if (!bookmarkNote.trim()) {
                toast.error('请输入书签备注')
                return
              }
              await createAnnotation({
                kind: 'bookmark',
                target_type: 'video',
                task_id: taskId,
                course: courseName,
                timestamp_sec: bookmarkSec,
                quote: lessonTitle,
                note: bookmarkNote.trim(),
              })
              toast.success('视频书签已保存')
              setBookmarkOpen(false)
            }}
            className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-slate-950 hover:bg-amber-400"
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => setBookmarkOpen(false)}
            className="rounded px-2 py-1 text-[11px] text-slate-400 hover:text-white"
          >
            取消
          </button>
        </div>
      )}

      {playableSrc ? (
        <div className="relative flex min-h-0 flex-1 flex-col bg-black">
          <style>{`
            .bilinote-fs-video::-webkit-media-controls-fullscreen-button {
              display: none !important;
            }
          `}</style>
          <video
            ref={videoRef}
            src={playableSrc}
            controls
            crossOrigin="anonymous"
            onDoubleClick={e => {
              e.preventDefault()
              toggleContainerFullscreen()
            }}
            onTimeUpdate={() => {
              const v = videoRef.current
              if (!v) return
              ;(window as any).__bilinoteCurrentTime = v.currentTime
              // 学习进度上报：播放到 90% 标记已学完
              if (v.duration && v.duration > 0) {
                reportStudyProgress(v.currentTime / v.duration)
              }
              const now = Date.now()
              if (now - lastEmitRef.current < 500) return
              lastEmitRef.current = now
              window.dispatchEvent(
                new CustomEvent('bilinote-video-time', {
                  detail: { sec: v.currentTime, duration: v.duration || 0 },
                }),
              )
            }}
            onEnded={() => {
              if (continuousPlay) onVideoEnded?.()
            }}
            className="bilinote-fs-video min-h-0 w-full flex-1 object-contain"
          />

          {/* 全屏视频时：右上角悬浮跟随思维导图小窗 */}
          {isFullscreen && (
            showMiniMap ? (
              <div
                className={`absolute top-4 right-4 z-30 flex flex-col overflow-hidden rounded-xl border border-slate-300/80 dark:border-border shadow-lg transition-all ${
                  miniMapLarge ? 'h-[400px] w-[600px]' : 'h-[270px] w-[420px]'
                } ${miniMapTranslucent ? 'bg-white/90 dark:bg-card/90 backdrop-blur-md' : 'bg-white dark:bg-card'}`}
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 dark:border-border bg-slate-100/95 dark:bg-muted/95 px-2.5 py-1.5 text-xs text-slate-800 dark:text-foreground">
                  <div className="flex items-center gap-1.5 font-semibold text-primary">
                    <BrainCircuit className="h-3.5 w-3.5" />
                    <span>思维导图 · 实时跟随</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setMiniMapTranslucent(v => !v)}
                      title="切换半透明 / 实体背景"
                      className="rounded px-1.5 py-0.5 text-[11px] text-slate-600 dark:text-muted-foreground transition-colors hover:bg-slate-200/80 dark:hover:bg-accent/80"
                    >
                      {miniMapTranslucent ? '半透' : '实体'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMiniMapLarge(v => !v)}
                      title={miniMapLarge ? '缩小导图小窗' : '放大导图小窗'}
                      className="rounded p-1 text-slate-600 dark:text-muted-foreground transition-colors hover:bg-slate-200/80 dark:hover:bg-accent/80"
                    >
                      {miniMapLarge ? (
                        <Shrink className="h-3.5 w-3.5" />
                      ) : (
                        <Expand className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowMiniMap(false)}
                      title="收起导图小窗"
                      className="rounded p-1 text-slate-600 dark:text-muted-foreground transition-colors hover:bg-slate-200/80 dark:hover:bg-accent/80"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                  {markdown ? (
                    <MarkmapEditor value={markdown} height="100%" compactOverlay />
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-slate-400 dark:text-muted-foreground">
                      当前章节暂无思维导图内容
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowMiniMap(true)}
                className="absolute top-4 right-4 z-30 flex items-center gap-1.5 rounded-full border border-blue-400/60 bg-slate-900/85 px-3 py-1.5 text-xs font-medium text-blue-200 shadow-lg backdrop-blur-md hover:bg-slate-800"
              >
                <BrainCircuit className="h-3.5 w-3.5 text-blue-400" />
                <span>展开思维导图</span>
              </button>
            )
          )}

          <div className="shrink-0 border-t border-slate-800 bg-slate-900 px-3 py-2">
            <FrameCropOverlay
              videoRef={videoRef}
              lessonTitle={lessonTitle}
              courseName={courseName}
              providerId={providerId}
              modelName={modelName}
              getNearbySubtitle={getNearbySubtitle}
              onAnswer={onAnswer}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-slate-950 p-6 text-center text-sm text-slate-400 dark:text-muted-foreground">
          <Video className="h-10 w-10 text-slate-600 dark:text-muted-foreground" />
          <p>当前任务为在线视频链接</p>
          <p className="text-xs text-slate-500 dark:text-muted-foreground">
            点击右上角「加载本地视频」选择本机 .mp4 即可全屏播放并启用暂停框选提问
          </p>
        </div>
      )}
    </div>
  )
}
