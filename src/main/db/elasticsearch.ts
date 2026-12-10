import { Agent, fetch as undiciFetch } from 'undici'
import type {
  CellValue,
  ColumnInfo,
  ConnectionInput,
  DbObject,
  ResultColumn,
  ResultSet,
  RowChange,
  SchemaSnapshot,
  StatementResult,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from '@shared/types'
import { SINGLE_DB_NAME } from '@shared/types'
import { checkReadonlyEs, esEndpoint, splitEsRequests, type EsRequest } from '@shared/es'
import type { ReadonlyCheck } from '@shared/sql'
import { type Driver, type Session, errorMessage, normalizeValue } from './driver'

const CLUSTER_DB = SINGLE_DB_NAME.elasticsearch!
const READONLY_TIMEOUT_MS = 30_000
const MAX_RAW_CHARS = 1_000_000
const NUMERIC_TYPES = new Set(['long', 'integer', 'short', 'byte', 'double', 'float', 'half_float', 'scaled_float', 'unsigned_long'])
const JSON_TYPES = new Set(['object', 'nested', 'flattened', 'geo_point', 'geo_shape', 'point', 'shape', 'dense_vector', 'sparse_vector', 'range'])

export class EsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly raw?: string
  ) {
    super(message)
  }
}

interface FieldInfo {
  name: string
  type: string
  /** text 字段带 .keyword 子字段时，排序/聚合用它 */
  keywordSub?: string
}

/** 展开 mapping 的 properties，得到叶子字段（object 递归，nested 作为整体一列） */
function flattenMapping(props: Record<string, any> | undefined, prefix = '', out: FieldInfo[] = []): FieldInfo[] {
  for (const [name, def] of Object.entries(props ?? {})) {
    const path = prefix ? `${prefix}.${name}` : name
    if (def.properties && def.type !== 'nested') {
      flattenMapping(def.properties, path, out)
      continue
    }
    const type: string = def.type ?? 'object'
    const kw = Object.entries(def.fields ?? {}).find(([, f]: [string, any]) => f.type === 'keyword')?.[0]
    out.push({ name: path, type, keywordSub: kw ? `${path}.${kw}` : undefined })
  }
  return out
}

function getPath(src: any, path: string): unknown {
  if (src == null) return undefined
  if (path in src) return src[path]
  const dot = path.indexOf('.')
  if (dot < 0) return undefined
  // 也兼容 _source 里直接写成 "a.b" 的键
  for (let i = path.indexOf('.'); i > 0; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i)
    if (head in src && typeof src[head] === 'object') return getPath(src[head], path.slice(i + 1))
  }
  return undefined
}

function unflatten(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(values)) {
    const parts = k.split('.')
    let cur = out
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = v
      else cur = cur[p] = typeof cur[p] === 'object' && cur[p] ? cur[p] : {}
    })
  }
  return out
}

function cell(v: unknown): CellValue {
  if (v === undefined) return null
  return normalizeValue(v)
}

function rawJson(json: unknown): string {
  const s = JSON.stringify(json, null, 2)
  return s.length > MAX_RAW_CHARS ? s.slice(0, MAX_RAW_CHARS) + '\n…（响应过大，已截断）' : s
}

/** 对象数组 → 表格（列为所有键的并集） */
function objectsToTable(items: Record<string, unknown>[], limit: number): Pick<ResultSet, 'columns' | 'rows' | 'truncated'> {
  const cols: string[] = []
  for (const it of items.slice(0, limit)) for (const k of Object.keys(it)) if (!cols.includes(k)) cols.push(k)
  return {
    columns: cols.map((name) => ({ name })),
    rows: items.slice(0, limit).map((it) => cols.map((c) => cell(it[c]))),
    truncated: items.length > limit
  }
}

/** 把聚合结果转成表格：优先第一个分桶聚合，否则把各指标聚合放在一行 */
function aggsToTable(aggs: Record<string, any>, limit: number): Pick<ResultSet, 'columns' | 'rows' | 'truncated'> | null {
  for (const [name, agg] of Object.entries(aggs)) {
    const buckets: any[] | undefined = Array.isArray(agg?.buckets)
      ? agg.buckets
      : agg?.buckets && typeof agg.buckets === 'object'
        ? Object.entries(agg.buckets).map(([key, b]: [string, any]) => ({ key, ...b }))
        : undefined
    if (!buckets) continue
    const subNames: string[] = []
    for (const b of buckets) for (const k of Object.keys(b)) if (!['key', 'key_as_string', 'doc_count', 'from', 'to', 'from_as_string', 'to_as_string'].includes(k) && !subNames.includes(k)) subNames.push(k)
    const metric = (v: any) => (v && typeof v === 'object' ? (v.value_as_string ?? v.value ?? (Array.isArray(v.buckets) ? `${v.buckets.length} 个分桶` : v)) : v)
    return {
      columns: [{ name }, { name: 'doc_count' }, ...subNames.map((n) => ({ name: n }))],
      rows: buckets.slice(0, limit).map((b) => [cell(b.key_as_string ?? b.key), cell(b.doc_count), ...subNames.map((n) => cell(metric(b[n])))]),
      truncated: buckets.length > limit
    }
  }
  const metricNames = Object.keys(aggs).filter((k) => aggs[k] && typeof aggs[k] === 'object' && ('value' in aggs[k] || 'values' in aggs[k] || 'avg' in aggs[k]))
  if (metricNames.length === 0) return null
  const cols: ResultColumn[] = []
  const row: CellValue[] = []
  for (const n of metricNames) {
    const a = aggs[n]
    if ('value' in a) {
      cols.push({ name: n })
      row.push(cell(a.value_as_string ?? a.value))
    } else {
      for (const [k, v] of Object.entries(a.values ?? a)) {
        cols.push({ name: `${n}.${k}` })
        row.push(cell(v))
      }
    }
  }
  return { columns: cols, rows: [row], truncated: false }
}

function hitsToTable(hits: any[], limit: number): Pick<ResultSet, 'columns' | 'rows' | 'truncated'> {
  const fieldNames: string[] = []
  const flat = hits.slice(0, limit).map((h) => {
    const row: Record<string, unknown> = { _index: h._index, _id: h._id, _score: h._score }
    const walk = (obj: any, prefix: string) => {
      for (const [k, v] of Object.entries(obj ?? {})) {
        const key = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, key)
        else row[key] = v
      }
    }
    walk(h._source ?? h.fields, '')
    for (const k of Object.keys(row)) if (!fieldNames.includes(k)) fieldNames.push(k)
    return row
  })
  return {
    columns: fieldNames.map((name) => ({ name })),
    rows: flat.map((r) => fieldNames.map((c) => cell(r[c]))),
    truncated: hits.length > limit
  }
}

/** 把任意 ES 响应转成可展示的结果集（同时保留原始 JSON） */
export function tabulate(json: any, endpoint: string, limit: number): ResultSet {
  const raw = rawJson(json)
  let table: Pick<ResultSet, 'columns' | 'rows' | 'truncated'> | null = null
  if (json && Array.isArray(json.columns) && Array.isArray(json.rows)) {
    table = {
      columns: json.columns.map((c: any) => ({ name: c.name, type: c.type })),
      rows: json.rows.slice(0, limit).map((r: unknown[]) => r.map(cell)),
      truncated: !!json.cursor || json.rows.length > limit
    }
  } else if (Array.isArray(json?.responses)) {
    return { ...tabulate(json.responses[0], '_search', limit), raw }
  } else if (json?.hits && Array.isArray(json.hits.hits)) {
    if (json.hits.hits.length > 0) table = hitsToTable(json.hits.hits, limit)
    else if (json.aggregations) table = aggsToTable(json.aggregations, limit)
    else table = { columns: [{ name: 'total' }], rows: [[cell(json.hits.total?.value ?? json.hits.total ?? 0)]], truncated: false }
    if (json.hits.hits.length > 0 && json.aggregations) {
      // 同时有命中和聚合时以聚合为主（更常见的分析场景），命中可在 JSON 中查看
      table = aggsToTable(json.aggregations, limit) ?? table
    }
  } else if (endpoint === '_count' && typeof json?.count === 'number') {
    table = { columns: [{ name: 'count' }], rows: [[json.count]], truncated: false }
  } else if (Array.isArray(json) && json.every((x) => x && typeof x === 'object')) {
    table = objectsToTable(json, limit)
  } else if (json && typeof json === 'object') {
    const rows: CellValue[][] = []
    const walk = (obj: any, prefix: string, depth: number) => {
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v) && depth < 4) walk(v, key, depth + 1)
        else rows.push([key, cell(v)])
      }
    }
    walk(json, '', 0)
    table = { columns: [{ name: 'key' }, { name: 'value' }], rows: rows.slice(0, limit), truncated: rows.length > limit }
  }
  return { ...(table ?? { columns: [], rows: [], truncated: false }), raw }
}

export class ElasticsearchDriver implements Driver {
  readonly type = 'elasticsearch' as const
  private readonly base: string
  private readonly headers: Record<string, string>
  private readonly dispatcher: Agent

  constructor(cfg: ConnectionInput) {
    const host = (cfg.host || '127.0.0.1').trim()
    if (/^https?:\/\//i.test(host)) {
      const url = new URL(host)
      if (cfg.port && !url.port && url.protocol !== 'https:') url.port = String(cfg.port)
      this.base = url.origin + url.pathname.replace(/\/$/, '')
    } else {
      this.base = `${cfg.ssl ? 'https' : 'http'}://${host}:${cfg.port || 9200}`
    }
    this.headers = { 'content-type': 'application/json', accept: 'application/json' }
    if (cfg.authMode === 'apikey' && cfg.password) this.headers.authorization = `ApiKey ${cfg.password}`
    else if (cfg.user) this.headers.authorization = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.password ?? ''}`).toString('base64')
    // 自建集群常用自签名证书，与其他连接一致不校验证书
    this.dispatcher = new Agent({ connect: { rejectUnauthorized: false }, connectTimeout: 10_000 })
  }

  /** 发送一个 REST 请求，返回解析后的 JSON；非 2xx 抛出 EsError */
  async request(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal; ndjson?: boolean } = {}): Promise<any> {
    let m = method.toUpperCase()
    const hasBody = body !== undefined && body !== ''
    // fetch 不允许 GET 携带请求体；ES 对这类接口同样接受 POST
    if (hasBody && (m === 'GET' || m === 'HEAD')) m = 'POST'
    const url = this.base + (path.startsWith('/') ? path : '/' + path)
    const res = await undiciFetch(url, {
      method: m,
      headers: opts.ndjson ? { ...this.headers, 'content-type': 'application/x-ndjson' } : this.headers,
      body: hasBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      signal: opts.signal ?? AbortSignal.timeout(60_000),
      dispatcher: this.dispatcher
    })
    const text = await res.text()
    let json: any = text
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      /* _cat 等文本响应 */
    }
    if (!res.ok) {
      const err = json?.error
      const reason =
        typeof err === 'string'
          ? err
          : err
            ? [`${err.type ?? 'error'}: ${err.reason ?? ''}`, err.caused_by?.reason ? `原因: ${err.caused_by.reason}` : '', err.root_cause?.[0]?.reason && err.root_cause[0].reason !== err.reason ? `根因: ${err.root_cause[0].reason}` : '']
                .filter(Boolean)
                .join('\n')
            : text.slice(0, 500)
      throw new EsError(res.status, `[${res.status}] ${reason || res.statusText}`, typeof json === 'object' ? rawJson(json) : text)
    }
    return json
  }

  defaultDatabase(): string {
    return CLUSTER_DB
  }

  async serverVersion(): Promise<string> {
    const info = await this.request('GET', '/')
    const dist = info?.version?.distribution === 'opensearch' ? 'OpenSearch' : 'Elasticsearch'
    return `${dist} ${info?.version?.number ?? ''}`.trim()
  }

  async listDatabases(): Promise<string[]> {
    return [CLUSTER_DB]
  }

  async listSchemas(): Promise<string[]> {
    return []
  }

  async listObjects(): Promise<DbObject[]> {
    const [indices, aliases, streams] = await Promise.all([
      this.request('GET', '/_cat/indices?format=json&h=index,docs.count,store.size,status&s=index'),
      this.request('GET', '/_cat/aliases?format=json&h=alias,index').catch(() => []),
      this.request('GET', '/_data_stream').catch(() => ({ data_streams: [] }))
    ])
    const out: DbObject[] = []
    const visible = (indices as any[]).filter((i) => !String(i.index).startsWith('.'))
    // _cat/indices 的 docs.count 会把 nested 子文档也算进去，用一次 _msearch 取真实文档数
    const counts = new Map<string, number>()
    const open = visible.filter((i) => i.status !== 'close').slice(0, 200)
    if (open.length > 0) {
      const body = open.map((i) => `${JSON.stringify({ index: i.index })}\n${JSON.stringify({ size: 0, track_total_hits: true })}`).join('\n') + '\n'
      const res = await this.request('POST', '/_msearch', body, { ndjson: true }).catch(() => null)
      res?.responses?.forEach((r: any, n: number) => {
        const total = r?.hits?.total?.value ?? r?.hits?.total
        if (typeof total === 'number') counts.set(open[n].index, total)
      })
    }
    for (const i of visible) {
      const docs = counts.get(i.index) ?? (i['docs.count'] != null ? Number(i['docs.count']) : undefined)
      const parts = [docs !== undefined ? `${docs.toLocaleString()} 文档` : '', i['store.size'] ?? '', i.status === 'close' ? '已关闭' : '']
      out.push({ name: i.index, type: 'table', comment: parts.filter(Boolean).join(' · ') })
    }
    const aliasMap = new Map<string, string[]>()
    for (const a of aliases as any[]) {
      if (String(a.alias).startsWith('.')) continue
      aliasMap.set(a.alias, [...(aliasMap.get(a.alias) ?? []), a.index])
    }
    for (const [alias, idx] of aliasMap) out.push({ name: alias, type: 'view', comment: `别名 → ${idx.join(', ')}` })
    for (const ds of (streams?.data_streams ?? []) as any[]) {
      if (!String(ds.name).startsWith('.')) out.push({ name: ds.name, type: 'view', comment: '数据流' })
    }
    return out
  }

  /** 读取一个索引/别名的字段（多个索引时合并） */
  private async fields(index: string): Promise<{ fields: FieldInfo[]; info: Record<string, any> }> {
    const info = await this.request('GET', `/${encodeURIComponent(index)}`)
    const merged = new Map<string, FieldInfo>()
    for (const def of Object.values(info) as any[]) {
      for (const f of flattenMapping(def?.mappings?.properties)) if (!merged.has(f.name)) merged.set(f.name, f)
    }
    return { fields: [...merged.values()], info }
  }

  async describeTable(_database: string, _schema: string | undefined, table: string): Promise<TableDetail> {
    const { fields, info } = await this.fields(table)
    const concrete = Object.keys(info)
    const isAlias = !concrete.includes(table)
    const first = info[concrete[0]] ?? {}
    const columns: ColumnInfo[] = [
      { name: '_id', dataType: 'keyword', nullable: false, defaultValue: null, isPrimaryKey: true, comment: '文档 ID' },
      ...fields.map((f) => ({
        name: f.name,
        dataType: f.keywordSub ? `${f.type}（含 ${f.keywordSub.slice(f.name.length + 1)} 子字段）` : f.type,
        nullable: true,
        defaultValue: null,
        isPrimaryKey: false
      }))
    ]
    const settings = first.settings?.index ?? {}
    return {
      name: table,
      type: isAlias ? 'view' : 'table',
      columns,
      indexes: [],
      foreignKeys: [],
      primaryKey: ['_id'],
      ddl: `PUT /${isAlias ? concrete[0] : table}\n${JSON.stringify(
        {
          settings: { number_of_shards: settings.number_of_shards, number_of_replicas: settings.number_of_replicas },
          mappings: first.mappings ?? {},
          aliases: first.aliases ?? {}
        },
        null,
        2
      )}${isAlias ? `\n\n// ${table} 是别名/数据流，指向：${concrete.join(', ')}` : ''}`,
      comment: first.mappings?._meta?.description ?? (isAlias ? `指向 ${concrete.join(', ')}` : undefined)
    }
  }

  async schemaSnapshot(): Promise<SchemaSnapshot> {
    const mapping = await this.request('GET', '/_mapping')
    const tables: SchemaSnapshot['tables'] = []
    for (const [index, def] of Object.entries(mapping as Record<string, any>).sort(([a], [b]) => a.localeCompare(b))) {
      if (index.startsWith('.')) continue
      const fields = flattenMapping(def?.mappings?.properties).slice(0, 300)
      tables.push({
        name: index,
        type: 'table',
        comment: def?.mappings?._meta?.description,
        columns: [
          { name: '_id', type: 'keyword', pk: true, nullable: false },
          ...fields.map((f) => ({ name: f.name, type: f.keywordSub ? `${f.type}+keyword` : f.type, pk: false, nullable: true }))
        ]
      })
      if (tables.length >= 200) break
    }
    return { database: CLUSTER_DB, tables }
  }

  private searchBody(req: TableDataRequest, fields: FieldInfo[]): Record<string, unknown> {
    const query = req.where?.trim() ? { query_string: { query: req.where.trim() } } : { match_all: {} }
    let sort: unknown
    if (req.orderBy) {
      const f = fields.find((x) => x.name === req.orderBy)
      const sortField = f?.type === 'text' && f.keywordSub ? f.keywordSub : req.orderBy
      sort = [{ [sortField]: { order: req.orderDir === 'DESC' ? 'desc' : 'asc' } }]
    }
    return { from: Math.max(0, Math.floor(req.offset)), size: Math.max(1, Math.floor(req.limit)), query, ...(sort ? { sort } : {}) }
  }

  async tableData(req: TableDataRequest): Promise<TableDataResponse> {
    const { fields, info } = await this.fields(req.ref.table)
    const body = this.searchBody(req, fields)
    const path = `/${encodeURIComponent(req.ref.table)}/_search`
    const res = await this.request('POST', path, body)
    const hits: any[] = res?.hits?.hits ?? []
    const names = ['_index', '_id', ...fields.map((f) => f.name)]
    const types = new Map(fields.map((f) => [f.name, f.type]))
    const rows = hits.map((h) => [h._index, h._id, ...fields.map((f) => cell(getPath(h._source, f.name)))].map(cell))
    const singleIndex = Object.keys(info).length === 1 && Object.keys(info)[0] === req.ref.table
    return {
      resultSet: { columns: names.map((name) => ({ name, type: name.startsWith('_') ? 'keyword' : types.get(name) })), rows, truncated: false },
      keyColumns: ['_index', '_id'],
      hiddenColumns: singleIndex ? ['_index'] : undefined,
      editNote: 'Elasticsearch 不支持事务：修改会逐条提交，中途失败时之前的修改已经生效。',
      sql: `POST ${path} ${JSON.stringify(body)}`
    }
  }

  async tableCount(req: TableDataRequest): Promise<number> {
    const { fields } = await this.fields(req.ref.table)
    const { query } = this.searchBody(req, fields)
    const res = await this.request('POST', `/${encodeURIComponent(req.ref.table)}/_count`, { query })
    return Number(res?.count ?? 0)
  }

  async applyChanges(ref: TableRef, changes: RowChange[]): Promise<number> {
    const { fields } = await this.fields(ref.table)
    const types = new Map(fields.map((f) => [f.name, f.type]))
    const convert = (values: Record<string, CellValue>) => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(values)) {
        if (k === '_id' || k === '_index') continue
        const t = types.get(k)
        let val: unknown = v
        if (typeof v === 'string') {
          const s = v.trim()
          if (t && NUMERIC_TYPES.has(t) && s !== '' && !isNaN(Number(s))) val = Number(s)
          else if (t === 'boolean' && /^(true|false)$/i.test(s)) val = s.toLowerCase() === 'true'
          else if ((t && JSON_TYPES.has(t)) || /^[[{]/.test(s)) {
            try {
              val = JSON.parse(s)
            } catch {
              /* 保持字符串 */
            }
          }
        }
        out[k] = val
      }
      return unflatten(out)
    }
    const enc = encodeURIComponent
    let done = 0
    for (const [i, ch] of changes.entries()) {
      try {
        if (ch.type === 'update') {
          await this.request('POST', `/${enc(String(ch.key._index ?? ref.table))}/_update/${enc(String(ch.key._id))}?refresh=wait_for`, { doc: convert(ch.values) })
        } else if (ch.type === 'delete') {
          await this.request('DELETE', `/${enc(String(ch.key._index ?? ref.table))}/_doc/${enc(String(ch.key._id))}?refresh=wait_for`)
        } else {
          const id = ch.values._id
          const doc = convert(ch.values)
          if (id !== null && id !== undefined && String(id) !== '') await this.request('PUT', `/${enc(ref.table)}/_create/${enc(String(id))}?refresh=wait_for`, doc)
          else await this.request('POST', `/${enc(ref.table)}/_doc?refresh=wait_for`, doc)
        }
        done++
      } catch (e) {
        throw new Error(`第 ${i + 1} 条修改失败：${errorMessage(e)}${done > 0 ? `\n（前 ${done} 条修改已生效，Elasticsearch 不支持回滚）` : ''}`)
      }
    }
    return done
  }

  async dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void> {
    if (objectType === 'view') throw new Error('别名和数据流请在查询编辑器中用 DELETE 请求处理')
    const index = encodeURIComponent(ref.table)
    if (action === 'drop') await this.request('DELETE', `/${index}`)
    else await this.request('POST', `/${index}/_delete_by_query?conflicts=proceed&refresh=true`, { query: { match_all: {} } })
  }

  checkReadonly(text: string): ReadonlyCheck {
    return checkReadonlyEs(text)
  }

  /** 执行一条控制台请求或 ES SQL */
  async execute(req: EsRequest, rowLimit: number, signal?: AbortSignal): Promise<ResultSet> {
    if (req.kind === 'sql') {
      const json = await this.request('POST', '/_sql?format=json', { query: req.sql.replace(/;\s*$/, ''), fetch_size: Math.min(rowLimit, 10000) }, { signal })
      return tabulate(json, '_sql', rowLimit)
    }
    let path = req.path.startsWith('/') ? req.path : '/' + req.path
    const api = esEndpoint(path)
    if (api === '_cat' && !/[?&]format=/.test(path)) path += (path.includes('?') ? '&' : '?') + 'format=json'
    const ndjson = api === '_bulk' || api === '_msearch'
    let body: string | undefined = req.body
    if (body && ndjson) body = body.split('\n').filter((l) => l.trim()).join('\n') + '\n'
    const json = await this.request(req.method, path, body, { signal, ndjson })
    return tabulate(json, api, rowLimit)
  }

  async runReadonly(_database: string, text: string, maxRows: number): Promise<ResultSet> {
    const [req] = splitEsRequests(text)
    if (!req) throw new Error('请求为空')
    return this.execute(req, maxRows, AbortSignal.timeout(READONLY_TIMEOUT_MS))
  }

  async openSession(): Promise<Session> {
    return new EsSession(this)
  }

  async close(): Promise<void> {
    await this.dispatcher.close().catch(() => undefined)
  }
}

class EsSession implements Session {
  readonly database = CLUSTER_DB
  private abort: AbortController | undefined
  constructor(private readonly driver: ElasticsearchDriver) {}

  async execute(text: string, rowLimit: number): Promise<StatementResult[]> {
    const results: StatementResult[] = []
    this.abort = new AbortController()
    try {
      for (const req of splitEsRequests(text)) {
        const started = performance.now()
        try {
          const rs = await this.driver.execute(req, rowLimit, this.abort.signal)
          results.push({ sql: req.text, kind: 'rows', resultSet: rs, durationMs: performance.now() - started })
        } catch (e) {
          const msg = this.abort.signal.aborted ? '已取消' : errorMessage(e)
          results.push({ sql: req.text, kind: 'error', error: msg, durationMs: performance.now() - started })
          break
        }
      }
    } finally {
      this.abort = undefined
    }
    return results
  }

  async cancel(): Promise<void> {
    this.abort?.abort()
  }

  async useDatabase(): Promise<void> {}

  async close(): Promise<void> {
    this.abort?.abort()
  }
}
