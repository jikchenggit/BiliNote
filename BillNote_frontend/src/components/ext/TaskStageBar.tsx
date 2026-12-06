import { FC } from 'react'
import { Check, Clock, Pause, XCircle } from 'lucide-react'
import { videoStageInfo } from '@/utils/taskProgress'

// 视频笔记 7 阶段链：key 口径与 utils/taskProgress.VIDEO_STAGE_PROGRESS 一致
// （PENDING 为排队前置态、PAUSED/FAILED 为横切态，不在阶段链上占位）。
// 从 MarkdownViewer 的内嵌 StepBar 抽出，任务中心行内（紧凑）与
// 生成中单任务主视图（large）共用，避免两处私维护阶段清单。
const STAGES = [
  { key: 'PARSING', label: '解析链接' },
  { key: 'DOWNLOADING', label: '下载音频' },
  { key: 'TRANSCRIBING', label: '转写文字' },
  { key: 'SUMMARIZING', label: '总结内容' },
  { key: 'FORMATTING', label: '排版整理' },
  { key: 'SAVING', label: '保存笔记' },
  { key: 'SUCCESS', label: '生成完成' },
]

interface TaskStageBarProps {
  /** 任务状态（视频大写归一前亦可），如 TRANSCRIBING / PAUSED / SUCCESS / analyzing */
  status?: string
  /** large=主视图大尺寸（h-8 圆圈），默认紧凑行内尺寸（h-4 圆点） */
  large?: boolean
  className?: string
  /** 自定义阶段链（课件摄入/巡检复用同款步进器），缺省为视频 7 阶段 */
  stages?: { key: string; label: string }[]
  /** 把后端 stage 归一化到链上节点 key（如 compiling→analyzing），缺省转大写（视频口径） */
  normalize?: (stage: string) => string
  /** 暂停/失败横切徽标文案解析，缺省走 videoStageInfo */
  badgeLabel?: (stage: string) => string
}

const TaskStageBar: FC<TaskStageBarProps> = ({
  status,
  large = false,
  className = '',
  stages = STAGES,
  normalize,
  badgeLabel,
}) => {
  const raw = String(status || '')
  const st = normalize ? normalize(raw) : raw.toUpperCase()
  const idx = stages.findIndex(s => s.key === st)
  const lower = raw.toLowerCase()
  const paused = lower === 'paused'
  // 排队（wiki queued / 视频 PENDING）不在阶段链上：整条全灰时以徽标明示原因，
  // 否则总进度条停在复合进度而步进器无任何可读状态，看似不同步
  const queued = lower === 'queued' || lower === 'pending'
  // 历史状态字符串含遗留拼写 FAILD，按两种写法都认
  const failed = lower === 'failed' || lower === 'faild'
  const crossLabel = badgeLabel ? badgeLabel(raw) : videoStageInfo(st).label
  const circleCls = large ? 'h-8 w-8 text-xs' : 'h-4 w-4 text-[9px]'
  const lineTop = large ? 'top-4' : 'top-2'
  const labelCls = large ? 'mt-2.5 text-xs' : 'mt-1 text-[10px]'
  const checkCls = large ? 'h-3.5 w-3.5' : 'h-2.5 w-2.5'

  return (
    <div className={`flex w-full items-start ${className}`}>
      {stages.map((step, i) => {
        const isDone = idx >= 0 && i < idx
        const isCurrent = i === idx
        const isActive = idx >= 0 && i <= idx
        return (
          <div key={step.key} className="relative flex flex-1 flex-col items-center">
            {/* 连接线：位于圆圈中心高度，从上一节点圆心连到当前节点圆心 */}
            {i > 0 && (
              <div
                className={`absolute right-1/2 ${lineTop} h-0.5 w-full -translate-y-1/2 rounded-full transition-colors ${
                  isActive ? 'bg-primary' : 'bg-border'
                }`}
              />
            )}
            <div
              className={`relative z-10 flex ${circleCls} items-center justify-center rounded-full font-bold transition-all ${
                isCurrent
                  ? 'bg-primary text-primary-foreground ring-4 ring-primary/15'
                  : isActive
                    ? 'bg-primary text-primary-foreground'
                    : 'border border-border bg-muted text-muted-foreground'
              }`}
            >
              {isDone ? <Check className={checkCls} /> : i + 1}
            </div>
            <div
              className={`${labelCls} text-center ${
                isCurrent
                  ? 'font-semibold text-primary'
                  : isActive
                    ? 'text-foreground'
                    : 'text-muted-foreground'
              }`}
            >
              {step.label}
            </div>
          </div>
        )
      })}
      {/* 横切态徽标：排队/暂停/失败不在阶段链上，行内以徽标明示（文案走 badgeLabel/videoStageInfo） */}
      {!large && queued && (
        <span className="ml-1.5 inline-flex shrink-0 items-center gap-0.5 self-center rounded bg-slate-100 dark:bg-muted px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:text-muted-foreground">
          <Clock className="h-2.5 w-2.5" />
          {crossLabel}
        </span>
      )}
      {!large && paused && (
        <span className="ml-1.5 inline-flex shrink-0 items-center gap-0.5 self-center rounded bg-amber-50 dark:bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
          <Pause className="h-2.5 w-2.5" />
          {crossLabel}
        </span>
      )}
      {!large && failed && (
        <span className="ml-1.5 inline-flex shrink-0 items-center gap-0.5 self-center rounded bg-red-50 dark:bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-400">
          <XCircle className="h-2.5 w-2.5" />
          {crossLabel}
        </span>
      )}
    </div>
  )
}

export default TaskStageBar