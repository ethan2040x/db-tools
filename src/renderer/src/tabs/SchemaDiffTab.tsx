import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Copy, FileCode2, GitCompareArrows, Loader2, Sparkles, TriangleAlert, X } from 'lucide-react'
import type { ConnectionInfo, SchemaLoadProgress, SchemaLoadResult } from '@shared/types'
import { DB_TYPE_LABEL, SINGLE_DB_NAME, effectiveDbType, isSingleDatabase, sqlDialect } from '@shared/types'
import {
  DIFF_KIND_LABEL,
  allItems,
  defaultSelection,
  diffCounts,
  diffSchemas,
  schemaDiffSupport,
  type DiffItem,
  type SchemaDiff,
  type SchemaSide,
  type TableDiff
} from '@shared/schema-diff'
import { buildSchemaReviewPrompt, generateSyncScript } from '@shared/schema-sync'
import { api } from '../lib/api'
import { errMsg, toast, uid } from '../lib/util'
import { useApp } from '../store'
import { useChat } from '../chat'

/** 一侧的选择：连接 + 库 + schema（只有 PostgreSQL 有） */
interface Pick {
  connectionId?: string
  database?: string
  schema?: string
}

interface Compared {
  diff: SchemaDiff
  source: SchemaSide
  target: SchemaSide
  sourceResult: SchemaLoadResult
  targetResult: SchemaLoadResult
  labels: { source: string; target: string }
  targetConnectionId: string
  targetDatabase: string
  targetReadonly: boolean
}

const STATUS_TITLE: Record<TableDiff['status'], string> = {
  added: '源独有（新建）',
  removed: '目标独有（删除）',
  modified: '两边不同（修改）'
}

function sideLabel(conn: ConnectionInfo | undefined, p: Pick): string {
  if (!conn) return ''
  if (isSingleDatabase(conn.type)) return conn.name
  return `${conn.name} / ${p.database ?? ''}${p.schema ? `.${p.schema}` : ''}`
}

/** 一侧的连接、库、schema 下拉框 */
function SidePicker({ title, value, onChange }: { title: string; value: Pick; onChange: (p: Pick) => void }) {
  const connections = useApp((s) => s.connections)
  const connected = useApp((s) => s.connected)
  const connect = useApp((s) => s.connect)
  const conn = connections.find((c) => c.id === value.connectionId)
  const [databases, setDatabases] = useState<string[]>([])
  const [schemas, setSchemas] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const ready = !!(conn && connected[conn.id])

  // 选了连接：连接后列出库（SQLite 固定为 main）
  useEffect(() => {
    setDatabases([])
    setError(null)
    if (!conn || !schemaDiffSupport(conn.type).ok) return
    let alive = true
    void (async () => {
      if (!(await connect(conn.id)) || !alive) return
      if (isSingleDatabase(conn.type)) {
        setDatabases([SINGLE_DB_NAME[conn.type]!])
        if (!value.database) onChange({ ...value, database: SINGLE_DB_NAME[conn.type] })
        return
      }
      try {
        const [dbs, def] = await Promise.all([api.db.databases(conn.id), api.db.defaultDatabase(conn.id).catch(() => undefined)])
        if (!alive) return
        setDatabases(dbs)
        if (!value.database || !dbs.includes(value.database)) onChange({ ...value, database: def && dbs.includes(def) ? def : dbs[0], schema: undefined })
      } catch (e) {
        if (alive) setError(errMsg(e))
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn?.id])

  // PostgreSQL：选了库后列出 schema，默认 public
  useEffect(() => {
    setSchemas([])
    if (!conn || conn.type !== 'postgres' || !value.database || !ready) return
    let alive = true
    api.db
      .schemas(conn.id, value.database)
      .then((list) => {
        if (!alive) return
        setSchemas(list)
        if (!value.schema || !list.includes(value.schema)) onChange({ ...value, schema: list.includes('public') ? 'public' : list[0] })
      })
      .catch((e) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn?.id, value.database, ready])

  return (
    <div className="sd-side">
      <span className="sd-side-title">{title}</span>
      <select
        className="select"
        value={value.connectionId ?? ''}
        onChange={(e) => onChange({ connectionId: e.target.value || undefined })}
        aria-label={`${title}连接`}
      >
        <option value="">选择连接</option>
        {connections.map((c) => {
          const support = schemaDiffSupport(c.type)
          return (
            <option key={c.id} value={c.id} disabled={!support.ok}>
              {c.name}（{DB_TYPE_LABEL[c.type]}{support.ok ? '' : '，不支持'}）
            </option>
          )
        })}
      </select>
      {conn && !isSingleDatabase(conn.type) && (
        <select
          className="select"
          value={value.database ?? ''}
          onChange={(e) => onChange({ ...value, database: e.target.value, schema: undefined })}
          aria-label={`${title}库`}
        >
          {databases.length === 0 && <option value="">{ready ? '没有库' : '连接中…'}</option>}
          {databases.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      )}
      {conn?.type === 'postgres' && (
        <select className="select" value={value.schema ?? ''} onChange={(e) => onChange({ ...value, schema: e.target.value })} aria-label={`${title} schema`}>
          {schemas.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      )}
      {error && (
        <span className="error-text" title={error}>
          读取失败
        </span>
      )}
    </div>
  )
}

export function SchemaDiffTab() {
  const connections = useApp((s) => s.connections)
  const connected = useApp((s) => s.connected)
  const openQuery = useApp((s) => s.openQuery)
  const selectionTree = useApp((s) => s.selection)
  const sendChat = useChat((s) => s.send)
  const [src, setSrc] = useState<Pick>(() => ({ connectionId: selectionTree.connectionId, database: selectionTree.database, schema: selectionTree.schema }))
  const [tgt, setTgt] = useState<Pick>({})
  const [running, setRunning] = useState<{ jobs: [string, string]; progress: Record<string, SchemaLoadProgress> } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const [result, setResult] = useState<Compared | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const runningRef = useRef(running)
  runningRef.current = running

  useEffect(
    () =>
      api.schemaDiff.onProgress((e) => {
        const r = runningRef.current
        if (!r || !r.jobs.includes(e.jobId)) return
        setRunning({ ...r, progress: { ...r.progress, [e.jobId]: e } })
      }),
    []
  )

  const srcConn = connections.find((c) => c.id === src.connectionId)
  const tgtConn = connections.find((c) => c.id === tgt.connectionId)
  // 按实际引擎判断（以 MySQL 类型保存的 Doris / SelectDB 连接后才能识别出来）
  const engine = (c?: ConnectionInfo) => (c ? effectiveDbType(c.type, connected[c.id]) : undefined)
  const srcType = engine(srcConn)
  const tgtType = engine(tgtConn)
  const blocker = useMemo(() => {
    for (const [label, t] of [
      ['源', srcType],
      ['目标', tgtType]
    ] as const) {
      if (!t) continue
      const s = schemaDiffSupport(t)
      if (!s.ok) return `${label}：${s.reason}`
    }
    if (srcType && tgtType && sqlDialect(srcType) !== sqlDialect(tgtType)) {
      return `源和目标必须是同一种数据库（源是 ${DB_TYPE_LABEL[srcType]}，目标是 ${DB_TYPE_LABEL[tgtType]}）`
    }
    return null
  }, [srcType, tgtType])
  const sameSide = !!src.connectionId && src.connectionId === tgt.connectionId && src.database === tgt.database && src.schema === tgt.schema
  const canCompare = !!(src.connectionId && src.database && tgt.connectionId && tgt.database) && !blocker && !running

  const compare = async () => {
    if (!canCompare || !srcConn || !tgtConn) return
    const jobs: [string, string] = [uid(), uid()]
    setRunning({ jobs, progress: {} })
    setError(null)
    setCancelled(false)
    setResult(null)
    try {
      const [s, t] = await Promise.all([
        api.schemaDiff.load({ jobId: jobs[0], connectionId: srcConn.id, database: src.database!, schema: src.schema }),
        api.schemaDiff.load({ jobId: jobs[1], connectionId: tgtConn.id, database: tgt.database!, schema: tgt.schema })
      ])
      if (s.cancelled || t.cancelled) {
        setCancelled(true)
        return
      }
      const dialect = sqlDialect(s.dbType)
      if (!dialect || dialect !== sqlDialect(t.dbType)) {
        setError(`源和目标必须是同一种数据库（源是 ${DB_TYPE_LABEL[s.dbType]}，目标是 ${DB_TYPE_LABEL[t.dbType]}）`)
        return
      }
      const toSide = (r: SchemaLoadResult): SchemaSide => ({
        dialect,
        database: r.database,
        schema: r.schema,
        tables: r.tables,
        views: r.views,
        types: r.types,
        failed: r.failures.map((f) => f.table)
      })
      const source = toSide(s)
      const target = toSide(t)
      const diff = diffSchemas(source, target)
      setResult({
        diff,
        source,
        target,
        sourceResult: s,
        targetResult: t,
        labels: { source: sideLabel(srcConn, src), target: sideLabel(tgtConn, tgt) },
        targetConnectionId: tgtConn.id,
        targetDatabase: tgt.database!,
        targetReadonly: !!tgtConn.readonly
      })
      setSelected(defaultSelection(diff))
      setActiveKey(diff.tables[0]?.key ?? null)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setRunning(null)
    }
  }

  const cancel = () => {
    const r = runningRef.current
    if (!r) return
    for (const j of r.jobs) void api.schemaDiff.cancel(j).catch(() => undefined)
  }

  const items = useMemo(() => (result ? allItems(result.diff) : []), [result])
  const failures = result
    ? [...result.sourceResult.failures.map((f) => ({ ...f, side: '源' })), ...result.targetResult.failures.map((f) => ({ ...f, side: '目标' }))]
    : []
  const counts = result ? diffCounts(result.diff) : null
  const dangerSelected = items.filter((i) => i.danger && selected.has(i.id)).length
  const active = result?.diff.tables.find((t) => t.key === activeKey) ?? null

  const toggle = (ids: string[], on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  const buildScript = (): string | null => {
    if (!result) return null
    const sqliteVersion = result.target.dialect === 'sqlite' ? /(\d+\.\d+(?:\.\d+)?)/.exec(result.targetResult.serverVersion)?.[1] : undefined
    return generateSyncScript(result.diff, result.source, result.target, selected, {
      sourceLabel: result.labels.source,
      targetLabel: result.labels.target,
      sqliteVersion
    })
  }

  const openScript = () => {
    const script = buildScript()
    if (!script || !result) return
    // 只打开、不执行：执行走查询页已有的确认与只读拦截
    openQuery({ connectionId: result.targetConnectionId, database: result.targetDatabase, sql: script, title: '同步脚本' })
  }

  const copyScript = async () => {
    const script = buildScript()
    if (!script) return
    await api.ui.copyText(script)
    toast('同步脚本已复制', 'success')
  }

  const review = () => {
    const script = buildScript()
    if (!script || !result) return
    void sendChat(buildSchemaReviewPrompt(script, result.diff, selected, result.labels), {
      connectionId: result.targetConnectionId,
      database: result.targetDatabase
    })
  }

  const progressText = (jobId: string, label: string) => {
    const p = running?.progress[jobId]
    return p ? `${label} ${p.done}/${p.total}` : `${label} 读取中…`
  }

  return (
    <div className="sd-view">
      <div className="toolbar sd-form">
        <SidePicker title="源" value={src} onChange={setSrc} />
        <ArrowRight size={14} className="faint" />
        <SidePicker title="目标" value={tgt} onChange={setTgt} />
        {running ? (
          <>
            <span className="muted sd-progress">
              <Loader2 size={13} className="spin" /> {progressText(running.jobs[0], '源')} · {progressText(running.jobs[1], '目标')}
            </span>
            <button className="btn" onClick={cancel}>
              <X size={13} /> 取消
            </button>
          </>
        ) : (
          <button className="btn primary" onClick={() => void compare()} disabled={!canCompare}>
            <GitCompareArrows size={13} /> 对比
          </button>
        )}
      </div>
      {blocker && <div className="banner error">{blocker}</div>}
      {!blocker && sameSide && <div className="banner">源和目标是同一个库{src.schema ? '的同一个 schema' : ''}，对比结果会是没有差异。</div>}
      {error && <div className="banner error">{error}</div>}
      {cancelled && <div className="banner">已取消对比。</div>}
      {!result && !running && !error && !cancelled && (
        <div className="empty sd-empty">
          <div className="note">
            选择源和目标（同一种数据库：MySQL、PostgreSQL 或 SQLite），点「对比」。结果列出把目标同步成源需要的改动，可以勾选后生成同步脚本。
            <br />
            脚本只在新的查询页里打开，不会自动执行；Doris / SelectDB、Elasticsearch、Redis 不支持结构对比。
          </div>
        </div>
      )}
      {result && counts && (
        <>
          <div className="banner sd-hint">
            <TriangleAlert size={13} />
            不做重命名检测：列或表改了名会显示为删除一个、新增一个（删除默认不勾选，不会误删数据）。各项之间不做依赖检查，例如只勾新增索引而没勾它依赖的新列，脚本执行时会报错。
            {result.targetReadonly && ' 目标是只读连接：脚本可以生成和复制，执行时会被拒绝。'}
          </div>
          {failures.length > 0 && (
            <div className="banner error sd-failures">
              以下表读取失败，两侧的同名表都没有参与对比（列在左侧「无法对比」里，不会生成语句）：
              {failures.map((f) => (
                <div key={`${f.side}:${f.table}`}>
                  {f.side} {f.table}：{f.error}
                </div>
              ))}
            </div>
          )}
          <div className="sd-body">
            <div className="sd-list">
              {result.diff.tables.length === 0 && result.diff.unavailable.length === 0 && (
                <div className="tree-msg">没有差异（{result.diff.unchanged} 个对象相同）</div>
              )}
              {(['added', 'removed', 'modified'] as const).map((status) => {
                const group = result.diff.tables.filter((t) => t.status === status)
                if (group.length === 0) return null
                return (
                  <div key={status} className="sd-group">
                    <div className="tree-section">
                      {STATUS_TITLE[status]} <span className="faint">{group.length}</span>
                    </div>
                    {group.map((t) => {
                      const ids = t.items.map((i) => i.id)
                      const on = ids.filter((id) => selected.has(id)).length
                      return (
                        <div key={t.key} className={`tree-row sd-row ${activeKey === t.key ? 'selected' : ''}`} onClick={() => setActiveKey(t.key)}>
                          <input
                            type="checkbox"
                            checked={on === ids.length}
                            ref={(el) => {
                              if (el) el.indeterminate = on > 0 && on < ids.length
                            }}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => toggle(ids, e.target.checked)}
                            aria-label={`勾选 ${t.name}`}
                          />
                          <span className="label">
                            {t.name}
                            {t.objectType === 'view' && <span className="faint">（视图）</span>}
                          </span>
                          {t.items.some((i) => i.danger) && <TriangleAlert size={12} className="sd-danger-icon" />}
                          <span className="badge faint">{t.items.length}</span>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
              {result.diff.unavailable.length > 0 && (
                <div className="sd-group">
                  <div className="tree-section">
                    无法对比 <span className="faint">{result.diff.unavailable.length}</span>
                  </div>
                  {result.diff.unavailable.map((name) => (
                    <div key={name} className="tree-row sd-row sd-unavailable" title="源或目标读取这张表失败，没有参与对比">
                      <span className="label">{name}</span>
                      <span className="badge faint">读取失败</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="sd-detail">{active ? <TableDetailView table={active} selected={selected} onToggle={toggle} /> : <div className="empty">选择左侧的表查看差异</div>}</div>
          </div>
          <div className="statusbar sd-foot">
            <span>
              源独有 {counts.added} · 目标独有 {counts.removed} · 两边不同 {counts.modified} · 相同 {result.diff.unchanged}
            </span>
            <span>
              已勾选 {selected.size} / {items.length} 项
            </span>
            {dangerSelected > 0 && <span className="sd-danger-text">含 {dangerSelected} 项危险操作，脚本里会加警告注释</span>}
            <span className="grow" />
            <button className="btn" onClick={() => setSelected(defaultSelection(result.diff))} title="只勾选没有危险标记的改动">
              恢复默认勾选
            </button>
            <button className="btn" onClick={() => void copyScript()} disabled={selected.size === 0}>
              <Copy size={13} /> 复制脚本
            </button>
            <button className="btn ai" onClick={review} disabled={selected.size === 0} title="把差异摘要和同步脚本发给 AI 面板，请它指出风险">
              <Sparkles size={13} /> AI 审阅
            </button>
            <button className="btn primary" onClick={openScript} disabled={selected.size === 0} title="在新的查询页里打开同步脚本（不会自动执行）">
              <FileCode2 size={13} /> 生成脚本
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function TableDetailView({ table, selected, onToggle }: { table: TableDiff; selected: Set<string>; onToggle: (ids: string[], on: boolean) => void }) {
  return (
    <div className="sd-detail-inner">
      <div className="subtabs sd-detail-head">
        <strong>{table.name}</strong>
        <span className="muted">
          {table.objectType === 'view' ? '视图' : '表'} · {STATUS_TITLE[table.status]}
        </span>
      </div>
      <div className="sd-items">
        <div className="sd-item sd-item-head">
          <span />
          <span>改动</span>
          <span>源</span>
          <span>目标</span>
        </div>
        {table.items.map((i) => (
          <ItemRow key={i.id} item={i} on={selected.has(i.id)} onToggle={onToggle} />
        ))}
      </div>
    </div>
  )
}

function ItemRow({ item, on, onToggle }: { item: DiffItem; on: boolean; onToggle: (ids: string[], on: boolean) => void }) {
  return (
    <label className={`sd-item ${item.danger ? 'danger' : ''} ${item.danger && on ? 'danger-on' : ''}`}>
      <input type="checkbox" checked={on} onChange={(e) => onToggle([item.id], e.target.checked)} />
      <span className="sd-item-kind">
        <span>
          {DIFF_KIND_LABEL[item.kind]}
          {item.name && <span className="mono"> {item.name}</span>}
        </span>
        {item.changes.map((c) => (
          <span key={c} className="muted sd-change">
            {c}
          </span>
        ))}
        {item.danger && (
          <span className="sd-danger-text">
            <TriangleAlert size={11} /> {item.danger}
            {on ? '（已勾选，脚本里会加警告注释）' : '（默认不勾选）'}
          </span>
        )}
        {item.hint && <span className="sd-manual">注意：{item.hint}</span>}
        {item.manual && <span className="sd-manual">需要人工处理：{item.manual}（脚本里只写注释）</span>}
      </span>
      <span className="mono sd-def">{item.source ?? <span className="faint">—</span>}</span>
      <span className="mono sd-def">{item.target ?? <span className="faint">—</span>}</span>
    </label>
  )
}
