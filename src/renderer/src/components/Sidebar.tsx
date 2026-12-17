import { useEffect, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Database, Eye, FileOutput, Folder, FolderOpen, GitCompareArrows, Import, Layers, Loader2, Plus, Search, Server, Table2 } from 'lucide-react'
import type { ConnectionInfo, DbObject, ObjectType } from '@shared/types'
import { DB_TYPE_LABEL, ENV_LABEL, SINGLE_DB_NAME, connectionColor, effectiveDbType, isSingleDatabase, sqlDialect } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'
import { useChat } from '../chat'
import { EnvBadge } from './EnvBadge'

const TYPE_COLOR: Record<string, string> = {
  mysql: '#0a84ff',
  postgres: '#5e5ce6',
  sqlite: '#30b0c7',
  doris: '#1aa37a',
  selectdb: '#ff7a1a',
  elasticsearch: '#e0a800',
  redis: '#d82c20'
}

/** 支持数据导入的连接类型：MySQL、PostgreSQL、SQLite、Doris、SelectDB */
function canImport(conn: ConnectionInfo): boolean {
  return sqlDialect(conn.type) !== null
}

function Row(props: {
  depth: number
  expanded?: boolean
  expandable?: boolean
  icon: ReactNode
  label: ReactNode
  badge?: ReactNode
  selected?: boolean
  onToggle?: () => void
  onClick?: () => void
  onDoubleClick?: () => void
  onContextMenu?: () => void
  title?: string
  /** 左侧色条（连接颜色） */
  accent?: string
}) {
  return (
    <div
      className={`tree-row ${props.selected ? 'selected' : ''}`}
      style={{ paddingLeft: 4 + props.depth * 14, boxShadow: props.accent ? `inset 3px 0 0 ${props.accent}` : undefined }}
      onClick={() => {
        props.onClick?.()
        if (props.expandable && !props.onDoubleClick) props.onToggle?.()
      }}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={(e) => {
        e.preventDefault()
        props.onContextMenu?.()
      }}
      title={props.title}
    >
      <span
        className="chev"
        onClick={(e) => {
          if (!props.expandable) return
          e.stopPropagation()
          props.onToggle?.()
        }}
      >
        {props.expandable ? props.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
      </span>
      <span className="tree-icon">{props.icon}</span>
      <span className="label">{props.label}</span>
      {props.badge}
    </div>
  )
}

/** 异步加载子节点：展开时加载，树版本号变化时重新加载 */
function useChildren<T>(enabled: boolean, version: number, loader: () => Promise<T[]>): { items: T[] | null; error: string | null; loading: boolean } {
  const [state, setState] = useState<{ items: T[] | null; error: string | null; loading: boolean }>({ items: null, error: null, loading: false })
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    setState((s) => ({ ...s, loading: true, error: null }))
    loader().then(
      (items) => !cancelled && setState({ items, error: null, loading: false }),
      (e) => !cancelled && setState({ items: null, error: errMsg(e), loading: false })
    )
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, version])
  return state
}

function Status({ depth, loading, error, empty }: { depth: number; loading: boolean; error: string | null; empty?: boolean }) {
  const pad = { paddingLeft: 22 + depth * 14 }
  if (loading) return <div className="tree-msg" style={pad}><Loader2 size={12} className="spin" /> 加载中…</div>
  if (error) return <div className="tree-msg error" style={pad}>{error}</div>
  if (empty) return <div className="tree-msg" style={pad}>（空）</div>
  return null
}

function ObjectGroup(props: { conn: ConnectionInfo; database: string; schema?: string; type: ObjectType; objects: DbObject[]; depth: number; filter: string }) {
  const { conn, database, schema, type, depth, filter } = props
  const [open, setOpen] = useState(type === 'table')
  const openTab = useApp((s) => s.openTab)
  const openQuery = useApp((s) => s.openQuery)
  const refreshTree = useApp((s) => s.refreshTree)
  const setSelection = useApp((s) => s.setSelection)
  const openImportDialog = useApp((s) => s.openImportDialog)
  const openTestDataDialog = useApp((s) => s.openTestDataDialog)
  const sendChat = useChat((s) => s.send)
  const objects = props.objects.filter((o) => o.type === type && (!filter || o.name.toLowerCase().includes(filter)))
  if (filter && objects.length === 0) return null
  const expanded = open || !!filter

  const openData = (o: DbObject) => openTab({ kind: 'table', title: o.name, connectionId: conn.id, database, schema, table: o.name, objectType: o.type })
  const openStructure = (o: DbObject) =>
    openTab({ kind: 'structure', title: `${o.name} 结构`, connectionId: conn.id, database, schema, table: o.name, objectType: o.type })
  const isEs = conn.type === 'elasticsearch'
  const isRedis = conn.type === 'redis'
  const qualified = (o: DbObject) => {
    const q = (s: string) => (sqlDialect(conn.type) === 'mysql' ? `\`${s}\`` : /^[a-z_][a-z0-9_]*$/.test(s) ? s : `"${s}"`)
    return schema && schema !== 'public' ? `${q(schema)}.${q(o.name)}` : q(o.name)
  }
  const sampleQuery = (o: DbObject) =>
    isRedis ? `SCAN 0 MATCH ${o.name.startsWith('(') ? '*' : o.name} COUNT 100` : isEs ? `GET /${o.name}/_search\n{\n  "query": { "match_all": {} },\n  "size": 20\n}` : `SELECT * FROM ${qualified(o)} LIMIT 100;`
  const noun = isRedis ? () => '键分组' : isEs ? (o: DbObject) => (o.type === 'view' ? '别名' : '索引') : (o: DbObject) => (o.type === 'view' ? '视图' : '表')

  const menu = async (o: DbObject) => {
    setSelection({ connectionId: conn.id, database, schema })
    const isView = o.type === 'view'
    const n = noun(o)
    const choice = await api.ui.contextMenu([
      { id: 'open', label: `打开${n}` },
      { id: 'structure', label: isRedis ? '查看概况' : isEs ? '查看映射' : isView ? '查看定义' : '查看结构' },
      { id: 'query', label: isRedis ? '新建查询（SCAN）' : isEs ? '新建查询（_search）' : '新建查询（SELECT）' },
      { type: 'separator' },
      { id: 'ai', label: `AI 解读这个${n}` },
      { id: 'copy', label: '复制名称' },
      // 数据导入：只读连接置灰（主进程同样会拒绝）
      // 测试数据只产出 INSERT 语句文本，只读连接上也可以生成和复制（执行按钮置灰）
      ...(canImport(conn) && !isView
        ? [{ type: 'separator' as const }, { id: 'import', label: '导入数据…', enabled: !conn.readonly }, { id: 'testdata', label: 'AI 生成测试数据…' }]
        : []),
      ...(isEs && isView
        ? []
        : [
            { type: 'separator' as const },
            // 只读连接：清空 / 删除置灰（主进程同样会拒绝）
            ...(isView || isRedis ? [] : [{ id: 'truncate', label: isEs ? '清空索引（删除所有文档）…' : '清空表…', enabled: !conn.readonly }]),
            { id: 'drop', label: isRedis ? '删除这个分组下的全部键…' : `删除${n}…`, enabled: !conn.readonly }
          ])
    ])
    const ref = { connectionId: conn.id, database, schema, table: o.name }
    switch (choice) {
      case 'open':
        return openData(o)
      case 'structure':
        return openStructure(o)
      case 'query':
        return openQuery({ connectionId: conn.id, database, sql: sampleQuery(o), autoRun: true })
      case 'ai':
        return void sendChat(`请解读${n} ${o.name}：先查看它的结构和一些样例数据，说明它的用途、各${isEs || isRedis ? '字段' : '列'}含义，以及和其他${n}的关系。`, {
          connectionId: conn.id,
          database,
          focusTable: { schema, table: o.name }
        })
      case 'copy':
        return void api.ui.copyText(o.name)
      case 'import':
        return openImportDialog({ connectionId: conn.id, database, schema, table: o.name })
      case 'testdata': {
        if (conn.env === 'prod') {
          const ok = await api.ui.confirm({
            message: `「${conn.name}」是${ENV_LABEL.prod}环境连接，确定要为表「${o.name}」生成测试数据吗？`,
            detail: '生成的 INSERT 语句只会显示在对话框里；执行时还会在查询页再确认一次。一般不建议往生产库写入测试数据。',
            okLabel: '继续',
            danger: true
          })
          if (!ok) return
        }
        return openTestDataDialog({ connectionId: conn.id, database, schema, table: o.name })
      }
      case 'truncate':
      case 'drop': {
        const verb = choice === 'drop' ? '删除' : '清空'
        const ok = await api.ui.confirm({
          message: `${conn.env === 'prod' ? `【生产环境「${conn.name}」】` : ''}确定要${verb}${n}「${o.name}」吗？`,
          detail: isRedis ? `匹配 ${o.name} 的所有键都会被永久删除，无法恢复。` : choice === 'drop' ? `${n}的结构和所有数据都会被永久删除，无法恢复。` : `${n}中所有数据都会被删除，无法恢复。`,
          okLabel: verb,
          danger: true
        })
        if (!ok) return
        try {
          await api.db.dropOrTruncate(ref, choice, o.type)
          toast(`已${verb} ${o.name}`, 'success')
          refreshTree(`conn:${conn.id}`)
        } catch (e) {
          toast(errMsg(e), 'error')
        }
      }
    }
  }

  return (
    <>
      <Row
        depth={depth}
        expandable
        expanded={expanded}
        onToggle={() => setOpen(!open)}
        icon={expanded ? <FolderOpen size={14} color="var(--fg-muted)" /> : <Folder size={14} color="var(--fg-muted)" />}
        label={isRedis ? '键分组' : isEs ? (type === 'table' ? '索引' : '别名 / 数据流') : type === 'table' ? '表' : '视图'}
        badge={<span className="badge">{objects.length}</span>}
      />
      {expanded &&
        objects.map((o) => (
          <Row
            key={o.name}
            depth={depth + 1}
            icon={type === 'table' ? <Table2 size={14} color="var(--accent)" /> : <Eye size={14} color="var(--ai)" />}
            label={o.name}
            badge={(isEs || isRedis) && o.comment ? <span className="badge">{o.comment.split(' · ')[0]}</span> : undefined}
            title={o.comment ? `${o.name} — ${o.comment}` : o.name}
            onClick={() => setSelection({ connectionId: conn.id, database, schema })}
            onDoubleClick={() => openData(o)}
            onContextMenu={() => void menu(o)}
          />
        ))}
    </>
  )
}

function ObjectList(props: { conn: ConnectionInfo; database: string; schema?: string; depth: number; filter: string }) {
  const version = useApp((s) => s.treeVersion[`conn:${props.conn.id}`] ?? 0)
  const { items, error, loading } = useChildren(true, version, () => api.db.objects(props.conn.id, props.database, props.schema))
  if (!items) return <Status depth={props.depth} loading={loading} error={error} />
  return (
    <>
      <ObjectGroup {...props} type="table" objects={items} />
      {items.some((o) => o.type === 'view') && <ObjectGroup {...props} type="view" objects={items} />}
    </>
  )
}

function SchemaNode(props: { conn: ConnectionInfo; database: string; schema: string; depth: number; filter: string; defaultOpen: boolean }) {
  const [open, setOpen] = useState(props.defaultOpen)
  const selection = useApp((s) => s.selection)
  const setSelection = useApp((s) => s.setSelection)
  const openImportDialog = useApp((s) => s.openImportDialog)
  const selected = selection.connectionId === props.conn.id && selection.database === props.database && selection.schema === props.schema
  const menu = async () => {
    setSelection({ connectionId: props.conn.id, database: props.database, schema: props.schema })
    const choice = await api.ui.contextMenu([{ id: 'import-new', label: '导入为新表…', enabled: !props.conn.readonly }])
    if (choice === 'import-new') openImportDialog({ connectionId: props.conn.id, database: props.database, schema: props.schema })
  }
  return (
    <>
      <Row
        depth={props.depth}
        expandable
        expanded={open || !!props.filter}
        selected={selected}
        onToggle={() => setOpen(!open)}
        onContextMenu={() => void menu()}
        onClick={() => setSelection({ connectionId: props.conn.id, database: props.database, schema: props.schema })}
        icon={<Layers size={14} color="var(--fg-muted)" />}
        label={props.schema}
      />
      {(open || !!props.filter) && <ObjectList {...props} depth={props.depth + 1} />}
    </>
  )
}

function DatabaseNode(props: { conn: ConnectionInfo; database: string; depth: number; filter: string; defaultOpen: boolean }) {
  const { conn, database, depth } = props
  const [open, setOpen] = useState(props.defaultOpen)
  const selection = useApp((s) => s.selection)
  const setSelection = useApp((s) => s.setSelection)
  const openQuery = useApp((s) => s.openQuery)
  const refreshTree = useApp((s) => s.refreshTree)
  const openImportDialog = useApp((s) => s.openImportDialog)
  const version = useApp((s) => s.treeVersion[`conn:${conn.id}`] ?? 0)
  const isPg = conn.type === 'postgres'
  const serverVersion = useApp((s) => s.connected[conn.id])
  const schemas = useChildren(isPg && open, version, () => api.db.schemas(conn.id, database))
  const selected = selection.connectionId === conn.id && selection.database === database && !selection.schema

  const menu = async () => {
    setSelection({ connectionId: conn.id, database })
    const choice = await api.ui.contextMenu([
      { id: 'query', label: '新建查询' },
      { id: 'ai', label: '让 AI 介绍这个库' },
      ...(canImport(conn) ? [{ id: 'import-new', label: '导入为新表…', enabled: !conn.readonly }] : []),
      { type: 'separator' },
      { id: 'refresh', label: '刷新' }
    ])
    if (choice === 'query') openQuery({ connectionId: conn.id, database })
    else if (choice === 'import-new') openImportDialog({ connectionId: conn.id, database, schema: isPg ? 'public' : undefined })
    else if (choice === 'refresh') refreshTree(`conn:${conn.id}`)
    else if (choice === 'ai') {
      void useChat.getState().send('这个数据库里有哪些表？请按业务模块归类，说明每张表的用途和表之间的关系。', {
        connectionId: conn.id,
        database
      })
    }
  }

  return (
    <>
      <Row
        depth={depth}
        expandable
        expanded={open}
        selected={selected}
        onToggle={() => setOpen(!open)}
        onClick={() => setSelection({ connectionId: conn.id, database })}
        onContextMenu={() => void menu()}
        icon={<Database size={14} color={TYPE_COLOR[effectiveDbType(conn.type, serverVersion)]} />}
        label={database}
      />
      {open &&
        (isPg ? (
          schemas.items ? (
            schemas.items.map((s) => (
              <SchemaNode key={s} conn={conn} database={database} schema={s} depth={depth + 1} filter={props.filter} defaultOpen={s === 'public'} />
            ))
          ) : (
            <Status depth={depth + 1} loading={schemas.loading} error={schemas.error} />
          )
        ) : (
          <ObjectList conn={conn} database={database} depth={depth + 1} filter={props.filter} />
        ))}
    </>
  )
}

function ConnectionNode({ conn, filter }: { conn: ConnectionInfo; filter: string }) {
  const [open, setOpen] = useState(false)
  const connected = useApp((s) => s.connected[conn.id])
  const connect = useApp((s) => s.connect)
  const disconnect = useApp((s) => s.disconnect)
  const selection = useApp((s) => s.selection)
  const setSelection = useApp((s) => s.setSelection)
  const openQuery = useApp((s) => s.openQuery)
  const openConnectionDialog = useApp((s) => s.openConnectionDialog)
  const refreshTree = useApp((s) => s.refreshTree)
  const loadConnections = useApp((s) => s.loadConnections)
  const openImportDialog = useApp((s) => s.openImportDialog)
  const version = useApp((s) => s.treeVersion[`conn:${conn.id}`] ?? 0)
  const [connecting, setConnecting] = useState(false)
  const [defaultDb, setDefaultDb] = useState<string | undefined>()
  const dbs = useChildren(open && !!connected, version, async () => {
    setDefaultDb(await api.db.defaultDatabase(conn.id))
    return api.db.databases(conn.id)
  })

  const toggle = async () => {
    if (open) return setOpen(false)
    if (!connected) {
      setConnecting(true)
      const ok = await connect(conn.id)
      setConnecting(false)
      if (!ok) return
    }
    setOpen(true)
  }

  const menu = async () => {
    setSelection({ connectionId: conn.id })
    const choice = await api.ui.contextMenu([
      { id: 'query', label: '新建查询' },
      connected ? { id: 'disconnect', label: '断开连接' } : { id: 'connect', label: '连接' },
      { id: 'refresh', label: '刷新', enabled: !!connected },
      // SQLite 没有库节点：在连接上提供「导入为新表」
      ...(conn.type === 'sqlite' ? [{ id: 'import-new', label: '导入为新表…', enabled: !!connected && !conn.readonly }] : []),
      { type: 'separator' },
      { id: 'edit', label: '编辑连接…' },
      { id: 'duplicate', label: '复制连接' },
      { id: 'export', label: '导出连接…' },
      { id: 'delete', label: '删除连接…' }
    ])
    switch (choice) {
      case 'query':
        openQuery({ connectionId: conn.id, database: defaultDb })
        break
      case 'connect':
        await toggle()
        break
      case 'disconnect':
        await disconnect(conn.id)
        setOpen(false)
        break
      case 'refresh':
        refreshTree(`conn:${conn.id}`)
        break
      case 'import-new':
        openImportDialog({ connectionId: conn.id, database: SINGLE_DB_NAME.sqlite! })
        break
      case 'edit':
        openConnectionDialog(conn)
        break
      case 'duplicate': {
        openConnectionDialog({ ...conn, id: '', name: `${conn.name} 副本`, hasPassword: false })
        break
      }
      case 'export':
        useApp.getState().openConnectionExport([conn.id])
        break
      case 'delete': {
        const ok = await api.ui.confirm({ message: `删除连接「${conn.name}」？`, detail: '只删除保存的连接配置，不会影响数据库本身。', okLabel: '删除', danger: true })
        if (ok) {
          await api.connections.remove(conn.id)
          await loadConnections()
        }
      }
    }
  }

  const selected = selection.connectionId === conn.id && !selection.database
  return (
    <>
      <Row
        depth={0}
        expandable
        expanded={open}
        selected={selected}
        onToggle={() => void toggle()}
        onClick={() => setSelection({ connectionId: conn.id })}
        onDoubleClick={() => void toggle()}
        onContextMenu={() => void menu()}
        icon={connecting ? <Loader2 size={14} className="spin" /> : <Server size={14} color={TYPE_COLOR[effectiveDbType(conn.type, connected)]} />}
        label={conn.name}
        title={`${DB_TYPE_LABEL[effectiveDbType(conn.type, connected)]} · ${conn.type === 'sqlite' ? conn.filePath : `${conn.host}:${conn.port}`}${
          conn.env ? `\n环境：${ENV_LABEL[conn.env]}` : ''
        }${conn.readonly ? '\n只读连接' : ''}${connected ? `\n${connected}` : ''}`}
        accent={connectionColor(conn)}
        badge={
          <>
            <EnvBadge conn={conn} />
            {connected ? <span className="dot" style={{ background: 'var(--success)' }} /> : null}
          </>
        }
      />
      {open &&
        connected &&
        (dbs.items ? (
          isSingleDatabase(conn.type) ? (
            <ObjectList conn={conn} database={SINGLE_DB_NAME[conn.type]!} depth={1} filter={filter} />
          ) : (
            dbs.items.map((d) => <DatabaseNode key={d} conn={conn} database={d} depth={1} filter={filter} defaultOpen={d === defaultDb} />)
          )
        ) : (
          <Status depth={1} loading={dbs.loading} error={dbs.error} />
        ))}
    </>
  )
}

export function Sidebar() {
  const connections = useApp((s) => s.connections)
  const openConnectionDialog = useApp((s) => s.openConnectionDialog)
  const setConnectionImportOpen = useApp((s) => s.setConnectionImportOpen)
  const [filter, setFilter] = useState('')
  return (
    <div className="sidebar">
      <div className="sidebar-header">
        {/* 新建连接保持第一个按钮（界面流程脚本按 .sidebar-header .icon-btn 点它） */}
        <button className="icon-btn" title="新建连接 (⌘N)" onClick={() => openConnectionDialog()}>
          <Plus size={16} />
        </button>
        <button className="icon-btn conn-import-btn" title="导入连接：从 YAML 文件批量导入，或从 Navicat 迁移" onClick={() => setConnectionImportOpen(true)}>
          <Import size={16} />
        </button>
        <button
          className="icon-btn conn-export-btn"
          title="导出连接：写成 YAML 文件，可在另一台机器上用「导入连接」导入"
          disabled={connections.length === 0}
          onClick={() => useApp.getState().openConnectionExport()}
        >
          <FileOutput size={16} />
        </button>
        <button
          className="icon-btn"
          title="结构对比：对比两个库的表结构并生成同步脚本"
          onClick={() => useApp.getState().openTab({ kind: 'schema-diff', title: '结构对比' })}
        >
          <GitCompareArrows size={16} />
        </button>
      </div>
      <div className="sidebar-search">
        <Search size={13} />
        <input className="input" placeholder="筛选表名" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="tree">
        <div className="tree-section">连接</div>
        {connections.length === 0 && (
          <div className="tree-msg" style={{ padding: '4px 8px', whiteSpace: 'normal' }}>
            还没有连接。点击右上角 + 新建 MySQL、PostgreSQL、SQLite、Doris、SelectDB 或 Elasticsearch 连接，或用旁边的导入按钮从 YAML 文件、Navicat 批量导入。
          </div>
        )}
        {connections.map((c) => (
          <ConnectionNode key={c.id} conn={c} filter={filter.trim().toLowerCase()} />
        ))}
      </div>
    </div>
  )
}
