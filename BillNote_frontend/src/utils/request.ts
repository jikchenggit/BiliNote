import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import toast from 'react-hot-toast'
import { useAuthStore } from '@/store/authStore'
import { resolveApiUrl } from '@/utils/apiUrl'

// 响应拦截器已将 AxiosResponse<IResponse<T>> 解包为 T
interface UnwrappedAxiosInstance extends AxiosInstance {
  request<T = any, R = T, D = any>(config: AxiosRequestConfig<D>): Promise<R>;
  get<T = any, R = T, D = any>(url: string, config?: AxiosRequestConfig<D>): Promise<R>;
  delete<T = any, R = T, D = any>(url: string, config?: AxiosRequestConfig<D>): Promise<R>;
  head<T = any, R = T, D = any>(url: string, config?: AxiosRequestConfig<D>): Promise<R>;
  options<T = any, R = T, D = any>(url: string, config?: AxiosRequestConfig<D>): Promise<R>;
  post<T = any, R = T, D = any>(url: string, data?: D, config?: AxiosRequestConfig<D>): Promise<R>;
  put<T = any, R = T, D = any>(url: string, data?: D, config?: AxiosRequestConfig<D>): Promise<R>;
  patch<T = any, R = T, D = any>(url: string, data?: D, config?: AxiosRequestConfig<D>): Promise<R>;
}

// 统一响应类型
export interface IResponse<T = any> {
  code: number;
  msg: string;
  data: T;
}

// 允许调用方在 axios 配置里带 suppressToast: true，让拦截器对【预期内的失败】
// 不弹全局红 toast（例如 onboarding 撞名重试、轮询健康检查）。业务代码自己 catch 处理。
declare module 'axios' {
  export interface AxiosRequestConfig {
    suppressToast?: boolean
  }
}

// 模拟一个消息提示函数 (实际项目中会使用UI库的组件，如 Ant Design 的 message 或 Element UI 的 ElMessage)
// This function simulates a message display (in real projects, you'd use a UI library's component)

// 创建实例（统一使用 resolveApiUrl('/api') 消除 VITE_API_BASE_URL 含/不含 /api 的歧义）
const request: UnwrappedAxiosInstance = axios.create({
  baseURL: resolveApiUrl('/api'),
  timeout: 10000,
}) as UnwrappedAxiosInstance;

// 管理接口已强制管理员鉴权：统一给所有请求注入登录 token
request.interceptors.request.use((config) => {
  const token = useAuthStore.getState().token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
});

// 响应拦截器
request.interceptors.response.use(
  (response: AxiosResponse<IResponse>) => {
    const res = response.data;
    if (res.code === 0) {
      // 业务成功，可以根据需要显示成功消息，或者不显示（如果操作本身就是可见的）
      // showMessage('success', res.msg || '操作成功'); // 如果需要显示成功消息
      return res.data; // 返回data部分，简化后续业务代码
    } else {
      // 业务错误，统一显示后端返回的错误消息（除非调用方显式 suppressToast）
      if (!response.config?.suppressToast) {
        toast.error(res.msg || '操作失败，请稍后再试');
      }
      return Promise.reject(res); // 拒绝Promise，让业务代码可以捕获并处理
    }
  },
  (error) => {
    const suppress = error?.config?.suppressToast === true
    if (error?.response?.status === 401 && useAuthStore.getState().token) {
      useAuthStore.getState().logout()
      if (!suppress) toast.error('登录状态已过期，请重新登录')
      return Promise.reject(error?.response?.data || { code: 401, msg: '未授权', data: null })
    }
    // 网络/服务器错误
    const res = error?.response?.data as IResponse | undefined;
    if (res) {
      // 如果后端有返回错误信息，则显示后端信息
      if (!suppress) toast.error(res.msg || '服务器错误，请稍后再试');
      return Promise.reject(res);
    } else {
      // 没有响应数据（如网络中断），显示通用网络错误
      if (!suppress) toast.error('请求失败，请检查网络连接或稍后再试')
      return Promise.reject({
        code: -1,
        msg: '请求失败，请检查网络连接',
        data: null
      } as IResponse);
    }
  }
);

// AI 问答等裸 fetch 接口共用：反代/网关超时可能回 HTML 错误页，
// 直接 res.json() 会抛 "Unexpected token '<'" 这类原始解析错，这里转成可读提示。
export async function readJsonResponse<T = any>(res: Response): Promise<T> {
  const text = await res.text()
  try {
    return JSON.parse(text) as T
  } catch {
    const head = text.trimStart().slice(0, 20).toLowerCase()
    if (head.startsWith('<')) {
      throw new Error(
        `网关返回了 HTML 错误页（HTTP ${res.status}），多为反向代理超时或后端暂不可用，请重试或改用局域网地址访问`,
      )
    }
    throw new Error(`响应不是有效 JSON（HTTP ${res.status}），请稍后重试`)
  }
}

export default request
