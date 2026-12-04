import request from '@/utils/request'

// 客户端课程状态云同步（/api/client-state）。
// 复用统一 request：自动注入登录 token；suppressToast 抑制预期内的 401/409 全局红 toast。
// 笔记正文/转写不在 payload 内（服务器 note_results 权威，task_status 按需回源）。

export interface ClientStateSnapshot {
  course?: Record<string, unknown>
  tasks?: Record<string, unknown>[]
  currentTaskId?: string | null
}

export interface ClientStateConflict {
  state: ClientStateSnapshot
  updated_at: string
}

export const fetchClientState = (): Promise<{
  state: ClientStateSnapshot | null
  updated_at: string | null
}> => request.get('/client-state', { suppressToast: true })

export const pushClientState = (
  state: ClientStateSnapshot,
  baseUpdatedAt: string | null,
): Promise<{ updated_at: string }> =>
  request.put(
    '/client-state',
    { state, base_updated_at: baseUpdatedAt ?? null },
    { suppressToast: true, timeout: 30000 },
  )

// 409 时后端 HTTPException.detail = {state, updated_at}；request 拦截器 reject 该 body
export const extractConflict = (e: unknown): ClientStateConflict | null => {
  const d = (e as { detail?: ClientStateConflict } | null)?.detail
  if (d && typeof d === 'object' && d.state && typeof d.updated_at === 'string') {
    return d
  }
  return null
}