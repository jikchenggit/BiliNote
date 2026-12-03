/**
 * 模型思考块剥离（与后端 app/utils/thinking.py 同口径）。
 * 浏览器本地任务缓存可能存有带 think 前缀的旧副本，迁移与写入时统一剥离。
 * 三种形态：成对思考块、孤儿闭合标签前缀（只有闭合没有开标签）、未闭合开标签到文末。
 */
const THINKING_RE = /<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?<\/\1>/gi
const UNCLOSED_OPEN_RE = /<(?:think|thinking|reasoning|thought)\b[^>]*>[\s\S]*$/i
const OPEN_RE = /<(?:think|thinking|reasoning|thought)\b[^>]*>/i
const ORPHAN_CLOSE_RE = /^[\s\S]*?<\/(?:think|thinking|reasoning|thought)\s*>/i

export function stripThinking(text: string): string {
  if (!text) return ''
  let cleaned = text.replace(THINKING_RE, '')
  cleaned = cleaned.replace(UNCLOSED_OPEN_RE, '')
  // 孤儿闭合标签只在「全文没有任何开标签」时成立，避免误伤含开标签的截断场景
  if (!OPEN_RE.test(cleaned)) {
    cleaned = cleaned.replace(ORPHAN_CLOSE_RE, '')
  }
  return cleaned.trim()
}

/** 笔记 markdown 字段：字符串直接剥离；多版本数组逐条剥离 content。 */
export function cleanNoteMarkdown<T extends { content: string }>(md: string | T[]): string | T[] {
  if (typeof md === 'string') return stripThinking(md)
  if (Array.isArray(md)) return md.map(v => ({ ...v, content: stripThinking(v.content || '') }))
  return md
}