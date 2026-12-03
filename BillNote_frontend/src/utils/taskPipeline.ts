// 任务中心「按对象聚合」的纯展示层逻辑（无 React 依赖，便于离线自测）。
// 视频生成与其「视频笔记-{章节}」入库任务合并为一行流水线；课件按 (课程, 文件名)
// 去重取最新。后端任务模型、断点落盘与暂停/继续/取消/重试端点全部不变。
import { parseCenterTimestamp, videoStageInfo, wikiStageLabel } from '@/utils/taskProgress'

export type CenterTaskKind = 'video' | 'wiki' | 'kb' | 'backup' | 'system'
export type CenterTaskStatus = 'running' | 'queued' | 'paused' | 'done' | 'failed' | 'cancelled'

export interface CenterTaskItem {
  id: string
  kind: CenterTaskKind
  title: string
  course?: string
  stage?: string
  status: CenterTaskStatus
  progress: number
  message?: string
  download_url?: string
  created_at?: string | number
  updated_at?: string | number
  extra?: Record<string, any>
}

// 视频笔记的 Wiki 摄入任务（文件名以「视频笔记-」开头）归入视频选项卡：
// 与视频生成同属一条流水线，报错/重试集中在一处查看；课件Wiki 页签只留 PDF 课件。
export const isVideoNoteWikiTask = (t: CenterTaskItem) =>
  t.kind === 'wiki' && (t.title || '').trim().startsWith('视频笔记-')

export interface PipelineRow {
  key: string
  segments: CenterTaskItem[]
  primary: CenterTaskItem
  title: string
  course: string
  status: CenterTaskStatus
  progress: number
  failedSegment: CenterTaskItem | null
  errorText: string
}

export const segStageLabel = (t: CenterTaskItem) =>
  t.kind === 'wiki'
    ? wikiStageLabel(t.stage)
    : t.kind === 'video'
      ? videoStageInfo(t.stage).label
      : t.stage || ''

export function buildPipelineRow(
  key: string,
  segments: CenterTaskItem[],
  title: string,
  course: string,
): PipelineRow {
  const primary = segments[0]
  const failedSegment = segments.find(s => s.status === 'failed') || null
  const status: CenterTaskStatus = failedSegment
    ? 'failed'
    : segments.some(s => s.status === 'running')
      ? 'running'
      : segments.some(s => s.status === 'paused')
        ? 'paused'
        : segments.some(s => s.status === 'queued')
          ? 'queued'
          : segments.some(s => s.status === 'done')
            ? 'done'
            : 'cancelled'
  // 视频流水线复合进度：笔记生成占 70%，笔记入库占 30%
  const progress =
    segments.length === 2 && primary.kind === 'video'
      ? Math.round(primary.progress * 0.7 + segments[1].progress * 0.3)
      : primary.progress
  // 失败真因只取后端持久化字段：wiki 用 extra.error，视频用状态文件里的 message
  const errorText = failedSegment
    ? String(failedSegment.extra?.error || failedSegment.message || '')
    : ''
  return { key, segments, primary, title, course, status, progress, failedSegment, errorText }
}

// 标签归一：首尾空白不参与配对（后端 filename 与本地章节标题同源，仅防脏空白）
const labelKey = (title: string) => (title || '').trim()

/**
 * 保持传入 tasks 的锁定顺序，行在首个成员位置输出；调用方负责轮询锁序，
 * 这里只做聚合口径：配对 / 去重 / 取最新 / 失败真因。
 */
export function buildPipelineRows(
  tasks: CenterTaskItem[],
  chapterTitleById: Map<string, string>,
  courseNameOf: (taskId: string) => string,
): PipelineRow[] {
  const consumed = new Set<string>()
  const rows: PipelineRow[] = []

  // 同标签的笔记入库任务取最新一条（历史重试记录不再单独成行）。
  // 时间戳必须解析成毫秒再比：旧版 Wiki 记录仅写 %H:%M:%S，跨天时字符串
  // 比较会把昨天的旧记录误判为最新，导致新重试任务漏配对而独立成行。
  const noteWikiByLabel = new Map<string, CenterTaskItem>()
  for (const t of tasks) {
    if (!isVideoNoteWikiTask(t)) continue
    const k = labelKey(t.title)
    const prev = noteWikiByLabel.get(k)
    if (!prev || parseCenterTimestamp(t.updated_at) > parseCenterTimestamp(prev.updated_at)) {
      noteWikiByLabel.set(k, t)
    }
  }
  // 预先建立 视频→入库 配对，避免入库任务因 updated_at 更新而排在视频前时漏合并
  const noteIdToVideoId = new Map<string, string>()
  for (const t of tasks) {
    if (t.kind !== 'video') continue
    const chapter = labelKey(chapterTitleById.get(t.id) || t.title)
    const note =
      noteWikiByLabel.get(labelKey(`视频笔记-${chapter}`)) ||
      noteWikiByLabel.get(labelKey(`视频笔记-${t.title}`))
    if (note) noteIdToVideoId.set(note.id, t.id)
  }
  // 课件按 (课程, 文件名) 取最新：同一份课件的旧失败/旧完成记录是历史重试，状态以最新为准
  const coursewareLatest = new Map<string, CenterTaskItem>()
  for (const t of tasks) {
    if (t.kind !== 'wiki' || isVideoNoteWikiTask(t)) continue
    const k = `${t.course || ''}||${labelKey(t.title)}`
    const prev = coursewareLatest.get(k)
    if (!prev || parseCenterTimestamp(t.updated_at) > parseCenterTimestamp(prev.updated_at)) {
      coursewareLatest.set(k, t)
    }
  }

  for (const t of tasks) {
    if (consumed.has(t.id)) continue
    if (t.kind === 'video') {
      const chapter = labelKey(chapterTitleById.get(t.id) || t.title)
      const labels = new Set([
        labelKey(`视频笔记-${chapter}`),
        labelKey(`视频笔记-${t.title}`),
      ])
      const note = tasks.find(
        w => isVideoNoteWikiTask(w) && labels.has(labelKey(w.title)) && noteIdToVideoId.get(w.id) === t.id,
      )
      for (const w of tasks) {
        if (isVideoNoteWikiTask(w) && labels.has(labelKey(w.title))) consumed.add(w.id)
      }
      consumed.add(t.id)
      const segs = note ? [t, note] : [t]
      rows.push(buildPipelineRow(t.id, segs, chapter || t.title, courseNameOf(t.id)))
    } else if (isVideoNoteWikiTask(t)) {
      // 已与视频任务配对的入库记录由视频分支合并输出，这里跳过避免重复成行；
      // 同标签的旧重试记录也一样跳过（视频分支会消费全组并取最新段），
      // 否则旧记录排在视频前时仍会独立成行。
      const latestOfLabel = noteWikiByLabel.get(labelKey(t.title))
      if (
        noteIdToVideoId.has(t.id) ||
        (latestOfLabel && noteIdToVideoId.has(latestOfLabel.id))
      ) {
        consumed.add(t.id)
        continue
      }
      // 无视频可配对时同标签也只留最新一条独立行（历史重试不重复展示）
      if (latestOfLabel && latestOfLabel.id !== t.id) {
        consumed.add(t.id)
        continue
      }
      // 未匹配到视频任务的入库记录（视频卡片已被清理等）仍单独成行
      consumed.add(t.id)
      rows.push(
        buildPipelineRow(t.id, [t], t.title.trim().replace(/^视频笔记-/, ''), t.course || ''),
      )
    } else if (t.kind === 'wiki') {
      const k = `${t.course || ''}||${labelKey(t.title)}`
      const latest = coursewareLatest.get(k) || t
      for (const w of tasks) {
        if (w.kind === 'wiki' && !isVideoNoteWikiTask(w) && `${w.course || ''}||${labelKey(w.title)}` === k) {
          consumed.add(w.id)
        }
      }
      rows.push(buildPipelineRow(latest.id, [latest], latest.title, latest.course || ''))
    } else {
      consumed.add(t.id)
      rows.push(buildPipelineRow(t.id, [t], t.title, t.course || ''))
    }
  }
  return rows
}