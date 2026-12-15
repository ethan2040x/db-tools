import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowUp,
  Brain,
  CheckCircle2,
  ChevronRight,
  Copy,
  Database,
  FileDown,
  History,
  Loader2,
  Pencil,
  Play,
  Plus,
  Search,
  Sparkles,
  Square,
  Table2,
  TextCursorInput,
  Trash2,
  X,
  XCircle,
  ListTree,
  ChartColumn,
  PanelBottom,
  PanelLeft,
  PanelRight
} from 'lucide-react'
import { DB_TYPE_LABEL, effectiveDbType, isSingleDatabase, type ConversationMeta, type ConversationSearchHit } from '@shared/types'
import { conversationToMarkdown, markdownFileName, type ExportConversation } from '@shared/chatExport'
import { autoTitle, useChat, type ChatMessage, type ChatPart } from '../chat'
import { AI_DOCKS, AI_DOCK_LABEL, activeQueryTabId, getAiContext, useApp, type AiDock } from '../store'
import { api } from '../lib/api'
import { commands, errMsg, highlightSql, toast } from '../lib/util'
import { DataGrid } from './DataGrid'
import { ResultChart } from './ResultChart'

// ---------------- 代码块 ----------------

function HighlightedSql({ code, lang = 'sql' }: { code: string; lang?: 'sql' | 'es' }) {
  const tokens = useMemo(() => highlightSql(code, lang), [code, lang])
  return (
    <>
      {tokens.map((t, i) =>
        t.cls ? (
          <span key={i} className={t.cls}>
            {t.text}
          </span>
        ) : (
          t.text
        )
      )}
    </>
  )
}

function insertIntoEditor(sql: string) {
  const tabId = activeQueryTabId()
  if (tabId) commands.emit('insert-sql', sql)
  else {
    const ctx = getAiContext()
    useApp.getState().openQuery({ connectionId: ctx.connectionId, database: ctx.database, sql })
  }
}

function runInNewTab(sql: string) {
  const ctx = getAiContext()
  if (!ctx.connectionId) {
    toast('请先选择一个数据库连接', 'error')
    return
  }
  useApp.getState().openQuery({ connectionId: ctx.connectionId, database: ctx.database, sql, autoRun: true, title: 'AI 查询' })
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const isEsLang = /^(es|elasticsearch|kibana|console|http)$/i.test(lang)
  const isSql = !lang || isEsLang || /^(sql|mysql|postgres(ql)?|pgsql|sqlite|plsql|doris|selectdb|redis)$/i.test(lang)
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="lang">{lang || 'sql'}</span>
        {isSql && (
          <>
            <button onClick={() => insertIntoEditor(code)} title="插入到当前查询编辑器">
              <TextCursorInput size={12} /> 插入编辑器
            </button>
            <button onClick={() => runInNewTab(code)} title="在新查询页中执行（危险语句会先确认）">
              <Play size={12} /> 执行
            </button>
          </>
        )}
        <button onClick={() => void api.ui.copyText(code).then(() => toast('已复制', 'success'))}>
          <Copy size={12} /> 复制
        </button>
      </div>
      <pre>{isSql ? <HighlightedSql code={code} lang={isEsLang ? 'es' : 'sql'} /> : code}</pre>
    </div>
  )
}

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: { className?: string[] | string }
  children?: HastNode[]
}

function hastText(n: HastNode | undefined): string {
  if (!n) return ''
  if (n.type === 'text') return n.value ?? ''
  return (n.children ?? []).map(hastText).join('')
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: ({ node }) => {
            const code = (node as unknown as HastNode | undefined)?.children?.find((c) => c.tagName === 'code')
            const cls = code?.properties?.className
            const classes = Array.isArray(cls) ? cls : typeof cls === 'string' ? [cls] : []
            const lang = classes.find((c) => c.startsWith('language-'))?.slice(9) ?? ''
            return <CodeBlock lang={lang} code={hastText(code).replace(/\n$/, '')} />
          },
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

// ---------------- 工具调用卡片 ----------------

const TOOL_LABEL: Record<string, { label: string; icon: ReactNode }> = {
  list_tables: { label: '查看表列表', icon: <ListTree size={13} /> },
  describe_table: { label: '查看表结构', icon: <Table2 size={13} /> },
  run_readonly_query: { label: '执行只读查询', icon: <Database size={13} /> }
}

function ToolCard({ part }: { part: Extract<ChatPart, { type: 'tool' }> }) {
  const approve = useChat((s) => s.approve)
  const [showGrid, setShowGrid] = useState(true)
  // 表格 / 图表只是显示状态，不随对话记录保存
  const [view, setView] = useState<'grid' | 'chart'>('grid')
  const meta = TOOL_LABEL[part.name] ?? { label: part.name, icon: <Sparkles size={13} /> }
  const input = part.input
  const sql = typeof input.sql === 'string' ? input.sql : undefined
  const target =
    part.name === 'describe_table'
      ? String(input.table ?? '')
      : part.name === 'list_tables'
        ? String(input.database ?? '当前库')
        : typeof input.purpose === 'string'
          ? input.purpose
          : ''
  return (
    <div className="tool-card">
      <div className="tool-card-head">
        {part.status === 'running' || part.status === 'awaiting' ? (
          <Loader2 size={13} className="spin" color="var(--ai)" />
        ) : part.status === 'ok' ? (
          <CheckCircle2 size={13} color="var(--success)" />
        ) : (
          <XCircle size={13} color="var(--danger)" />
        )}
        {meta.icon}
        <span className="tname">{meta.label}</span>
        <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {target}
        </span>
        {part.status === 'ok' && part.summary && (
          <span className="tsum" onClick={() => setShowGrid(!showGrid)}>
            {part.summary}
            {part.resultSet && <ChevronRight size={11} style={{ transform: showGrid ? 'rotate(90deg)' : undefined }} />}
          </span>
        )}
      </div>
      {sql && (
        <div className="tool-sql">
          <HighlightedSql code={sql} lang={/^\s*(GET|POST|PUT|DELETE|HEAD)\s/.test(sql) ? 'es' : 'sql'} />
        </div>
      )}
      {part.status === 'awaiting' && (
        <div className="tool-approve">
          <span style={{ flex: 1 }}>AI 想执行这条只读查询，是否允许？</span>
          <button className="btn" onClick={() => approve(part.toolUseId, false)}>
            拒绝
          </button>
          <button className="btn primary" onClick={() => approve(part.toolUseId, true)}>
            允许执行
          </button>
        </div>
      )}
      {part.status === 'error' && part.summary && <div className="tool-err">{part.summary}</div>}
      {part.resultSet && showGrid && part.resultSet.columns.length > 0 && part.resultSet.rows.length > 0 && (
        <div className="tool-viewbar">
          <div className="segmented">
            <button className={view === 'grid' ? 'on' : ''} onClick={() => setView('grid')} title="表格视图">
              <Table2 size={11} /> 表格
            </button>
            <button className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')} title="把结果画成图表">
              <ChartColumn size={11} /> 图表
            </button>
          </div>
        </div>
      )}
      {part.resultSet && showGrid && part.resultSet.columns.length > 0 && view === 'chart' && part.resultSet.rows.length > 0 ? (
        <div className="tool-chart">
          <ResultChart resultSet={part.resultSet} />
        </div>
      ) : (
        part.resultSet &&
        showGrid &&
        part.resultSet.columns.length > 0 && (
          <div className="tool-grid">
            <DataGrid columns={part.resultSet.columns} rows={part.resultSet.rows} />
          </div>
        )
      )}
      {part.resultSet?.raw && showGrid && (
        <details className="tool-raw">
          <summary>原始 JSON 响应</summary>
          <pre>{part.resultSet.raw.length > 20000 ? part.resultSet.raw.slice(0, 20000) + '\n…' : part.resultSet.raw}</pre>
        </details>
      )}
    </div>
  )
}

// ---------------- 消息 ----------------

function AssistantMessage({ msg, streaming }: { msg: ChatMessage; streaming: boolean }) {
  const lastIdx = msg.parts.length - 1
  return (
    <div className="ai-msg-assistant">
      {msg.parts.length === 0 && streaming && (
        <div className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <Loader2 size={13} className="spin" /> 正在思考…
        </div>
      )}
      {msg.parts.map((p, i) => {
        if (p.type === 'thinking') {
          const live = streaming && i === lastIdx
          return (
            <details key={i} className="thinking" open={live}>
              <summary>
                <Brain size={12} /> {live ? '思考中…' : '思考过程'}
              </summary>
              <div className="thinking-body">{p.text}</div>
            </details>
          )
        }
        if (p.type === 'text') {
          return (
            <div key={i} className={streaming && i === lastIdx ? 'typing' : undefined}>
              <Markdown text={p.text} />
            </div>
          )
        }
        return <ToolCard key={p.toolUseId} part={p} />
      })}
      {msg.error && <div className="error-box">{msg.error}</div>}
      {msg.usage && (
        <div className="usage">
          输入 {msg.usage.inputTokens.toLocaleString()} tokens（缓存命中 {msg.usage.cacheReadTokens.toLocaleString()}）· 输出{' '}
          {msg.usage.outputTokens.toLocaleString()} tokens
        </div>
      )}
    </div>
  )
}

const SUGGESTIONS_DB = [
  '这个库有哪些表？分别是做什么的？',
  '帮我写一个统计最近 30 天每天订单量和金额的查询',
  '哪些查询条件缺少索引？给出建议',
  '找出数据里可能存在的异常或脏数据'
]
const SUGGESTIONS_REDIS = [
  '这个库里有哪些键？分别是什么用途？',
  '哪些键没有设置过期时间？',
  '帮我写命令：查看某个用户 hash 的全部字段',
  '看看内存占用和键数量的整体情况'
]
const SUGGESTIONS_ES = [
  '这个集群有哪些索引？分别存的是什么数据？',
  '统计最近 7 天每天的文档数',
  '帮我写一个按状态分组聚合、并计算金额总和的查询',
  '检查索引的 mapping 设计有没有问题'
]
const SUGGESTIONS_OLAP = [
  '这个库有哪些表？各自的数据模型和分桶是怎样的？',
  '帮我写一个统计最近 30 天每天订单量和金额的查询',
  '帮我设计一张按天分区的明细表（Duplicate Key 模型）',
  '找出数据里可能存在的异常或脏数据'
]
const SUGGESTIONS_NONE = ['MySQL 和 PostgreSQL 的 UPSERT 写法有什么区别？', '解释一下什么是覆盖索引', '如何安全地给大表加字段？']

/** 历史列表里的时间：今天显示时刻，更早的显示日期 */
function formatWhen(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const date = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === now.getFullYear() ? date : `${d.getFullYear()}年${date}`
}

/** 搜索词最长字符数，与主进程一致 */
const MAX_QUERY = 200

/** 把文字里与搜索词相同的部分（不区分大小写）包成 <mark>；只拼文本节点，不插入 HTML */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim().slice(0, MAX_QUERY)
  if (!q) return <>{text}</>
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))
  return <>{parts.map((p, i) => (i % 2 === 1 ? <mark key={i}>{p}</mark> : p))}</>
}

async function exportMarkdown(c: ExportConversation): Promise<void> {
  const path = await api.ui.saveFile({
    defaultName: markdownFileName(c.title),
    content: conversationToMarkdown(c),
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  if (path) toast(`已导出：${path}`, 'success')
}

const DOCK_ICON: Record<AiDock, typeof PanelRight> = { right: PanelRight, bottom: PanelBottom, left: PanelLeft }

/** 标题栏的「布局」按钮：弹出菜单选择 AI 助手停靠在右侧、底部或左侧 */
function DockButton() {
  const dock = useApp((s) => s.aiDock)
  const setDock = useApp((s) => s.setAiDock)
  const Icon = DOCK_ICON[dock]
  const choose = async () => {
    const picked = await api.ui.contextMenu(AI_DOCKS.map((d) => ({ id: d, label: `停靠在${AI_DOCK_LABEL[d]}`, checked: d === dock })))
    if (picked && AI_DOCKS.includes(picked as AiDock)) setDock(picked as AiDock)
  }
  return (
    <button className="icon-btn" data-testid="ai-dock-btn" title={`布局：停靠在${AI_DOCK_LABEL[dock]}（点击切换）`} onClick={() => void choose()}>
      <Icon size={15} />
    </button>
  )
}

export function AiPanel() {
  const messages = useChat((s) => s.messages)
  const busy = useChat((s) => s.busy)
  const send = useChat((s) => s.send)
  const stop = useChat((s) => s.stop)
  const reset = useChat((s) => s.reset)
  const history = useChat((s) => s.history)
  const conversationId = useChat((s) => s.conversationId)
  const openConversation = useChat((s) => s.open)
  const removeConversation = useChat((s) => s.remove)
  const renameConversation = useChat((s) => s.rename)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ConversationSearchHit[] | null>(null)
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null)
  const skipBlur = useRef(false)
  const searchSeq = useRef(0)
  const toggleAi = useApp((s) => s.toggleAi)
  const settings = useApp((s) => s.settings)
  const setSettingsOpen = useApp((s) => s.setSettingsOpen)
  // 订阅这些状态，让上下文提示随标签页/选中节点变化
  useApp((s) => s.activeTabId)
  useApp((s) => s.selection)
  useApp((s) => s.tabs)
  const connections = useApp((s) => s.connections)
  const [input, setInput] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const stick = useRef(true)

  const ctx = getAiContext()
  const conn = connections.find((c) => c.id === ctx.connectionId)
  const connVersion = useApp((s) => (ctx.connectionId ? s.connected[ctx.connectionId] : undefined))
  const connType = conn ? effectiveDbType(conn.type, connVersion) : undefined
  const ctxLabel = conn ? `${conn.name}${ctx.database && !isSingleDatabase(conn.type) ? ` / ${ctx.database}` : ''}` : '未选择连接'

  useEffect(() => {
    const el = listRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [messages])

  useEffect(() => {
    const el = textRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(200, el.scrollHeight) + 'px'
  }, [input])

  const submit = (text = input) => {
    if (!text.trim() || busy) return
    stick.current = true
    void send(text)
    setInput('')
  }

  const lastMsg = messages[messages.length - 1]

  // 全文搜索在主进程做；历史列表变化（重命名、删除、新回答）后重新搜索
  useEffect(() => {
    const q = query.trim()
    const seq = ++searchSeq.current
    if (!historyOpen || !q) {
      setHits(null)
      return
    }
    const timer = setTimeout(() => {
      api.ai
        .searchConversations(q)
        .then((r) => seq === searchSeq.current && setHits(r))
        .catch((e) => toast(errMsg(e), 'error'))
    }, 150)
    return () => clearTimeout(timer)
  }, [query, historyOpen, history])

  const toggleHistory = () => {
    if (!historyOpen) {
      setQuery('')
      setEditing(null)
    }
    setHistoryOpen(!historyOpen)
  }

  const exportCurrent = () => {
    const meta = history.find((h) => h.id === conversationId)
    exportMarkdown({ title: meta?.title ?? autoTitle(messages), createdAt: meta?.createdAt, updatedAt: meta?.updatedAt, messages }).catch((e) =>
      toast(errMsg(e), 'error')
    )
  }

  const exportConversation = async (id: string) => {
    const record = await api.ai.loadConversation(id)
    if (!record) {
      toast('这段对话记录读取不到，可能已被删除', 'error')
      return
    }
    await exportMarkdown(record)
  }

  const commitRename = async (id: string, title: string) => {
    setEditing(null)
    const old = history.find((h) => h.id === id)?.title
    if (!title.trim() || title.trim() === old) return
    await renameConversation(id, title).catch((e) => toast(errMsg(e), 'error'))
  }

  const pickConversation = (id: string) => {
    setHistoryOpen(false)
    stick.current = true
    openConversation(id).catch((e) => toast(errMsg(e), 'error'))
  }

  const deleteConversation = async (id: string, title: string) => {
    const ok = await api.ui.confirm({ message: '删除这段对话记录？', detail: `「${title}」\n\n记录只保存在本机，删除后无法恢复。`, okLabel: '删除', danger: true })
    if (ok) await removeConversation(id).catch((e) => toast(errMsg(e), 'error'))
  }

  return (
    <div className="ai-panel">
      <div className="ai-header">
        <span className="ai-title">
          <Sparkles size={15} /> AI 助手
        </span>
        <span className="ai-ctx" title={`AI 会参考这个连接的表结构${connType ? `（${DB_TYPE_LABEL[connType]}）` : ''}`}>
          {ctxLabel}
        </span>
        <span style={{ flex: 1 }} />
        <button
          className={`icon-btn${historyOpen ? ' active' : ''}`}
          title="历史对话（保存在本机）"
          onClick={toggleHistory}
          disabled={history.length === 0}
        >
          <History size={15} />
        </button>
        <button className="icon-btn" title="导出当前对话为 Markdown" onClick={exportCurrent} disabled={messages.length === 0}>
          <FileDown size={15} />
        </button>
        <button className="icon-btn" title="新对话" onClick={reset} disabled={messages.length === 0}>
          <Plus size={15} />
        </button>
        <DockButton />
        <button className="icon-btn" title="关闭 (⌘L)" onClick={() => toggleAi(false)}>
          <X size={15} />
        </button>
      </div>
      {historyOpen && (
        <>
          <div className="ai-history-backdrop" onClick={() => setHistoryOpen(false)} />
          <div className="ai-history">
            <div className="ai-history-head">历史对话 · 仅保存在本机</div>
            <div className="ai-history-search">
              <Search size={13} />
              <input
                className="input"
                autoFocus
                placeholder="搜索标题、提问、回答或 SQL"
                maxLength={MAX_QUERY}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {(hits ?? history).map((h: ConversationMeta & Partial<ConversationSearchHit>) => (
              <div key={h.id} className={`ai-history-item${h.id === conversationId ? ' current' : ''}`} onClick={() => editing?.id !== h.id && pickConversation(h.id)}>
                <div className="ai-history-main">
                  {editing?.id === h.id ? (
                    <input
                      className="input"
                      autoFocus
                      maxLength={120}
                      value={editing.title}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setEditing({ id: h.id, title: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          skipBlur.current = true
                          void commitRename(h.id, editing.title)
                        } else if (e.key === 'Escape') {
                          e.stopPropagation()
                          skipBlur.current = true
                          setEditing(null)
                        }
                      }}
                      onBlur={() => {
                        if (skipBlur.current) skipBlur.current = false
                        else void commitRename(h.id, editing.title)
                      }}
                    />
                  ) : (
                    <span className="title">
                      <Highlight text={h.title} query={hits ? query : ''} />
                    </span>
                  )}
                  {hits && h.snippet && (
                    <span className="snippet">
                      <Highlight text={h.snippet} query={query} />
                    </span>
                  )}
                </div>
                <span className="time">{formatWhen(h.updatedAt)}</span>
                <button
                  className="icon-btn"
                  title="重命名"
                  onClick={(e) => {
                    e.stopPropagation()
                    skipBlur.current = false
                    setEditing({ id: h.id, title: h.title })
                  }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  className="icon-btn"
                  title="导出为 Markdown"
                  onClick={(e) => {
                    e.stopPropagation()
                    exportConversation(h.id).catch((err) => toast(errMsg(err), 'error'))
                  }}
                >
                  <FileDown size={13} />
                </button>
                <button
                  className="icon-btn"
                  title="删除这段记录"
                  onClick={(e) => {
                    e.stopPropagation()
                    void deleteConversation(h.id, h.title)
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            {hits && hits.length === 0 && <div className="ai-history-empty">没有找到包含「{query.trim()}」的对话</div>}
            {history.length === 0 && <div className="ai-history-empty">还没有对话记录</div>}
          </div>
        </>
      )}
      <div
        className="ai-messages"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {messages.length === 0 && (
          <div className="ai-hero">
            <h3>
              <Sparkles size={18} color="var(--ai)" /> 用自然语言操作数据库
            </h3>
            <div className="muted" style={{ lineHeight: 1.6 }}>
              我能读取当前库的表结构，帮你写 SQL、解释和优化 SQL、排查报错，也可以直接执行只读查询来回答关于数据的问题。写操作只会以 SQL 形式交给你确认。
            </div>
            {settings && settings.ai.backend === 'api' && !settings.ai.hasApiKey && (
              <div className="note">
                还没有配置 Claude API Key，也可以改用本机已登录的 Claude Code。{' '}
                <a href="#" onClick={(e) => (e.preventDefault(), setSettingsOpen(true))}>
                  去设置
                </a>
              </div>
            )}
            <div className="suggestions">
              {(conn
                ? connType === 'redis'
                  ? SUGGESTIONS_REDIS
                  : connType === 'elasticsearch'
                  ? SUGGESTIONS_ES
                  : connType === 'doris' || connType === 'selectdb'
                    ? SUGGESTIONS_OLAP
                    : SUGGESTIONS_DB
                : SUGGESTIONS_NONE
              ).map((s) => (
                <button key={s} className="suggestion" onClick={() => submit(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="ai-msg-user">
              {m.text}
            </div>
          ) : (
            <AssistantMessage key={m.id} msg={m} streaming={busy && m === lastMsg} />
          )
        )}
      </div>
      <div className="ai-input">
        <div className="ai-input-box">
          <textarea
            ref={textRef}
            rows={2}
            placeholder="问点什么，例如：上个月消费最多的 10 个用户是谁？"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // 中文输入法组字时的回车不发送
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <div className="ai-input-row">
            <span className="grow">↩ 发送 · ⇧↩ 换行 · 会附带编辑器中的 SQL 与报错</span>
            {busy ? (
              <button className="btn" onClick={stop}>
                <Square size={12} /> 停止
              </button>
            ) : (
              <button className="btn ai" onClick={() => submit()} disabled={!input.trim()}>
                <ArrowUp size={13} /> 发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
