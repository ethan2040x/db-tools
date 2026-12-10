import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Loader2, RefreshCw, Sparkles, Table2, X } from 'lucide-react'
import type { CellValue, TableAnnotation, TableDetail } from '@shared/types'
import { annotationKey, MAX_COLUMN_NOTE, MAX_TABLE_NOTE, parseAnnotationDraft } from '@shared/annotations'
import { api } from '../lib/api'
import { errMsg, toast, uid } from '../lib/util'
import { useApp, type Tab } from '../store'
import { useChat } from '../chat'
import { DataGrid } from '../components/DataGrid'
import { SqlEditor } from '../components/SqlEditor'

type Sub = 'columns' | 'indexes' | 'fks' | 'ddl'

/** 「业务备注」在列表格里的列序号（名称、类型、可空、默认值、主键、自增、注释之后） */
const NOTE_COL = 7
const NOTE_EDITABLE = new Set([NOTE_COL])
const EMPTY: TableAnnotation = { columns: {} }

/** AI 备注草稿的一条：表说明（column 为空）或某一列 */
interface DraftItem {
  column?: string
  value: string
}

interface AiDraftState {
  open: boolean
  status: 'idle' | 'streaming' | 'done' | 'error'
  instruction: string
  requestId?: string
  text: string
  error?: string
  items: DraftItem[]
}

const AI_CLOSED: AiDraftState = { open: false, status: 'idle', instruction: '', text: '', items: [] }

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
  const [annotation, setAnnotation] = useState<TableAnnotation>(EMPTY)
  // 最近一次读取 / 保存完成后的整表备注，以及保存队列：每次保存都基于上一次保存完成后的最新值，
  // 连续快速保存（改完一列马上改下一列）不会互相覆盖
  const savedRef = useRef<TableAnnotation>(EMPTY)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [tableNote, setTableNote] = useState('')
  const [ai, setAi] = useState<AiDraftState>(AI_CLOSED)
  const ref = useMemo(
    () => ({ connectionId: tab.connectionId!, database: tab.database!, schema: tab.schema, table: tab.table! }),
    [tab.connectionId, tab.database, tab.schema, tab.table]
  )

  const loadAnnotation = async () => {
    try {
      const all = await api.annotations.get(ref.connectionId, ref.database)
      const a = all[annotationKey(type, ref.schema, ref.table)] ?? EMPTY
      savedRef.current = a
      setAnnotation(a)
      setTableNote(a.note ?? '')
    } catch (e) {
      toast(`读取业务备注失败：${errMsg(e)}`, 'error')
    }
  }

  /**
   * 保存整张表的备注（本机 annotations.json），返回是否成功。
   * update 拿到的是上一次保存完成后的最新值；多次调用按顺序排队执行。
   */
  const saveAnnotation = (update: (current: TableAnnotation) => TableAnnotation): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      const before = savedRef.current
      try {
        const saved = (await api.annotations.save(ref, update(before))) ?? EMPTY
        savedRef.current = saved
        setAnnotation(saved)
        // 只有表说明确实变了才回填输入框，避免冲掉用户正在输入的内容
        if ((saved.note ?? '') !== (before.note ?? '')) setTableNote(saved.note ?? '')
        toast('业务备注已保存', 'success')
        return true
      } catch (e) {
        toast(`保存业务备注失败：${errMsg(e)}`, 'error')
        return false
      }
    }
    const p = saveQueue.current.then(run)
    saveQueue.current = p
    return p
  }

  const saveTableNote = () => {
    const value = tableNote
    if (value.trim() === (savedRef.current.note ?? '')) return
    void saveAnnotation((cur) => ({ ...cur, note: value }))
  }

  const saveColumnNote = (column: string, value: string) =>
    saveAnnotation((cur) => ({ ...cur, columns: { ...cur.columns, [column]: value } }))

  const load = async () => {
    if (!(await connect(tab.connectionId!))) return
    setLoading(true)
    setError(null)
    try {
      // 先等备注读完再显示表格：列宽按首次渲染的内容估算
      const [d] = await Promise.all([api.db.describe(ref), loadAnnotation()])
      setDetail(d)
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

  // ---------- AI 生成备注：复用 ⌘K 内联生成的通道，只产出草稿 ----------

  useEffect(
    () =>
      api.ai.onInline((e) => {
        setAi((s) => {
          if (!s.requestId || e.requestId !== s.requestId) return s
          if (e.type === 'delta') return { ...s, text: s.text + e.text }
          if (e.type === 'error') return { ...s, status: 'error', error: e.message }
          try {
            const draft = parseAnnotationDraft(e.sql)
            const items: DraftItem[] = []
            if (draft.note) items.push({ value: draft.note })
            // 只保留表里真实存在的列，按表结构的顺序排列
            for (const c of detail?.columns ?? []) if (draft.columns[c.name]) items.push({ column: c.name, value: draft.columns[c.name] })
            if (items.length === 0) return { ...s, status: 'error', text: e.sql, error: 'AI 给出的列名和表结构对不上，请重新生成' }
            return { ...s, status: 'done', text: e.sql, items }
          } catch (err) {
            return { ...s, status: 'error', text: e.sql, error: errMsg(err) }
          }
        })
      }),
    [detail]
  )

  const generateDraft = () => {
    const requestId = uid()
    setAi((s) => ({ ...s, open: true, status: 'streaming', requestId, text: '', error: undefined, items: [] }))
    void api.ai.inline({
      requestId,
      instruction: ai.instruction,
      context: { connectionId: ref.connectionId, database: ref.database },
      annotate: { schema: ref.schema, table: ref.table }
    })
  }

  const closeAi = () => {
    if (ai.status === 'streaming' && ai.requestId) void api.ai.cancelInline(ai.requestId)
    setAi(AI_CLOSED)
  }

  const removeDraft = (item: DraftItem) => setAi((s) => ({ ...s, items: s.items.filter((x) => x !== item) }))
  const editDraft = (item: DraftItem, value: string) =>
    setAi((s) => ({ ...s, items: s.items.map((x) => (x === item ? { ...x, value } : x)) }))

  /** 采用若干条草稿：合并进已保存的备注后一次写入 */
  const adoptDrafts = async (items: DraftItem[]) => {
    const ok = await saveAnnotation((cur) => {
      const next: TableAnnotation = { ...cur, columns: { ...cur.columns } }
      for (const it of items) {
        if (!it.value.trim()) continue
        if (it.column) next.columns[it.column] = it.value
        else next.note = it.value
      }
      return next
    })
    if (!ok) return
    setAi((s) => {
      const left = s.items.filter((x) => !items.includes(x))
      return left.length ? { ...s, items: left } : AI_CLOSED
    })
  }

  const colRows: CellValue[][] =
    detail?.columns.map((c) => [
      c.name,
      c.dataType,
      c.nullable ? '是' : '否',
      c.defaultValue,
      c.isPrimaryKey ? '✓' : '',
      c.autoIncrement ? '✓' : '',
      c.comment ?? '',
      annotation.columns[c.name] ?? ''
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
        <>
          <div className="toolbar annot-bar">
            <span className="muted">业务备注</span>
            <input
              className="input annot-table-note"
              placeholder="写下这张表的业务说明（只保存在本机，提问时随表结构发给 AI）"
              value={tableNote}
              maxLength={MAX_TABLE_NOTE}
              onChange={(e) => setTableNote(e.target.value)}
              onBlur={saveTableNote}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                else if (e.key === 'Escape') setTableNote(annotation.note ?? '')
              }}
            />
            <span className="faint" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
              双击「业务备注」列编辑列备注
            </span>
            {detail.comment && (
              <span className="muted annot-db-comment" title={detail.comment}>
                数据库注释：{detail.comment}
              </span>
            )}
            <button className="btn ai" onClick={() => setAi((s) => ({ ...s, open: true }))} title="根据表结构和少量样例数据生成备注草稿">
              <Sparkles size={13} /> AI 生成备注
            </button>
          </div>
          <div className="annot-body">
            {ai.open && (
              <div className="inline-ai annot-ai">
                <div className="inline-ai-input">
                  <Sparkles size={15} color="var(--ai)" />
                  <input
                    autoFocus
                    placeholder="可选：补充说明，例如 status 字段的取值规则…（↩ 生成）"
                    value={ai.instruction}
                    onChange={(e) => setAi((s) => ({ ...s, instruction: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') closeAi()
                      else if (e.key === 'Enter' && ai.status !== 'streaming') {
                        e.preventDefault()
                        generateDraft()
                      }
                    }}
                  />
                  {ai.status === 'streaming' && <Loader2 size={15} className="spin" color="var(--ai)" />}
                </div>
                {ai.status === 'streaming' && <div className="inline-ai-preview typing">{ai.text}</div>}
                {ai.status === 'done' && (
                  <div className="annot-drafts">
                    {ai.items.map((it) => (
                      <div key={it.column ?? '\u0000table'} className="annot-draft">
                        <span className="annot-draft-name" title={it.column ?? '表说明'}>
                          {it.column ?? '表说明'}
                        </span>
                        <input
                          className="input"
                          value={it.value}
                          maxLength={it.column ? MAX_COLUMN_NOTE : MAX_TABLE_NOTE}
                          onChange={(e) => editDraft(it, e.target.value)}
                        />
                        <button className="icon-btn" title="采用这条" onClick={() => void adoptDrafts([it])}>
                          <Check size={14} />
                        </button>
                        <button className="icon-btn" title="忽略这条" onClick={() => removeDraft(it)}>
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {ai.status === 'error' && <div className="inline-ai-actions error-text">{ai.error}</div>}
                <div className="inline-ai-actions muted">
                  <span style={{ flex: 1 }}>
                    {ai.status === 'streaming'
                      ? 'AI 正在根据表结构和样例数据编写备注…'
                      : ai.status === 'done'
                        ? '逐条确认或修改后采用；采用前不会保存'
                        : '会把这张表的结构和不超过 5 行样例数据发给 AI · ↩ 生成 · Esc 关闭'}
                  </span>
                  {ai.status === 'done' && (
                    <button className="btn primary" onClick={() => void adoptDrafts(ai.items)}>
                      全部采用
                    </button>
                  )}
                  {ai.status !== 'streaming' && (
                    <button className="btn" onClick={generateDraft}>
                      {ai.status === 'idle' ? '生成' : '重新生成'}
                    </button>
                  )}
                  <button className="btn ghost" onClick={closeAi}>
                    {ai.status === 'streaming' ? '取消' : '关闭'}
                  </button>
                </div>
              </div>
            )}
            <DataGrid
              columns={['名称', '类型', '可空', '默认值', '主键', '自增', '注释', '业务备注'].map((name) => ({ name }))}
              rows={colRows}
              editable
              editableColumns={NOTE_EDITABLE}
              editMaxLength={MAX_COLUMN_NOTE}
              onEdit={(r, _c, value) => {
                const column = detail.columns[r]?.name
                if (column) void saveColumnNote(column, value === null ? '' : String(value))
              }}
            />
          </div>
        </>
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
