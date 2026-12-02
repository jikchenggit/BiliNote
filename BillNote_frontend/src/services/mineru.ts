import request from '@/utils/request'

export interface MineruConfig {
  enabled: boolean
  api_token: string
  model_version: string
  api_base: string
  available_versions?: string[]
}

export const getMineruConfig = async (): Promise<MineruConfig> => {
  return await request.get('/mineru_config')
}

export const updateMineruConfig = async (data: {
  enabled: boolean
  api_token?: string
  model_version?: string
}): Promise<MineruConfig> => {
  return await request.post('/mineru_config', data)
}

export const testMineruConnection = async (): Promise<{ ok: boolean }> => {
  // 后端向 mineru.net 验证 token，可能超过默认 10s，放宽到 30s
  return await request.post('/mineru_config/test', undefined, { timeout: 30000 })
}