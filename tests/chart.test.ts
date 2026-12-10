import { describe, expect, it } from 'vitest'
import {
  CHART_MAX_ROWS,
  CHART_MAX_SERIES,
  analyzeColumns,
  buildChartData,
  formatTick,
  formatTicks,
  inferChartConfig,
  isTemporalValue,
  niceTicks,
  sampleLabelIndexes,
  toNumber,
  type ChartConfig,
  type ChartData,
  type ChartResult,
  xmlSafeText
} from '@shared/chart'
import type { CellValue, ResultSet } from '@shared/types'

const rs = (columns: Array<string | [string, string]>, rows: CellValue[][], truncated = false): ResultSet => ({
  columns: columns.map((c) => (Array.isArray(c) ? { name: c[0], type: c[1] } : { name: c })),
  rows,
  truncated
})

function ok<T>(r: ChartResult<T>): T {
  if (!r.ok) throw new Error(`应能出图：${r.reason}`)
  return r.value
}
const data = (set: ResultSet, config?: ChartConfig): ChartData => ok(buildChartData(set, config ?? ok(inferChartConfig(set))))

describe('数值与时间识别', () => {
  it('number 和整数 / 小数 / 科学计数法字符串都是数值', () => {
    expect(toNumber(12)).toBe(12)
    expect(toNumber('12.50')).toBe(12.5)
    expect(toNumber(' -3 ')).toBe(-3)
    expect(toNumber('1e3')).toBe(1000)
    expect(toNumber('+.5E-2')).toBe(0.005)
    expect(toNumber('12345678901234567890')).toBe(12345678901234567000)
    for (const v of ['', 'abc', '1,000', '12px', '0x10', 'NaN', 'Infinity', '1e', '.', null, true, Number.NaN]) expect(toNumber(v as CellValue)).toBeNull()
  })

  it('日期、日期时间、ISO 8601 是时间值', () => {
    for (const v of ['2026-01-02', '2026-01-02 03:04:05', '2026-01-02T03:04', '2026-01-02T03:04:05.123Z', '2026-01-02T03:04:05+08:00']) expect(isTemporalValue(v)).toBe(true)
    for (const v of ['2026/01/02', '2026-1-2', '20260102', 'x2026-01-02', 20260102, null]) expect(isTemporalValue(v as CellValue)).toBe(false)
  })

  it('列角色：按类型名或取值识别时间，全 NULL 为 empty', () => {
    const cols = analyzeColumns(
      rs(
        ['d', ['created', 'DATETIME'], 'name', 'amount', 'n', 'blank', 'flag'],
        [
          ['2026-01-01', 'whatever', 'a', '10.50', 1, null, true],
          ['2026-01-02', null, 'b', null, 2, null, false]
        ]
      )
    )
    expect(cols.map((c) => c.kind)).toEqual(['time', 'time', 'text', 'number', 'number', 'empty', 'text'])
  })
})

describe('默认图表配置', () => {
  it('时间列作 X，默认折线；其余数值列都是序列', () => {
    const set = rs(['day', 'orders', 'amount'], [
      ['2026-01-01', 3, '12.50'],
      ['2026-01-02', 5, '20.00']
    ])
    expect(ok(inferChartConfig(set))).toEqual({ kind: 'line', x: 0, series: [1, 2] })
    const d = data(set)
    expect(d.xIsTime).toBe(true)
    expect(d.labels).toEqual(['2026-01-01', '2026-01-02'])
    expect(d.series[1]).toMatchObject({ name: 'amount', values: [12.5, 20], raw: ['12.50', '20.00'] })
  })

  it('时间优先于文本；没有时间时取第一个文本列，默认柱状', () => {
    expect(ok(inferChartConfig(rs(['city', 'month', 'n'], [['北京', '2026-01-01', 1]])))).toMatchObject({ kind: 'line', x: 1, series: [2] })
    expect(ok(inferChartConfig(rs(['n', 'city', 'tag'], [[1, '北京', 'x']])))).toEqual({ kind: 'bar', x: 1, series: [0] })
  })

  it('X 保持结果集原有顺序，不重排也不补齐日期', () => {
    const d = data(rs(['day', 'n'], [['2026-01-03', 1], ['2026-01-01', 2], ['2026-01-07', 3]]))
    expect(d.labels).toEqual(['2026-01-03', '2026-01-01', '2026-01-07'])
  })

  it('只有数值列：两列以上时第一列作 X，单列按行号', () => {
    expect(ok(inferChartConfig(rs(['status', 'cnt'], [[0, 5], [1, 7]])))).toEqual({ kind: 'bar', x: 0, series: [1] })
    const single = rs(['amount'], [['1.5'], ['2.5']])
    expect(ok(inferChartConfig(single))).toEqual({ kind: 'bar', x: null, series: [0] })
    expect(data(single)).toMatchObject({ xName: '行号', labels: ['1', '2'] })
  })

  it('单行也能出图', () => {
    const d = data(rs(['city', 'n'], [['北京', 3]]))
    expect(d.labels).toEqual(['北京'])
    expect(d.series[0].values).toEqual([3])
    expect(d.pieBlocked).toBeNull()
  })

  it('序列最多取前 8 个数值列', () => {
    const cols = ['k', ...Array.from({ length: 10 }, (_, i) => `v${i}`)]
    const cfg = ok(inferChartConfig(rs(cols, [['a', ...Array.from({ length: 10 }, (_, i) => i)]])))
    expect(cfg.series).toHaveLength(CHART_MAX_SERIES)
    expect(cfg.series[0]).toBe(1)
  })
})

describe('无法出图时给出原因', () => {
  it('空结果、无数值列、全空列', () => {
    const empty = inferChartConfig(rs(['a'], []))
    expect(empty).toMatchObject({ ok: false, reason: expect.stringContaining('没有数据行') })
    expect(inferChartConfig(rs([], []))).toMatchObject({ ok: false })
    expect(inferChartConfig(rs(['name', 'email'], [['a', 'a@x']]))).toMatchObject({ ok: false, reason: expect.stringContaining('没有数值列') })
    expect(inferChartConfig(rs(['name', 'amount'], [['a', null], ['b', null]]))).toMatchObject({ ok: false, reason: expect.stringContaining('全是 NULL') })
  })

  it('没有选序列，或所选序列全是 NULL', () => {
    const set = rs(['k', 'a', 'b'], [['x', 1, null]])
    expect(buildChartData(set, { kind: 'bar', x: 0, series: [] })).toMatchObject({ ok: false, reason: expect.stringContaining('至少选择一个') })
    // 选了非数值列也视为没有序列
    expect(buildChartData(set, { kind: 'bar', x: 0, series: [0] })).toMatchObject({ ok: false })
  })
})

describe('作图数据', () => {
  it('NULL 是缺失点，不当成 0；大整数提示里保留原始字符串', () => {
    const d = data(rs(['day', 'n'], [['2026-01-01', '9007199254740993'], ['2026-01-02', null], ['2026-01-03', 4]]))
    expect(d.series[0].values).toEqual([9007199254740992, null, 4])
    expect(d.series[0].raw).toEqual(['9007199254740993', null, '4'])
  })

  it('X 列为 NULL 的行标成 (NULL)', () => {
    expect(data(rs(['k', 'n'], [[null, 1], ['a', 2]])).labels).toEqual(['(NULL)', 'a'])
  })

  it('超过行数上限时只取前 500 行并记下总行数', () => {
    const rows = Array.from({ length: CHART_MAX_ROWS + 20 }, (_, i) => [`c${i}`, i] as CellValue[])
    const d = data(rs(['k', 'n'], rows, true))
    expect(d.labels).toHaveLength(CHART_MAX_ROWS)
    expect(d.rowsTotal).toBe(CHART_MAX_ROWS + 20)
    expect(d.queryTruncated).toBe(true)
    expect(data(rs(['k', 'n'], rows.slice(0, 10))).rowsTotal).toBeUndefined()
  })

  it('饼图：单个数值列、不超过 8 个类别、没有负数时才可选；否则退回柱状图', () => {
    const pie = (rows: CellValue[][], series = [1]) => buildChartData(rs(['k', 'a', 'b'], rows), { kind: 'pie', x: 0, series })
    expect(ok(pie([['x', 1, 1], ['y', 2, 2]]))).toMatchObject({ kind: 'pie', pieBlocked: null })
    expect(ok(pie([['x', 1, 1]], [1, 2]))).toMatchObject({ kind: 'bar', pieBlocked: expect.stringContaining('一个数值列') })
    expect(ok(pie(Array.from({ length: 9 }, (_, i) => [`c${i}`, 1, 1])))).toMatchObject({ kind: 'bar', pieBlocked: expect.stringContaining('8 个类别') })
    expect(ok(pie([['x', -1, 1], ['y', 2, 1]]))).toMatchObject({ kind: 'bar', pieBlocked: expect.stringContaining('负数') })
    expect(ok(pie([['x', 0, 1], ['y', null, 1]]))).toMatchObject({ kind: 'bar', pieBlocked: expect.stringContaining('大于 0') })
  })
})

describe('坐标轴刻度', () => {
  it('取 1 / 2 / 5 的步长并覆盖数据范围', () => {
    expect(niceTicks(0, 100)).toEqual({ min: 0, max: 100, step: 20, ticks: [0, 20, 40, 60, 80, 100] })
    const t = niceTicks(3, 97)
    expect(t.min).toBeLessThanOrEqual(3)
    expect(t.max).toBeGreaterThanOrEqual(97)
    expect([1, 2, 5, 10, 20, 50]).toContain(t.step)
    expect(niceTicks(-37, 12).ticks).toEqual([-40, -30, -20, -10, 0, 10, 20])
  })

  it('小数步长不产生浮点误差', () => {
    expect(niceTicks(0.1, 0.35).ticks).toEqual([0.1, 0.15, 0.2, 0.25, 0.3, 0.35])
  })

  it('柱状图包含 0；最大最小相等时扩展范围', () => {
    expect(niceTicks(50, 80, 5, true).min).toBe(0)
    expect(niceTicks(-50, -10, 5, true).max).toBe(0)
    expect(niceTicks(5, 5).ticks.length).toBeGreaterThan(1)
    expect(niceTicks(0, 0, 5, true)).toMatchObject({ min: 0, max: 1 })
    expect(niceTicks(7, 7, 5, true).min).toBe(0)
    expect(niceTicks(Number.NaN, 3).ticks.length).toBeGreaterThan(1)
  })

  it('刻度标签按步长取小数位，大数用万 / 亿缩写', () => {
    expect(formatTick(0.25, 0.05)).toBe('0.25')
    expect(formatTick(20, 20)).toBe('20')
    expect(formatTick(12000, 2000)).toBe('12,000')
    expect(formatTick(1500000, 500000)).toBe('150万')
    expect(formatTick(200000000, 1e8)).toBe('2亿')
  })

  it('最大最小只差浮点误差时按相等处理，不产生重复刻度', () => {
    const t = niceTicks(0.1 + 0.2, 0.3)
    expect(new Set(t.ticks).size).toBe(t.ticks.length)
    expect(t.ticks.length).toBeGreaterThan(1)
    expect(t.ticks.length).toBeLessThan(10)
    expect(t.min).toBeLessThan(0.3)
    expect(t.max).toBeGreaterThan(0.3)
    const big = niceTicks(1e20, 1e20 + 1e4)
    expect(new Set(big.ticks).size).toBe(big.ticks.length)
  })

  it('跨度溢出（同时含 ±1.7e308）时退回 [0, 1]，刻度不为空', () => {
    for (const t of [niceTicks(-1.7e308, 1.7e308), niceTicks(-1.7e308, 1.7e308, 5, true)]) {
      expect(t.ticks.length).toBeGreaterThan(1)
      expect(t.ticks.every(Number.isFinite)).toBe(true)
      expect(t).toMatchObject({ min: 0, max: 1 })
    }
  })

  it('极小步长时刻度和标签都互不相同，用科学计数法', () => {
    const t = niceTicks(0, 1e-7)
    expect(new Set(t.ticks).size).toBe(t.ticks.length)
    const labels = formatTicks(t.ticks, t.step)
    expect(new Set(labels).size).toBe(labels.length)
    expect(labels[1]).toMatch(/e-/)
    expect(formatTick(2e-8, 2e-8)).toBe('2e-8')
    const tiny = niceTicks(1e-25, 3e-25)
    expect(new Set(formatTicks(tiny.ticks, tiny.step)).size).toBe(tiny.ticks.length)
  })

  it('大数的缩写有重复时退到能区分的写法', () => {
    const t = niceTicks(1000000, 1000040)
    const labels = formatTicks(t.ticks, t.step)
    expect(new Set(labels).size).toBe(labels.length)
    const huge = niceTicks(1e20, 5e20)
    const hl = formatTicks(huge.ticks, huge.step)
    expect(new Set(hl).size).toBe(hl.length)
    expect(hl[1]).toMatch(/e\+20/)
    // 常规情况仍是原来的写法
    expect(formatTicks([0, 20, 40], 20)).toEqual(['0', '20', '40'])
  })

  it('X 轴标签过多时等间隔抽样', () => {
    expect(sampleLabelIndexes(5, 10)).toEqual([0, 1, 2, 3, 4])
    expect(sampleLabelIndexes(10, 3)).toEqual([0, 4, 8])
    expect(sampleLabelIndexes(0, 3)).toEqual([])
  })
})

describe('导出 SVG 的文本', () => {
  it('XML 不允许的控制字符换成 U+FFFD，制表、换行、回车保留', () => {
    expect(xmlSafeText('a\u0000b\u0008c\u000bd\u000ce\u001ff')).toBe('a\ufffdb\ufffdc\ufffdd\ufffde\ufffdf')
    expect(xmlSafeText('x\ty\nz\r中文😀')).toBe('x\ty\nz\r中文😀')
    // 处理后能被 XML 解析器接受的字符范围
    expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xmlSafeText(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i))))).toBe(false)
  })
})
