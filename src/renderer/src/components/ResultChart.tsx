import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BarChart3, ChartLine, ChartPie, Copy, ImageDown } from 'lucide-react'
import type { ResultSet } from '@shared/types'
import {
  CHART_KIND_LABEL,
  CHART_MAX_ROWS,
  CHART_MAX_SERIES,
  analyzeColumns,
  buildChartData,
  formatTicks,
  inferChartConfig,
  niceTicks,
  sampleLabelIndexes,
  type ChartConfig,
  type ChartData,
  type ChartKind,
  xmlSafeText
} from '@shared/chart'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'

// 查询结果的图表视图：折线 / 柱状 / 饼图，SVG 手写。推断和刻度计算在 @shared/chart，这里只管渲染和交互。

/** 序列色：中等明度，浅色和深色背景下都看得清，相邻两色色相差得开 */
export const SERIES_COLORS = ['#3b82f6', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16']

const FONT_SIZE = 11
const KIND_ICON: Record<ChartKind, ReactNode> = {
  line: <ChartLine size={12} />,
  bar: <BarChart3 size={12} />,
  pie: <ChartPie size={12} />
}

/** 估算文字宽度：中日韩字符按一个字号，其余按 0.62 个字号 */
function textWidth(s: string, size = FONT_SIZE): number {
  let w = 0
  for (const ch of s) w += /[⺀-鿿가-힯＀-￯]/.test(ch) ? size : size * 0.62
  return w
}

function clip(s: string, maxWidth: number): string {
  if (textWidth(s) <= maxWidth) return s
  let out = ''
  for (const ch of s) {
    if (textWidth(out + ch + '…') > maxWidth) break
    out += ch
  }
  return out + '…'
}

interface Hover {
  /** 类别（行）下标 */
  index: number
  x: number
  y: number
}

export function ResultChart({ resultSet, height }: { resultSet: ResultSet; /** 固定高度；不传时填满父容器 */ height?: number }) {
  const columns = useMemo(() => analyzeColumns(resultSet), [resultSet])
  const inferred = useMemo(() => inferChartConfig(resultSet), [resultSet])
  // 用户改过的配置只对当前结果集有效：结果换了就回到自动推断
  const [override, setOverride] = useState<{ rs: ResultSet; config: ChartConfig } | null>(null)
  const config = override?.rs === resultSet ? override.config : inferred.ok ? inferred.value : null
  const built = useMemo(() => (config ? buildChartData(resultSet, config) : null), [resultSet, config])
  const setConfig = (patch: Partial<ChartConfig>) => config && setOverride({ rs: resultSet, config: { ...config, ...patch } })

  const areaRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [hover, setHover] = useState<Hover | null>(null)

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    const measure = () => setSize({ w: Math.floor(el.clientWidth), h: Math.floor(el.clientHeight) })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [inferred.ok])

  if (!inferred.ok || !config) {
    return (
      <div className="chart-view" style={height ? { height } : undefined}>
        <div className="chart-empty muted">无法出图：{inferred.ok ? '' : inferred.reason}</div>
      </div>
    )
  }

  const data = built?.ok ? built.value : null
  const numberCols = columns.filter((c) => c.kind === 'number' && c.index !== config.x)
  const toggleSeries = (i: number) => {
    const on = config.series.includes(i)
    if (!on && config.series.length >= CHART_MAX_SERIES) {
      toast(`最多同时画 ${CHART_MAX_SERIES} 个序列`, 'error')
      return
    }
    // 保持列在结果集里的顺序
    setConfig({ series: on ? config.series.filter((x) => x !== i) : [...config.series, i].sort((a, b) => a - b) })
  }

  const exportPng = async () => {
    try {
      const png = await chartPng(svgRef.current)
      const path = await api.ui.saveBinaryFile({ defaultName: 'chart.png', data: png, filters: [{ name: 'PNG 图片', extensions: ['png'] }] })
      if (path) toast('已导出图表', 'success')
    } catch (e) {
      toast(`导出失败：${errMsg(e)}`, 'error')
    }
  }
  const copyPng = async () => {
    try {
      await api.ui.copyImage(await chartPng(svgRef.current))
      toast('已复制图表', 'success')
    } catch (e) {
      toast(`复制失败：${errMsg(e)}`, 'error')
    }
  }

  const notes: string[] = []
  if (data?.rowsTotal) notes.push(`只画了前 ${CHART_MAX_ROWS} 行（共 ${data.rowsTotal} 行）`)
  if (data?.queryTruncated) notes.push('查询结果已被截断')
  if (data && config.kind === 'pie' && data.kind !== 'pie' && data.pieBlocked) notes.push(`${data.pieBlocked}，已改用柱状图`)

  return (
    <div className="chart-view" style={height ? { height } : undefined}>
      <div className="chart-controls">
        <div className="segmented">
          {(['line', 'bar', 'pie'] as ChartKind[]).map((k) => {
            const blocked = k === 'pie' && data?.pieBlocked
            return (
              <button
                key={k}
                className={data?.kind === k ? 'on' : ''}
                disabled={!!blocked}
                title={blocked ? `不能画饼图：${blocked}` : CHART_KIND_LABEL[k]}
                onClick={() => setConfig({ kind: k })}
              >
                {KIND_ICON[k]} {CHART_KIND_LABEL[k]}
              </button>
            )
          })}
        </div>
        <label className="chart-field">
          <span>X 轴</span>
          <select
            className="select"
            value={config.x ?? ''}
            onChange={(e) => {
              const x = e.target.value === '' ? null : Number(e.target.value)
              setConfig({ x, series: config.series.filter((i) => i !== x) })
            }}
          >
            <option value="">行号</option>
            {columns
              .filter((c) => c.kind !== 'empty')
              .map((c) => (
                <option key={c.index} value={c.index}>
                  {c.name}
                </option>
              ))}
          </select>
        </label>
        <div className="chart-field chart-series" title={`序列（数值列），最多 ${CHART_MAX_SERIES} 个`}>
          <span>序列</span>
          {numberCols.length === 0 && <span className="faint">没有可选的数值列</span>}
          {numberCols.map((c) => {
            const pos = config.series.indexOf(c.index)
            return (
              <button key={c.index} className={`chart-chip ${pos >= 0 ? 'on' : ''}`} onClick={() => toggleSeries(c.index)} title={c.name}>
                {pos >= 0 && <i style={{ background: SERIES_COLORS[pos % SERIES_COLORS.length] }} />}
                {c.name}
              </button>
            )
          })}
        </div>
        <span style={{ flex: 1 }} />
        <button className="icon-btn" title="导出 PNG" disabled={!data} onClick={() => void exportPng()}>
          <ImageDown size={14} />
        </button>
        <button className="icon-btn" title="复制图表到剪贴板" disabled={!data} onClick={() => void copyPng()}>
          <Copy size={14} />
        </button>
      </div>
      {notes.length > 0 && <div className="chart-note faint">{notes.join('；')}</div>}
      <div ref={areaRef} className="chart-area" onMouseLeave={() => setHover(null)}>
        {!data ? (
          <div className="chart-empty muted">无法出图：{built && !built.ok ? built.reason : ''}</div>
        ) : (
          size.w > 40 &&
          size.h > 40 && (
            <>
              <svg
                ref={svgRef}
                className="chart-svg"
                width={size.w}
                height={size.h}
                viewBox={`0 0 ${size.w} ${size.h}`}
                fontSize={FONT_SIZE}
                onMouseMove={(e) => {
                  if (!hover) return
                  const r = areaRef.current!.getBoundingClientRect()
                  setHover({ ...hover, x: e.clientX - r.left, y: e.clientY - r.top })
                }}
              >
                {data.kind === 'pie' ? (
                  <PieChart data={data} w={size.w} h={size.h} hover={hover} onHover={(i, e) => setHover(i === null ? null : pointer(areaRef.current, i, e))} />
                ) : (
                  <XYChart data={data} w={size.w} h={size.h} hover={hover} onHover={(i, e) => setHover(i === null ? null : pointer(areaRef.current, i, e))} />
                )}
              </svg>
              {hover && <Tooltip data={data} hover={hover} w={size.w} h={size.h} />}
            </>
          )
        )}
      </div>
    </div>
  )
}

function pointer(area: HTMLElement | null, index: number, e: React.MouseEvent): Hover {
  const r = area?.getBoundingClientRect()
  return { index, x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) }
}

// ---------------- 悬停提示 ----------------

function Tooltip({ data, hover, w, h }: { data: ChartData; hover: Hover; w: number; h: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const top = Math.max(4, hover.y - 10)
  // 靠近图表底部时上移，不让下半截被图表区裁掉
  useLayoutEffect(() => {
    const el = ref.current
    if (el) el.style.top = `${Math.max(4, Math.min(top, h - el.offsetHeight - 4))}px`
  })
  const i = hover.index
  const total = data.kind === 'pie' ? data.series[0].values.reduce<number>((a, v) => a + (v ?? 0), 0) : 0
  const left = hover.x + 14 + 220 > w ? Math.max(4, hover.x - 14 - 220) : hover.x + 14
  return (
    <div ref={ref} className="chart-tooltip" style={{ left, top }}>
      <div className="chart-tooltip-head">
        {data.xName}：{data.labels[i]}
      </div>
      {data.series.map((s, k) => (
        <div key={s.column} className="chart-tooltip-row">
          <i style={{ background: data.kind === 'pie' ? SERIES_COLORS[i % SERIES_COLORS.length] : SERIES_COLORS[k % SERIES_COLORS.length] }} />
          <span className="name">{s.name}</span>
          <span className="value">
            {s.raw[i] ?? 'NULL'}
            {data.kind === 'pie' && total > 0 && s.values[i] !== null ? `（${((s.values[i]! / total) * 100).toFixed(1)}%）` : ''}
          </span>
        </div>
      ))}
    </div>
  )
}

// ---------------- 图例 ----------------

interface LegendItem {
  label: string
  color: string
}

/** 图例按行排布，返回各项位置和占用的高度 */
function layoutLegend(items: LegendItem[], width: number, maxItemWidth: number) {
  const out: Array<LegendItem & { x: number; y: number; text: string }> = []
  let x = 0
  let y = 0
  for (const it of items) {
    const text = clip(it.label, maxItemWidth)
    const iw = 14 + textWidth(text) + 14
    if (x > 0 && x + iw > width) {
      x = 0
      y += 16
    }
    out.push({ ...it, text, x, y })
    x += iw
  }
  return { items: out, height: items.length ? y + 16 : 0 }
}

function Legend({ items, x0, y0 }: { items: ReturnType<typeof layoutLegend>['items']; x0: number; y0: number }) {
  return (
    <g className="chart-legend">
      {items.map((it, i) => (
        <g key={i} transform={`translate(${x0 + it.x}, ${y0 + it.y})`}>
          <rect x={0} y={2} width={10} height={10} rx={2} style={{ fill: it.color }} />
          <text x={14} y={11} style={{ fill: 'var(--fg)' }}>
            {it.text}
          </text>
        </g>
      ))}
    </g>
  )
}

// ---------------- 折线 / 柱状 ----------------

function XYChart({
  data,
  w,
  h,
  hover,
  onHover
}: {
  data: ChartData
  w: number
  h: number
  hover: Hover | null
  onHover: (i: number | null, e: React.MouseEvent) => void
}) {
  const isBar = data.kind === 'bar'
  const legend = layoutLegend(
    data.series.map((s, k) => ({ label: s.name, color: SERIES_COLORS[k % SERIES_COLORS.length] })),
    w - 16,
    160
  )
  const all = data.series.flatMap((s) => s.values.filter((v): v is number => v !== null))
  const plotTop = 8 + legend.height + 8
  const plotBottom = h - 22
  const ticks = niceTicks(Math.min(...all), Math.max(...all), Math.max(2, Math.min(6, Math.floor((plotBottom - plotTop) / 36))), isBar)
  const tickLabels = formatTicks(ticks.ticks, ticks.step)
  const left = 10 + Math.max(...tickLabels.map((t) => textWidth(t))) + 8
  const right = w - 12
  const plotW = Math.max(10, right - left)
  const plotH = Math.max(10, plotBottom - plotTop)
  const n = data.labels.length
  const band = plotW / n
  const y = (v: number) => plotTop + plotH - ((v - ticks.min) / (ticks.max - ticks.min || 1)) * plotH
  // 折线的点在每个类别的中间；柱子占类别宽度的 80%
  const cx = (i: number) => left + band * (i + 0.5)
  const labelMax = Math.min(140, Math.max(...data.labels.map((l) => textWidth(l))))
  const shown = sampleLabelIndexes(n, Math.max(1, Math.floor(plotW / (labelMax + 12))))
  const labelWidth = Math.max(24, (plotW / Math.max(1, shown.length)) - 8)

  return (
    <g>
      <Legend items={legend.items} x0={8} y0={8} />
      {/* 网格和 Y 轴刻度 */}
      {ticks.ticks.map((t, k) => (
        <g key={k}>
          <line x1={left} x2={right} y1={y(t)} y2={y(t)} style={{ stroke: t === 0 ? 'var(--border-strong)' : 'var(--border)' }} strokeWidth={1} />
          <text x={left - 6} y={y(t) + 4} textAnchor="end" style={{ fill: 'var(--fg-muted)' }}>
            {tickLabels[k]}
          </text>
        </g>
      ))}
      {/* X 轴 */}
      <line x1={left} x2={right} y1={plotBottom} y2={plotBottom} style={{ stroke: 'var(--border-strong)' }} strokeWidth={1} />
      {shown.map((i) => (
        <text key={i} className="chart-xlabel" x={cx(i)} y={plotBottom + 15} textAnchor="middle" style={{ fill: 'var(--fg-muted)' }}>
          {clip(data.labels[i], labelWidth)}
        </text>
      ))}
      {/* 悬停的类别 */}
      {hover && hover.index < n && <rect className="chart-hover" x={left + band * hover.index} y={plotTop} width={band} height={plotH} style={{ fill: 'var(--bg-hover)' }} />}
      {isBar ? (
        <Bars data={data} left={left} band={band} y={y} />
      ) : (
        <Lines data={data} cx={cx} y={y} hoverIndex={hover?.index} />
      )}
      {/* 捕获悬停的透明条带 */}
      <g className="chart-hit">
        {data.labels.map((_, i) => (
          <rect
            key={i}
            x={left + band * i}
            y={plotTop}
            width={band}
            height={plotH}
            style={{ fill: 'transparent' }}
            onMouseEnter={(e) => onHover(i, e)}
            onMouseLeave={(e) => onHover(null, e)}
          />
        ))}
      </g>
    </g>
  )
}

function Bars({ data, left, band, y }: { data: ChartData; left: number; band: number; y: (v: number) => number }) {
  const groupW = band * 0.8
  const barW = groupW / data.series.length
  // 刻度范围总是包含 0，柱子从 0 画起
  const y0 = y(0)
  return (
    <g className="chart-bars">
      {data.series.map((s, k) =>
        s.values.map((v, i) => {
          if (v === null) return null
          const top = Math.min(y(v), y0)
          return (
            <rect
              key={`${k}-${i}`}
              className="chart-bar"
              x={left + band * i + band * 0.1 + barW * k}
              y={top}
              width={Math.max(1, barW - (data.series.length > 1 ? 1 : 0))}
              height={Math.max(v === 0 ? 0 : 1, Math.abs(y(v) - y0))}
              style={{ fill: SERIES_COLORS[k % SERIES_COLORS.length] }}
            />
          )
        })
      )}
    </g>
  )
}

function Lines({ data, cx, y, hoverIndex }: { data: ChartData; cx: (i: number) => number; y: (v: number) => number; hoverIndex?: number }) {
  const dense = data.labels.length > 60
  return (
    <g className="chart-lines">
      {data.series.map((s, k) => {
        const color = SERIES_COLORS[k % SERIES_COLORS.length]
        // 缺失点处断开：每段重新 M
        let d = ''
        let prev = false
        s.values.forEach((v, i) => {
          if (v === null) {
            prev = false
            return
          }
          d += `${prev ? 'L' : 'M'}${cx(i).toFixed(1)},${y(v).toFixed(1)}`
          prev = true
        })
        return (
          <g key={k}>
            <path className="chart-line" d={d} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ fill: 'none', stroke: color }} />
            {s.values.map((v, i) => {
              if (v === null) return null
              // 点少时都画；点多时只画孤立点（前后都缺失）和悬停点
              const isolated = (i === 0 || s.values[i - 1] === null) && (i === s.values.length - 1 || s.values[i + 1] === null)
              if (dense && !isolated && i !== hoverIndex) return null
              return <circle key={i} cx={cx(i)} cy={y(v)} r={i === hoverIndex ? 4 : 2.5} style={{ fill: color, stroke: 'var(--bg)' }} strokeWidth={1} />
            })}
          </g>
        )
      })}
    </g>
  )
}

// ---------------- 饼图 ----------------

function PieChart({
  data,
  w,
  h,
  hover,
  onHover
}: {
  data: ChartData
  w: number
  h: number
  hover: Hover | null
  onHover: (i: number | null, e: React.MouseEvent) => void
}) {
  const values = data.series[0].values.map((v) => (v !== null && v > 0 ? v : 0))
  const total = values.reduce((a, b) => a + b, 0)
  const legendW = Math.min(240, Math.max(120, w * 0.42))
  const sideLegend = w - legendW >= 140
  const r = Math.max(10, Math.min(sideLegend ? w - legendW - 24 : w - 24, sideLegend ? h - 20 : h - 20 - data.labels.length * 16) / 2)
  const cx = sideLegend ? 12 + r : w / 2
  const cy = sideLegend ? h / 2 : 10 + r
  let angle = -Math.PI / 2
  const slices = values.map((v, i) => {
    const a0 = angle
    const a1 = angle + (total > 0 ? (v / total) * Math.PI * 2 : 0)
    angle = a1
    return { i, v, a0, a1 }
  })
  const pt = (a: number, rr: number) => `${(cx + rr * Math.cos(a)).toFixed(2)},${(cy + rr * Math.sin(a)).toFixed(2)}`
  const items = data.labels.map((label, i) => ({
    label: `${label}  ${data.series[0].raw[i] ?? 'NULL'}${total > 0 && values[i] > 0 ? `（${((values[i] / total) * 100).toFixed(1)}%）` : ''}`,
    color: SERIES_COLORS[i % SERIES_COLORS.length]
  }))
  const lx = sideLegend ? cx + r + 20 : 12
  const ly = sideLegend ? Math.max(8, cy - (items.length * 16) / 2) : cy + r + 10
  return (
    <g>
      {slices.map(({ i, v, a0, a1 }) => {
        if (v <= 0) return null
        const color = SERIES_COLORS[i % SERIES_COLORS.length]
        const rr = hover?.index === i ? r + 3 : r
        const common = {
          className: 'chart-slice',
          style: { fill: color, stroke: 'var(--bg)' },
          strokeWidth: 1.5,
          onMouseEnter: (e: React.MouseEvent) => onHover(i, e),
          onMouseLeave: (e: React.MouseEvent) => onHover(null, e)
        }
        // 只有一个扇区时画整圆（弧线起止点重合时 path 画不出来）
        if (a1 - a0 >= Math.PI * 2 - 1e-9) return <circle key={i} cx={cx} cy={cy} r={rr} {...common} />
        const large = a1 - a0 > Math.PI ? 1 : 0
        return <path key={i} d={`M${cx},${cy} L${pt(a0, rr)} A${rr},${rr} 0 ${large} 1 ${pt(a1, rr)} Z`} {...common} />
      })}
      {items.map((it, i) => (
        <g key={i} transform={`translate(${lx}, ${ly + i * 16})`}>
          <rect x={0} y={2} width={10} height={10} rx={2} style={{ fill: it.color }} />
          <text x={14} y={11} style={{ fill: 'var(--fg)' }}>
            {clip(it.label, (sideLegend ? w - lx : w - 24) - 20)}
          </text>
        </g>
      ))}
    </g>
  )
}

// ---------------- 导出 PNG ----------------

const INLINE_PROPS = ['fill', 'stroke', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity', 'font-family', 'font-size', 'font-weight', 'text-anchor']

/**
 * 把图表画成 PNG（2 倍像素密度）：克隆 SVG，把 CSS 变量算出的颜色和字体写死到元素上，
 * 去掉悬停层，再经 canvas 转成 PNG。背景用当前主题的背景色，不透明。
 */
export async function chartPng(svg: SVGSVGElement | null): Promise<Uint8Array> {
  if (!svg) throw new Error('图表还没有画出来')
  const w = svg.clientWidth || Number(svg.getAttribute('width'))
  const h = svg.clientHeight || Number(svg.getAttribute('height'))
  const clone = svg.cloneNode(true) as SVGSVGElement
  const src = [svg, ...Array.from(svg.querySelectorAll('*'))]
  const dst = [clone, ...Array.from(clone.querySelectorAll('*'))]
  src.forEach((el, k) => {
    const cs = getComputedStyle(el)
    const target = dst[k] as SVGElement
    for (const p of INLINE_PROPS) {
      const v = cs.getPropertyValue(p)
      if (v) target.style.setProperty(p, v)
    }
  })
  clone.querySelectorAll('.chart-hit, .chart-hover').forEach((el) => el.remove())
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  clone.setAttribute('width', String(w))
  clone.setAttribute('height', String(h))
  const xml = xmlSafeText(new XMLSerializer().serializeToString(clone))
  const img = new Image()
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
  await img.decode()
  const scale = 2
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布')
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('生成图片失败')
  return new Uint8Array(await blob.arrayBuffer())
}
