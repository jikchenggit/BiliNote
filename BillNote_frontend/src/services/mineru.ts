import request from '@/utils/request'

export interface MineruConfig {
  enabled: boolean
  api_token: string
  model_version: string
  api_base: string
  /** online = mineru.net 在线 API；local = 局域网自建 MinerU 服务（v1 协议，无配额） */
  mode: 'online' | 'local'
  local_base_url: string
  local_tier: string
  available_versions?: string[]
  available_tiers?: string[]
}

export const getMineruConfig = async (): Promise<MineruConfig> => {
  return await request.get('/mineru_config')
}

export const updateMineruConfig = async (data: {
  enabled: boolean
  api_token?: string
  model_version?: string
  mode?: 'online' | 'local'
  local_base_url?: string
  local_tier?: string
}): Promise<MineruConfig> => {
  return await request.post('/mineru_config', data)
}

export const testMineruConnection = async (): Promise<{ ok: boolean; version?: string }> => {
  // 后端向 MinerU（在线验 token / 本地探活）验证，可能超过默认 10s，放宽到 30s
  return await request.post('/mineru_config/test', undefined, { timeout: 30000 })
}