// 任务阶段展示信息的唯一前端来源。
// 视频阶段百分比必须与后端 task_center._VIDEO_STAGE_PROGRESS 保持一致，改动需同步两处。

export interface StageInfo {
  label: string
  pct: number
  barColor: string
  badgeClass: string
}

export const VIDEO_STAGE_PROGRESS: Record<string, StageInfo> = {
  PENDING: {
    label: '排队等待',
    pct: 5,
    barColor: 'bg-slate-400',
    badgeClass: 'bg-slate-100 text-slate-600',
  },
  PARSING: {
    label: '解析视频',
    pct: 15,
    barColor: 'bg-sky-500',
    badgeClass: 'bg-sky-50 text-sky-700',
  },
  DOWNLOADING: {
    label: '提取音频',
    pct: 30,
    barColor: 'bg-blue-500',
    badgeClass: 'bg-blue-50 text-blue-700',
  },
  TRANSCRIBING: {
    label: '语音转写',
    pct: 55,
    barColor: 'bg-indigo-500',
    badgeClass: 'bg-indigo-50 text-indigo-700',
  },
  SUMMARIZING: {
    label: 'AI 总结笔记',
    pct: 80,
    barColor: 'bg-violet-500',
    badgeClass: 'bg-violet-50 text-violet-700',
  },
  FORMATTING: {
    label: '排版整理',
    pct: 90,
    barColor: 'bg-purple-500',
    badgeClass: 'bg-purple-50 text-purple-700',
  },
  SAVING: {
    label: '保存笔记',
    pct: 95,
    barColor: 'bg-teal-500',
    badgeClass: 'bg-teal-50 text-teal-700',
  },
  PAUSED: {
    label: '已暂停',
    pct: 50,
    barColor: 'bg-amber-500',
    badgeClass: 'bg-amber-50 text-amber-700',
  },
  SUCCESS: {
    label: '已完成',
    pct: 100,
    barColor: 'bg-emerald-500',
    badgeClass: 'bg-emerald-50 text-emerald-700',
  },
  FAILED: {
    label: '生成失败',
    pct: 100,
    barColor: 'bg-red-500',
    badgeClass: 'bg-red-50 text-red-700',
  },
}

export function videoStageInfo(stage?: string): StageInfo {
  return VIDEO_STAGE_PROGRESS[String(stage || '').toUpperCase()] || VIDEO_STAGE_PROGRESS.PENDING
}

export const WIKI_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  parsing: '解析课件',
  compiling: '编译词条',
  analyzing: '分析知识点',
  writing: '写入词条',
  organizing: '整理目录',
  done: '已完成',
  failed: '摄入失败',
  paused: '已暂停',
  cancelled: '已取消',
}

export function wikiStageLabel(stage?: string): string {
  return WIKI_STAGE_LABELS[String(stage || '')] || String(stage || '')
}
