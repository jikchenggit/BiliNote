import request from '@/utils/request'

export interface SysHealth {
  backend: 'ok' | 'error'
  ffmpeg: 'ok' | 'missing'
  db: 'ok' | 'error'
  whisper_model: {
    /** 当前选中的模型 size，例如 'tiny' / 'base' / 'large-v3' */
    size: string | null
    /** 转写器类型 */
    type: string | null
    /** 是否已完整下载到本地（仅本地引擎有意义） */
    downloaded: boolean
    /** 是否实际检查过 —— 在线引擎跳过检查时为 false */
    checked: boolean
  }
  /** 当前后端进程的引导标识；重启后会变化，用于确认「新进程真的起来了」 */
  boot_id?: string
  /** 当前后端进程启动时间 */
  boot_time?: string
}

/** 详细健康状态：用于设置页 / 启动诊断。后端始终返回 200，按字段判断各项。 */
export const getSysHealth = async (): Promise<SysHealth> => {
  return await request.get('/sys_health')
}

/** 保留旧 systemCheck 函数名（App.tsx 启动时仍调用），返回值同 getSysHealth。 */
export const systemCheck = getSysHealth

export interface DeployStatus {
  backend: {
    status: string
    port: number
  }
  cuda: {
    available: boolean
    /** 新增：torch 是否安装。轻量部署没装 torch 时为 false，避免误判为 CUDA 故障 */
    torch_installed?: boolean
    version: string | null
    gpu_name: string | null
  }
  whisper: {
    model_size: string
    transcriber_type: string
    /** 新增：模型是否已完整下载（fast-whisper 看 model.bin / mlx 看 config.json） */
    downloaded: boolean
  }
  ffmpeg: {
    available: boolean
  }
}

export const getDeployStatus = async (): Promise<DeployStatus> => {
  return await request.get('/deploy_status')
}

export interface RestartResult {
  /** 重启前保存断点的未完成任务数 */
  videoSaved: number
  wikiSaved: number
  /** 重启方式：supervisor（Docker/supervisord）/ systemd / standalone */
  mode: string
  /** 前端 dev 进程重启结果：restarting / not_detected（静态托管）/ unsupported / failed */
  frontendStatus: string
  /** 前端页面源是否重新可达（仅 frontendStatus=restarting 时轮询） */
  frontendReady: boolean
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 轮询页面源（vite dev / nginx）直到重新可达，用于确认前端进程重启完成 */
async function waitFrontendOrigin(timeoutMs = 30000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(window.location.origin, { cache: 'no-store' })
      if (res.ok) return true
    } catch {
      // 前端重启中连接拒绝属正常现象，继续轮询
    }
    await sleep(1000)
  }
  return false
}

/**
 * 重启前后端服务并等待新进程就绪。
 *
 * 关键点：旧进程退出前仍可能应答 `/api/sys_health`，只判断 HTTP 200 会把「旧进程还没断气」
 * 当成「已就绪」。因此先取当前进程的 `boot_id`，轮询到 **boot_id 变化** 才认为后端重启完成；
 * 若后端报告前端 dev 进程也在重启（frontend.status=restarting），再轮询页面源可达。
 * 后端在重启前已把未完成任务的断点落盘，新进程启动会自动续跑。
 */
export async function restartBackendService(
  apiBase: string,
  authHeaders: Record<string, string>,
  options?: { timeoutMs?: number },
): Promise<RestartResult> {
  const res = await fetch(`${apiBase}/api/admin/system/restart`, {
    method: 'POST',
    headers: { ...authHeaders },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data?.detail || data?.msg || `重启服务失败 (${res.status})`)
  }

  const videoSaved = Number(data?.recovered_saved?.video || 0)
  const wikiSaved = Number(data?.recovered_saved?.wiki || 0)
  const mode = String(data?.mode || '')
  const frontendStatus = String(data?.frontend?.status || '')
  const previousBootId = String(data?.boot_id || '')

  // 给旧进程留出退出时间，避免第一次轮询打到还没断气的旧进程
  await sleep(1500)

  const deadline = Date.now() + (options?.timeoutMs ?? 60000)
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${apiBase}/api/sys_health`, { cache: 'no-store' })
      if (health.ok) {
        const payload = await health.json().catch(() => null)
        const bootId = String(payload?.data?.boot_id || '')
        // 老版本后端没有 boot_id 时退化为「只要能应答就算就绪」
        if (!previousBootId || (bootId && bootId !== previousBootId)) {
          const frontendReady = frontendStatus === 'restarting' ? await waitFrontendOrigin() : true
          return { videoSaved, wikiSaved, mode, frontendStatus, frontendReady }
        }
      }
    } catch {
      // 重启中连接拒绝属正常现象，继续轮询
    }
    await sleep(1000)
  }

  throw new Error('服务重启超时，请检查容器或终端日志')
}
