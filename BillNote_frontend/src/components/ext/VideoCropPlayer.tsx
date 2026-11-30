import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Video, FolderOpen } from 'lucide-react'
import { FrameCropOverlay } from '@/components/ext/FrameCropOverlay'
import type { Transcript } from '@/store/taskStore'

interface VideoCropPlayerProps {
  videoUrl?: string
  platform?: string
  lessonTitle: string
  courseName?: string
  providerId?: string
  modelName?: string
  transcript?: Transcript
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
  providerId,
  modelName,
  transcript,
  onAnswer,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const lastEmitRef = useRef<number>(0)
  const [localBlobUrl, setLocalBlobUrl] = useState('')
  const resolvedUrl = useMemo(() => resolvePlayableUrl(videoUrl, platform), [videoUrl, platform])
  const playableSrc = localBlobUrl || resolvedUrl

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
    if (!file) return
    if (localBlobUrl) URL.revokeObjectURL(localBlobUrl)
    setLocalBlobUrl(URL.createObjectURL(file))
  }

  return (
    <div className="flex h-full w-full flex-col bg-slate-950 text-white">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-slate-100">
          <Video className="h-4 w-4 shrink-0 text-amber-500" />
          <span className="truncate">{lessonTitle || '视频播放器 & 暂停框选视觉问答 (VLM)'}</span>
        </div>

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

      {playableSrc ? (
        <div className="relative flex min-h-0 flex-1 flex-col bg-black">
          <video
            ref={videoRef}
            src={playableSrc}
            controls
            crossOrigin="anonymous"
            onTimeUpdate={() => {
              const v = videoRef.current
              if (!v) return
              ;(window as any).__bilinoteCurrentTime = v.currentTime
              const now = Date.now()
              if (now - lastEmitRef.current < 500) return
              lastEmitRef.current = now
              window.dispatchEvent(
                new CustomEvent('bilinote-video-time', {
                  detail: { sec: v.currentTime, duration: v.duration || 0 },
                }),
              )
            }}
            className="min-h-0 w-full flex-1 object-contain"
          />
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
