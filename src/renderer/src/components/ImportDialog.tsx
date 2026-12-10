import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, FileUp, Loader2, Sparkles } from 'lucide-react'
import type {
  ImportEncoding,
  ImportErrorMode,
  ImportFormat,
  ImportParseOptions,
  ImportPreview,
  ImportProgress,
  ImportResult,
  ImportStartRequest,
  TableDetail
} from '@shared/types'
import { ENV_LABEL, effectiveDbType, sqlDialect } from '@shared/types'
import { CSV_DELIMITERS } from '@shared/csv'
import {
  DEFAULT_BATCH_ROWS,
  MAX_BATCH_ROWS,
  acceptAiMapping,
  autoMatchColumns,
  checkCreateTableSql,
  clipSamples,
  draftCreateTable,
  effectiveBatchRows
} from '@shared/importing'
import { api } from '../lib/api'
import { errMsg, toast, uid } from '../lib/util'
import { useApp, type ImportTarget } from '../store'

type Step = 'file' | 'map' | 'run'

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** 数据导入向导（对象树右键表「导入数据…」或右键库「导入为新表…」） */
export function ImportDialog() {
  const target = useApp((s) => s.importDialog)
  if (!target) return null
  return <ImportWizard key={`${target.connectionId}/${target.database}/${target.schema ?? ''}/${target.table ?? ''}`} target={target} />
}

interface AiState {
  requestId?: string
  kind?: 'mapping' | 'create-table'
  status: 'idle' | 'streaming' | 'error'
  error?: string
}

function ImportWizard({ target }: { target: ImportTarget }) {
  const close = useApp((s) => s.closeImportDialog)
  const refreshTree = useApp((s) => s.refreshTree)
  const conn = useApp((s) => s.connections.find((c) => c.id === target.connectionId))
  const serverVersion = useApp((s) => s.connected[target.connectionId])
  const dbType = conn ? effectiveDbType(conn.type, serverVersion) : 'sqlite'
  const dialect = sqlDialect(dbType) ?? 'sqlite'
  const isDoris = dbType === 'doris' || dbType === 'selectdb'
  const isNew = !target.table

  const [step, setStep] = useState<Step>('file')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [mapping, setMapping] = useState<(string | null)[]>([])
  const [tableName, setTableName] = useState('')
  const [schema, setSchema] = useState(target.schema || 'public')
  const [ddl, setDdl] = useState('')
  const [ai, setAi] = useState<AiState>({ status: 'idle' })

  const [emptyAsNull, setEmptyAsNull] = useState(true)
  const [onError, setOnError] = useState<ImportErrorMode>(isDoris ? 'skip' : 'rollback')
  const [batchSize, setBatchSize] = useState(DEFAULT_BATCH_ROWS)

  const [jobId, setJobId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  /** 事件可能先于 start 的返回值到达：按任务 id 暂存 */
  const seen = useRef(new Map<string, { progress?: ImportProgress; result?: ImportResult }>())
  const jobRef = useRef<string | null>(null)
  /** 开始中 / 准备中 / 导入中关闭对话框：先取消，等任务结束再关，不允许「对话框关了、导入还在跑」 */
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)

  const running = !!jobId && !result
  const tableLabel = isNew ? tableName.trim() : target.table!
  /** 目标表不支持事务（MySQL 的 MyISAM 等）：不能整体回滚，跳过模式逐行写入 */
  const nonTx = !isNew && preview?.targetTransactional === false
  const noRollback = isDoris || nonTx
  const mode: ImportErrorMode = noRollback ? 'skip' : onError
  const ddlCheck = useMemo(
    () =>
      isNew && ddl.trim()
        ? checkCreateTableSql(ddl, dialect, { table: tableName.trim(), schema: dialect === 'postgres' ? schema.trim() || 'public' : undefined, database: target.database })
        : null,
    [isNew, ddl, dialect, tableName, schema, target.database]
  )

  // ---------------- 事件 ----------------

  useEffect(
    () =>
      api.imports.onEvent((e) => {
        const entry = seen.current.get(e.jobId) ?? {}
        if (e.type === 'progress') entry.progress = e.progress
        else entry.result = e.result
        seen.current.set(e.jobId, entry)
        if (e.jobId !== jobRef.current) return
        if (entry.progress) setProgress(entry.progress)
        if (entry.result) setResult(entry.result)
      }),
    []
  )

  const aiRef = useRef(ai)
  aiRef.current = ai
  useEffect(
    () =>
      api.ai.onInline((e) => {
        const cur = aiRef.current
        if (!cur.requestId || e.requestId !== cur.requestId || e.type === 'delta') return
        if (e.type === 'error') return setAi({ ...cur, status: 'error', error: e.message })
        if (cur.kind === 'create-table') {
          // 建表语句草稿只放进编辑框，由用户确认后才执行
          setDdl(e.sql)
          return setAi({ status: 'idle' })
        }
        try {
          // 只采纳文件里和表里真实存在的列
          const draft = acceptAiMapping(e.sql, preview?.columns ?? [], detail?.columns.map((c) => c.name) ?? [])
          const adopted = draft.filter((v) => v !== undefined).length
          setMapping((m) => {
            const next = m.map((v, i) => (draft[i] === undefined ? v : draft[i]))
            // 同一个表字段只保留第一次
            const used = new Set<string>()
            return next.map((v) => (v && !used.has(v) ? (used.add(v), v) : null))
          })
          toast(adopted ? `已采纳 ${adopted} 列的映射建议，请逐项检查` : 'AI 没有给出可用的映射', adopted ? 'success' : 'info')
          setAi({ status: 'idle' })
        } catch (err) {
          setAi({ ...cur, status: 'error', error: errMsg(err) })
        }
      }),
    [preview, detail]
  )

  useEffect(() => {
    if (step !== 'map' || isNew || detail) return
    api.db
      .describe({ connectionId: target.connectionId, database: target.database, schema: target.schema, table: target.table! })
      .then((d) => {
        setDetail(d)
        setMapping(autoMatchColumns(preview?.columns ?? [], d.columns.map((c) => c.name)))
      })
      .catch((e) => setError(errMsg(e)))
  }, [step, isNew, detail, preview, target])

  // ---------------- 文件 ----------------

  const loadPreview = async (req: Parameters<typeof api.imports.preview>[0]) => {
    setLoading(true)
    setError(null)
    try {
      // 导入到已有表：预览顺带返回这张表是否支持事务
      const pv = await api.imports.preview(
        isNew ? req : { ...req, target: { connectionId: target.connectionId, database: target.database, schema: target.schema, table: target.table! } }
      )
      setPreview(pv)
      setDetail(null)
      setMapping([])
      if (isNew) {
        const base = tableName.trim() || pv.name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').toLowerCase() || 'imported'
        setTableName(base)
        setDdl(draftCreateTable(dialect, base, dialect === 'postgres' ? schema : undefined, pv.columns, pv.kinds))
      }
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setLoading(false)
    }
  }

  const chooseFile = async () => {
    const info = await api.imports.chooseFile().catch((e) => {
      setError(errMsg(e))
      return null
    })
    if (info) await loadPreview({ token: info.token })
  }

  const reparse = (patch: Partial<ImportParseOptions>) => {
    if (!preview) return
    const { token, format, encoding, delimiter, hasHeader } = preview
    void loadPreview({ token, format, encoding, delimiter, hasHeader, ...patch })
  }

  // ---------------- AI ----------------

  const askAi = (kind: 'mapping' | 'create-table') => {
    if (!preview) return
    const requestId = uid()
    setAi({ requestId, kind, status: 'streaming' })
    void api.ai.inline({
      requestId,
      instruction: '',
      context: { connectionId: target.connectionId, database: target.database },
      importAssist: {
        kind,
        schema: dialect === 'postgres' ? (isNew ? schema : target.schema) : undefined,
        table: tableLabel,
        fileColumns: preview.columns,
        samples: clipSamples(preview.rows),
        inferredTypes: kind === 'create-table' ? preview.kinds : undefined
      }
    })
  }

  const cancelAi = () => {
    if (ai.requestId) void api.ai.cancelInline(ai.requestId)
    setAi({ status: 'idle' })
  }

  // ---------------- 执行 ----------------

  const mappedCount = isNew ? (preview?.columns.length ?? 0) : mapping.filter(Boolean).length
  const effectiveBatch = useMemo(() => effectiveBatchRows(dialect, Math.max(1, mappedCount), batchSize), [dialect, mappedCount, batchSize])

  const start = async () => {
    if (!preview || !conn) return
    if (conn.env === 'prod') {
      const ok = await api.ui.confirm({
        message: `【${ENV_LABEL.prod}环境「${conn.name}」】确定要把「${preview.name}」导入到${isNew ? '新表' : '表'}「${tableLabel}」吗？`,
        detail: isNew ? '会先执行建表语句，再写入数据。' : '数据会写入这张表。',
        okLabel: '导入',
        danger: true
      })
      if (!ok) return
    }
    const parse: ImportParseOptions = { format: preview.format, encoding: preview.encoding, delimiter: preview.delimiter, hasHeader: preview.hasHeader }
    const req: ImportStartRequest = {
      token: preview.token,
      parse,
      fileColumns: preview.columns,
      target: {
        connectionId: target.connectionId,
        database: target.database,
        schema: dialect === 'postgres' ? (isNew ? schema.trim() || 'public' : target.schema) : undefined,
        table: tableLabel
      },
      mapping: isNew ? preview.columns.map((c, i) => ({ source: i, target: c })) : mapping.flatMap((t, i) => (t ? [{ source: i, target: t }] : [])),
      emptyAsNull,
      onError: mode,
      batchSize,
      createTableSql: isNew ? ddl : undefined
    }
    setStarting(true)
    setError(null)
    try {
      const id = await api.imports.start(req)
      jobRef.current = id
      setJobId(id)
      // 开始中就点了关闭：拿到任务 id 立即取消
      if (closingRef.current) void api.imports.cancel(id)
      const early = seen.current.get(id)
      if (early?.progress) setProgress(early.progress)
      if (early?.result) setResult(early.result)
    } catch (e) {
      setError(errMsg(e))
      if (closingRef.current) close()
    } finally {
      setStarting(false)
    }
  }

  // 关闭时还在跑的任务：等它结束（取消完成）再关
  useEffect(() => {
    if (closing && result) close()
  }, [closing, result, close])

  useEffect(() => {
    if (result && (result.inserted > 0 || result.tableCreated)) refreshTree(`conn:${target.connectionId}`)
  }, [result, refreshTree, target.connectionId])

  // 准备阶段失败（还没有开始写入，例如表已存在、字段不存在、引擎不支持整体回滚）：
  // 清掉任务状态，把原因显示在上方，可以返回上一步修改后重新开始
  useEffect(() => {
    if (!result || closingRef.current) return
    if (result.status === 'failed' && result.phase === 'preparing' && result.inserted === 0 && !result.tableCreated) {
      setError(result.message)
      jobRef.current = null
      setJobId(null)
      setResult(null)
      setProgress(null)
    }
  }, [result])

  const cancelJob = () => {
    if (jobId) void api.imports.cancel(jobId)
  }

  const tryClose = () => {
    if (ai.status === 'streaming') cancelAi()
    if (starting || running) {
      // 开始中 / 准备中 / 导入中：关闭等于取消，任务结束后自动关闭
      closingRef.current = true
      setClosing(true)
      if (jobRef.current) void api.imports.cancel(jobRef.current)
      return
    }
    close()
  }

  // ---------------- 界面 ----------------

  const canNext =
    step === 'file'
      ? !!preview && preview.columns.length > 0
      : step === 'map'
        ? isNew
          ? !!tableName.trim() && !!ddlCheck?.ok
          : mappedCount > 0
        : false

  const title = isNew ? `导入为新表 · ${target.database}${dialect === 'postgres' ? `.${schema}` : ''}` : `导入数据 · ${target.table}`

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && tryClose()}>
      <div className="modal import-modal" onKeyDown={(e) => e.key === 'Escape' && tryClose()}>
        <div className="modal-head import-head">
          <span>{title}</span>
          <div className="import-steps">
            {(['file', 'map', 'run'] as Step[]).map((s, i) => (
              <span key={s} className={step === s ? 'on' : ''}>
                {i + 1}. {s === 'file' ? '选择文件' : s === 'map' ? (isNew ? '建表' : '列映射') : '选项与执行'}
              </span>
            ))}
          </div>
        </div>
        <div className="modal-body">
          {error && <div className="banner error import-error">{error}</div>}

          {step === 'file' && (
            <>
              <div className="form-inline">
                <button className="btn" onClick={() => void chooseFile()} disabled={loading}>
                  {loading ? <Loader2 size={14} className="spin" /> : <FileUp size={14} />} 选择文件…
                </button>
                {preview && (
                  <span className="muted import-file-name">
                    {preview.name} · {formatBytes(preview.size)}
                  </span>
                )}
              </div>
              {preview && (
                <>
                  <div className="import-options">
                    <label>格式</label>
                    <div className="segmented">
                      {(['csv', 'json'] as ImportFormat[]).map((f) => (
                        <button key={f} className={preview.format === f ? 'on' : ''} onClick={() => reparse({ format: f })}>
                          {f === 'csv' ? 'CSV' : preview.jsonLayout === 'ndjson' ? 'JSON（每行一个）' : 'JSON'}
                        </button>
                      ))}
                    </div>
                    <label>编码</label>
                    <div className="segmented">
                      {(['utf-8', 'gbk'] as ImportEncoding[]).map((enc) => (
                        <button key={enc} className={preview.encoding === enc ? 'on' : ''} onClick={() => reparse({ encoding: enc })}>
                          {enc === 'utf-8' ? 'UTF-8' : 'GBK'}
                        </button>
                      ))}
                    </div>
                    {preview.format === 'csv' && (
                      <>
                        <label>分隔符</label>
                        <select className="select" value={preview.delimiter} onChange={(e) => reparse({ delimiter: e.target.value as ImportParseOptions['delimiter'] })}>
                          {CSV_DELIMITERS.map((d) => (
                            <option key={d.label} value={d.value}>
                              {d.label}
                            </option>
                          ))}
                        </select>
                        <label className="form-inline import-check">
                          <input type="checkbox" checked={preview.hasHeader} onChange={(e) => reparse({ hasHeader: e.target.checked })} /> 第一行是表头
                        </label>
                      </>
                    )}
                  </div>
                  <div className="muted import-note">
                    {preview.columns.length} 列；预览前 {preview.rows.length} 行{preview.complete ? '（已是全部）' : ''}。编码和分隔符是自动探测的，不对时可以切换。
                  </div>
                  <PreviewTable preview={preview} />
                </>
              )}
            </>
          )}

          {step === 'map' && preview && !isNew && (
            <>
              <div className="form-inline">
                <span className="muted import-note" style={{ flex: 1 }}>
                  默认按名称匹配（忽略大小写和下划线）。选「不导入」的列会被忽略。
                </span>
                {ai.status === 'streaming' ? (
                  <button className="btn ai" onClick={cancelAi}>
                    <Loader2 size={14} className="spin" /> 生成中…（取消）
                  </button>
                ) : (
                  <button className="btn ai" onClick={() => askAi('mapping')} disabled={!detail} title="把文件列名、最多 5 行样例和表结构发给 AI，返回映射草稿">
                    <Sparkles size={14} /> AI 建议映射
                  </button>
                )}
              </div>
              {ai.status === 'error' && <div className="banner error import-error">{ai.error}</div>}
              {!detail ? (
                <div className="muted">
                  <Loader2 size={12} className="spin" /> 读取表结构…
                </div>
              ) : (
                <div className="import-map">
                  {preview.columns.map((c, i) => (
                    <div key={i} className="import-map-row">
                      <span className="import-map-src" title={c}>
                        {c}
                      </span>
                      <span className="import-map-sample muted" title={preview.rows[0]?.[i] ?? ''}>
                        {preview.rows[0]?.[i] ?? 'NULL'}
                      </span>
                      <ArrowRight size={13} className="muted" />
                      <select
                        className="select"
                        value={mapping[i] ?? ''}
                        onChange={(e) => {
                          const v = e.target.value || null
                          setMapping((m) => m.map((x, k) => (k === i ? v : v && x === v ? null : x)))
                        }}
                      >
                        <option value="">（不导入）</option>
                        {detail.columns.map((col) => (
                          <option key={col.name} value={col.name}>
                            {col.name} · {col.dataType}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {step === 'map' && preview && isNew && (
            <>
              <div className="form-row">
                <label>表名</label>
                <div className="form-inline">
                  {dialect === 'postgres' && (
                    <input className="input mono" style={{ width: 110 }} value={schema} onChange={(e) => setSchema(e.target.value)} title="schema" />
                  )}
                  <input className="input mono import-table-name" style={{ flex: 1 }} value={tableName} onChange={(e) => setTableName(e.target.value)} />
                </div>
              </div>
              <div className="form-inline">
                <span className="muted import-note" style={{ flex: 1 }}>
                  确认后先单独执行这条建表语句，再写入数据。列名要和文件列名一致；只接受一条 CREATE TABLE。
                </span>
                <button
                  className="btn"
                  onClick={() => setDdl(draftCreateTable(dialect, tableName.trim() || 'imported', dialect === 'postgres' ? schema : undefined, preview.columns, preview.kinds))}
                >
                  按样例重新生成
                </button>
                {ai.status === 'streaming' ? (
                  <button className="btn ai" onClick={cancelAi}>
                    <Loader2 size={14} className="spin" /> 生成中…（取消）
                  </button>
                ) : (
                  <button className="btn ai" onClick={() => askAi('create-table')} disabled={!tableName.trim()} title="把文件列名、推断的类型和最多 5 行样例发给 AI，生成建表语句草稿">
                    <Sparkles size={14} /> AI 生成建表语句
                  </button>
                )}
              </div>
              {ai.status === 'error' && <div className="banner error import-error">{ai.error}</div>}
              {ddlCheck && !ddlCheck.ok && <div className="banner error import-error import-ddl-error">建表语句不能执行：{ddlCheck.reason}</div>}
              <textarea className="textarea mono import-ddl" spellCheck={false} value={ddl} onChange={(e) => setDdl(e.target.value)} />
            </>
          )}

          {step === 'run' && preview && (
            <>
              <div className="form-row">
                <label>空字符串</label>
                <label className="form-inline import-check">
                  <input type="checkbox" checked={emptyAsNull} disabled={!!jobId} onChange={(e) => setEmptyAsNull(e.target.checked)} /> 当作 NULL
                </label>
              </div>
              <div className="form-row">
                <label>遇到错误时</label>
                <div className="segmented" style={{ justifySelf: 'start' }}>
                  {!isDoris && (
                    <button
                      className={mode === 'rollback' ? 'on' : ''}
                      disabled={!!jobId || nonTx}
                      title={nonTx ? (preview.targetEngine ? `这张表的存储引擎是 ${preview.targetEngine}，不支持事务` : '无法确认这张表是否支持事务') : undefined}
                      onClick={() => setOnError('rollback')}
                    >
                      整体回滚
                    </button>
                  )}
                  <button className={mode === 'skip' ? 'on' : ''} disabled={!!jobId} onClick={() => setOnError('skip')}>
                    跳过出错的行
                  </button>
                </div>
                <div className="hint">
                  {isDoris
                    ? 'Doris / SelectDB 没有多语句事务，不能整体回滚：只能按批提交，出错的行跳过，已提交的批不会回滚。'
                    : nonTx
                      ? `${preview.targetEngine ? `这张表的存储引擎是 ${preview.targetEngine}，不支持事务` : '无法确认这张表是否支持事务（查不到存储引擎）'}，不能整体回滚：会逐行写入（每批 1 行），坏行跳过，已写入的行不会回滚。`
                      : mode === 'rollback'
                      ? '整个导入在一个事务里，任何一行出错、取消或连接断开都会回滚，表里的数据与导入前一致。'
                      : '按批提交：出错的批逐行重试，坏行跳过；取消时已提交的批保留。'}
                  {isNew ? ' 建表语句单独执行，导入失败时表会保留（没有数据），不会自动删除。' : ''}
                </div>
              </div>
              <div className="form-row">
                <label>每批行数</label>
                <input
                  className="input mono"
                  style={{ width: 120 }}
                  type="number"
                  min={1}
                  max={MAX_BATCH_ROWS}
                  value={batchSize}
                  disabled={!!jobId}
                  onChange={(e) => setBatchSize(Math.max(1, Math.min(MAX_BATCH_ROWS, Number(e.target.value) || DEFAULT_BATCH_ROWS)))}
                />
                {nonTx && <div className="hint">不支持事务的表固定每批 1 行。</div>}
                {!nonTx && effectiveBatch < batchSize && <div className="hint">{mappedCount} 列时受数据库参数个数上限限制，实际每批 {effectiveBatch} 行。</div>}
              </div>
              <div className="note">
                {preview.name} → {isNew ? '新表' : '表'}「{tableLabel}」，导入 {mappedCount} 列。
              </div>
              {jobId && (
                <div className="import-run">
                  <div className="import-bar">
                    <div style={{ width: `${progress && progress.totalBytes ? Math.min(100, (progress.bytesRead / progress.totalBytes) * 100) : result ? 100 : 0}%` }} />
                  </div>
                  <div className="muted import-counts">
                    {closing && !result ? '正在取消… · ' : ''}
                    {progress?.phase === 'preparing' && !result ? '准备中（读取表结构、检查存储引擎、打开写连接）· ' : ''}
                    已读取 {progress?.processed ?? 0} 行 · 已写入 {progress?.inserted ?? 0} 行{mode === 'rollback' && !result ? '（提交前）' : ''} · 跳过 {progress?.skipped ?? 0} 行
                  </div>
                </div>
              )}
              {result && <ResultView result={result} />}
            </>
          )}
        </div>
        <div className="modal-foot">
          <div className="grow" />
          {step !== 'file' && !jobId && (
            <button className="btn" onClick={() => setStep(step === 'run' ? 'map' : 'file')}>
              上一步
            </button>
          )}
          {step !== 'run' && (
            <button className="btn primary" disabled={!canNext} onClick={() => setStep(step === 'file' ? 'map' : 'run')}>
              下一步
            </button>
          )}
          {step === 'run' && !jobId && (
            <button className="btn primary import-start" disabled={starting || mappedCount === 0} onClick={() => void start()}>
              {starting ? <Loader2 size={14} className="spin" /> : null} 开始导入
            </button>
          )}
          {running && !closing && (
            <button className="btn danger" onClick={cancelJob}>
              取消导入
            </button>
          )}
          <button className="btn" disabled={closing} onClick={tryClose} title={starting || running ? '关闭会取消导入，取消完成后关闭' : undefined}>
            {result ? '完成' : starting || running ? (closing ? '正在取消…' : '取消并关闭') : '关闭'}
          </button>
        </div>
      </div>
    </div>
  )
}

function PreviewTable({ preview }: { preview: ImportPreview }) {
  return (
    <div className="import-preview">
      <table>
        <thead>
          <tr>
            <th>行</th>
            {preview.columns.map((c, i) => (
              <th key={i} title={c}>
                {c}
                <span className="import-kind">{preview.kinds[i]}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {preview.rows.map((r, ri) => (
            <tr key={ri}>
              <td className="muted">{preview.lines[ri]}</td>
              {r.map((v, ci) => (
                <td key={ci} title={v ?? 'NULL'} className={v === null ? 'muted' : ''}>
                  {v === null ? 'NULL' : v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ResultView({ result }: { result: ImportResult }) {
  return (
    <div className={`import-result ${result.status}`}>
      <div className="import-result-msg">{result.message}</div>
      <div className="muted import-counts">
        成功 {result.inserted} 行 · 跳过 {result.skipped} 行 · 用时 {(result.durationMs / 1000).toFixed(1)} 秒
      </div>
      {result.errors.length > 0 && (
        <div className="import-errors">
          <div className="muted">前 {result.errors.length} 条错误：</div>
          {result.errors.map((e, i) => (
            <div key={i} className="import-error-row">
              <span className="mono">第 {e.line} 行</span>
              <span>{e.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
