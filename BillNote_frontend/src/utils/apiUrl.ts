import { useAuthStore } from '@/store/authStore'
import toast from 'react-hot-toast'

/**
 * 规范化后端基础地址：
 * 无论 VITE_API_BASE_URL 配置为 `http://127.0.0.1:8483` 还是 `http://127.0.0.1:8483/api`
 * 还是未配置（同源），统一返回不带尾部 `/` 与 `/api` 的 origin 前缀。
 */
export function getApiOrigin(): string {
  const raw = String(import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return raw.endsWith('/api') ? raw.slice(0, -4) : raw
}

/**
 * 拼接后端完整请求路径（自动规范化 `/api` 与 `/uploads` 前缀）。
 */
export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const origin = getApiOrigin()
  const normPath = path.startsWith('/') ? path : `/${path}`
  return `${origin}${normPath}`
}

/**
 * 统一封装的原生 fetch：自动拼接规范化 URL、注入 Authorization Bearer Token，
 * 并在收到 401 时触发登出清理（若当前持有 token）。
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const authHeaders = useAuthStore.getState().getAuthHeaders()
  const headers = new Headers(init.headers || {})
  for (const [k, v] of Object.entries(authHeaders)) {
    if (!headers.has(k)) headers.set(k, v)
  }
  const res = await fetch(resolveApiUrl(path), { ...init, headers })
  if (res.status === 401 && useAuthStore.getState().token) {
    useAuthStore.getState().logout()
    toast.error('登录状态已过期，请重新登录')
  }
  return res
}
