import type { CellValue, ChatMessage, ChatPart, ResultSet } from './types'

/** 导出时每个查询结果最多写入的行数 */
export const EXPORT_MAX_ROWS = 50

const TOOL_LABEL: Record<string, string> = {
  list_tables: '查看表列表',
  describe_table: '查看表结构',
  run_readonly_query: '执行只读查询'
}

export interface ExportConversation {
  title: string
  createdAt?: number
  updatedAt?: number
  messages: ChatMessage[]
}

export interface ExportOptions {
  /** 是否导出思考过程，默认不导出 */
  includeThinking?: boolean
}

/** 本地时间 YYYY-MM-DD HH:mm */
function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 代码块围栏：内容里有连续 N 个反引号时用 N+1 个（至少 3 个） */
export function fenced(code: string, lang = ''): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((s) => s.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${lang}\n${code.replace(/\n$/, '')}\n${fence}`
}

/** 表格单元格：转义 `|`，换行改成 <br>，NULL 明确写出 */
export function escapeCell(v: CellValue | undefined): string {
  if (v === null || v === undefined) return 'NULL'
  return String(v)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, '<br>')
}

export function resultTable(rs: ResultSet): string {
  if (rs.columns.length === 0) return ''
  const head = `| ${rs.columns.map((c) => escapeCell(c.name)).join(' | ')} |`
  const sep = `| ${rs.columns.map(() => '---').join(' | ')} |`
  const rows = rs.rows.slice(0, EXPORT_MAX_ROWS).map((r) => `| ${rs.columns.map((_, i) => escapeCell(r[i])).join(' | ')} |`)
  const lines = [head, sep, ...rows]
  const notes: string[] = []
  if (rs.rows.length > EXPORT_MAX_ROWS) notes.push(`仅导出前 ${EXPORT_MAX_ROWS} 行，共 ${rs.rows.length} 行`)
  if (rs.truncated) notes.push('查询结果在执行时已被截断')
  if (rs.rows.length === 0) notes.push('没有数据行')
  return lines.join('\n') + (notes.length ? `\n\n> ${notes.join('；')}。` : '')
}

function toolSection(p: Extract<ChatPart, { type: 'tool' }>): string {
  const label = TOOL_LABEL[p.name]
  const out = [`#### 工具：${label ? `${label}（${p.name}）` : p.name}`]
  const input = p.input ?? {}
  if (typeof input.sql === 'string') {
    const isEs = /^\s*(GET|POST|PUT|DELETE|HEAD)\s/.test(input.sql)
    out.push(fenced(input.sql, isEs ? '' : 'sql'))
  } else if (Object.keys(input).length > 0) {
    out.push(fenced(JSON.stringify(input, null, 2), 'json'))
  }
  const status = p.status === 'ok' ? '成功' : p.status === 'error' ? '失败' : '未完成'
  out.push(`结果：${status}${p.summary ? ` · ${p.summary.replace(/\s+/g, ' ').trim()}` : ''}`)
  if (p.status === 'ok' && p.resultSet) {
    const table = resultTable(p.resultSet)
    if (table) out.push(table)
  }
  return out.join('\n\n')
}

function assistantBody(m: ChatMessage, opts: ExportOptions): string {
  const blocks: string[] = []
  for (const p of m.parts) {
    if (p.type === 'text') {
      if (p.text.trim()) blocks.push(p.text.trim())
    } else if (p.type === 'thinking') {
      if (opts.includeThinking && p.text.trim()) blocks.push(`<details><summary>思考过程</summary>\n\n${fenced(p.text.trim())}\n\n</details>`)
    } else {
      blocks.push(toolSection(p))
    }
  }
  if (m.error) blocks.push(`> 错误：${m.error.replace(/\s+/g, ' ').trim()}`)
  return blocks.join('\n\n') || '_（没有内容）_'
}

/** 把一段对话拼成 Markdown 文本 */
export function conversationToMarkdown(c: ExportConversation, opts: ExportOptions = {}): string {
  const out: string[] = [`# ${c.title.replace(/\s+/g, ' ').trim() || '新对话'}`]
  const meta: string[] = []
  if (c.createdAt) meta.push(`- 开始时间：${formatTime(c.createdAt)}`)
  if (c.updatedAt) meta.push(`- 最后更新：${formatTime(c.updatedAt)}`)
  if (meta.length) out.push(meta.join('\n'))
  for (const m of c.messages) {
    if (m.role === 'user') out.push(`## 提问\n\n${closeOpenFence((m.text ?? '').trim())}`)
    else out.push(`## 回答\n\n${assistantBody(m, opts)}`)
  }
  return out.join('\n\n') + '\n'
}

/**
 * 用户提问是纯文本：其中的代码围栏（``` 或 ~~~）没有闭合时在末尾补上，
 * 否则导出的 Markdown 里后面的分节都会被吞进这个代码块。
 */
export function closeOpenFence(text: string): string {
  let open: { char: string; len: number } | null = null
  for (const line of text.split(/\r\n|\r|\n/)) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!m) continue
    const char = m[1][0]
    const len = m[1].length
    if (!open) {
      // 反引号围栏的信息串里不能再有反引号，否则不是围栏
      if (char === '`' && m[2].includes('`')) continue
      open = { char, len }
    } else if (char === open.char && len >= open.len && !m[2].trim()) {
      open = null
    }
  }
  return open ? `${text}\n${open.char.repeat(open.len)}` : text
}

/** 按字符（码点）截取，不把 emoji 等代理对从中间切开 */
function sliceChars(s: string, max: number): string {
  const chars = Array.from(s)
  return chars.length > max ? chars.slice(0, max).join('') : s
}

/** 导出文件的默认文件名：去掉文件名里不允许的字符和开头的点（避免成为隐藏文件） */
export function markdownFileName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
  const base = sliceChars(cleaned, 60).trim()
  return `${base || '对话记录'}.md`
}
