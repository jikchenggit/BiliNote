import React, { useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { readJsonResponse } from '@/utils/request'
import { apiFetch } from '@/utils/apiUrl'

interface Props {
  videoRef: React.RefObject<HTMLVideoElement | null>
  lessonTitle: string
  courseName?: string
  providerId?: string
  modelName?: string
  getNearbySubtitle?: (sec: number) => string
  onAnswer: (question: string, answer: string, previewB64: string) => void
}

export const FrameCropOverlay: React.FC<Props> = ({
  videoRef,
  lessonTitle,
  courseName = 'kcsm',
  providerId,
  modelName,
  getNearbySubtitle,
  onAnswer,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [croppedB64, setCroppedB64] = useState('')
  const [question, setQuestion] = useState('')
  const [loading, setLoading] = useState(false)
  const startPos = useRef({ x: 0, y: 0, drawing: false })

  const beginCrop = () => {
    const v = videoRef.current
    const c = canvasRef.current
    if (!v || !c || !v.videoWidth) return
    v.pause()
    c.width = v.clientWidth
    c.height = v.clientHeight
    setSelecting(true)
    const ctx = c.getContext('2d')!
    ctx.fillStyle = 'rgba(0,0,0,0.45)'
    ctx.fillRect(0, 0, c.width, c.height)
  }

  const finishCrop = (endX: number, endY: number) => {
    const v = videoRef.current
    if (!v || !startPos.current.drawing) return
    startPos.current.drawing = false
    setSelecting(false)

    const vw = v.videoWidth
    const vh = v.videoHeight
    const cw = v.clientWidth
    const ch = v.clientHeight
    const rw = cw / ch > vw / vh ? ch * (vw / vh) : cw
    const rh = cw / ch > vw / vh ? ch : cw / (vw / vh)
    const rx = (cw - rw) / 2
    const ry = (ch - rh) / 2
    const sx = vw / rw
    const sy = vh / rh

    const x = Math.max(Math.min(startPos.current.x, endX) - rx, 0) * sx
    const y = Math.max(Math.min(startPos.current.y, endY) - ry, 0) * sy
    const w = Math.max(Math.abs(endX - startPos.current.x), 40) * sx
    const h = Math.max(Math.abs(endY - startPos.current.y), 40) * sy

    const off = Object.assign(document.createElement('canvas'), { width: w, height: h })
    off.getContext('2d')!.drawImage(v, x, y, w, h, 0, 0, w, h)
    setCroppedB64(off.toDataURL('image/jpeg', 0.92))
  }

  const sendAsk = async () => {
    if (!croppedB64 || !question.trim() || !videoRef.current) return
    setLoading(true)
    try {
      const sec = videoRef.current.currentTime
      const res = await apiFetch('/api/ext/vlm/ask-frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lesson_title: lessonTitle,
          timestamp_sec: sec,
          subtitle_context: getNearbySubtitle ? getNearbySubtitle(sec) : '',
          cropped_image_b64: croppedB64,
          question,
          provider_id: providerId,
          model_name: modelName,
          course: courseName,
        }),
      })
      const data = await readJsonResponse(res)
      // 心跳流式响应状态码锁定 200，业务错误由 detail 承载，res.ok 时也要检查
      const detail = typeof data.detail === 'string' ? data.detail : data.detail?.message
      const answerText = res.ok && !data.detail
        ? data.answer || '解析异常'
        : `请求失败：${detail || res.statusText}`
      onAnswer(question, answerText, croppedB64)
      setQuestion('')
      // 回答完成后回到默认态：收起框选提问条；失败时保留框选便于直接重试
      if (res.ok && !data.detail) setCroppedB64('')
    } catch (e) {
      onAnswer(question, `请求异常：${e instanceof Error ? e.message : String(e)}`, croppedB64)
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={beginCrop}
        className="rounded bg-amber-600 px-3 py-1.5 text-sm font-bold text-white transition-colors hover:bg-amber-700"
      >
        暂停框选提问
      </button>
      <canvas
        ref={canvasRef}
        style={{
          display: selecting ? 'block' : 'none',
          position: 'absolute',
          inset: 0,
          cursor: 'crosshair',
          zIndex: 30,
        }}
        onMouseDown={e => {
          startPos.current = {
            x: e.nativeEvent.offsetX,
            y: e.nativeEvent.offsetY,
            drawing: true,
          }
        }}
        onMouseMove={e => {
          if (!startPos.current.drawing || !canvasRef.current) return
          const c = canvasRef.current
          const ctx = c.getContext('2d')!
          ctx.clearRect(0, 0, c.width, c.height)
          ctx.fillStyle = 'rgba(0,0,0,0.45)'
          ctx.fillRect(0, 0, c.width, c.height)
          ctx.clearRect(
            startPos.current.x,
            startPos.current.y,
            e.nativeEvent.offsetX - startPos.current.x,
            e.nativeEvent.offsetY - startPos.current.y,
          )
          ctx.strokeStyle = '#38bdf8'
          ctx.lineWidth = 2
          ctx.strokeRect(
            startPos.current.x,
            startPos.current.y,
            e.nativeEvent.offsetX - startPos.current.x,
            e.nativeEvent.offsetY - startPos.current.y,
          )
        }}
        onMouseUp={e => finishCrop(e.nativeEvent.offsetX, e.nativeEvent.offsetY)}
      />
      {croppedB64 && (
        <div className="mt-2 flex items-center gap-2 rounded border border-slate-700 bg-slate-900 p-2">
          <img src={croppedB64} alt="crop" className="h-12 rounded border border-slate-600" />
          <input
            value={question}
            onChange={e => setQuestion(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && !loading && sendAsk()}
            placeholder={loading ? 'AI 正在识图与推理解答…' : '针对框选区域提问...'}
            disabled={loading}
            className="flex-1 rounded bg-slate-950 px-2 py-1 text-sm text-white disabled:opacity-60"
          />
          <button
            type="button"
            onClick={sendAsk}
            disabled={loading || !question.trim()}
            className="flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{loading ? '识图中…' : '提问'}</span>
          </button>
          <button
            type="button"
            onClick={() => setCroppedB64('')}
            disabled={loading}
            className="rounded bg-slate-700 px-2 py-1 text-xs text-slate-200 hover:bg-slate-600 disabled:opacity-50"
          >
            清除
          </button>
        </div>
      )}
    </>
  )
}

