import { useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Loader2, Play, Sparkles, TextCursorInput } from 'lucide-react'
import type { TableDetail } from '@shared/types'
import { ENV_LABEL, effectiveDbType, sqlDialect } from '@shared/types'
import {
  TESTDATA_DEFAULT_ROWS,
  TESTDATA_FK_VALUES,
  TESTDATA_MAX_NOTE,
  TESTDATA_MAX_ROWS,
  TESTDATA_SAMPLE_ROWS,
  checkTestDataSql,
  testDataNeedsConfirm
} from '@shared/testData'
import { api } from '../lib/api'
import { commands, errMsg, toast, uid } from '../lib/util'
import { useApp, type TestDataDialogTarget } from '../store'

/** AI 生成测试数据（对象树右键表「AI 生成测试数据…」）：只产出 INSERT 语句文本，执行走查询页已有的流程 */
export function TestDataDialog() {
  const target = useApp((s) => s.testDataDialog)
  if (!target) return null
  return <TestDataPanel key={`${target.connectionId}/${target.database}/${target.schema ?? ''}/${target.table}`} target={target} />
}

interface GenState {
  requestId?: string
  status: 'idle' | 'streaming' | 'done' | 'error'
  /** 流式收到的原文 */
  text: string
  error?: string
  /** 这次生成要求的行数（校验用） */
  rows: number
}

function TestDataPanel({ target }: { target: TestDataDialogTarget }) {
  const close = useApp((s) => s.closeTestDataDialog)
  const connect = useApp((s) => s.connect)
  const conn = useApp((s) => s.connections.find((c) => c.id === target.connectionId))
  const serverVersion = useApp((s) => s.connected[target.connectionId])
  const dialect = sqlDialect(conn ? effectiveDbType(conn.type, serverVersion) : 'sqlite') ?? 'sqlite'
  const readonly = !!conn?.readonly
  const isProd = conn?.env === 'prod'

  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rows, setRows] = useState(TESTDATA_DEFAULT_ROWS)
  const [note, setNote] = useState('')
  const [useSamples, setUseSamples] = useState(false)
  const [gen, setGen] = useState<GenState>({ status: 'idle', text: '', rows: TESTDATA_DEFAULT_ROWS })
  /** 生成完成后可以在框里修改；校验针对当前内容 */
  const [sql, setSql] = useState('')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!(await connect(target.connectionId))) return
      try {
        const d = await api.db.describe(target)
        if (!cancelled) setDetail(d)
      } catch (e) {
        if (!cancelled) setLoadError(errMsg(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [target, connect])

  const genRef = useRef(gen)
  genRef.current = gen
  useEffect(
    () =>
      api.ai.onInline((e) => {
        const cur = genRef.current
        if (!cur.requestId || e.requestId !== cur.requestId) return
        // 函数式更新：同一次渲染前连续到达的多个事件都基于最新的状态，不会丢掉前一个 delta
        const update = (fn: (g: typeof cur) => typeof cur) => setGen((g) => (g.requestId === e.requestId ? fn(g) : g))
        if (e.type === 'delta') return update((g) => ({ ...g, text: g.text + e.text }))
        if (e.type === 'error') return update((g) => ({ ...g, status: 'error', error: e.message }))
        setSql(e.sql)
        update((g) => ({ ...g, status: 'done', text: e.sql }))
      }),
    []
  )

  const check = useMemo(
    () =>
      gen.status === 'done' && detail
        ? checkTestDataSql(
            sql,
            dialect,
            { table: target.table, schema: dialect === 'postgres' ? target.schema || 'public' : undefined, database: target.database },
            detail.columns.map((c) => c.name),
            gen.rows
          )
        : null,
    [gen.status, gen.rows, sql, dialect, detail, target]
  )

  const generate = () => {
    const requestId = uid()
    setGen({ requestId, status: 'streaming', text: '', rows })
    setSql('')
    void api.ai.inline({
      requestId,
      instruction: note.slice(0, TESTDATA_MAX_NOTE),
      context: { connectionId: target.connectionId, database: target.database },
      testData: { schema: target.schema, table: target.table, rows, useSamples }
    })
  }

  const cancel = () => {
    if (gen.requestId) void api.ai.cancelInline(gen.requestId)
    setGen((g) => ({ ...g, requestId: undefined, status: 'idle' }))
  }

  const tryClose = () => {
    if (gen.status === 'streaming') cancel()
    close()
  }

  const hasSql = gen.status === 'done' && !!sql.trim()

  const insert = () => {
    const { tabs, activeTabId, openQuery } = useApp.getState()
    const active = tabs.find((t) => t.id === activeTabId)
    // 当前查询页就是这个连接和库：插到光标处；否则新开一个查询页
    if (active?.kind === 'query' && active.connectionId === target.connectionId && active.database === target.database) commands.emit('insert-sql', sql)
    else openQuery({ connectionId: target.connectionId, database: target.database, sql, title: `测试数据 · ${target.table}` })
    close()
  }

  const execute = async () => {
    if (readonly || !check) return
    if (testDataNeedsConfirm(check)) {
      const ok = await api.ui.confirm({
        message: '校验发现不是单纯写入目标表的 INSERT 语句，确定要执行吗？',
        detail: check.issues
          .filter((i) => i.level === 'error')
          .map((i) => `• ${i.statement ? `第 ${i.statement} 条：` : ''}${i.message}`)
          .join('\n'),
        okLabel: '仍要执行',
        danger: true
      })
      if (!ok) return
    }
    // 走查询页已有的执行流程：危险语句和生产环境的确认都在那里
    useApp.getState().openQuery({ connectionId: target.connectionId, database: target.database, sql, autoRun: true, title: `测试数据 · ${target.table}` })
    close()
  }

  const fks = detail?.foreignKeys ?? []

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && tryClose()}>
      <div className="modal testdata-modal" onKeyDown={(e) => e.key === 'Escape' && tryClose()}>
        <div className="modal-head">AI 生成测试数据 · {target.table}</div>
        <div className="modal-body">
          {isProd && (
            <div className="banner error testdata-banner">
              这是{ENV_LABEL.prod}环境连接「{conn?.name}」。生成的语句只显示在这里；执行时查询页还会再确认一次。
            </div>
          )}
          {readonly && <div className="banner testdata-banner testdata-readonly">只读连接：只能生成和复制，不能执行。</div>}
          {loadError && <div className="banner error testdata-banner">{loadError}</div>}

          <div className="form-row">
            <label>行数</label>
            <div className="form-inline">
              <input
                className="input mono testdata-rows"
                style={{ width: 100 }}
                type="number"
                min={1}
                max={TESTDATA_MAX_ROWS}
                value={rows}
                onChange={(e) => setRows(Math.max(1, Math.min(TESTDATA_MAX_ROWS, Math.floor(Number(e.target.value) || 1))))}
              />
              <span className="faint" style={{ fontSize: 12 }}>
                最多 {TESTDATA_MAX_ROWS} 行
              </span>
            </div>
          </div>
          <div className="form-row">
            <label>补充说明</label>
            <textarea
              className="textarea testdata-note"
              rows={2}
              maxLength={TESTDATA_MAX_NOTE}
              placeholder="可选，例如：金额在 10 到 500 之间；用中文姓名"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <div className="form-row">
            <label />
            <label className="form-inline import-check">
              <input type="checkbox" className="testdata-samples" checked={useSamples} onChange={(e) => setUseSamples(e.target.checked)} /> 参考现有数据的取值
            </label>
            <div className="hint">
              勾选后会把这张表和被引用的表各最多 {TESTDATA_SAMPLE_ROWS} 行现有数据发给 AI（每个值最多 200 字符）。
            </div>
          </div>
          {fks.length > 0 && (
            <div className="note testdata-fks">
              {fks.map((f) => (
                <div key={f.name} className="mono">
                  {f.columns.join(', ')} → {f.refTable}({f.refColumns.join(', ')})
                </div>
              ))}
              <div>外键列只能引用现有的值：生成前会查出每张被引用表最多 {TESTDATA_FK_VALUES} 个键值一起发给 AI；被引用的表为空时需要先为它生成数据。</div>
            </div>
          )}

          {gen.status === 'streaming' && <pre className="testdata-preview typing">{gen.text}</pre>}
          {gen.status === 'error' && <div className="banner error testdata-banner testdata-error">{gen.error}</div>}
          {gen.status === 'done' && (
            <>
              <textarea className="textarea mono testdata-sql" spellCheck={false} value={sql} onChange={(e) => setSql(e.target.value)} />
              {check && (
                <div className="testdata-check">
                  {check.issues.length === 0 ? (
                    <div className="testdata-ok">
                      本地校验通过：{check.statements} 条 INSERT，共 {check.rows} 行。
                    </div>
                  ) : (
                    check.issues.map((i, k) => (
                      <div key={k} className={`testdata-issue ${i.level}`}>
                        {i.statement ? `第 ${i.statement} 条：` : ''}
                        {i.message}
                      </div>
                    ))
                  )}
                  <div className="faint testdata-check-note">校验只列出问题，不会修改语句。</div>
                </div>
              )}
            </>
          )}
        </div>
        <div className="modal-foot">
          <div className="grow muted">
            {gen.status === 'streaming' ? 'AI 正在生成 INSERT 语句…' : '只生成 SQL 文本，不会直接写库'}
          </div>
          {gen.status === 'streaming' ? (
            <button className="btn ai" onClick={cancel}>
              <Loader2 size={14} className="spin" /> 生成中…（取消）
            </button>
          ) : (
            <button className="btn ai testdata-generate" disabled={!detail} onClick={generate}>
              <Sparkles size={14} /> {gen.status === 'done' || gen.status === 'error' ? '重新生成' : '生成'}
            </button>
          )}
          <button className="btn" disabled={!hasSql} onClick={() => void api.ui.copyText(sql).then(() => toast('已复制', 'success'))}>
            <Copy size={13} /> 复制
          </button>
          <button className="btn testdata-insert" disabled={!hasSql} onClick={insert}>
            <TextCursorInput size={13} /> 插入编辑器
          </button>
          <button
            className="btn primary testdata-run"
            disabled={!hasSql || readonly}
            title={readonly ? '只读连接不能执行，只能生成和复制' : '在新查询页中执行（危险语句和生产环境会先确认）'}
            onClick={() => void execute()}
          >
            <Play size={13} /> 执行
          </button>
          <button className="btn" onClick={tryClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
