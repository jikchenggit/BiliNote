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
  Subtitles,
  Sparkles,
  Loader2,
} from 'lucide-react'
import toast from 'react-hot-toast'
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
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const lastEmitRef = useRef<number>(0)
  const progressReportedRef = useRef(false)
  const [localBlobUrl, setLocalBlobUrl] = useState('')
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [showMiniMap, setShowMiniMap] = useState(true)
  const [miniMapLarge, setMiniMapLarge] = useState(false)
  const [miniMapTranslucent, setMiniMapTranslucent] = useState(true)
  const [subtitleEnabled, setSubtitleEnabled] = useState(true)
  const [subtitleVersion, setSubtitleVersion] = useState(0)
  const [repairingSubtitle, setRepairingSubtitle] = useState(false)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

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

  // 同步原生 <track> 字幕显示/隐藏状态
  const syncTextTracks = useCallback(
    (enabled: boolean) => {
      const v = videoRef.current
      if (!v || !v.textTracks) return
      for (let i = 0; i < v.textTracks.length; i++) {
        v.textTracks[i].mode = enabled ? 'showing' : 'hidden'
      }
    },
    [],
  )

  useEffect(() => {
    syncTextTracks(subtitleEnabled)
  }, [subtitleEnabled, taskId, subtitleVersion, syncTextTracks])

  const handleRepairSubtitle = async () => {
    if (!taskId || repairingSubtitle) return
    setRepairingSubtitle(true)
    try {
      const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
      const res = await fetch(`${base}/api/task_subtitle/${encodeURIComponent(taskId)}/repair`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...useAuthStore.getState().getAuthHeaders(),
        },
        body: JSON.stringify({
          provider_id: providerId || undefined,
          model_name: modelName || undefined,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        toast.error(err?.detail || err?.msg || '触发 AI 字幕修复失败')
        return
      }
      toast.success('已启动 AI 字幕修复，可在后台任务中心查看进度')
      window.dispatchEvent(new CustomEvent('bilinote-refresh-task-center'))
      // 稍后刷新一次 VTT 缓存版本
      setTimeout(() => setSubtitleVersion(v => v + 1), 6000)
    } catch {
      toast.error('网络错误，无法触发 AI 字幕修复')
    } finally {
      setRepairingSubtitle(false)
    }
  }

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
          {playableSrc && taskId && (
            <button
              type="button"
              onClick={() => setSubtitleEnabled(v => !v)}
              title={subtitleEnabled ? '点击隐藏 AI 修复字幕' : '点击开启 AI 修复字幕'}
              className={`flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors ${
                subtitleEnabled
                  ? 'border-emerald-500/60 bg-emerald-600/25 text-emerald-200 hover:bg-emerald-600/40'
                  : 'border-slate-700 bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
              }`}
            >
              <Subtitles className="h-3.5 w-3.5" />
              <span>CC 字幕: {subtitleEnabled ? '开' : '关'}</span>
            </button>
          )}

          {playableSrc && taskId && isAdmin && (
            <button
              type="button"
              onClick={handleRepairSubtitle}
              disabled={repairingSubtitle}
              title="使用 AI 自动纠错专业术语与标点并重新生成 WebVTT 字幕"
              className="flex items-center gap-1 rounded border border-violet-500/60 bg-violet-600/20 px-2 py-1 text-xs font-medium text-violet-200 transition-colors hover:bg-violet-600/40 disabled:opacity-60"
            >
              {repairingSubtitle ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>AI修复字幕</span>
            </button>
          )}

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
                  ? 'border-blue-500 bg-blue-600 text-white hover:bg-blue-700'
                  : 'border-indigo-500/60 bg-indigo-600/20 text-indigo-200 hover:bg-indigo-600/40'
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
        </div>
      </div>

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
            onLoadedMetadata={() => syncTextTracks(subtitleEnabled)}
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
            className="bilinote-fs-video min-h-0 w-full flex-1 object-contain"
          >
            {taskId && (
              <track
                key={`${taskId}-${subtitleVersion}`}
                kind="subtitles"
                src={`/api/task_subtitle/${encodeURIComponent(taskId)}.vtt${subtitleVersion ? `?v=${subtitleVersion}` : ''}`}
                srcLang="zh"
                label="AI 修复字幕"
                default={subtitleEnabled}
              />
            )}
          </video>

          {/* 全屏视频时：右上角悬浮跟随思维导图小窗 */}
          {isFullscreen && (
            showMiniMap ? (
              <div
                className={`absolute top-4 right-4 z-30 flex flex-col overflow-hidden rounded-xl border border-slate-300/80 shadow-2xl transition-all ${
                  miniMapLarge ? 'h-[400px] w-[600px]' : 'h-[270px] w-[420px]'
                } ${miniMapTranslucent ? 'bg-white/90 backdrop-blur-md' : 'bg-white'}`}
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/95 px-2.5 py-1.5 text-xs text-slate-800">
                  <div className="flex items-center gap-1.5 font-semibold text-blue-700">
                    <BrainCircuit className="h-3.5 w-3.5" />
                    <span>思维导图 · 实时跟随</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setMiniMapTranslucent(v => !v)}
                      title="切换半透明 / 实体背景"
                      className="rounded px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-200/80"
                    >
                      {miniMapTranslucent ? '半透' : '实体'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMiniMapLarge(v => !v)}
                      title={miniMapLarge ? '缩小导图小窗' : '放大导图小窗'}
                      className="rounded p-1 text-slate-600 hover:bg-slate-200/80"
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
                      className="rounded p-1 text-slate-600 hover:bg-slate-200/80"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                  {markdown ? (
                    <MarkmapEditor value={markdown} height="100%" compactOverlay />
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-slate-400">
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
        <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-slate-950 p-6 text-center text-sm text-slate-400">
          <Video className="h-10 w-10 text-slate-600" />
          <p>当前任务为在线视频链接</p>
          <p className="text-xs text-slate-500">
            点击右上角「加载本地视频」选择本机 .mp4 即可全屏播放并启用暂停框选提问
          </p>
        </div>
      )}
    </div>
  )
}
