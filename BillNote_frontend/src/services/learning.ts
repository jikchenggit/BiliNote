import { apiFetch } from '@/utils/apiUrl'
import { readJsonResponse } from '@/utils/request'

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
