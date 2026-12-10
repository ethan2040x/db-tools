// Elasticsearch 查询：Kibana Dev Tools 控制台格式（方法 + 路径 + JSON 请求体）与 ES SQL
import { firstKeyword, splitStatements, type ReadonlyCheck, type DangerWarning } from './sql'

export type EsRequest =
  | { kind: 'http'; method: string; path: string; body?: string; text: string; start: number; end: number }
  | { kind: 'sql'; sql: string; text: string; start: number; end: number }

const METHOD_RE = /^\s*(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)\s*$/i

/** 统计一行里未被字符串包住的括号深度变化 */
function depthDelta(line: string): number {
  let d = 0
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{' || c === '[') d++
    else if (c === '}' || c === ']') d--
  }
  return d
}

/**
 * 把编辑器内容切分成多条请求：
 * - 以 `GET /index/_search` 这类方法行开头，后面跟随的 JSON（可多行、可 NDJSON 多个对象）是请求体；
 * - 其余文本视为 Elasticsearch SQL，按分号切分；
 * - `#` 或 `//` 开头的行是注释。
 */
export function splitEsRequests(text: string): EsRequest[] {
  const out: EsRequest[] = []
  const lines: { text: string; start: number }[] = []
  let pos = 0
  for (const l of text.split('\n')) {
    lines.push({ text: l, start: pos })
    pos += l.length + 1
  }

  let current: { method: string; path: string; bodyLines: string[]; start: number; end: number } | null = null
  let depth = 0
  let sqlStart = -1
  let sqlEnd = -1

  const flushHttp = () => {
    if (!current) return
    const body = current.bodyLines.join('\n').trim()
    out.push({
      kind: 'http',
      method: current.method,
      path: current.path,
      body: body || undefined,
      text: text.slice(current.start, current.end),
      start: current.start,
      end: current.end
    })
    current = null
    depth = 0
  }
  const flushSql = () => {
    if (sqlStart < 0) return
    const segment = text.slice(sqlStart, sqlEnd)
    for (const s of splitStatements(segment, 'sqlite')) {
      out.push({ kind: 'sql', sql: s.sql, text: s.sql, start: sqlStart + s.start, end: sqlStart + s.end })
    }
    sqlStart = -1
  }

  for (const line of lines) {
    const trimmed = line.text.trim()
    const lineEnd = line.start + line.text.length
    if (current && (depth > 0 || trimmed.startsWith('{') || trimmed.startsWith('['))) {
      current.bodyLines.push(line.text)
      current.end = lineEnd
      depth += depthDelta(line.text)
      continue
    }
    const m = METHOD_RE.exec(line.text)
    if (m) {
      flushHttp()
      flushSql()
      current = { method: m[1].toUpperCase(), path: m[2], bodyLines: [], start: line.start + line.text.indexOf(m[1]), end: lineEnd }
      depth = 0
      continue
    }
    if (!trimmed) {
      continue
    }
    if (/^(#|\/\/)/.test(trimmed) && sqlStart < 0) {
      flushHttp()
      continue
    }
    flushHttp()
    if (sqlStart < 0) sqlStart = line.start
    sqlEnd = lineEnd
  }
  flushHttp()
  flushSql()
  return out.sort((a, b) => a.start - b.start)
}

/** 请求路径中的 API 名，例如 /orders/_search?size=1 → _search；/_cat/indices → _cat */
export function esEndpoint(path: string): string {
  const clean = path.split('?')[0]
  const parts = clean.split('/').filter(Boolean)
  const api = parts.find((p) => p.startsWith('_'))
  if (!api) return ''
  if (api === '_sql' && parts[parts.indexOf(api) + 1] === 'translate') return '_sql/translate'
  if (api === '_validate') return '_validate/query'
  return api
}

/** POST 时允许的只读 API */
const READONLY_POST = new Set([
  '_search',
  '_msearch',
  '_count',
  '_sql',
  '_sql/translate',
  '_field_caps',
  '_validate/query',
  '_explain',
  '_mget',
  '_analyze',
  '_termvectors',
  '_mtermvectors',
  '_eql',
  '_terms_enum',
  '_knn_search',
  '_render'
])

const ES_SQL_READONLY = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'WITH'])

/** AI 自动执行前的只读检查 */
export function checkReadonlyEs(text: string): ReadonlyCheck {
  const reqs = splitEsRequests(text)
  if (reqs.length === 0) return { ok: false, reason: '请求为空' }
  if (reqs.length > 1) return { ok: false, reason: '一次只能执行一个请求' }
  const r = reqs[0]
  if (r.kind === 'sql') {
    const kw = firstKeyword(r.sql, 'sqlite')
    return ES_SQL_READONLY.has(kw) ? { ok: true } : { ok: false, reason: `ES SQL 只允许 SELECT / SHOW / DESCRIBE，当前以 ${kw || '未知内容'} 开头` }
  }
  if (r.method === 'GET' || r.method === 'HEAD') {
    // GET /_search?scroll 等都不改数据；但 GET 上的 _sql 也需要检查语句
    if (esEndpoint(r.path) === '_sql' && r.body) return checkSqlBody(r.body)
    return { ok: true }
  }
  if (r.method === 'POST') {
    const api = esEndpoint(r.path)
    if (!READONLY_POST.has(api)) return { ok: false, reason: `POST ${api || r.path} 不是只读接口；只允许 _search、_count、_sql 等查询接口` }
    if (api === '_sql' && r.body) return checkSqlBody(r.body)
    if (/[?&]scroll=/.test(r.path) && api !== '_search') return { ok: false, reason: '不支持该滚动查询' }
    return { ok: true }
  }
  return { ok: false, reason: `${r.method} 请求会修改数据，AI 只能执行只读查询（GET，或 POST 到 _search / _count / _sql 等）` }
}

function checkSqlBody(body: string): ReadonlyCheck {
  try {
    const q = JSON.parse(body)?.query
    if (typeof q !== 'string') return { ok: false, reason: '_sql 请求体缺少 query 字段' }
    const kw = firstKeyword(q, 'sqlite')
    return ES_SQL_READONLY.has(kw) ? { ok: true } : { ok: false, reason: `ES SQL 只允许只读语句，当前以 ${kw} 开头` }
  } catch {
    return { ok: false, reason: '请求体不是合法的 JSON' }
  }
}

/** 用户手动执行前需要确认的请求 */
export function findDangerousEs(text: string): DangerWarning[] {
  const warnings: DangerWarning[] = []
  for (const r of splitEsRequests(text)) {
    if (r.kind !== 'http') continue
    const api = esEndpoint(r.path)
    const short = `${r.method} ${r.path}`
    if (r.method === 'DELETE') {
      warnings.push({ sql: short, reason: api ? `删除操作（DELETE ${api}）` : '删除整个索引（DELETE）' })
    } else if (api === '_delete_by_query') warnings.push({ sql: short, reason: '按条件批量删除文档' })
    else if (api === '_update_by_query') warnings.push({ sql: short, reason: '按条件批量更新文档' })
    else if (api === '_close') warnings.push({ sql: short, reason: '关闭索引（关闭后无法读写）' })
    else if (api === '_bulk' && /"delete"\s*:/.test(r.body ?? '')) warnings.push({ sql: short, reason: '批量请求中包含删除操作' })
  }
  return warnings
}

/** 格式化：JSON 请求体缩进两格（NDJSON 保持每行一个对象），SQL 原样保留 */
export function formatEsConsole(text: string): string {
  const reqs = splitEsRequests(text)
  if (reqs.length === 0) return text
  return reqs
    .map((r) => {
      if (r.kind === 'sql') return r.sql.trim().replace(/;?$/, ';')
      let body = ''
      if (r.body) {
        const ndjson = /_bulk|_msearch/.test(r.path)
        try {
          body = ndjson
            ? r.body
                .split('\n')
                .filter((l) => l.trim())
                .map((l) => JSON.stringify(JSON.parse(l)))
                .join('\n')
            : JSON.stringify(JSON.parse(r.body), null, 2)
        } catch {
          body = r.body
        }
      }
      return `${r.method} ${r.path}${body ? '\n' + body : ''}`
    })
    .join('\n\n')
}

/** 光标所在的请求 */
export function esRequestAt(text: string, offset: number): EsRequest | undefined {
  const reqs = splitEsRequests(text)
  let best: EsRequest | undefined
  for (const r of reqs) {
    if (offset >= r.start && offset <= r.end + 1) return r
    if (r.start <= offset) best = r
  }
  return best ?? reqs[0]
}
