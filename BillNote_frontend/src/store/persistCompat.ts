// zustand persist 兼容 storage：新键优先、缺失读旧键并拷贝；写入双写新旧键。
// 双写保证回滚到旧代码（读 bilinote-* 键）时会话/登录态零丢失；清理期移除。
import { createJSONStorage, type StateStorage } from 'zustand/middleware'
import { legacyKey } from '@/config/brand'

const dualStorage: StateStorage = {
  getItem: (name) => {
    const cur = localStorage.getItem(name)
    if (cur !== null) return cur
    const old = localStorage.getItem(legacyKey(name))
    if (old !== null) {
      // 一次性拷贝到新键，后续读走新键
      localStorage.setItem(name, old)
      return old
    }
    return null
  },
  setItem: (name, value) => {
    localStorage.setItem(name, value)
    localStorage.setItem(legacyKey(name), value)
  },
  removeItem: (name) => {
    localStorage.removeItem(name)
    localStorage.removeItem(legacyKey(name))
  },
}

/** 套在 persist({ storage: compatStorage() }) 上 */
export function compatStorage() {
  return createJSONStorage(() => dualStorage)
}