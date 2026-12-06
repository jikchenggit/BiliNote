// Knote 品牌单源（前端）：应用名与 localStorage 键新旧映射统一从这里取。
// 旧键 bilinote-* 在兼容期保留双写/拷贝（见 store/persistCompat.ts 与 utils/storageMigrate.ts），
// 清理期（≥2 周观察后）移除兼容层时只需删掉 legacyKey 相关逻辑。
export const APP_NAME = 'Knote'
export const LEGACY_APP_NAME = 'BiliNote'

// 仓库地址单源：本项目 fork 后的真实 remote（仓库目录名 BiliNote 为历史沿用）
export const REPO_URL = 'https://github.com/jikchenggit/BiliNote'
export const REPO_GIT_URL = REPO_URL + '.git'
// 上游开源项目：仅用于关于页 MIT 致谢行，勿在其他 UI 使用
export const UPSTREAM_REPO_URL = 'https://github.com/JefferyHcool/BiliNote'

export const LS_PREFIX = 'knote-'
export const LEGACY_LS_PREFIX = 'bilinote-'

/** 新键 -> 旧键（兼容期双写/回滚读旧键用） */
export function legacyKey(key: string): string {
  return key.startsWith(LS_PREFIX) ? LEGACY_LS_PREFIX + key.slice(LS_PREFIX.length) : key
}

/** zustand persist 键（4 个 store） */
export const PERSIST_KEYS = {
  auth: 'knote-auth-storage',
  course: 'knote-course-storage',
  chat: 'knote-chat-storage',
  notifications: 'knote-notifications-storage',
} as const

/** 裸 localStorage 键（组件直读直写），迁移清单必须全覆盖 */
export const BARE_LS_KEYS = [
  'knote-nav-course-group-collapsed',
  'knote-nav-course-collapsed-ids',
  'knote-left-drawer-width',
  'knote-nav-collapsed',
  'knote-nav-width',
  'knote-history-collapsed',
  'knote-continuous-play',
  'knote-onboarded',
  'knote-wiki-collapsed-folders',
  'knote-auto-ingested-tasks',
  'knote-transcript-refresh-v1',
  'knote-noteform-defaults',
  'knote-mindmap-detail-level',
  'knote-theme',
] as const

/** 全部需要迁移的键（persist + 裸键） */
export const ALL_LS_KEYS: string[] = [...Object.values(PERSIST_KEYS), ...BARE_LS_KEYS]