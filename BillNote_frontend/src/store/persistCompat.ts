// zustand persist 兼容 storage：新键优先、缺失读旧键并拷贝；写入双写新旧键。
// 双写保证回滚到旧代码（读 bilinote-* 键）时会话/登录态零丢失；清理期移除。
import { createJSONStorage, type StateStorage } from 'zustand/middleware'
import { legacyKey } from '@/config/brand'

const dualStorage: StateStorage = {
  getItem: (name) => {
    try {
      const cur = localStorage.getItem(name)
      if (cur !== null) return cur
      const old = localStorage.getItem(legacyKey(name))
      if (old !== null) {
        // 一次性拷贝到新键，后续读走新键
        try {
          localStorage.setItem(name, old)
        } catch {
          // ignore quota error on migration copy
        }
        return old
      }
    } catch {
      // ignore storage read error
    }
    return null
  },
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value)
      localStorage.setItem(legacyKey(name), value)
    } catch (e) {
      console.warn('localStorage 写入失败（可能已满）:', e)
    }
  },
  removeItem: (name) => {
    try {
      localStorage.removeItem(name)
      localStorage.removeItem(legacyKey(name))
    } catch {
      // ignore
    }
  },
}

/** 套在 persist({ storage: compatStorage() }) 上 */
export function compatStorage() {
  return createJSONStorage(() => dualStorage)
}