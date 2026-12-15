import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Filter, Loader2, Minus, Plus, RefreshCw, Sparkles, Undo2, Info } from 'lucide-react'
import type { CellValue, RowChange, TableDataResponse, TableRef } from '@shared/types'
import { quoteIdent } from '@shared/sql'
import { sqlDialect } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, formatDuration, toTsv, toast } from '../lib/util'
import { useApp, type Tab } from '../store'
import { useChat } from '../chat'
import { DataGrid } from '../components/DataGrid'
import { GridSearchBox, useGridSearch } from '../components/GridSearchBox'
import { ProdBadge } from '../components/EnvBadge'

interface Pending {
  /** 原始行索引 → 修改过的列 */
  edits: Map<number, Map<number, CellValue>>
  deleted: Set<number>
  /** 新增行（追加在末尾显示） */
  inserted: CellValue[][]
}

const emptyPending = (): Pending => ({ edits: new Map(), deleted: new Set(), inserted: [] })

export function TableDataTab({ tab }: { tab: Tab }) {
  const settings = useApp((s) => s.settings)
  const connections = useApp((s) => s.connections)
  const connect = useApp((s) => s.connect)
  const sendChat = useChat((s) => s.send)
  const pageSize = settings?.pageSize ?? 200
  const conn = connections.find((c) => c.id === tab.connectionId)
  const type = conn?.type ?? 'mysql'
  const isEs = type === 'elasticsearch'
  const isRedis = type === 'redis'
  const dialect = sqlDialect(type) ?? 'mysql'

  const ref: TableRef = useMemo(
    () => ({ connectionId: tab.connectionId!, database: tab.database!, schema: tab.schema, table: tab.table! }),
    [tab.connectionId, tab.database, tab.schema, tab.table]
  )
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<{ column: string; dir: 'ASC' | 'DESC' } | undefined>()
  const [whereInput, setWhereInput] = useState('')
  const [where, setWhere] = useState('')
  const [data, setData] = useState<TableDataResponse | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [pending, setPending] = useState<Pending>(emptyPending)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [saving, setSaving] = useState(false)

  const hasChanges = pending.edits.size > 0 || pending.deleted.size > 0 || pending.inserted.length > 0
  const editable = !!data && data.keyColumns.length > 0

  const load = useCallback(async () => {
    if (!(await connect(ref.connectionId))) return
    setLoading(true)
    setError(null)
    const started = performance.now()
    const req = { ref, limit: pageSize, offset: page * pageSize, orderBy: sort?.column, orderDir: sort?.dir, where }
    try {
      const res = await api.db.tableData(req)
      setData(res)
      setElapsed(performance.now() - started)
      setPending(emptyPending())
      setSelected(new Set())
      api.db.tableCount(req).then(setTotal, () => setTotal(null))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setLoading(false)
    }
  }, [ref, page, pageSize, sort, where, connect])

  useEffect(() => {
    void load()
  }, [load])

  const confirmDiscard = async () =>
    !hasChanges || (await api.ui.confirm({ message: '有未提交的修改，确定放弃吗？', okLabel: '放弃修改', danger: true }))

  // 显示用的行：原始行（带修改）+ 新增行
  const columns = data?.resultSet.columns ?? []
  const baseRows = data?.resultSet.rows ?? []
  const displayRows = useMemo(() => {
    const rows = baseRows.map((r, i) => {
      const e = pending.edits.get(i)
      if (!e) return r
      const copy = r.slice()
      for (const [c, v] of e) copy[c] = v
      return copy
    })
    return [...rows, ...pending.inserted]
  }, [baseRows, pending])

  const hidden = useMemo(() => {
    const s = new Set<number>()
    for (const name of data?.hiddenColumns ?? []) {
      const idx = columns.findIndex((c) => c.name === name)
      if (idx >= 0) s.add(idx)
    }
    return s
  }, [data, columns])

  const onEdit = (r: number, c: number, value: CellValue) => {
    setPending((p) => {
      const next: Pending = { edits: new Map(p.edits), deleted: new Set(p.deleted), inserted: p.inserted.slice() }
      if (r >= baseRows.length) {
        const i = r - baseRows.length
        const row = next.inserted[i].slice()
        row[c] = value
        next.inserted[i] = row
      } else {
        const m = new Map(next.edits.get(r) ?? [])
        if (baseRows[r][c] === value) m.delete(c)
        else m.set(c, value)
        if (m.size) next.edits.set(r, m)
        else next.edits.delete(r)
      }
      return next
    })
  }

  const addRow = () => {
    setPending((p) => ({ ...p, inserted: [...p.inserted, columns.map(() => null)] }))
  }

  const deleteSelected = () => {
    if (selected.size === 0) {
      toast('先点击左侧行号选中要删除的行')
      return
    }
    setPending((p) => {
      const next: Pending = { edits: new Map(p.edits), deleted: new Set(p.deleted), inserted: p.inserted.slice() }
      const removeInserted: number[] = []
      for (const r of selected) {
        if (r >= baseRows.length) removeInserted.push(r - baseRows.length)
        else next.deleted.add(r)
      }
      next.inserted = next.inserted.filter((_, i) => !removeInserted.includes(i))
      return next
    })
    setSelected(new Set())
  }

  const keyOf = (r: number): Record<string, CellValue> => {
    const key: Record<string, CellValue> = {}
    for (const k of data!.keyColumns) key[k] = baseRows[r][columns.findIndex((c) => c.name === k)]
    return key
  }

  const save = async () => {
    if (!data) return
    const changes: RowChange[] = []
    for (const r of pending.deleted) changes.push({ type: 'delete', key: keyOf(r) })
    for (const [r, m] of pending.edits) {
      if (pending.deleted.has(r)) continue
      const values: Record<string, CellValue> = {}
      for (const [c, v] of m) values[columns[c].name] = v
      changes.push({ type: 'update', key: keyOf(r), values })
    }
    for (const row of pending.inserted) {
      const values: Record<string, CellValue> = {}
      row.forEach((v, c) => {
        // 未填写的列不写入，让数据库使用默认值
        if (v !== null && !hidden.has(c)) values[columns[c].name] = v
      })
      changes.push({ type: 'insert', values })
    }
    if (conn?.env === 'prod') {
      // 生产连接：提交任何修改前都确认一次（删除行的提示合并在这里）
      const ok = await api.ui.confirm({
        message: `即将在生产环境「${conn.name}」上提交 ${changes.length} 处修改，确定继续吗？`,
        detail: `表：${ref.table}\n${pending.deleted.size > 0 ? `其中删除 ${pending.deleted.size} 行，删除后无法恢复。` : '提交后会直接写入生产库。'}`,
        okLabel: '仍要提交',
        danger: true
      })
      if (!ok) return
    } else if (pending.deleted.size > 0) {
      const ok = await api.ui.confirm({
        message: `确定删除 ${pending.deleted.size} 行数据吗？`,
        detail: '删除后无法恢复。',
        okLabel: '删除并提交',
        danger: true
      })
      if (!ok) return
    }
    setSaving(true)
    try {
      const n = await api.db.applyChanges({ ref, changes })
      toast(`已提交，影响 ${n} 行`, 'success')
      await load()
    } catch (e) {
      toast(`提交失败（已回滚）：${errMsg(e)}`, 'error')
    } finally {
      setSaving(false)
    }
  }

  const onSort = async (column: string) => {
    if (!(await confirmDiscard())) return
    setSort((s) => (s?.column !== column ? { column, dir: 'ASC' } : s.dir === 'ASC' ? { column, dir: 'DESC' } : undefined))
    setPage(0)
  }

  const applyWhere = async (value: string) => {
    if (!(await confirmDiscard())) return
    setWhere(value)
    setPage(0)
  }

  const onCellMenu = async (r: number, c: number) => {
    const v = displayRows[r]?.[c]
    const col = columns[c]?.name
    const isNew = r >= baseRows.length
    const choice = await api.ui.contextMenu([
      { id: 'copy', label: '复制值' },
      { id: 'copy-row', label: '复制整行' },
      { type: 'separator' },
      { id: 'null', label: '设为 NULL', enabled: editable && !pending.deleted.has(r) },
      { id: 'delete', label: isNew ? '移除新增行' : '删除行', enabled: editable },
      { type: 'separator' },
      { id: 'filter', label: `筛选 ${col} = 此值` },
      { id: 'filter-not', label: `筛选 ${col} ≠ 此值` }
    ])
    const q = quoteIdent(dialect, col)
    const lit = v === null ? null : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`
    // ES 使用 Lucene 查询语法
    const esValue = v === null ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : `"${String(v).replace(/["\\]/g, '\\$&')}"`
    switch (choice) {
      case 'copy':
        await api.ui.copyText(v === null ? 'NULL' : String(v))
        break
      case 'copy-row':
        await api.ui.copyText(toTsv(null, [displayRows[r]]))
        break
      case 'null':
        onEdit(r, c, null)
        break
      case 'delete':
        setSelected(new Set([r]))
        setPending((p) => {
          if (isNew) return { ...p, inserted: p.inserted.filter((_, i) => i !== r - baseRows.length) }
          return { ...p, deleted: new Set([...p.deleted, r]) }
        })
        break
      case 'filter':
      case 'filter-not': {
        if (isRedis && (col !== 'key' || choice === 'filter-not' || v === null)) {
          toast('Redis 只支持按键名筛选（子串或 glob 模式）', 'error')
          break
        }
        const cond = isRedis
          ? String(v)
          : isEs
          ? v === null
            ? `${choice === 'filter' ? 'NOT ' : ''}_exists_:${col}`
            : `${choice === 'filter' ? '' : 'NOT '}${col}:${esValue}`
          : lit === null
            ? `${q} IS ${choice === 'filter' ? '' : 'NOT '}NULL`
            : `${q} ${choice === 'filter' ? '=' : '<>'} ${lit}`
        setWhereInput(cond)
        void applyWhere(cond)
        break
      }
    }
  }

  const askAiFilter = () => {
    const text = whereInput.trim()
    void sendChat(
      text
        ? isRedis
          ? `我在浏览 Redis 键分组 ${tab.table}，想找：${text}。请给出合适的 SCAN MATCH 模式，或读取这些键所需的命令（放在 redis 代码块里）。`
          : isEs
          ? `我在浏览索引 ${tab.table}，想筛选：${text}。请写出对应的 Lucene 查询字符串（query_string 语法，只给条件本身放在代码块里），以及完整的 _search 请求。`
          : `我在浏览表 ${tab.table}，想筛选：${text}。请写出对应的 WHERE 条件（只给条件本身放在 sql 代码块里），以及完整的 SELECT 语句。`
        : `请帮我看看${isRedis ? ' Redis 键分组' : isEs ? '索引' : '表'} ${tab.table} 的数据：先查看结构和样例数据，告诉我存的是什么、各${isEs ? '字段' : '列'}含义和值的分布有什么特点。`,
      { connectionId: tab.connectionId, database: tab.database, focusTable: { schema: tab.schema, table: tab.table! } }
    )
  }

  const gridSearch = useGridSearch()
  const totalPages = total !== null ? Math.max(1, Math.ceil(total / pageSize)) : null
  const changeCount = pending.edits.size + pending.deleted.size + pending.inserted.length

  return (
    <>
      <div className="toolbar">
        <button className="icon-btn" title="刷新" onClick={async () => (await confirmDiscard()) && void load()}>
          {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
        </button>
        <span className="sep" />
        <button className="icon-btn" title="新增行" disabled={!editable} onClick={addRow}>
          <Plus size={16} />
        </button>
        <button className="icon-btn" title="删除选中行" disabled={!editable} onClick={deleteSelected}>
          <Minus size={16} />
        </button>
        <button className="btn primary" disabled={!hasChanges || saving} onClick={() => void save()} title="在一个事务中提交所有修改">
          {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />} 提交{changeCount ? `（${changeCount}）` : ''}
        </button>
        <button className="icon-btn" title="放弃修改" disabled={!hasChanges} onClick={() => setPending(emptyPending())}>
          <Undo2 size={15} />
        </button>
        <span className="sep" />
        <Filter size={14} className="faint" />
        <input
          className="input mono"
          style={{ flex: 1, minWidth: 160 }}
          placeholder={
            isRedis ? '按键名筛选：子串，或 glob 模式如 user:1*，回车应用' : isEs ? 'Lucene 查询，例如 status:paid AND amount:>100，回车应用' : "WHERE 条件，例如 status = 'paid' AND amount > 100，回车应用"
          }
          value={whereInput}
          onChange={(e) => setWhereInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void applyWhere(whereInput)}
        />
        <button className="btn ai" onClick={askAiFilter} title="用自然语言描述筛选条件，或让 AI 分析这张表">
          <Sparkles size={13} /> {whereInput.trim() ? 'AI 写条件' : 'AI 分析'}
        </button>
        {data && <GridSearchBox state={gridSearch} placeholder="在本页中搜索 (⌘F)" />}
        <ProdBadge conn={conn} />
      </div>
      {data && !editable && data.readonlyReason && (
        <div className="banner">
          <Info size={13} />
          {data.readonlyReason}
        </div>
      )}
      {data && editable && data.editNote && hasChanges && (
        <div className="banner">
          <Info size={13} />
          {data.editNote}
        </div>
      )}
      {error && <div className="banner error">{error}</div>}
      {data ? (
        <DataGrid
          columns={columns}
          rows={displayRows}
          hiddenColumns={hidden}
          editable={editable}
          onEdit={onEdit}
          sort={sort}
          onSort={(c) => void onSort(c)}
          selectedRows={selected}
          onSelectRows={setSelected}
          rowNumberOffset={page * pageSize}
          rowClass={(r) => (r >= baseRows.length ? 'row-new' : pending.deleted.has(r) ? 'row-deleted' : undefined)}
          isModified={(r, c) => pending.edits.get(r)?.has(c) ?? false}
          onCellContextMenu={(r, c) => void onCellMenu(r, c)}
          search={gridSearch.grid}
          onFind={gridSearch.focus}
        />
      ) : (
        <div className="empty">{loading ? <Loader2 className="spin" /> : null}</div>
      )}
      <div className="statusbar">
        <span className="grow mono" title={data?.sql}>
          {data?.sql}
        </span>
        <span>{formatDuration(elapsed)}</span>
        <span>{total !== null ? `共 ${total.toLocaleString()} 行` : ''}</span>
        <button
          className="icon-btn"
          disabled={page === 0 || loading}
          onClick={async () => (await confirmDiscard()) && setPage((p) => p - 1)}
          title="上一页"
        >
          <ChevronLeft size={14} />
        </button>
        <span>
          第 {page + 1}
          {totalPages ? ` / ${totalPages}` : ''} 页
        </span>
        <button
          className="icon-btn"
          disabled={loading || (totalPages !== null ? page + 1 >= totalPages : baseRows.length < pageSize)}
          onClick={async () => (await confirmDiscard()) && setPage((p) => p + 1)}
          title="下一页"
        >
          <ChevronRight size={14} />
        </button>
      </div>
    </>
  )
}
