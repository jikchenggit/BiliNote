import React, { useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * Wiki / AI 问答共用的 Markdown 渲染。
 *
 * 之所以抽出来：Wiki 页和「AI 对话」以前各用一套排版（一边自定义 mdComponents、
 * 一边通用 prose），看起来完全不像同一个系统。这里统一成 Wiki 的样式：
 * H2 带紫色竖条、引用紫边、代码块深底、表格描边。
 *
 * 字号通过 `className` 控制（Wiki 页 14px、AI 对话框 13px），
 * 其余样式保持一致。
 */

/** `[[slug]]` / `[[slug|显示名]]` → 可点击的 Markdown 链接 */
export function transformWikilinks(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`]*`)/g)
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      return part.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_m, rawSlug, rawAlias) => {
        const slug = String(rawSlug).trim()
        const label = String(rawAlias || rawSlug).trim()
        return `[${label}](#wikilink:${encodeURIComponent(slug)})`
      })
    })
    .join('')
}

interface WikiMarkdownProps {
  content: string
  className?: string
  /** 某个 wikilink 目标是否存在（决定正常/灰色样式） */
  linkExists?: (target: string) => boolean
  /** 点击 wikilink 目标（通常是打开词条） */
  onLinkClick?: (target: string) => void
}

export const WikiMarkdown: React.FC<WikiMarkdownProps> = ({
  content,
  className = '',
  linkExists,
  onLinkClick,
}) => {
  const components = useMemo(
    () => ({
      a: ({ href, children, ...props }: any) => {
        if (href && href.startsWith('#wikilink:')) {
          const target = decodeURIComponent(href.slice('#wikilink:'.length))
          const exists = linkExists ? linkExists(target) : false
          // 没有提供跳转回调时降级成普通文本，避免出现点了没反应的按钮
          if (!onLinkClick) {
            return <span className="text-violet-700 dark:text-violet-400">{children}</span>
          }
          return (
            <button
              type="button"
              onClick={() => onLinkClick(target)}
              title={exists ? `跳转到词条：${target}` : `词条尚未创建：${target}`}
              className={
                exists
                  ? 'mx-0.5 inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-violet-700 dark:text-violet-400 underline decoration-violet-300 underline-offset-4 transition-colors hover:bg-violet-50 dark:hover:bg-violet-500/10 hover:text-violet-900 dark:hover:text-violet-300'
                  : 'mx-0.5 inline-flex items-center rounded px-1 py-0.5 text-slate-400 dark:text-muted-foreground underline decoration-dashed decoration-slate-300 underline-offset-4 hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-600 dark:hover:text-muted-foreground'
              }
            >
              {children}
            </button>
          )
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-violet-600 dark:text-violet-400 underline underline-offset-4 hover:text-violet-800 dark:hover:text-violet-400"
            {...props}
          >
            {children}
          </a>
        )
      },
      h1: ({ children, ...props }: any) => (
        <h1 className="mb-3 border-b border-slate-200 dark:border-border pb-2 text-xl font-bold tracking-tight text-slate-900 dark:text-foreground" {...props}>
          {children}
        </h1>
      ),
      h2: ({ children, ...props }: any) => (
        <h2 className="mt-5 mb-2.5 flex items-center gap-2 border-b border-slate-100 dark:border-border pb-1 text-base font-semibold text-slate-800 dark:text-foreground" {...props}>
          <span className="h-3.5 w-1 rounded-full bg-violet-500" />
          <span>{children}</span>
        </h2>
      ),
      h3: ({ children, ...props }: any) => (
        <h3 className="mt-4 mb-1.5 text-sm font-semibold text-slate-800 dark:text-foreground" {...props}>
          {children}
        </h3>
      ),
      p: ({ children, ...props }: any) => (
        <p className="my-2 leading-7 text-slate-700 dark:text-foreground" {...props}>
          {children}
        </p>
      ),
      // ordered/depth 是 react-markdown 注入的元信息，不能透传给 DOM（React 非布尔属性告警）
      ul: ({ children, ...props }: any) => {
        delete props.ordered
        delete props.depth
        return (
          <ul className="my-2.5 ml-5 list-disc space-y-1.5 text-slate-700 dark:text-foreground" {...props}>
            {children}
          </ul>
        )
      },
      ol: ({ children, ...props }: any) => {
        delete props.ordered
        delete props.depth
        return (
          <ol className="my-2.5 ml-5 list-decimal space-y-1.5 text-slate-700 dark:text-foreground" {...props}>
            {children}
          </ol>
        )
      },
      blockquote: ({ children, ...props }: any) => (
        <blockquote
          className="my-2.5 rounded-r-md border-l-4 border-violet-400 bg-violet-50/60 dark:bg-violet-500/10 px-3 py-2 text-xs text-slate-700 dark:text-foreground"
          {...props}
        >
          {children}
        </blockquote>
      ),
      code: ({ inline, children, ...props }: any) =>
        inline ? (
          <code className="rounded bg-slate-100 dark:bg-muted px-1.5 py-0.5 font-mono text-xs text-violet-700 dark:text-violet-400" {...props}>
            {children}
          </code>
        ) : (
          <pre className="my-2.5 overflow-x-auto rounded-lg border border-slate-200 dark:border-border bg-slate-900 p-3 font-mono text-xs leading-6 text-slate-100">
            <code {...props}>{children}</code>
          </pre>
        ),
      table: ({ children, ...props }: any) => (
        <div className="my-3 overflow-x-auto rounded-lg border border-slate-200 dark:border-border">
          <table className="w-full border-collapse text-xs" {...props}>
            {children}
          </table>
        </div>
      ),
      th: ({ children, ...props }: any) => (
        <th className="border-b border-slate-200 dark:border-border bg-slate-50 dark:bg-background px-2.5 py-1.5 text-left font-semibold text-slate-700 dark:text-foreground" {...props}>
          {children}
        </th>
      ),
      td: ({ children, ...props }: any) => (
        <td className="border-b border-slate-100 dark:border-border px-2.5 py-1.5 text-slate-700 dark:text-foreground" {...props}>
          {children}
        </td>
      ),
    }),
    [linkExists, onLinkClick],
  )

  const rendered = useMemo(() => transformWikilinks(content || ''), [content])

  return (
    <div className={`wiki-markdown ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components as any}>
        {rendered}
      </ReactMarkdown>
    </div>
  )
}

export default WikiMarkdown
