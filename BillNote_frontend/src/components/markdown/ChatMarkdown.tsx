import React, { useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import type { InlineCitation } from '@/store/chatStore'

/**
 * AI 对话专用的 Markdown 渲染（现代蓝灰风，区别于 Wiki 的紫色系）。
 *
 * 设计要点：
 * - H2 带主色竖条（呼应「克制高级风」的左侧指示条）
 * - 列表 / 引用 / 行内代码 / 代码块均用主题蓝灰，不用紫色
 * - 支持 GFM 表格、任务列表，以及 LaTeX 数学公式（rehype-katex）
 */

interface ChatMarkdownProps {
  content: string
  className?: string
  citations?: InlineCitation[]
  onCitationClick?: (citation: InlineCitation) => void
}

function renderTextWithCitations(
  node: React.ReactNode,
  citationMap: Map<number, InlineCitation>,
  onCitationClick?: (citation: InlineCitation) => void,
): React.ReactNode {
  if (citationMap.size === 0) return node
  if (typeof node === 'string') {
    const parts = node.split(/(\[\d+\])/g)
    if (parts.length === 1) return node
    return parts.map((part, idx) => {
      const m = /^\[(\d+)\]$/.exec(part)
      if (!m) return part
      const num = Number(m[1])
      const cit = citationMap.get(num)
      if (!cit) return part
      return (
        <button
          key={`cit-${num}-${idx}`}
          type="button"
          title={`${cit.title}${cit.snippet ? `：${cit.snippet}` : ''}`}
          onClick={e => {
            e.stopPropagation()
            onCitationClick?.(cit)
          }}
          className="mx-0.5 inline-flex h-4 min-w-[16px] -translate-y-0.5 items-center justify-center rounded-full bg-violet-100 px-1 text-[10px] font-semibold text-violet-700 transition-colors hover:bg-violet-600 hover:text-white dark:bg-violet-500/20 dark:text-violet-300 dark:hover:bg-violet-500 dark:hover:text-white"
        >
          {num}
        </button>
      )
    })
  }
  if (Array.isArray(node)) {
    return node.map((child, idx) => (
      <React.Fragment key={idx}>
        {renderTextWithCitations(child, citationMap, onCitationClick)}
      </React.Fragment>
    ))
  }
  if (React.isValidElement(node) && (node.props as any)?.children !== undefined) {
    return React.cloneElement(node as React.ReactElement<any>, {
      children: renderTextWithCitations(
        (node.props as any).children,
        citationMap,
        onCitationClick,
      ),
    })
  }
  return node
}

export const ChatMarkdown: React.FC<ChatMarkdownProps> = ({
  content,
  className = '',
  citations,
  onCitationClick,
}) => {
  const citationMap = useMemo(() => {
    const m = new Map<number, InlineCitation>()
    if (Array.isArray(citations)) {
      for (const c of citations) {
        if (c && typeof c.index === 'number') m.set(c.index, c)
      }
    }
    return m
  }, [citations])

  const components = useMemo(
    () => ({
      h1: ({ children, ...props }: any) => (
        <h1 className="mb-3 border-b border-border pb-2 text-lg font-bold tracking-tight text-foreground" {...props}>
          {children}
        </h1>
      ),
      h2: ({ children, ...props }: any) => (
        <h2 className="mt-4 mb-2 flex items-center gap-2 text-[15px] font-semibold text-foreground" {...props}>
          <span className="h-3.5 w-1 shrink-0 rounded-full bg-primary" />
          <span>{children}</span>
        </h2>
      ),
      h3: ({ children, ...props }: any) => (
        <h3 className="mt-3 mb-1.5 text-sm font-semibold text-foreground" {...props}>
          {children}
        </h3>
      ),
      h4: ({ children, ...props }: any) => (
        <h4 className="mt-2.5 mb-1 text-[13px] font-semibold text-foreground" {...props}>
          {children}
        </h4>
      ),
      p: ({ children, ...props }: any) => (
        <p className="my-2 leading-7 text-foreground/90" {...props}>
          {renderTextWithCitations(children, citationMap, onCitationClick)}
        </p>
      ),
      // ordered/depth/index/checked 是 react-markdown 注入的元信息，不能透传给 DOM（React 非布尔属性告警）
      ul: ({ children, ...props }: any) => {
        delete props.ordered
        delete props.depth
        return (
          <ul className="my-2 ml-5 list-disc space-y-1.5 text-foreground/90 [&_li]:pl-1 marker:text-primary" {...props}>
            {children}
          </ul>
        )
      },
      ol: ({ children, ...props }: any) => {
        delete props.ordered
        delete props.depth
        return (
          <ol className="my-2 ml-5 list-decimal space-y-1.5 text-foreground/90 [&_li]:pl-1 marker:text-primary" {...props}>
            {children}
          </ol>
        )
      },
      li: ({ children, ...props }: any) => {
        delete props.ordered
        delete props.index
        delete props.checked
        return (
          <li className="leading-6" {...props}>
            {renderTextWithCitations(children, citationMap, onCitationClick)}
          </li>
        )
      },
      blockquote: ({ children, ...props }: any) => (
        <blockquote
          className="my-2.5 rounded-r-md border-l-4 border-primary/40 bg-primary-light/50 px-3 py-2 text-[13px] text-foreground/80"
          {...props}
        >
          {renderTextWithCitations(children, citationMap, onCitationClick)}
        </blockquote>
      ),
      a: ({ href, children, ...props }: any) => (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-4 hover:text-primary/80"
          {...props}
        >
          {children}
        </a>
      ),
      code: ({ inline, className, children, ...props }: any) => {
        const match = /language-(\w+)/.exec(className || '')
        const codeContent = String(children).replace(/\n$/, '')
        if (!inline && match) {
          return (
            <div className="my-2.5 overflow-hidden rounded-lg border border-border">
              <div className="flex items-center justify-between bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground">
                <span>{match[1].toUpperCase()}</span>
              </div>
              <pre className="overflow-x-auto bg-[#0B0E14] p-3 font-mono text-xs leading-6 text-slate-100">
                <code {...props}>{codeContent}</code>
              </pre>
            </div>
          )
        }
        return (
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-primary" {...props}>
            {children}
          </code>
        )
      },
      table: ({ children, ...props }: any) => (
        <div className="my-3 overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-xs" {...props}>
            {children}
          </table>
        </div>
      ),
      th: ({ children, ...props }: any) => (
        <th className="border-b border-border bg-muted px-2.5 py-1.5 text-left font-semibold text-foreground" {...props}>
          {children}
        </th>
      ),
      td: ({ children, ...props }: any) => (
        <td className="border-b border-border/60 px-2.5 py-1.5 text-foreground/90" {...props}>
          {children}
        </td>
      ),
      hr: ({ ...props }: any) => <hr className="my-3 border-border" {...props} />,
      strong: ({ children, ...props }: any) => (
        <strong className="font-semibold text-foreground" {...props}>
          {children}
        </strong>
      ),
    }),
    [citationMap, onCitationClick],
  )

  return (
    <div className={`chat-markdown ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex as any]}
        components={components as any}
      >
        {content || ''}
      </ReactMarkdown>
    </div>
  )
}

export default ChatMarkdown
