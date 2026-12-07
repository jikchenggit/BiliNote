import { useEffect, useMemo, useState } from 'react'
import { Network, ZoomIn, ZoomOut, RotateCcw } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  fetchKnowledgeGraph,
  type KnowledgeGraphNode,
  type KnowledgeGraphResponse,
} from '@/services/learning'

interface KnowledgeGraphViewProps {
  course?: string
  onOpenWikiPage?: (path: string, course?: string) => void
}

const MASTERY_STYLE: Record<
  KnowledgeGraphNode['mastery'],
  { fill: string; stroke: string; label: string }
> = {
  mastered: { fill: '#10b981', stroke: '#059669', label: '已掌握' },
  learning: { fill: '#3b82f6', stroke: '#2563eb', label: '学习中' },
  weak: { fill: '#ef4444', stroke: '#dc2626', label: '薄弱待补强' },
  unknown: { fill: '#94a3b8', stroke: '#64748b', label: '未测' },
}

export function KnowledgeGraphView({
  course = 'kcsm',
  onOpenWikiPage,
}: KnowledgeGraphViewProps) {
  const [data, setData] = useState<KnowledgeGraphResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [filterMastery, setFilterMastery] = useState<'all' | KnowledgeGraphNode['mastery']>('all')
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState<{ sx: number; sy: number; px: number; py: number } | null>(null)

  useEffect(() => {
    setLoading(true)
    fetchKnowledgeGraph(course)
      .then(setData)
      .catch(e => toast.error(e instanceof Error ? e.message : '加载知识图谱失败'))
      .finally(() => setLoading(false))
  }, [course])

  const visibleNodes = useMemo(() => {
    if (!data) return []
    const list =
      filterMastery === 'all'
        ? data.nodes
        : data.nodes.filter(n => n.mastery === filterMastery)
    return list.slice(0, 120)
  }, [data, filterMastery])

  // 轻量环形 + 度中心分层布局（确定性坐标，零外部依赖）
  const positions = useMemo(() => {
    const map: Record<string, { x: number; y: number }> = {}
    const sorted = [...visibleNodes].sort((a, b) => b.degree - a.degree)
    const cx = 460
    const cy = 280
    sorted.forEach((node, idx) => {
      if (idx === 0 && sorted.length > 3) {
        map[node.id] = { x: cx, y: cy }
        return
      }
      const ring = idx < 12 ? 1 : idx < 36 ? 2 : 3
      const radius = ring === 1 ? 130 : ring === 2 ? 230 : 320
      const angle = (idx * 2.399963) % (Math.PI * 2) // 黄金角分布减少重叠
      map[node.id] = {
        x: cx + Math.cos(angle) * radius,
        y: cy + Math.sin(angle) * (radius * 0.78),
      }
    })
    return map
  }, [visibleNodes])

  const visibleEdges = useMemo(() => {
    if (!data) return []
    return data.edges.filter(e => positions[e.source] && positions[e.target])
  }, [data, positions])

  return (
    <div className="flex h-full flex-col bg-background">
      {/* 顶栏图例与筛选 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1.5 font-semibold text-foreground">
            <Network className="h-4 w-4 text-primary" />
            <span>课程知识图谱（{course}）</span>
          </span>
          {data && (
            <span className="text-[11px] text-muted-foreground">
              {data.stats.total_nodes} 个词条 · {data.stats.total_edges} 条双链
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilterMastery('all')}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              filterMastery === 'all' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
            }`}
          >
            全部
          </button>
          {(['mastered', 'learning', 'weak', 'unknown'] as const).map(key => (
            <button
              key={key}
              type="button"
              onClick={() => setFilterMastery(key)}
              className={`flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                filterMastery === key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
              }`}
            >
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: MASTERY_STYLE[key].fill }}
              />
              <span>
                {MASTERY_STYLE[key].label}
                {data ? ` (${data.stats[key]})` : ''}
              </span>
            </button>
          ))}

          <div className="ml-2 flex items-center gap-1 border-l border-border pl-2">
            <button
              type="button"
              onClick={() => setZoom(z => Math.min(2.2, Number((z + 0.2).toFixed(1))))}
              className="rounded p-1 text-muted-foreground hover:bg-accent"
              title="放大"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom(z => Math.max(0.5, Number((z - 0.2).toFixed(1))))}
              className="rounded p-1 text-muted-foreground hover:bg-accent"
              title="缩小"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
              className="rounded p-1 text-muted-foreground hover:bg-accent"
              title="重置视图"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* SVG 画布 */}
      <div
        className="relative flex-1 overflow-hidden select-none cursor-grab active:cursor-grabbing"
        onMouseDown={e =>
          setDragging({ sx: e.clientX, sy: e.clientY, px: pan.x, py: pan.y })
        }
        onMouseMove={e => {
          if (!dragging) return
          setPan({
            x: dragging.px + (e.clientX - dragging.sx),
            y: dragging.py + (e.clientY - dragging.sy),
          })
        }}
        onMouseUp={() => setDragging(null)}
        onMouseLeave={() => setDragging(null)}
        onWheel={e => {
          e.preventDefault()
          const delta = e.deltaY < 0 ? 0.1 : -0.1
          setZoom(z => Math.min(2.4, Math.max(0.4, Number((z + delta).toFixed(2)))))
        }}
      >
        {loading ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            正在构建知识图谱…
          </div>
        ) : visibleNodes.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            当前课程暂无 Wiki 词条节点
          </div>
        ) : (
          <svg className="h-full w-full" viewBox="0 0 920 560">
            <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
              {visibleEdges.map((edge, idx) => {
                const p1 = positions[edge.source]
                const p2 = positions[edge.target]
                const highlighted =
                  hoverId !== null && (edge.source === hoverId || edge.target === hoverId)
                return (
                  <line
                    key={`${edge.source}-${edge.target}-${idx}`}
                    x1={p1.x}
                    y1={p1.y}
                    x2={p2.x}
                    y2={p2.y}
                    stroke={highlighted ? '#8b5cf6' : '#cbd5e1'}
                    strokeOpacity={hoverId && !highlighted ? 0.2 : highlighted ? 0.95 : 0.55}
                    strokeWidth={highlighted ? 2 : 1}
                  />
                )
              })}

              {visibleNodes.map(node => {
                const pos = positions[node.id]
                const style = MASTERY_STYLE[node.mastery]
                const r = Math.min(22, 8 + node.degree * 1.5)
                const isHover = hoverId === node.id
                return (
                  <g
                    key={node.id}
                    transform={`translate(${pos.x}, ${pos.y})`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoverId(node.id)}
                    onMouseLeave={() => setHoverId(null)}
                    onClick={e => {
                      e.stopPropagation()
                      onOpenWikiPage?.(node.id, course)
                    }}
                  >
                    <circle
                      r={isHover ? r + 3 : r}
                      fill={style.fill}
                      stroke={style.stroke}
                      strokeWidth={isHover ? 3 : 1.5}
                      fillOpacity={0.9}
                    />
                    <text
                      y={r + 13}
                      textAnchor="middle"
                      className="fill-foreground text-[10px] font-medium pointer-events-none"
                    >
                      {node.title.length > 14 ? `${node.title.slice(0, 14)}…` : node.title}
                    </text>
                  </g>
                )
              })}
            </g>
          </svg>
        )}

        <div className="pointer-events-none absolute bottom-3 left-3 rounded-lg border border-border bg-card/90 px-3 py-1.5 text-[11px] text-muted-foreground shadow-xs">
          滚轮缩放 · 拖拽平移 · 点击节点直达对应 Wiki 词条
        </div>
      </div>
    </div>
  )
}
