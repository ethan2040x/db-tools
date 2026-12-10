import { useEffect, useState } from 'react'
import { Copy, Loader2, RefreshCw, Sparkles, Table2 } from 'lucide-react'
import type { CellValue, TableDetail } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp, type Tab } from '../store'
import { useChat } from '../chat'
import { DataGrid } from '../components/DataGrid'
import { SqlEditor } from '../components/SqlEditor'

type Sub = 'columns' | 'indexes' | 'fks' | 'ddl'

export function StructureTab({ tab }: { tab: Tab }) {
  const connect = useApp((s) => s.connect)
  const openTab = useApp((s) => s.openTab)
  const connections = useApp((s) => s.connections)
  const sendChat = useChat((s) => s.send)
  const type = connections.find((c) => c.id === tab.connectionId)?.type ?? 'mysql'
  const isEs = type === 'elasticsearch'
  const isRedis = type === 'redis'
  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [sub, setSub] = useState<Sub>('columns')

  const load = async () => {
    if (!(await connect(tab.connectionId!))) return
    setLoading(true)
    setError(null)
    try {
      setDetail(await api.db.describe({ connectionId: tab.connectionId!, database: tab.database!, schema: tab.schema, table: tab.table! }))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.connectionId, tab.database, tab.schema, tab.table])

  const colRows: CellValue[][] =
    detail?.columns.map((c) => [
      c.name,
      c.dataType,
      c.nullable ? '是' : '否',
      c.defaultValue,
      c.isPrimaryKey ? '✓' : '',
      c.autoIncrement ? '✓' : '',
      c.comment ?? ''
    ]) ?? []
  const idxRows: CellValue[][] =
    detail?.indexes.map((i) => [i.name, i.columns.join(', '), i.primary ? '主键' : i.unique ? '唯一' : '普通']) ?? []
  const fkRows: CellValue[][] =
    detail?.foreignKeys.map((f) => [f.name, f.columns.join(', '), f.refTable, f.refColumns.join(', ')]) ?? []

  return (
    <>
      <div className="subtabs">
        {(
          (isRedis
            ? [
                ['columns', '列'],
                ['ddl', '概况 / 常用命令']
              ]
            : isEs
            ? [
                ['columns', `字段${detail ? ` (${detail.columns.length})` : ''}`],
                ['ddl', 'Mapping / Settings']
              ]
            : [
                ['columns', `列${detail ? ` (${detail.columns.length})` : ''}`],
                ['indexes', `索引${detail ? ` (${detail.indexes.length})` : ''}`],
                ['fks', `外键${detail ? ` (${detail.foreignKeys.length})` : ''}`],
                ['ddl', 'DDL']
              ]) as [Sub, string][]
        ).map(([k, label]) => (
          <span key={k} className={`rtab ${sub === k ? 'active' : ''}`} onClick={() => setSub(k)}>
            {label}
          </span>
        ))}
        <span style={{ flex: 1 }} />
        <button className="icon-btn" title="刷新" onClick={() => void load()}>
          {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
        </button>
        <button
          className="btn ghost"
          onClick={() => openTab({ ...tab, kind: 'table', title: tab.table! })}
          title="打开表数据"
        >
          <Table2 size={13} /> 数据
        </button>
        <button
          className="btn ai"
          onClick={() =>
            void sendChat(
              isRedis
                ? `请解读 Redis 键分组 ${tab.table}：抽样查看几个键的类型和内容，说明这组键的用途、数据结构选择和过期策略是否合理，以及可能的改进建议。`
                : isEs
                ? `请解读索引 ${tab.table} 的 mapping：它的用途、各字段的含义与类型选择是否合理（text/keyword、日期格式、是否需要 keyword 子字段等），以及可能的改进建议。`
                : `请解读表 ${tab.table} 的结构：它的用途、每一列的含义、主键/索引/外键设计是否合理，以及可能的改进建议。`,
              { connectionId: tab.connectionId, database: tab.database, focusTable: { schema: tab.schema, table: tab.table! } }
            )
          }
        >
          <Sparkles size={13} /> AI 解读
        </button>
      </div>
      {error && <div className="banner error">{error}</div>}
      {detail && sub === 'columns' && (
        <DataGrid
          columns={['名称', '类型', '可空', '默认值', '主键', '自增', '注释'].map((name) => ({ name }))}
          rows={colRows}
        />
      )}
      {detail && sub === 'indexes' && <DataGrid columns={['名称', '列', '类型'].map((name) => ({ name }))} rows={idxRows} />}
      {detail && sub === 'fks' && (
        <DataGrid columns={['名称', '列', '引用表', '引用列'].map((name) => ({ name }))} rows={fkRows} />
      )}
      {detail && sub === 'ddl' && (
        <div className="ddl-view">
          <div className="toolbar">
            <span className="muted" style={{ flex: 1 }}>
              {isRedis ? '键分组概况（下面的命令可以复制到查询编辑器执行）' : isEs ? '索引定义（可直接作为建索引请求）' : detail.type === 'view' ? '视图定义' : '建表语句'}
            </span>
            <button
              className="btn"
              onClick={() => void api.ui.copyText(detail.ddl).then(() => toast('已复制', 'success'))}
            >
              <Copy size={13} /> 复制
            </button>
          </div>
          <div className="editor-wrap" style={{ flex: 1 }}>
            <SqlEditor value={detail.ddl} type={type} readOnly />
          </div>
        </div>
      )}
    </>
  )
}
