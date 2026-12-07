import { apiFetch } from '@/utils/apiUrl'
import { readJsonResponse } from '@/utils/request'
import { useAuthStore } from '@/store/authStore'

export type SearchItemType = 'wiki' | 'note' | 'transcript' | 'flashcard'

export interface CrossModalSearchItem {
  type: SearchItemType
  id: string
  title: string
  subtitle: string
  snippet: string
  score: number
  meta: Record<string, any>
}

export interface CrossModalSearchResponse {
  query: string
  total: number
  items: CrossModalSearchItem[]
}

export interface QuizQuestion {
  id: string
  type: 'single' | 'judge' | 'multiple'
  stem: string
  options: string[]
  concept: string
}

export interface QuizGenerateResponse {
  session_id: number
  task_id?: string | null
  course: string
  chapter_title: string
  difficulty: string
  model: string
  total_count: number
  questions: QuizQuestion[]
}

export interface QuizSubmitResultItem {
  id: string
  type: 'single' | 'judge' | 'multiple'
  stem: string
  options: string[]
  user_answer: string
  correct_answer: string
  is_correct: boolean
  explanation: string
  concept: string
}

export interface QuizSubmitResponse {
  session_id: number
  score: number
  correct_count: number
  total_count: number
  results: QuizSubmitResultItem[]
}

export interface QuizHistoryItem {
  session_id: number
  task_id?: string | null
  course: string
  chapter_title: string
  difficulty: string
  score: number | null
  correct_count: number
  total_count: number
  status: string
  created_at?: string | null
  submitted_at?: string | null
}

export interface WrongQuestionItem {
  id: number
  task_id?: string | null
  course: string
  chapter_title: string
  question_type: string
  stem: string
  options: string[]
  correct_answer: string
  user_answer: string
  explanation: string
  concept: string
  mastered: boolean
  wrong_count: number
  created_at?: string | null
  updated_at?: string | null
}

export interface FlashcardItem {
  id: number
  task_id?: string | null
  course: string
  source_type: string
  front: string
  back: string
  tags: string[]
  state: number
  stability: number
  difficulty: number
  reps: number
  lapses: number
  is_due: boolean
  due_at: string
  last_review_at?: string | null
  interval_preview: Record<number, string>
  next_interval?: string
  created_at?: string | null
}

export interface FlashcardListResponse {
  total_count: number
  due_count: number
  items: FlashcardItem[]
}

async function handleResponse<T>(res: Response, fallbackMsg: string): Promise<T> {
  const data = await readJsonResponse(res)
  if (!res.ok) {
    const detail = typeof data?.detail === 'string' ? data.detail : data?.detail?.message
    throw new Error(detail || fallbackMsg)
  }
  return data as T
}

export async function searchCrossModal(
  q: string,
  course = 'kcsm',
  limit = 20,
): Promise<CrossModalSearchResponse> {
  const params = new URLSearchParams({ q, course, limit: String(limit) })
  const res = await apiFetch(`/api/learning/search?${params.toString()}`)
  return handleResponse(res, '全局搜索失败')
}

export async function generateQuiz(payload: {
  task_id?: string
  course?: string
  chapter_title?: string
  note_context?: string
  count?: number
  difficulty?: 'easy' | 'medium' | 'hard'
  provider_id?: string
  model_name?: string
}): Promise<QuizGenerateResponse> {
  const res = await apiFetch('/api/learning/quiz/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '生成随堂测验失败')
}

export async function submitQuiz(
  sessionId: number,
  answers: Record<string, string>,
): Promise<QuizSubmitResponse> {
  const res = await apiFetch(`/api/learning/quiz/${sessionId}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers }),
  })
  return handleResponse(res, '提交测验失败')
}

export async function fetchQuizHistory(params?: {
  task_id?: string
  course?: string
  limit?: number
}): Promise<{ items: QuizHistoryItem[] }> {
  const qs = new URLSearchParams()
  if (params?.task_id) qs.set('task_id', params.task_id)
  if (params?.course) qs.set('course', params.course)
  if (params?.limit) qs.set('limit', String(params.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await apiFetch(`/api/learning/quiz/history${suffix}`)
  return handleResponse(res, '获取测验历史失败')
}

export async function fetchWrongQuestions(params?: {
  course?: string
  task_id?: string
  include_mastered?: boolean
}): Promise<{ items: WrongQuestionItem[] }> {
  const qs = new URLSearchParams()
  if (params?.course) qs.set('course', params.course)
  if (params?.task_id) qs.set('task_id', params.task_id)
  if (params?.include_mastered) qs.set('include_mastered', 'true')
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await apiFetch(`/api/learning/wrongbook${suffix}`)
  return handleResponse(res, '获取错题本失败')
}

export async function updateWrongMastered(
  wrongId: number,
  mastered: boolean,
): Promise<WrongQuestionItem> {
  const res = await apiFetch(`/api/learning/wrongbook/${wrongId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mastered }),
  })
  return handleResponse(res, '更新错题状态失败')
}

export async function deleteWrongQuestion(wrongId: number): Promise<void> {
  const res = await apiFetch(`/api/learning/wrongbook/${wrongId}`, { method: 'DELETE' })
  await handleResponse(res, '删除错题失败')
}

export async function convertWrongToFlashcard(wrongId: number): Promise<{ id: number }> {
  const res = await apiFetch(`/api/learning/wrongbook/${wrongId}/to-flashcard`, {
    method: 'POST',
  })
  return handleResponse(res, '转为记忆卡片失败')
}

export async function fetchFlashcards(params?: {
  course?: string
  task_id?: string
  due_only?: boolean
}): Promise<FlashcardListResponse> {
  const qs = new URLSearchParams()
  if (params?.course) qs.set('course', params.course)
  if (params?.task_id) qs.set('task_id', params.task_id)
  if (params?.due_only) qs.set('due_only', 'true')
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await apiFetch(`/api/learning/flashcards${suffix}`)
  return handleResponse(res, '获取记忆卡片失败')
}

export async function createFlashcard(payload: {
  front: string
  back: string
  course?: string
  task_id?: string
  tags?: string[]
}): Promise<FlashcardItem> {
  const res = await apiFetch('/api/learning/flashcards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '创建记忆卡片失败')
}

export async function generateFlashcards(payload: {
  task_id?: string
  course?: string
  note_context?: string
  count?: number
  provider_id?: string
  model_name?: string
}): Promise<{ model: string; created_count: number; items: FlashcardItem[] }> {
  const res = await apiFetch('/api/learning/flashcards/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, 'AI 生成记忆卡片失败')
}

export async function reviewFlashcard(cardId: number, rating: 1 | 2 | 3 | 4): Promise<FlashcardItem> {
  const res = await apiFetch(`/api/learning/flashcards/${cardId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rating }),
  })
  return handleResponse(res, '提交复习评分失败')
}

export async function deleteFlashcard(cardId: number): Promise<void> {
  const res = await apiFetch(`/api/learning/flashcards/${cardId}`, { method: 'DELETE' })
  await handleResponse(res, '删除记忆卡片失败')
}

// ==================== Phase 4B: 学情 / 陪练 / 图谱 / 批注 ====================

export interface MyAnalyticsResponse {
  summary: {
    completed_chapters: number
    quiz_count: number
    avg_quiz_score: number
    unmastered_wrong_count: number
    flashcard_total: number
    flashcard_due: number
    flashcard_mastered: number
    roleplay_count: number
    annotation_count: number
    streak_days: number
  }
  heatmap: Array<{ date: string; count: number }>
  quiz_trend: Array<{ date: string; chapter_title: string; score: number }>
  weak_concepts: Array<{ concept: string; wrong_count: number }>
}

export interface AdminAnalyticsResponse {
  overview: {
    total_learners: number
    active_learners: number
    total_completed_chapters: number
    total_quizzes: number
    avg_quiz_score: number
    total_wrong_unmastered: number
    total_flashcards: number
  }
  top_weak_concepts: Array<{
    concept: string
    wrong_count: number
    affected_users: number
  }>
  learners: Array<{
    user_id: number
    name: string
    email: string
    role: string
    completed_chapters: number
    quiz_count: number
    avg_score: number
    unmastered_wrong: number
    flashcard_reps: number
  }>
}

export interface RoleplayScenario {
  key: string
  name: string
  description: string
}

export interface RoleplayEvaluation {
  overall_score: number
  dimensions: Array<{ name: string; score: number; comment: string }>
  strengths: string[]
  improvements: string[]
  summary: string
}

export interface RoleplaySessionItem {
  id: number
  task_id?: string | null
  course: string
  chapter_title: string
  scenario_key: string
  persona_name: string
  status: string
  score: number | null
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  evaluation?: RoleplayEvaluation | null
  created_at?: string | null
  updated_at?: string | null
  model?: string
}

export interface KnowledgeGraphNode {
  id: string
  slug: string
  title: string
  folder: string
  degree: number
  mastery: 'mastered' | 'learning' | 'weak' | 'unknown'
  wrong_count: number
  card_count: number
}

export interface KnowledgeGraphResponse {
  course: string
  nodes: KnowledgeGraphNode[]
  edges: Array<{ source: string; target: string }>
  stats: {
    total_nodes: number
    total_edges: number
    mastered: number
    learning: number
    weak: number
    unknown: number
  }
}

export interface StudyAnnotationItem {
  id: number
  task_id?: string | null
  course: string
  kind: 'bookmark' | 'highlight'
  target_type: 'video' | 'note' | 'wiki'
  target_ref: string
  timestamp_sec?: number | null
  quote: string
  note: string
  color: string
  created_at?: string | null
}

export async function fetchMyAnalytics(): Promise<MyAnalyticsResponse> {
  const res = await apiFetch('/api/learning/analytics/me')
  return handleResponse(res, '获取学情统计失败')
}

export async function fetchAdminAnalytics(): Promise<AdminAnalyticsResponse> {
  const res = await apiFetch('/api/learning/analytics/admin')
  return handleResponse(res, '获取管理员班组大盘失败')
}

export async function fetchRoleplayScenarios(): Promise<{ items: RoleplayScenario[] }> {
  const res = await apiFetch('/api/learning/roleplay/scenarios')
  return handleResponse(res, '获取陪练场景失败')
}

export async function startRoleplay(payload: {
  scenario_key: string
  custom_persona?: string
  task_id?: string
  course?: string
  chapter_title?: string
  note_context?: string
}): Promise<RoleplaySessionItem> {
  const res = await apiFetch('/api/learning/roleplay/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '启动实战陪练失败')
}

export async function replyRoleplay(
  sessionId: number,
  message: string,
): Promise<RoleplaySessionItem> {
  const res = await apiFetch(`/api/learning/roleplay/${sessionId}/reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
  })
  return handleResponse(res, '发送陪练回复失败')
}

export async function evaluateRoleplay(sessionId: number): Promise<RoleplaySessionItem> {
  const res = await apiFetch(`/api/learning/roleplay/${sessionId}/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  return handleResponse(res, '生成陪练评估失败')
}

export async function fetchRoleplaySessions(params?: {
  course?: string
  limit?: number
}): Promise<{ items: RoleplaySessionItem[] }> {
  const qs = new URLSearchParams()
  if (params?.course) qs.set('course', params.course)
  if (params?.limit) qs.set('limit', String(params.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await apiFetch(`/api/learning/roleplay/sessions${suffix}`)
  return handleResponse(res, '获取陪练历史失败')
}

export async function fetchKnowledgeGraph(course = 'kcsm'): Promise<KnowledgeGraphResponse> {
  const qs = new URLSearchParams({ course })
  const res = await apiFetch(`/api/learning/graph?${qs.toString()}`)
  return handleResponse(res, '获取知识图谱失败')
}

export async function fetchAnnotations(params?: {
  task_id?: string
  course?: string
  kind?: 'bookmark' | 'highlight'
}): Promise<{ items: StudyAnnotationItem[] }> {
  const qs = new URLSearchParams()
  if (params?.task_id) qs.set('task_id', params.task_id)
  if (params?.course) qs.set('course', params.course)
  if (params?.kind) qs.set('kind', params.kind)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await apiFetch(`/api/learning/annotations${suffix}`)
  return handleResponse(res, '获取书签与批注失败')
}

export async function createAnnotation(payload: {
  kind: 'bookmark' | 'highlight'
  target_type: 'video' | 'note' | 'wiki'
  target_ref?: string
  task_id?: string
  course?: string
  timestamp_sec?: number
  quote?: string
  note?: string
  color?: string
}): Promise<StudyAnnotationItem> {
  const res = await apiFetch('/api/learning/annotations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '保存书签或批注失败')
}

export async function deleteAnnotation(id: number): Promise<void> {
  const res = await apiFetch(`/api/learning/annotations/${id}`, { method: 'DELETE' })
  await handleResponse(res, '删除书签或批注失败')
}

export async function convertAnnotationToFlashcard(id: number): Promise<{ id: number }> {
  const res = await apiFetch(`/api/learning/annotations/${id}/to-flashcard`, {
    method: 'POST',
  })
  return handleResponse(res, '转为记忆卡片失败')
}

// ==================== Phase 5: 多源一键导入 & AI 播客 ====================

export interface UrlImportResult {
  filename: string
  title: string
  char_count: number
  job_id: string
  course: string
}

export interface AudioImportResult {
  job_id: string
  filename: string
  title: string
  status: string
}

export interface PodcastDialogueLine {
  speaker: 'A' | 'B'
  name: string
  text: string
}

export interface PodcastOverviewItem {
  id: number
  task_id?: string | null
  course: string
  title: string
  scope: 'chapter' | 'course'
  style: 'casual' | 'deep' | 'exam'
  script: PodcastDialogueLine[]
  has_audio: boolean
  duration_sec: number
  status: 'generating' | 'ready' | 'script_only' | 'failed'
  error: string
  created_at?: string | null
  updated_at?: string | null
}

export async function importUrlToWiki(payload: {
  url: string
  course?: string
  title?: string
  auto_ingest?: boolean
}): Promise<UrlImportResult> {
  const res = await apiFetch('/api/learning/import/url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '网页链接导入失败')
}

export async function importAudioToWiki(
  file: File,
  course = 'kcsm',
  title = '',
): Promise<AudioImportResult> {
  const fd = new FormData()
  fd.append('file', file)
  fd.append('course', course)
  if (title) fd.append('title', title)
  const res = await apiFetch('/api/learning/import/audio', {
    method: 'POST',
    body: fd,
  })
  return handleResponse(res, '会议录音导入失败')
}

export async function generatePodcast(payload: {
  task_id?: string
  course?: string
  title?: string
  scope?: 'chapter' | 'course'
  style?: 'casual' | 'deep' | 'exam'
  note_context?: string
}): Promise<PodcastOverviewItem> {
  const res = await apiFetch('/api/learning/podcast/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return handleResponse(res, '创建 AI 播客任务失败')
}

export async function fetchPodcastList(course?: string): Promise<{ items: PodcastOverviewItem[] }> {
  const qs = course ? `?course=${encodeURIComponent(course)}` : ''
  const res = await apiFetch(`/api/learning/podcast/list${qs}`)
  return handleResponse(res, '获取播客列表失败')
}

export async function fetchPodcastDetail(podcastId: number): Promise<PodcastOverviewItem> {
  const res = await apiFetch(`/api/learning/podcast/${podcastId}`)
  return handleResponse(res, '获取播客详情失败')
}

export async function deletePodcast(podcastId: number): Promise<void> {
  const res = await apiFetch(`/api/learning/podcast/${podcastId}`, { method: 'DELETE' })
  await handleResponse(res, '删除播客失败')
}

export function getPodcastAudioUrl(podcastId: number): string {
  const token = useAuthStore.getState().token || ''
  const base = String(import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
  const qs = token ? `?token=${encodeURIComponent(token)}` : ''
  return `${base}/api/learning/podcast/${podcastId}/audio${qs}`
}

// ==================== 实时在线状态 ====================

export interface OnlineUserItem {
  user_id: number
  name: string
  email: string
  role: string
  avatar: string
  online: boolean
  last_seen_at: string | null
  idle_seconds: number | null
  course: string
  chapter: string
  activity: string
}

export interface OnlineUsersResponse {
  online_count: number
  total_users: number
  threshold_seconds: number
  items: OnlineUserItem[]
}

export async function sendPresenceHeartbeat(payload: {
  course?: string
  chapter?: string
  activity?: string
}): Promise<void> {
  try {
    await apiFetch('/api/learning/presence/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    /* 心跳静默忽略 */
  }
}

export async function sendPresenceOffline(): Promise<void> {
  try {
    await apiFetch('/api/learning/presence/offline', { method: 'POST' })
  } catch {
    /* ignore */
  }
}

export async function fetchOnlineUsers(): Promise<OnlineUsersResponse> {
  const res = await apiFetch('/api/learning/presence/online')
  return handleResponse(res, '获取学员在线状态失败')
}
