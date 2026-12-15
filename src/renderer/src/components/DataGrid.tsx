import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp } from 'lucide-react'
import type { CellValue, ResultColumn } from '@shared/types'
import { isNumericType, toTsv } from '../lib/util'

const ROW_H = 26
const HEADER_H = 28
const ROWNUM_W = 52
const MAX_DISPLAY = 300

export interface DataGridProps {
  columns: ResultColumn[]
  rows: CellValue[][]
  hiddenColumns?: Set<number>
  editable?: boolean
  /** 只允许编辑这些列（不传则全部列可编辑） */
  editableColumns?: Set<number>
  /** 单元格编辑框的最大输入长度 */
  editMaxLength?: number
  rowClass?: (rowIdx: number) => string | undefined
  isModified?: (rowIdx: number, colIdx: number) => boolean
  onEdit?: (rowIdx: number, colIdx: number, value: CellValue) => void
  sort?: { column: string; dir: 'ASC' | 'DESC' }
  onSort?: (column: string) => void
  selectedRows?: Set<number>
  onSelectRows?: (rows: Set<number>) => void
  onCellContextMenu?: (rowIdx: number, colIdx: number) => void
  rowNumberOffset?: number
  /** 搜索高亮：匹配的单元格加底色、匹配文字加 <mark>，并滚动到当前匹配项 */
  search?: GridSearch
  /** 表格获得焦点时按 ⌘F / Ctrl+F */
  onFind?: () => void
}

export interface GridSearch {
  query: string
  /** 当前匹配项的序号（从 0 开始，按行优先、再按列的顺序） */
  active: number
  /** 匹配的单元格数量变化时回调 */
  onCount?: (count: number) => void
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 把文本按搜索词切开，匹配部分包在 <mark> 里（不区分大小写） */
export function highlightText(text: string, re: RegExp | null): ReactNode {
  if (!re) return text
  const parts = text.split(re)
  if (parts.length === 1) return text
  return parts.map((p, i) => (i % 2 === 1 ? <mark key={i}>{p}</mark> : p))
}

function estimateWidths(columns: ResultColumn[], rows: CellValue[][]): number[] {
  return columns.map((c, i) => {
    let max = c.name.length * 7.5 + (c.type ? c.type.length * 6 : 0) + 34
    for (let r = 0; r < Math.min(rows.length, 60); r++) {
      const v = rows[r][i]
      const len = v === null ? 4 : String(v).length
      max = Math.max(max, Math.min(len, 60) * 7.2 + 20)
    }
    return Math.round(Math.max(70, Math.min(360, max)))
  })
}

function display(v: CellValue): string {
  if (typeof v === 'string') return v.length > MAX_DISPLAY ? v.slice(0, MAX_DISPLAY) + '…' : v.replace(/\n/g, '↵ ')
  return String(v)
}

export function DataGrid(props: DataGridProps) {
  const { columns, rows, hiddenColumns, editable, rowClass, isModified, onEdit, sort, onSort, onCellContextMenu, search } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const [widths, setWidths] = useState<number[]>(() => estimateWidths(columns, rows))
  const [cell, setCell] = useState<{ r: number; c: number } | null>(null)
  const [localRows, setLocalRows] = useState<Set<number>>(new Set())
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null)
  const selectedRows = props.selectedRows ?? localRows
  const setSelectedRows = props.onSelectRows ?? setLocalRows
  const anchorRef = useRef<number | null>(null)

  // 列结构变化时重新估算列宽
  const colKey = columns.map((c) => c.name).join('\u0001')
  useEffect(() => {
    setWidths(estimateWidths(columns, rows))
    setCell(null)
    editRef.current = null
    setEditing(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey])

  const visibleCols = useMemo(() => columns.map((_, i) => i).filter((i) => !hiddenColumns?.has(i)), [columns, hiddenColumns])
  const offsets = useMemo(() => {
    const o: number[] = []
    let x = ROWNUM_W
    for (const i of visibleCols) {
      o[i] = x
      x += widths[i] ?? 120
    }
    return { o, total: x }
  }, [visibleCols, widths])

  // ---------- 搜索高亮 ----------
  const query = search?.query.trim() ?? ''
  const splitRe = useMemo(() => (query ? new RegExp(`(${escapeRegExp(query)})`, 'gi') : null), [query])
  /** 匹配的单元格：按行优先排列；key = r * 列数 + c → 序号 */
  const matches = useMemo(() => {
    const list: { r: number; c: number }[] = []
    const index = new Map<number, number>()
    if (!query) return { list, index }
    const needle = query.toLowerCase()
    const n = columns.length
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]
      for (const c of visibleCols) {
        const v = row[c]
        if (v === null || v === undefined) continue
        if (display(v).toLowerCase().includes(needle)) {
          index.set(r * n + c, list.length)
          list.push({ r, c })
        }
      }
    }
    return { list, index }
  }, [query, rows, visibleCols, columns.length])
  const onCount = search?.onCount
  useEffect(() => {
    onCount?.(matches.list.length)
  }, [matches, onCount])
  const activeIdx = matches.list.length ? (((search?.active ?? 0) % matches.list.length) + matches.list.length) % matches.list.length : -1
  const activeHit = activeIdx >= 0 ? matches.list[activeIdx] : undefined

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 16
  })

  /** 把单元格滚动到可见区域；行位置自己算（虚拟列表不知道上面还有吸顶的表头） */
  const ensureVisible = (r: number, c?: number) => {
    const el = scrollRef.current
    if (!el) return
    const top = HEADER_H + r * ROW_H
    if (top - HEADER_H < el.scrollTop) el.scrollTop = top - HEADER_H
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight
    if (c === undefined) return
    const left = offsets.o[c]
    if (left === undefined) return
    const w = widths[c] ?? 120
    if (left - ROWNUM_W < el.scrollLeft) el.scrollLeft = Math.max(0, left - ROWNUM_W)
    else if (left + w > el.scrollLeft + el.clientWidth) el.scrollLeft = left + w - el.clientWidth
  }

  // 当前匹配项变化时滚动到它
  useEffect(() => {
    if (activeHit) ensureVisible(activeHit.r, activeHit.c)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeHit?.r, activeHit?.c, query])

  const startResize = (e: MouseEvent, colIdx: number) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startW = widths[colIdx]
    const move = (ev: globalThis.MouseEvent) => {
      const w = Math.max(50, startW + ev.clientX - startX)
      setWidths((ws) => ws.map((x, i) => (i === colIdx ? w : x)))
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // 编辑状态同时放在 ref 里：Enter/Esc 之后输入框卸载可能再触发 blur，提交必须幂等
  const editRef = useRef<{ r: number; c: number; value: string } | null>(null)
  const updateEditing = (next: { r: number; c: number; value: string } | null) => {
    editRef.current = next
    setEditing(next)
  }

  const beginEdit = (r: number, c: number) => {
    if (!editable || !onEdit) return
    if (props.editableColumns && !props.editableColumns.has(c)) return
    const v = rows[r]?.[c]
    updateEditing({ r, c, value: v === null || v === undefined ? '' : String(v) })
  }

  const cancelEdit = () => {
    updateEditing(null)
    scrollRef.current?.focus()
  }

  const commitEdit = (move?: 'down' | 'right') => {
    const current = editRef.current
    if (!current) return
    updateEditing(null)
    const original = rows[current.r]?.[current.c]
    const originalStr = original === null || original === undefined ? null : String(original)
    if (current.value !== originalStr && !(originalStr === null && current.value === '')) {
      onEdit?.(current.r, current.c, current.value)
    }
    const { r, c } = current
    if (move === 'down' && r + 1 < rows.length) setCell({ r: r + 1, c })
    else if (move === 'right') {
      const pos = visibleCols.indexOf(c)
      if (pos + 1 < visibleCols.length) setCell({ r, c: visibleCols[pos + 1] })
    }
    scrollRef.current?.focus()
  }

  const selectRow = (r: number, e: MouseEvent) => {
    const next = new Set(e.metaKey ? selectedRows : [])
    if (e.shiftKey && anchorRef.current !== null) {
      const [a, b] = [anchorRef.current, r].sort((x, y) => x - y)
      for (let i = a; i <= b; i++) next.add(i)
    } else if (e.metaKey && selectedRows.has(r)) {
      next.delete(r)
    } else {
      next.add(r)
      anchorRef.current = r
    }
    setSelectedRows(next)
    setCell(null)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (editing) return
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && props.onFind) {
      e.preventDefault()
      props.onFind()
      return
    }
    if (!cell) return
    const pos = visibleCols.indexOf(cell.c)
    let next: { r: number; c: number } | null = null
    if (e.key === 'ArrowDown') next = { r: Math.min(rows.length - 1, cell.r + 1), c: cell.c }
    else if (e.key === 'ArrowUp') next = { r: Math.max(0, cell.r - 1), c: cell.c }
    else if (e.key === 'ArrowRight' || e.key === 'Tab') next = { r: cell.r, c: visibleCols[Math.min(visibleCols.length - 1, pos + 1)] }
    else if (e.key === 'ArrowLeft') next = { r: cell.r, c: visibleCols[Math.max(0, pos - 1)] }
    else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      beginEdit(cell.r, cell.c)
      return
    }
    if (next) {
      e.preventDefault()
      setCell(next)
      ensureVisible(next.r, next.c)
    }
  }

  const onCopy = (e: React.ClipboardEvent) => {
    if (editing) return
    let text: string | null = null
    if (selectedRows.size > 0) {
      const idx = [...selectedRows].sort((a, b) => a - b)
      text = toTsv(
        visibleCols.map((i) => columns[i]),
        idx.map((r) => visibleCols.map((i) => rows[r][i]))
      )
    } else if (cell) {
      const v = rows[cell.r]?.[cell.c]
      text = v === null || v === undefined ? 'NULL' : String(v)
    }
    if (text !== null) {
      e.preventDefault()
      e.clipboardData.setData('text/plain', text)
    }
  }

  const offset = props.rowNumberOffset ?? 0

  return (
    <div className="grid" ref={scrollRef} tabIndex={0} onKeyDown={onKeyDown} onCopy={onCopy}>
      <div className="grid-inner" style={{ width: offsets.total, height: HEADER_H + virtualizer.getTotalSize() }}>
        <div className="grid-header" style={{ width: offsets.total }}>
          <div className="grid-hcell grid-rownum" style={{ width: ROWNUM_W }} />
          {visibleCols.map((i) => {
            const c = columns[i]
            const sorted = sort?.column === c.name
            return (
              <div
                key={i}
                className="grid-hcell"
                style={{ width: widths[i] }}
                title={c.type ? `${c.name} (${c.type})` : c.name}
                onClick={() => onSort?.(c.name)}
              >
                <span className="hname">{c.name}</span>
                {c.type && <span className="htype">{c.type}</span>}
                {sorted && (sort!.dir === 'ASC' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                <div className="resizer" onMouseDown={(e) => startResize(e, i)} onClick={(e) => e.stopPropagation()} />
              </div>
            )
          })}
        </div>
        {virtualizer.getVirtualItems().map((vi) => {
          const r = vi.index
          const row = rows[r]
          const cls = ['grid-row', selectedRows.has(r) ? 'row-selected' : '', rowClass?.(r) ?? ''].join(' ')
          return (
            <div key={vi.key} className={cls} style={{ top: HEADER_H + vi.start, height: ROW_H, width: offsets.total }}>
              <div className="grid-cell grid-rownum" style={{ width: ROWNUM_W }} onMouseDown={(e) => selectRow(r, e)}>
                {r + 1 + offset}
              </div>
              {visibleCols.map((i) => {
                const v = row[i]
                const selected = cell?.r === r && cell?.c === i
                const hit = query ? matches.index.has(r * columns.length + i) : false
                const classes = [
                  'grid-cell',
                  typeof v === 'number' || isNumericType(columns[i].type) ? 'num' : '',
                  selected ? 'selected' : '',
                  isModified?.(r, i) ? 'modified' : '',
                  hit ? (activeHit?.r === r && activeHit.c === i ? 'hit hit-current' : 'hit') : ''
                ].join(' ')
                return (
                  <div
                    key={i}
                    className={classes}
                    style={{ width: widths[i] }}
                    onMouseDown={() => {
                      setCell({ r, c: i })
                      if (selectedRows.size) setSelectedRows(new Set())
                    }}
                    onDoubleClick={() => beginEdit(r, i)}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setCell({ r, c: i })
                      onCellContextMenu?.(r, i)
                    }}
                  >
                    {v === null || v === undefined ? <span className="null">NULL</span> : hit ? highlightText(display(v), splitRe) : display(v)}
                  </div>
                )
              })}
            </div>
          )
        })}
        {editing && (
          <input
            className="grid-editor"
            autoFocus
            style={{
              left: offsets.o[editing.c],
              top: HEADER_H + editing.r * ROW_H,
              width: Math.max(widths[editing.c], 160),
              height: ROW_H
            }}
            value={editing.value}
            maxLength={props.editMaxLength}
            onChange={(e) => updateEditing({ ...editing, value: e.target.value })}
            onBlur={() => commitEdit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitEdit('down')
              } else if (e.key === 'Tab') {
                e.preventDefault()
                commitEdit('right')
              } else if (e.key === 'Escape') {
                cancelEdit()
              }
            }}
          />
        )}
      </div>
      {rows.length === 0 && (
        <div className="empty" style={{ position: 'absolute', inset: `${HEADER_H}px 0 0 0` }}>
          没有数据
        </div>
      )}
    </div>
  )
}
