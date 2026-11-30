import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Video, ChevronDown, ChevronUp, FolderOpen } from 'lucide-react'
import { FrameCropOverlay } from '@/components/ext/FrameCropOverlay'
import type { Transcript } from '@/store/taskStore'

interface VideoCropPlayerProps {
  videoUrl?: string
  platform?: string
  lessonTitle: string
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
  providerId,
  modelName,
  transcript,
  onAnswer,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [localBlobUrl, setLocalBlobUrl] = useState('')
  const resolvedUrl = useMemo(() => resolvePlayableUrl(videoUrl, platform), [videoUrl, platform])
  const playableSrc = localBlobUrl || resolvedUrl
  const [expanded, setExpanded] = useState<boolean>(() => Boolean(resolvedUrl))

  useEffect(() => {
    if (resolvedUrl) setExpanded(true)
  }, [resolvedUrl])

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
      .map(s => `[${Math.floor(s.start / 60)}:${String(Math.floor(s.start % 60)).padStart(2, '0')}] ${s.text}`)
      .join('\n')
  }

  const handlePickLocalVideo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (localBlobUrl) URL.revokeObjectURL(localBlobUrl)
    setLocalBlobUrl(URL.createObjectURL(file))
    setExpanded(true)
  }

  return (
    <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50/80 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded(v => !v)}
          className="flex items-center gap-1.5 text-sm font-medium text-slate-700 hover:text-slate-900"
        >
          <Video className="h-4 w-4 text-amber-600" />
          <span>视频播放器 &amp; 暂停框选视觉问答 (VLM)</span>
          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>

        <div className="flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100">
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

      {expanded && (
        <div className="mt-3">
          {playableSrc ? (
            <>
              <div className="relative overflow-hidden rounded bg-black">
                <video
                  ref={videoRef}
                  src={playableSrc}
                  controls
                  crossOrigin="anonymous"
                  className="max-h-[420px] w-full"
                />
                <div className="mt-2">
                  <FrameCropOverlay
                    videoRef={videoRef}
                    lessonTitle={lessonTitle}
                    providerId={providerId}
                    modelName={modelName}
                    getNearbySubtitle={getNearbySubtitle}
                    onAnswer={onAnswer}
                  />
                </div>
              </div>
            </>
          ) : (
            <div className="rounded border border-dashed border-slate-300 bg-white p-4 text-center text-xs text-slate-500">
              当前任务为在线视频链接，点击右上角「加载本地视频」选择本地 .mp4 文件即可启用暂停框选提问。
            </div>
          )}
        </div>
      )}
    </div>
  )
}

