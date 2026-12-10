import type { CellValue, ResultSet } from './types'

// 查询结果出图：列类型推断、默认图表配置、作图数据和坐标轴刻度。都是纯函数，界面组件 ResultChart 只负责渲染和交互。

/** 最多画前多少行 */
export const CHART_MAX_ROWS = 500
/** 最多画多少个数值序列 */
export const CHART_MAX_SERIES = 8
/** 饼图最多的类别数 */
export const PIE_MAX_SLICES = 8

export type ChartKind = 'line' | 'bar' | 'pie'

export const CHART_KIND_LABEL: Record<ChartKind, string> = { line: '折线图', bar: '柱状图', pie: '饼图' }

/** 列在作图时的角色：数值、时间、文本，或者全是 NULL */
export type ChartColumnKind = 'number' | 'time' | 'text' | 'empty'

export interface ChartColumn {
  index: number
  name: string
  kind: ChartColumnKind
}

export interface ChartConfig {
  kind: ChartKind
  /** X 轴列的下标；null 表示按行号排列 */
  x: number | null
  /** 序列列（数值列）的下标，按显示顺序 */
  series: number[]
}

export interface ChartSeries {
  column: number
  name: string
  /** 作图用的数值；null 是缺失点（折线在这里断开），不当成 0 */
  values: (number | null)[]
  /** 提示里显示的原始值（大整数保持原样）；缺失为 null */
  raw: (string | null)[]
}

export interface ChartData {
  kind: ChartKind
  /** X 轴列名；按行号排列时为「行号」 */
  xName: string
  /** X 是时间列 */
  xIsTime: boolean
  /** 每一行的 X 标签，保持结果集原有顺序 */
  labels: string[]
  series: ChartSeries[]
  /** 结果超过 CHART_MAX_ROWS 行时为原始行数 */
  rowsTotal?: number
  /** 查询本身在执行时已被截断 */
  queryTruncated: boolean
  /** 饼图不可选时的原因；可选时为 null */
  pieBlocked: string | null
}

export type ChartResult<T> = { ok: true; value: T } | { ok: false; reason: string }

const NUMERIC_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const TEMPORAL_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const TEMPORAL_TYPE_RE = /date|time/i

/** 单元格的数值：number，或整数 / 小数 / 科学计数法形式的字符串（DECIMAL、BIGINT 等）；其余为 null */
export function toNumber(v: CellValue | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!NUMERIC_RE.test(s)) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** 形如 YYYY-MM-DD、YYYY-MM-DD HH:mm:ss 或 ISO 8601 的时间字符串 */
export function isTemporalValue(v: CellValue | undefined): boolean {
  return typeof v === 'string' && TEMPORAL_RE.test(v.trim())
}

/** 推断每一列的角色（只看会被画出来的前 CHART_MAX_ROWS 行） */
export function analyzeColumns(rs: ResultSet): ChartColumn[] {
  const rows = rs.rows.slice(0, CHART_MAX_ROWS)
  return rs.columns.map((c, index) => {
    const values = rows.map((r) => r[index]).filter((v) => v !== null && v !== undefined)
    let kind: ChartColumnKind
    if (values.length === 0) kind = 'empty'
    else if (TEMPORAL_TYPE_RE.test(c.type ?? '') || values.every(isTemporalValue)) kind = 'time'
    else if (values.every((v) => toNumber(v) !== null)) kind = 'number'
    else kind = 'text'
    return { index, name: c.name, kind }
  })
}

/**
 * 默认配置：X 轴优先取第一个时间列，其次第一个文本列；都没有而数值列有两个以上时取第一列数值列，否则按行号。
 * 其余数值列作为序列（最多 CHART_MAX_SERIES 个）。X 是时间时默认折线，否则柱状。
 */
export function inferChartConfig(rs: ResultSet): ChartResult<ChartConfig> {
  if (rs.columns.length === 0 || rs.rows.length === 0) return { ok: false, reason: '结果集没有数据行，无法出图' }
  const cols = analyzeColumns(rs)
  const numbers = cols.filter((c) => c.kind === 'number')
  if (numbers.length === 0) {
    const hasEmpty = cols.some((c) => c.kind === 'empty')
    return {
      ok: false,
      reason: hasEmpty
        ? '没有可作图的数值列（有的列全是 NULL）。图表需要至少一列数字，可以用 COUNT / SUM 等聚合出数值列'
        : '没有数值列。图表需要至少一列数字，可以用 COUNT / SUM 等聚合出数值列'
    }
  }
  const xCol = cols.find((c) => c.kind === 'time') ?? cols.find((c) => c.kind === 'text') ?? (numbers.length >= 2 ? numbers[0] : undefined)
  const x = xCol ? xCol.index : null
  const series = numbers.filter((c) => c.index !== x).slice(0, CHART_MAX_SERIES).map((c) => c.index)
  return { ok: true, value: { kind: xCol?.kind === 'time' ? 'line' : 'bar', x, series } }
}

function labelOf(v: CellValue | undefined): string {
  if (v === null || v === undefined) return '(NULL)'
  return String(v)
}

/** 按配置取出作图数据：超过行数上限只取前 CHART_MAX_ROWS 行；饼图不满足条件时退回柱状图并给出原因 */
export function buildChartData(rs: ResultSet, config: ChartConfig): ChartResult<ChartData> {
  if (rs.columns.length === 0 || rs.rows.length === 0) return { ok: false, reason: '结果集没有数据行，无法出图' }
  const cols = analyzeColumns(rs)
  const seriesCols = config.series.filter((i) => i !== config.x && cols[i]?.kind === 'number').slice(0, CHART_MAX_SERIES)
  if (seriesCols.length === 0) return { ok: false, reason: '请至少选择一个数值列作为序列' }
  const rows = rs.rows.slice(0, CHART_MAX_ROWS)
  const xCol = config.x !== null ? cols[config.x] : undefined
  const labels = rows.map((r, i) => (xCol ? labelOf(r[xCol.index]) : String(i + 1)))
  const series: ChartSeries[] = seriesCols.map((ci) => ({
    column: ci,
    name: cols[ci].name,
    values: rows.map((r) => toNumber(r[ci])),
    raw: rows.map((r) => (r[ci] === null || r[ci] === undefined ? null : String(r[ci]).trim()))
  }))
  if (series.every((s) => s.values.every((v) => v === null))) return { ok: false, reason: '所选数值列全是 NULL，没有可画的数据' }

  const pieBlocked =
    series.length !== 1
      ? '饼图只能有一个数值列'
      : labels.length > PIE_MAX_SLICES
        ? `饼图最多 ${PIE_MAX_SLICES} 个类别，当前有 ${labels.length} 个`
        : series[0].values.some((v) => v !== null && v < 0)
          ? '数值里有负数，不能画饼图'
          : !series[0].values.some((v) => v !== null && v > 0)
            ? '没有大于 0 的数值，不能画饼图'
            : null
  const kind: ChartKind = config.kind === 'pie' && pieBlocked ? 'bar' : config.kind
  return {
    ok: true,
    value: {
      kind,
      xName: xCol ? xCol.name : '行号',
      xIsTime: xCol?.kind === 'time',
      labels,
      series,
      rowsTotal: rs.rows.length > CHART_MAX_ROWS ? rs.rows.length : undefined,
      queryTruncated: rs.truncated,
      pieBlocked
    }
  }
}

export interface Ticks {
  min: number
  max: number
  step: number
  ticks: number[]
}

/** 「好看」的步长：1、2、5 乘以 10 的整数次幂 */
function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(raw)))
  const f = raw / p
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p
}

/**
 * 坐标轴刻度：把 [min, max] 扩展到步长的整数倍，约 count 段。
 * includeZero 为 true 时（柱状图）范围包含 0。最小值等于最大值时上下各扩一点。
 */
export function niceTicks(min: number, max: number, count = 5, includeZero = false): Ticks {
  // 非有限值，或跨度本身溢出（数据同时含 ±1.7e308）时退回 [0, 1]
  if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(max - min)) {
    min = 0
    max = 1
  }
  if (min > max) [min, max] = [max, min]
  if (includeZero) {
    min = Math.min(0, min)
    max = Math.max(0, max)
  }
  // 只差浮点误差（如 0.1 + 0.2 与 0.3）按相等处理，否则步长会小到刻度全部相同
  if (max - min <= Math.max(Math.abs(max), Math.abs(min)) * 1e-12) max = min
  if (min === max) {
    const d = min === 0 ? 1 : Math.abs(min) / 2
    if (includeZero && min === 0) max = 1
    else if (includeZero && min > 0) min = 0
    else if (includeZero && max < 0) max = 0
    else {
      min -= d
      max += d
    }
  }
  const step = niceStep((max - min) / Math.max(1, count))
  const first = Math.floor(min / step + 1e-9)
  const last = Math.ceil(max / step - 1e-9)
  const ticks: number[] = []
  // 用整数倍乘步长再按有效数字取整，不累加误差，也不受小数位上限影响
  for (let k = first; k <= last && ticks.length < 100; k++) ticks.push(Number((k * step).toPrecision(12)))
  return { min: ticks[0], max: ticks[ticks.length - 1], step, ticks }
}

const COMPACT = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 })

/** 科学计数法：有效数字按数值与步长的比例取，保证相邻刻度可区分 */
function expTick(v: number, step: number, extra = 0): string {
  if (v === 0) return '0'
  const digits = Math.min(15, Math.max(0, Math.ceil(Math.log10(Math.abs(v) / step)) + extra))
  return v.toExponential(digits)
}

/**
 * 单个刻度标签：按步长决定小数位；绝对值达到一百万时用「万 / 亿」缩写；
 * 步长小于 1e-6 或数值大到不适合定点（≥ 1e15）时用科学计数法。
 */
export function formatTick(v: number, step: number): string {
  if (step < 1e-6 || Math.abs(v) >= 1e15) return expTick(v, step)
  if (Math.abs(v) >= 1e6) return COMPACT.format(v)
  const decimals = Math.min(6, Math.max(0, -Math.floor(Math.log10(step))))
  return v.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

/** 一组刻度的标签：先用 formatTick，有重复时退到定点全写，再退到逐步加精度的科学计数法 */
export function formatTicks(ticks: number[], step: number): string[] {
  const unique = (labels: string[]) => new Set(labels).size === labels.length
  const out = ticks.map((t) => formatTick(t, step))
  if (unique(out)) return out
  if (step >= 1e-6) {
    const decimals = Math.min(6, Math.max(0, -Math.floor(Math.log10(step))))
    const plain = ticks.map((t) => t.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }))
    if (unique(plain)) return plain
  }
  for (let extra = 0; extra <= 15; extra++) {
    const exp = ticks.map((t) => expTick(t, step, extra))
    if (unique(exp)) return exp
  }
  return out
}

/**
 * X 轴标签太多时只显示一部分：返回要显示标签的下标（等间隔，包含第一个）。
 * maxLabels 由可用宽度决定。
 */
export function sampleLabelIndexes(n: number, maxLabels: number): number[] {
  if (n <= 0) return []
  const every = Math.max(1, Math.ceil(n / Math.max(1, maxLabels)))
  const out: number[] = []
  for (let i = 0; i < n; i += every) out.push(i)
  return out
}

/** XML 1.0 不允许的控制字符（制表、换行、回车除外）换成 U+FFFD，否则导出时序列化出的 SVG 无法解码 */
export function xmlSafeText(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '\ufffd')
}
