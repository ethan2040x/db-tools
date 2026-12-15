import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EditorSelection, EditorView, Prec, keymap } from '@uiw/react-codemirror'
import { format as formatSql } from 'sql-formatter'
import {
  AlignLeft,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileJson,
  History,
  Loader2,
  Play,
  PlaySquare,
  Sparkles,
  Square,
  Wand2,
  XCircle,
  BookOpen,
  Gauge,
  Braces,
  Star,
  Table2,
  ChartColumn,
  ListTree
} from 'lucide-react'
import type { DbType, SchemaSnapshot, SqlDialect, StatementResult } from '@shared/types'
import { DB_TYPE_LABEL, isSingleDatabase, redisModeOf, sqlDialect } from '@shared/types'
import { findDangerousStatements, firstKeyword, statementAt } from '@shared/sql'
import { esRequestAt, findDangerousEs, formatEsConsole, splitEsRequests } from '@shared/es'
import { findDangerousRedis, formatRedis, redisChangesKeyspace, redisCommandAt } from '@shared/redis'
import { findWriteStatements, shortStatement } from '@shared/readonly'
import { buildDiagnosisPrompt, explainSupport, supportsAnalyze, type ParsedPlan } from '@shared/explain'
import { api } from '../lib/api'
import { commands, errMsg, formatDuration, toCsv, toJson, toTsv, toast, uid } from '../lib/util'
import { registerContext, useApp, type Tab } from '../store'
import { useChat } from '../chat'
import { SqlEditor } from '../components/SqlEditor'
import { DataGrid } from '../components/DataGrid'
import { GridSearchBox, useGridSearch } from '../components/GridSearchBox'
import { ProdBadge } from '../components/EnvBadge'
import { QueryLibrary, SnippetDialog, newSnippetDraft, type SnippetDraft } from '../components/QueryLibrary'
import { ResultChart } from '../components/ResultChart'
import { PlanView, type PlanState } from '../components/PlanView'

const FORMATTER_LANG: Record<SqlDialect, 'mysql' | 'postgresql' | 'sqlite'> = {
  mysql: 'mysql',
  postgres: 'postgresql',
  sqlite: 'sqlite'
}

interface InlineState {
  open: boolean
  instruction: string
  status: 'idle' | 'streaming' | 'done' | 'error'
  text: string
  error?: string
  requestId?: string
  /** 生成当前结果时使用的描述；描述被修改后回车会重新生成 */
  submitted?: string
  from: number
  to: number
  hadSelection: boolean
}

const INLINE_CLOSED: InlineState = { open: false, instruction: '', status: 'idle', text: '', from: 0, to: 0, hadSelection: false }

export function QueryTab({ tab, active }: { tab: Tab; active: boolean }) {
  const connections = useApp((s) => s.connections)
  const connected = useApp((s) => s.connected)
  const updateTab = useApp((s) => s.updateTab)
  const connect = useApp((s) => s.connect)
  const sendChat = useChat((s) => s.send)

  const conn = connections.find((c) => c.id === tab.connectionId)
  const type: DbType = conn?.type ?? 'mysql'
  const isEs = type === 'elasticsearch'
  /** SQL 类连接的方言；Elasticsearch 不用 */
  const dialect: SqlDialect = sqlDialect(type) ?? 'mysql'
  /** 文案里的“SQL”在 ES 连接下换成“查询”（连同两侧空格） */
  const isRedis = type === 'redis'
  const tx = (s: string) => (isEs ? s.replace(/ ?SQL ?/g, '查询') : isRedis ? s.replace(/表结构/g, '键结构').replace(/ ?SQL ?/g, '命令') : s)
  const [sql, setSql] = useState(tab.initialSql ?? '')
  const [databases, setDatabases] = useState<string[]>([])
  const [schema, setSchema] = useState<SchemaSnapshot | undefined>()
  const [running, setRunning] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [results, setResults] = useState<StatementResult[] | null>(null)
  const [activeResult, setActiveResult] = useState<number | 'messages' | 'plan'>('messages')
  /** 最近一次查看的执行计划（结果区的「执行计划」页签） */
  const [plan, setPlan] = useState<PlanState | null>(null)
  const [lastError, setLastError] = useState<string | undefined>()
  const [inline, setInline] = useState<InlineState>(INLINE_CLOSED)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [snippetDraft, setSnippetDraft] = useState<SnippetDraft | null>(null)
  const [snippetsKey, setSnippetsKey] = useState(0)
  const [editorHeight, setEditorHeight] = useState<number | null>(null)
  const [dirty, setDirty] = useState(false)
  /** 编辑器里是否有选区：有选区时「运行」只执行选中内容，按钮文案随之变化 */
  const [hasSelection, setHasSelection] = useState(false)
  /** 结果区的视图：表格、图表，或 Elasticsearch 的原始 JSON */
  const [resultView, setResultView] = useState<'grid' | 'chart' | 'json'>('grid')
  const showJson = resultView === 'json'

  const viewRef = useRef<EditorView | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const inlineInputRef = useRef<HTMLInputElement>(null)
  const libToggleRef = useRef<HTMLButtonElement>(null)
  const latest = useRef({ sql, lastError, tab })
  latest.current = { sql, lastError, tab }

  // ---------- 连接与库 ----------

  useEffect(() => {
    if (!tab.connectionId) return
    let cancelled = false
    void (async () => {
      if (!(await connect(tab.connectionId!))) return
      try {
        const dbs = await api.db.databases(tab.connectionId!)
        if (cancelled) return
        setDatabases(dbs)
        if (!latest.current.tab.database) {
          const def = await api.db.defaultDatabase(tab.connectionId!)
          if (!cancelled && def) updateTab(tab.id, { database: def })
        }
      } catch (e) {
        toast(errMsg(e), 'error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [tab.connectionId, connect, tab.id, updateTab])

  const loadSchema = useCallback(
    async (force = false) => {
      if (!tab.connectionId || !tab.database || !connected[tab.connectionId]) return
      try {
        setSchema(await api.db.snapshot(tab.connectionId, tab.database, force))
      } catch {
        setSchema(undefined)
      }
    },
    [tab.connectionId, tab.database, connected]
  )

  useEffect(() => {
    void loadSchema()
  }, [loadSchema])

  // ---------- AI 上下文 ----------

  const selectedText = () => {
    const view = viewRef.current
    if (!view) return ''
    const sel = view.state.selection.main
    return sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to)
  }

  useEffect(
    () =>
      registerContext(tab.id, () => ({
        connectionId: latest.current.tab.connectionId,
        database: latest.current.tab.database,
        editorSql: latest.current.sql,
        selection: selectedText(),
        lastError: latest.current.lastError
      })),
    [tab.id]
  )

  // ---------- 执行 ----------

  /**
   * 执行模式：
   * - auto：有选区执行选中内容，否则执行全部（⌘↩）
   * - current：有选区执行选中内容，否则执行光标所在语句（⇧⌘↩）
   * - all：忽略选区，执行编辑器里的全部内容
   */
  const run = useCallback(
    async (mode: 'auto' | 'current' | 'all') => {
      const t = latest.current.tab
      if (!t.connectionId) {
        toast('请先在工具栏选择一个连接', 'error')
        return
      }
      const view = viewRef.current
      const doc = view ? view.state.doc.toString() : latest.current.sql
      let text = doc
      if (view) {
        const sel = view.state.selection.main
        if (mode !== 'all' && !sel.empty) text = view.state.sliceDoc(sel.from, sel.to)
        else if (mode === 'current') text = (isEs ? esRequestAt(doc, sel.head)?.text : isRedis ? redisCommandAt(doc, sel.head)?.text : statementAt(doc, sel.head, dialect)?.sql) ?? ''
      }
      if (!text.trim()) return
      const c = useApp.getState().connections.find((x) => x.id === t.connectionId)
      // 只读连接：写语句由主进程整体拒绝，这里不再弹确认框
      if (!c?.readonly) {
        const warnings = isEs ? findDangerousEs(text) : isRedis ? findDangerousRedis(text, { cluster: !!c && redisModeOf(c) === 'cluster' }) : findDangerousStatements(text, dialect)
        const isProd = c?.env === 'prod'
        // 生产连接：凡是会修改数据的语句（非只读）都要确认一次
        if (isProd) {
          const listed = new Set(warnings.map((w) => w.sql))
          for (const w of findWriteStatements(type, text)) {
            // ES 的危险提示只写方法和路径，这里同样只取第一行，便于去重
            const short = isEs ? w.sql.split('\n')[0].trim().replace(/\s+/g, ' ') : shortStatement(w.sql)
            if (!listed.has(short)) warnings.push({ sql: short, reason: '会修改数据（不是只读语句）' })
          }
        }
        if (warnings.length > 0) {
          const ok = await api.ui.confirm({
            message: isProd
              ? `即将在生产环境「${c!.name}」上执行${warnings.length > 1 ? ` ${warnings.length} 条` : ''}可能修改数据的语句，确定继续吗？`
              : '即将执行可能有风险的语句，确定继续吗？',
            detail: (isProd ? `连接：${c!.name}（生产环境）\n\n` : '') + warnings.map((w) => `• ${w.reason}\n  ${w.sql}`).join('\n\n'),
            okLabel: '仍要执行',
            danger: true
          })
          if (!ok) return
        }
      }
      if (!(await connect(t.connectionId))) return
      setRunning(true)
      setElapsed(0)
      const started = Date.now()
      const timer = setInterval(() => setElapsed(Date.now() - started), 200)
      try {
        const res = await api.query.execute({ connectionId: t.connectionId, database: t.database, sessionId: t.id, sql: text })
        setResults(res.results)
        const firstRows = res.results.findIndex((r) => r.kind === 'rows')
        const err = res.results.find((r) => r.kind === 'error')
        setActiveResult(err || firstRows < 0 ? 'messages' : firstRows)
        setLastError(err ? `${err.error}\n出错的语句：${err.sql}` : undefined)
        if (res.database && res.database !== t.database) updateTab(t.id, { database: res.database })
        const changedSchema = isRedis
          ? redisChangesKeyspace(text)
          : isEs
          ? splitEsRequests(text).some((r) => r.kind === 'http' && (r.method === 'PUT' || r.method === 'DELETE'))
          : res.results.some((r) => r.kind === 'ok' && ['CREATE', 'DROP', 'ALTER', 'RENAME'].includes(firstKeyword(r.sql, dialect)))
        if (changedSchema) {
          useApp.getState().refreshTree(`conn:${t.connectionId}`)
          void loadSchema(true)
        }
      } catch (e) {
        setResults([{ sql: text, kind: 'error', error: errMsg(e), durationMs: 0 }])
        setActiveResult('messages')
        setLastError(errMsg(e))
      } finally {
        clearInterval(timer)
        setRunning(false)
      }
    },
    [dialect, type, isEs, isRedis, connect, updateTab, loadSchema]
  )

  useEffect(() => {
    if (tab.autoRun && tab.connectionId) {
      updateTab(tab.id, { autoRun: false })
      // 等待编辑器挂载后再执行
      setTimeout(() => void run('auto'), 50)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const stop = async () => {
    try {
      await api.query.cancel(tab.id)
      toast('已发送取消请求')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  // ---------- 执行计划 ----------

  const explainable = explainSupport(type)

  // 换了连接或库，旧的执行计划不再对应当前上下文（AI 诊断、带 ANALYZE 重跑都会用当前连接）：清掉
  useEffect(() => {
    setPlan(null)
    setActiveResult((a) => (a === 'plan' ? 'messages' : a))
  }, [tab.connectionId, tab.database])

  /** 查看执行计划：选区优先，否则取光标所在语句；sqlOverride 用于对同一条语句带 ANALYZE 重跑 */
  const explain = async (analyze = false, sqlOverride?: string) => {
    const t = latest.current.tab
    if (!t.connectionId) {
      toast('请先在工具栏选择一个连接', 'error')
      return
    }
    if (!explainable.ok) {
      toast(explainable.reason, 'error')
      return
    }
    const view = viewRef.current
    let text = sqlOverride ?? selectedText()
    if (!text.trim()) {
      const doc = view ? view.state.doc.toString() : latest.current.sql
      text = (view ? statementAt(doc, view.state.selection.main.head, dialect)?.sql : statementAt(doc, 0, dialect)?.sql) ?? ''
    }
    if (!text.trim()) {
      toast('编辑器里还没有 SQL', 'error')
      return
    }
    if (!(await connect(t.connectionId))) return
    setPlan({ sql: text, analyze, loading: true })
    setActiveResult('plan')
    try {
      const response = await api.query.explain({ connectionId: t.connectionId, database: t.database, sql: text, analyze })
      setPlan({ sql: response.sql, analyze, loading: false, response })
    } catch (e) {
      setPlan({ sql: text, analyze, loading: false, error: errMsg(e) })
    }
  }

  /** AI 诊断：SQL、计划摘要和问题标记作为用户消息发给 AI 面板；表的索引让模型自己用 describe_table 查 */
  const diagnosePlan = (parsed: ParsedPlan) => {
    const t = latest.current.tab
    if (!plan?.response) return
    void sendChat(buildDiagnosisPrompt(plan.response.sql, parsed), { connectionId: t.connectionId, database: t.database })
  }

  // ---------- 编辑操作 ----------

  const replaceRange = (from: number, to: number, text: string) => {
    const view = viewRef.current
    if (!view) {
      setSql(text)
      return
    }
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from, head: from + text.length } })
    view.focus()
  }

  const insertSql = (text: string) => {
    const view = viewRef.current
    if (!view) return setSql((s) => (s.trim() ? `${s}\n\n${text}` : text))
    const doc = view.state.doc.toString()
    if (!doc.trim()) return replaceRange(0, doc.length, text)
    const sel = view.state.selection.main
    if (!sel.empty) return replaceRange(sel.from, sel.to, text)
    const prefix = sel.head > 0 && doc[sel.head - 1] !== '\n' ? '\n\n' : ''
    replaceRange(sel.head, sel.head, prefix + text)
  }

  const format = () => {
    const view = viewRef.current
    if (!view) return
    const sel = view.state.selection.main
    const from = sel.empty ? 0 : sel.from
    const to = sel.empty ? view.state.doc.length : sel.to
    try {
      const src = view.state.sliceDoc(from, to)
      const out = isEs ? formatEsConsole(src) : isRedis ? formatRedis(src) : formatSql(src, { language: FORMATTER_LANG[dialect], keywordCase: 'upper', tabWidth: 2 })
      replaceRange(from, to, out)
    } catch (e) {
      toast(`格式化失败：${errMsg(e)}`, 'error')
    }
  }

  const save = async (saveAs: boolean) => {
    const content = viewRef.current?.state.doc.toString() ?? sql
    try {
      if (tab.filePath && !saveAs) {
        await api.ui.writeTextFile(tab.filePath, content)
      } else {
        const path = await api.ui.saveFile({
          defaultName: `${tab.title}.${isEs ? 'es' : isRedis ? 'redis' : 'sql'}`,
          content,
          filters: isEs ? [{ name: '查询', extensions: ['es', 'txt', 'sql'] }] : isRedis ? [{ name: 'Redis 命令', extensions: ['redis', 'txt'] }] : [{ name: 'SQL', extensions: ['sql'] }]
        })
        if (!path) return
        updateTab(tab.id, { filePath: path, title: path.split('/').pop() ?? tab.title })
      }
      setDirty(false)
      toast('已保存', 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  // ---------- AI ----------

  const openInline = () => {
    const view = viewRef.current
    const sel = view?.state.selection.main
    setInline({
      ...INLINE_CLOSED,
      open: true,
      from: sel?.from ?? 0,
      to: sel?.to ?? 0,
      hadSelection: !!sel && !sel.empty
    })
    setTimeout(() => inlineInputRef.current?.focus(), 0)
  }

  const submitInline = () => {
    if (!inline.instruction.trim()) return
    const t = latest.current.tab
    const requestId = uid()
    const view = viewRef.current
    const selection = inline.hadSelection && view ? view.state.sliceDoc(inline.from, inline.to) : undefined
    setInline((s) => ({ ...s, status: 'streaming', text: '', error: undefined, requestId, submitted: s.instruction }))
    void api.ai.inline({
      requestId,
      instruction: inline.instruction,
      context: {
        connectionId: t.connectionId,
        database: t.database,
        editorSql: selection ? undefined : (view?.state.doc.toString() ?? sql),
        selection
      }
    })
  }

  useEffect(
    () =>
      api.ai.onInline((e) => {
        setInline((s) => {
          if (e.requestId !== s.requestId) return s
          if (e.type === 'delta') return { ...s, text: s.text + e.text }
          if (e.type === 'done') return { ...s, status: 'done', text: e.sql }
          return { ...s, status: 'error', error: e.message }
        })
      }),
    []
  )

  const closeInline = () => {
    if (inline.status === 'streaming' && inline.requestId) void api.ai.cancelInline(inline.requestId)
    setInline(INLINE_CLOSED)
    viewRef.current?.focus()
  }

  const acceptInline = (andRun = false) => {
    const text = inline.text.trim()
    if (!text) return
    const view = viewRef.current
    const doc = view?.state.doc.toString() ?? ''
    if (inline.hadSelection) replaceRange(inline.from, inline.to, text)
    else if (!doc.trim()) replaceRange(0, doc.length, text)
    else {
      const prefix = inline.from > 0 && doc[inline.from - 1] !== '\n' ? '\n\n' : ''
      replaceRange(inline.from, inline.from, prefix + text)
    }
    setInline(INLINE_CLOSED)
    // 接受后插入的 SQL 处于选中状态，auto 模式只执行这段
    if (andRun) setTimeout(() => void run('auto'), 0)
  }

  const askAi = (kind: 'explain' | 'optimize' | 'fix', result?: StatementResult) => {
    const t = latest.current.tab
    const sel = selectedText()
    const editorSql = result?.sql ?? (sel || viewRef.current?.state.doc.toString() || sql)
    if (!editorSql.trim()) {
      toast(tx('编辑器里还没有 SQL'), 'error')
      return
    }
    const prompts = {
      explain: tx('请解释这段 SQL：它在做什么、按什么顺序执行、结果是什么含义，以及有没有需要注意的问题。'),
      optimize: isRedis
        ? '请分析这些 Redis 命令的性能：指出时间复杂度高或可能阻塞服务器的用法（如 KEYS、对大集合的 SMEMBERS / HGETALL / LRANGE 0 -1），并给出更合适的写法（SCAN 系列、分页、管道等）。'
        : isEs
        ? '请分析这段查询的性能：结合索引的 mapping（字段类型、keyword 子字段）找出可能的瓶颈（如脚本、通配符前缀、深分页、对 text 字段排序/聚合），并给出优化后的查询。'
        : '请分析这段 SQL 的性能：结合表结构、索引和执行计划（可以用 EXPLAIN）找出瓶颈，并给出优化后的 SQL 和需要新增的索引。',
      fix: tx('这条 SQL 执行报错了，请分析原因并给出修复后的 SQL。')
    }
    void sendChat(prompts[kind], {
      connectionId: t.connectionId,
      database: t.database,
      selection: editorSql,
      lastError: kind === 'fix' ? (result?.error ?? latest.current.lastError) : undefined
    })
  }

  // ---------- 菜单命令 ----------

  const handlers = useRef<Record<string, (payload?: unknown) => void>>({})
  handlers.current = {
    run: () => void run('auto'),
    'run-current': () => void run('current'),
    'run-all': () => void run('all'),
    stop: () => void stop(),
    format,
    'ai-inline': openInline,
    'ai-explain': () => askAi('explain'),
    'ai-optimize': () => askAi('optimize'),
    'save-sql': () => void save(false),
    'save-sql-as': () => void save(true),
    'insert-sql': (payload) => insertSql(String(payload ?? ''))
  }
  // 编辑器内的快捷键优先于 CodeMirror 默认键位（⌘↩ 默认是插入空行）
  const editorKeys = useMemo(
    () => [
      Prec.highest(
        keymap.of([
          { key: 'Mod-Enter', run: () => (handlers.current.run(), true) },
          { key: 'Shift-Mod-Enter', run: () => (handlers.current['run-current'](), true) },
          { key: 'Mod-k', run: () => (handlers.current['ai-inline'](), true) }
        ])
      ),
      EditorView.updateListener.of((u) => {
        if (u.selectionSet || u.docChanged) setHasSelection(!u.state.selection.main.empty)
      })
    ],
    []
  )

  useEffect(
    () =>
      commands.on((cmd, payload) => {
        if (!active) return
        handlers.current[cmd]?.(payload)
      }),
    [active]
  )

  // ---------- 编辑器右键菜单 ----------

  /** 右键按下前的选区：macOS 上右键会把光标处的单词选中，弹菜单前要还原 */
  const selBeforeMenu = useRef<EditorSelection | null>(null)

  const onEditorMouseDown = (e: React.MouseEvent) => {
    if (e.button === 2) selBeforeMenu.current = viewRef.current?.state.selection ?? null
  }

  const onEditorContextMenu = async (e: React.MouseEvent) => {
    const view = viewRef.current
    // 内联 AI 输入框等编辑器以外的区域保留系统默认行为
    if (!view || !view.dom.contains(e.target as Node)) return
    e.preventDefault()
    // 在原选区内右键：保留选区；在选区外右键：光标移到点击处，「运行当前语句」以此为准
    const saved = selBeforeMenu.current ?? view.state.selection
    selBeforeMenu.current = null
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
    const main = saved.main
    const keep = !main.empty && pos != null && pos >= main.from && pos <= main.to
    view.dispatch({ selection: keep || pos == null ? saved : EditorSelection.cursor(pos) })
    view.focus()
    const selected = !view.state.selection.main.empty
    const unit = isEs ? '请求' : isRedis ? '命令' : '语句'
    const choice = await api.ui.contextMenu([
      ...(selected ? [{ id: 'run', label: '运行选中内容', accelerator: 'Cmd+Enter', enabled: !running }] : []),
      { id: 'run-current', label: `运行当前${unit}`, accelerator: selected ? undefined : 'Shift+Cmd+Enter', enabled: !running && !selected },
      { id: 'run-all', label: '运行全部', accelerator: selected ? undefined : 'Cmd+Enter', enabled: !running },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: selected },
      { role: 'copy', label: '拷贝', enabled: selected },
      { role: 'paste', label: '粘贴' },
      { type: 'separator' },
      { id: 'format', label: selected ? '格式化选中内容' : '格式化', accelerator: 'Shift+Alt+F' },
      ...(explainable.ok ? [{ id: 'explain', label: '查看执行计划', enabled: !running }] : []),
      { id: 'ai-explain', label: tx('AI 解释 SQL'), accelerator: 'Shift+Cmd+E' }
    ])
    if (choice === 'explain') void explain()
    else if (choice) handlers.current[choice]?.()
  }

  // ---------- 布局 ----------

  const startSplit = (e: React.MouseEvent) => {
    e.preventDefault()
    const body = bodyRef.current
    if (!body) return
    const rect = body.getBoundingClientRect()
    const move = (ev: MouseEvent) => setEditorHeight(Math.max(80, Math.min(rect.height - 100, ev.clientY - rect.top)))
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  /** 把编辑器里的选区（没有选区则为全部内容）存为收藏 */
  const addSnippet = () => {
    const text = selectedText() || (viewRef.current?.state.doc.toString() ?? sql)
    if (!text.trim()) {
      toast(tx('编辑器里还没有 SQL'), 'error')
      return
    }
    setSnippetDraft(newSnippetDraft(text, tab.connectionId, tab.database))
  }

  const rowResults = useMemo(
    () => (results ?? []).map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'rows'),
    [results]
  )
  const current = typeof activeResult === 'number' ? results?.[activeResult] : undefined
  /** 当前显示的是结果表格（不是图表、JSON、信息或执行计划） */
  const gridShown =
    !!current?.resultSet &&
    !(showJson && current.resultSet.raw) &&
    !(current.resultSet.columns.length === 0 && current.resultSet.raw) &&
    resultView !== 'chart'
  const gridSearch = useGridSearch()

  const exportResult = async (kind: 'csv' | 'json') => {
    const rs = current?.resultSet
    if (!rs) return
    const content = kind === 'csv' ? toCsv(rs.columns, rs.rows) : toJson(rs.columns, rs.rows)
    const path = await api.ui.saveFile({
      defaultName: `result.${kind}`,
      content,
      filters: [{ name: kind.toUpperCase(), extensions: [kind] }]
    })
    if (path) toast(`已导出 ${rs.rows.length} 行`, 'success')
  }

  return (
    <>
      <div className="toolbar">
        <select
          className="select"
          value={tab.connectionId ?? ''}
          onChange={(e) => {
            void api.query.closeSession(tab.id)
            updateTab(tab.id, { connectionId: e.target.value || undefined, database: undefined })
          }}
          style={{ maxWidth: 180 }}
          title="连接"
        >
          <option value="">选择连接…</option>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（{DB_TYPE_LABEL[c.type]}）
            </option>
          ))}
        </select>
        {!isSingleDatabase(type) && (
          <select
            className="select"
            value={tab.database ?? ''}
            onChange={(e) => updateTab(tab.id, { database: e.target.value || undefined })}
            style={{ maxWidth: 160 }}
            title="数据库"
            disabled={!tab.connectionId}
          >
            <option value="">选择数据库…</option>
            {databases.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        <ProdBadge conn={conn} />
        <span className="sep" />
        {running ? (
          <button className="btn" onClick={() => void stop()} title="停止 (⌘.)">
            <Square size={13} /> 停止
          </button>
        ) : (
          <button
            className="btn primary"
            // 不抢编辑器焦点，选区高亮保持不变
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void run('auto')}
            title={hasSelection ? '运行选中内容 (⌘↩)' : '运行全部 (⌘↩)；选中一段后只运行选中内容'}
          >
            <Play size={13} /> {hasSelection ? '运行选中' : '运行'}
          </button>
        )}
        <button
          className="icon-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void run('current')}
          disabled={running}
          title={hasSelection ? '运行选中内容 (⇧⌘↩)' : '运行光标所在语句 (⇧⌘↩)'}
        >
          <PlaySquare size={15} />
        </button>
        <button className="icon-btn" onClick={format} title="格式化 (⇧⌥F)">
          <AlignLeft size={15} />
        </button>
        <div style={{ position: 'relative' }}>
          <button ref={libToggleRef} className={`icon-btn lib-toggle ${historyOpen ? 'active' : ''}`} onClick={() => setHistoryOpen((v) => !v)} title="查询历史与收藏">
            <History size={15} />
          </button>
          {historyOpen && (
            <QueryLibrary
              anchor={libToggleRef.current}
              connectionId={tab.connectionId}
              reloadKey={snippetsKey}
              onClose={() => setHistoryOpen(false)}
              onInsert={(text) => {
                insertSql(text)
                setHistoryOpen(false)
              }}
              onOpenNew={(s) => {
                setHistoryOpen(false)
                // 原连接已删除时用当前连接打开
                const bound = s.connectionId && connections.some((c) => c.id === s.connectionId)
                useApp.getState().openQuery({
                  connectionId: bound ? s.connectionId : tab.connectionId,
                  database: bound ? s.database : tab.database,
                  sql: s.sql,
                  title: s.name
                })
              }}
              onFavorite={(h) => setSnippetDraft(newSnippetDraft(h.sql, h.connectionId, h.database))}
              onEdit={(s) => setSnippetDraft({ id: s.id, name: s.name, sql: s.sql, tags: s.tags, connectionId: s.connectionId, database: s.database })}
            />
          )}
        </div>
        <button className="btn ghost" onClick={addSnippet} title={tx('把选中内容或全部 SQL 加入收藏')}>
          <Star size={13} /> 收藏
        </button>
        <button
          className="btn ghost"
          onClick={() => void explain()}
          disabled={!explainable.ok || running || plan?.loading}
          title={explainable.ok ? '查看选中语句或光标所在语句的执行计划' : explainable.reason}
        >
          <ListTree size={13} /> 执行计划
        </button>
        <span className="sep" />
        <button className="btn ai" onClick={openInline} title={tx('用自然语言生成或改写 SQL (⌘K)')}>
          <Sparkles size={13} /> {tx('AI 写 SQL')}
        </button>
        <button className="btn ghost" onClick={() => askAi('explain')} title={tx('AI 解释选中或全部 SQL (⇧⌘E)')}>
          <BookOpen size={13} /> 解释
        </button>
        <button className="btn ghost" onClick={() => askAi('optimize')} title="AI 分析性能并给出优化建议">
          <Gauge size={13} /> 优化
        </button>
      </div>

      <div ref={bodyRef} style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div
          className="editor-wrap"
          style={editorHeight ? { height: editorHeight, flex: 'none' } : { flex: '0 0 42%' }}
          onMouseDownCapture={onEditorMouseDown}
          onContextMenu={(e) => void onEditorContextMenu(e)}
        >
          <SqlEditor
            value={sql}
            onChange={(v) => {
              setSql(v)
              if (!dirty) setDirty(true)
            }}
            type={type}
            schema={schema}
            onView={(v) => (viewRef.current = v)}
            extensions={editorKeys}
          />
          {inline.open && (
            <div className="inline-ai">
              <div className="inline-ai-input">
                <Sparkles size={15} color="var(--ai)" />
                <input
                  ref={inlineInputRef}
                  placeholder={inline.hadSelection ? tx('描述要对选中 SQL 做的修改…') : '描述你想要的查询，例如：统计最近 7 天每天的订单数和金额'}
                  value={inline.instruction}
                  onChange={(e) => setInline((s) => ({ ...s, instruction: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') closeInline()
                    else if (e.key !== 'Enter') return
                    else {
                      // 阻止默认行为，避免菜单的 ⌘↩（运行）再触发一次
                      e.preventDefault()
                      if (inline.status === 'streaming') return
                      if (inline.status === 'done' && inline.instruction === inline.submitted) acceptInline(e.metaKey || e.ctrlKey)
                      else submitInline()
                    }
                  }}
                />
                {inline.status === 'streaming' && <Loader2 size={15} className="spin" color="var(--ai)" />}
              </div>
              {(inline.text || inline.status === 'streaming') && (
                <div className={`inline-ai-preview ${inline.status === 'streaming' ? 'typing' : ''}`}>{inline.text}</div>
              )}
              {inline.status === 'error' && <div className="inline-ai-actions error-text">{inline.error}</div>}
              <div className="inline-ai-actions muted">
                {inline.status === 'done' ? (
                  <>
                    <button className="btn primary" onClick={() => acceptInline()}>
                      接受 ↩
                    </button>
                    <button className="btn" onClick={() => acceptInline(true)}>
                      接受并运行 ⌘↩
                    </button>
                    <button className="btn" onClick={submitInline}>
                      重新生成
                    </button>
                    <span style={{ flex: 1 }} />
                    <span>修改描述后按 ↩ 可重新生成</span>
                  </>
                ) : (
                  <>
                    <span style={{ flex: 1 }}>
                      {inline.status === 'streaming'
                        ? tx('AI 正在根据表结构编写 SQL…')
                        : inline.hadSelection
                          ? tx('将改写选中的 SQL · ↩ 生成 · Esc 关闭')
                          : '会参考当前库的表结构 · ↩ 生成 · Esc 关闭'}
                    </span>
                  </>
                )}
                {inline.status !== 'done' && (
                  <button className="btn ghost" onClick={closeInline}>
                    {inline.status === 'streaming' ? '取消' : '关闭'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="splitter-h" onMouseDown={startSplit} />
        <div className="results" style={{ flex: 1 }}>
          <div className="results-tabs">
            <span className={`rtab ${activeResult === 'messages' ? 'active' : ''}`} onClick={() => setActiveResult('messages')}>
              信息
            </span>
            {plan && (
              <span className={`rtab ${activeResult === 'plan' ? 'active' : ''}`} onClick={() => setActiveResult('plan')} title={plan.sql}>
                执行计划
              </span>
            )}
            {rowResults.map(({ r, i }, n) => (
              <span key={i} className={`rtab ${activeResult === i ? 'active' : ''}`} onClick={() => setActiveResult(i)} title={r.sql}>
                结果 {n + 1}
              </span>
            ))}
            <span style={{ flex: 1 }} />
            {gridShown && <GridSearchBox state={gridSearch} />}
            {current?.resultSet && activeResult !== 'messages' && (current.resultSet.columns.length > 0 || current.resultSet.raw) && (
              <div className="segmented result-view" style={{ marginRight: 6 }}>
                {current.resultSet.columns.length > 0 && (
                  <>
                    <button className={resultView === 'grid' || (resultView === 'json' && !current.resultSet.raw) ? 'on' : ''} onClick={() => setResultView('grid')} title="表格视图">
                      <Table2 size={12} /> 表格
                    </button>
                    <button className={resultView === 'chart' ? 'on' : ''} onClick={() => setResultView('chart')} title="把结果画成图表">
                      <ChartColumn size={12} /> 图表
                    </button>
                  </>
                )}
                {current.resultSet.raw && (
                  <button className={showJson || current.resultSet.columns.length === 0 ? 'on' : ''} onClick={() => setResultView('json')} title="原始 JSON 响应">
                    <Braces size={12} /> JSON
                  </button>
                )}
              </div>
            )}
            {current?.resultSet && (
              <>
                <button className="icon-btn" title="复制全部为 TSV" onClick={() => void api.ui.copyText(toTsv(current.resultSet!.columns, current.resultSet!.rows)).then(() => toast('已复制', 'success'))}>
                  <Copy size={14} />
                </button>
                <button className="icon-btn" title="导出 CSV" onClick={() => void exportResult('csv')}>
                  <Download size={14} />
                </button>
                <button className="icon-btn" title="导出 JSON" onClick={() => void exportResult('json')}>
                  <FileJson size={14} />
                </button>
              </>
            )}
          </div>
          {activeResult === 'plan' && plan ? (
            <PlanView
              state={plan}
              canAnalyze={!!plan.response && supportsAnalyze(plan.response.dialect) && plan.response.readonly}
              onAnalyze={() => void explain(true, plan.response?.sql ?? plan.sql)}
              onDiagnose={diagnosePlan}
            />
          ) : activeResult === 'messages' || !current?.resultSet ? (
            <div className="messages">
              {running && (
                <div className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <Loader2 size={14} className="spin" /> 正在执行… {formatDuration(elapsed)}
                </div>
              )}
              {!running && !results && (
                <div className="faint" style={{ lineHeight: 1.8 }}>
                  按 <span className="kbd">⌘↩</span> 运行（有选区时只运行选中内容），<span className="kbd">⌘K</span> {tx('让 AI 根据表结构写 SQL。')}
                  {isRedis && (
                    <>
                      <br />
                      一行一条 Redis 命令（如 <span className="mono">HGETALL user:1</span>），<span className="mono">#</span> 开头的行是注释；带空格的参数用引号括起来。
                    </>
                  )}
                  {isEs && (
                    <>
                      <br />
                      支持 Kibana 控制台格式（如 <span className="mono">GET /索引/_search</span> 换行写 JSON 请求体）和 Elasticsearch SQL，多个请求之间空一行。
                    </>
                  )}
                </div>
              )}
              {!running &&
                results?.map((r, i) => (
                  <div className="msg-item" key={i}>
                    <div className="sql">{r.sql}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                      {r.kind === 'error' ? (
                        <>
                          <XCircle size={14} color="var(--danger)" />
                          <span className="error-text" style={{ flex: 1 }}>
                            {r.error}
                          </span>
                          <button className="btn ai" onClick={() => askAi('fix', r)}>
                            <Wand2 size={13} /> AI 修复
                          </button>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 size={14} color="var(--success)" />
                          <span className="ok">
                            {r.kind === 'rows'
                              ? `返回 ${r.resultSet!.rows.length}${r.resultSet!.truncated ? '+（已截断）' : ''} 行`
                              : `执行成功，影响 ${r.affectedRows ?? 0} 行`}
                          </span>
                          <span className="faint">
                            <Clock size={11} /> {formatDuration(r.durationMs)}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                ))}
            </div>
          ) : showJson && current.resultSet.raw ? (
            <div className="editor-wrap" style={{ flex: 1 }}>
              <SqlEditor key={`json-${activeResult}`} value={current.resultSet.raw} type={type} mode="json" readOnly />
            </div>
          ) : current.resultSet.columns.length === 0 && current.resultSet.raw ? (
            <div className="editor-wrap" style={{ flex: 1 }}>
              <SqlEditor key={`json-${activeResult}`} value={current.resultSet.raw} type={type} mode="json" readOnly />
            </div>
          ) : resultView === 'chart' ? (
            <ResultChart key={activeResult} resultSet={current.resultSet} />
          ) : (
            <DataGrid
              key={activeResult}
              columns={current.resultSet.columns}
              rows={current.resultSet.rows}
              search={gridSearch.grid}
              onFind={gridSearch.focus}
            />
          )}
          <div className="statusbar">
            <span className="grow">
              {conn ? `${conn.name} · ${DB_TYPE_LABEL[conn.type]}${tab.database && !isSingleDatabase(type) ? ` · ${tab.database}` : ''}` : '未选择连接'}
            </span>
            {current?.resultSet && (
              <span>
                {current.resultSet.rows.length} 行{current.resultSet.truncated ? '（已截断，可在设置中调整上限）' : ''} ·{' '}
                {formatDuration(current.durationMs)}
              </span>
            )}
            {tab.filePath && <span title={tab.filePath}>{dirty ? '● ' : ''}{tab.filePath.split('/').pop()}</span>}
          </div>
        </div>
      </div>
      {snippetDraft && (
        <SnippetDialog
          draft={snippetDraft}
          onClose={() => setSnippetDraft(null)}
          onSaved={() => {
            setSnippetDraft(null)
            setSnippetsKey((k) => k + 1)
          }}
        />
      )}
    </>
  )
}
