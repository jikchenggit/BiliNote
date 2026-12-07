export function extractMarkdownText(
  md: string | Array<{ content?: string }> | null | undefined,
): string {
  if (typeof md === 'string') return md.trim()
  if (Array.isArray(md) && md.length > 0) {
    for (let i = md.length - 1; i >= 0; i--) {
      const c = md[i]?.content
      if (typeof c === 'string' && c.trim()) return c.trim()
    }
  }
  return ''
}
