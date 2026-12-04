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

// 课件摄入步进器链（与视频 TaskStageBar 同款展示）：节点口径对齐
// wiki_ext.py / ingest.py 实际阶段序列：compiling（LLM 抽取）归入「分析知识点」，
// source（来源摘要页）归入「整理目录」；queued/paused/failed/cancelled 为横切态不占节点。
export const WIKI_INGEST_STAGE_ORDER: string[] = [
  'parsing',
  'analyzing',
  'writing',
  'organizing',
  'done',
]

export const WIKI_INGEST_STAGE_LABELS: Record<string, string> = {
  parsing: '解析课件',
  analyzing: '分析知识点',
  writing: '写入词条',
  organizing: '整理目录',
  done: '摄入完成',
}

export function wikiIngestStageKey(stage?: string): string {
  const s = String(stage || '').toLowerCase()
  if (s === 'compiling') return 'analyzing'
  if (s === 'source') return 'organizing'
  return s
}

export const WIKI_INGEST_STEPS = WIKI_INGEST_STAGE_ORDER.map(key => ({
  key,
  label: WIKI_INGEST_STAGE_LABELS[key] || key,
}))

// Wiki 一致性巡检（POST /api/ext/wiki/lint 后台 job）的阶段标签。
// stage 序列与后端 wiki_ext._run_lint_job / _LINT_PHASE_PROGRESS 保持一致，改动需同步两处。
export const LINT_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  scan: '程序化扫描',
  dedup: 'LLM 重复判定',
  phase0: '补齐别名',
  phase1: '合并重复',
  phase2: '修复死链',
  phase3: '链接孤儿',
  phase4: '补全空页',
  phase5: '重打标签',
  fix: '修复中',
  finalize: '重建索引与报告',
  done: '已完成',
  failed: '巡检失败',
}

// 阶段清单的因果顺序（Lint 六阶段顺序不可调换，见 AGENTS.md）
export const LINT_STAGE_ORDER: string[] = [
  'scan',
  'dedup',
  'phase0',
  'phase1',
  'phase2',
  'phase3',
  'phase4',
  'phase5',
  'finalize',
]

export function lintStageLabel(stage?: string): string {
  return LINT_STAGE_LABELS[String(stage || '')] || String(stage || '')
}

// 巡检步进器链：因果序九节点 + 完成节点；fix 是 Phase 间隙的通用修复态，
// 归入首个修复节点 phase0 避免步进器整条置灰。
export function lintStageKey(stage?: string): string {
  const s = String(stage || '').toLowerCase()
  if (s === 'fix') return 'phase0'
  return s
}

export const LINT_STEPS = [...LINT_STAGE_ORDER, 'done'].map(key => ({
  key,
  label: LINT_STAGE_LABELS[key] || key,
}))

// 任务中心时间戳存在两种历史格式：全日期 "%Y-%m-%d %H:%M:%S"（视频 mtime、
// 新版 Wiki 记录）与仅时间 "%H:%M:%S"（旧版 Wiki 记录）。直接按字符串比较
// 会在跨天时把旧记录误判为最新（导致重试记录取错、配对漏合并），
// 统一解析成毫秒值再比较；仅时间的旧记录挂当天日期，若落到未来则回退一天。
export function parseCenterTimestamp(v?: string | number): number {
  if (typeof v === 'number') return v
  const s = String(v || '').trim()
  if (!s) return 0
  const full = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (full) {
    return new Date(
      Number(full[1]),
      Number(full[2]) - 1,
      Number(full[3]),
      Number(full[4]),
      Number(full[5]),
      Number(full[6]),
    ).getTime()
  }
  const time = s.match(/^(\d{2}):(\d{2}):(\d{2})$/)
  if (time) {
    const now = new Date()
    let t = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      Number(time[1]),
      Number(time[2]),
      Number(time[3]),
    ).getTime()
    if (t > now.getTime() + 60000) t -= 86400000
    return t
  }
  const parsed = Date.parse(s)
  return Number.isNaN(parsed) ? 0 : parsed
}
