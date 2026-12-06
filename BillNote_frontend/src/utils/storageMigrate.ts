// 旧 localStorage 键一次性幂等拷贝（bilinote-* -> knote-*），不删旧键。
// 必须作为 main.tsx 的第一个 import：zustand persist 在模块加载时读键，
// 裸键（含 onboarded）也须先于任何组件读取完成迁移。
import { ALL_LS_KEYS, legacyKey } from '@/config/brand'

export function migrateLegacyStorage(): void {
  for (const key of ALL_LS_KEYS) {
    try {
      if (localStorage.getItem(key) !== null) continue
      const old = localStorage.getItem(legacyKey(key))
      if (old !== null) localStorage.setItem(key, old)
    } catch {
      // 隐私模式等 localStorage 不可用场景：跳过，不阻塞启动
    }
  }
}

migrateLegacyStorage()