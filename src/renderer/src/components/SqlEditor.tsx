import { useEffect, useMemo, useState } from 'react'
import CodeMirror, { type EditorView, type Extension } from '@uiw/react-codemirror'
import { MySQL, PostgreSQL, SQLite, sql, type SQLNamespace } from '@codemirror/lang-sql'
import { json } from '@codemirror/lang-json'
import { StreamLanguage } from '@codemirror/language'
import type { CompletionContext, CompletionResult, Completion } from '@codemirror/autocomplete'
import type { DbType, SchemaSnapshot } from '@shared/types'

export function useDarkMode(): boolean {
  const query = '(prefers-color-scheme: dark)'
  const [dark, setDark] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const fn = () => setDark(mq.matches)
    mq.addEventListener('change', fn)
    return () => mq.removeEventListener('change', fn)
  }, [])
  return dark
}

const SQL_DIALECTS = { mysql: MySQL, doris: MySQL, selectdb: MySQL, postgres: PostgreSQL, sqlite: SQLite }

/** 把结构快照转换成 CodeMirror 自动补全需要的命名空间 */
function toNamespace(snap: SchemaSnapshot | undefined, type: DbType): SQLNamespace | undefined {
  if (!snap) return undefined
  const ns: Record<string, string[]> = {}
  for (const t of snap.tables) {
    const key = type === 'postgres' && t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name
    ns[key] = t.columns.map((c) => c.name)
  }
  return ns
}

// ---------------- Elasticsearch 控制台语法 ----------------

const ES_SQL_WORDS = new Set(
  'select from where and or not in is null like rlike between group by order having limit as asc desc count sum avg min max distinct match query show tables columns describe functions'.split(' ')
)

const esConsole = StreamLanguage.define<{ inBody: boolean }>({
  name: 'es-console',
  startState: () => ({ inBody: false }),
  token(stream) {
    if (stream.sol()) {
      if (stream.match(/^\s*(GET|POST|PUT|DELETE|HEAD|PATCH)(?=\s)/i)) return 'keyword'
      if (stream.match(/^\s*(#|\/\/).*/)) return 'comment'
    }
    if (stream.eatSpace()) return null
    if (stream.match(/^\/[^\s]*/)) return 'url'
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return stream.match(/^\s*:/, false) ? 'propertyName' : 'string'
    if (stream.match(/^'(?:[^'\\]|\\.)*'?/)) return 'string'
    if (stream.match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return 'number'
    if (stream.match(/^(true|false|null)\b/)) return 'atom'
    const word = stream.match(/^[A-Za-z_]\w*/) as RegExpMatchArray | null
    if (word) return ES_SQL_WORDS.has(word[0].toLowerCase()) ? 'keyword' : 'variableName'
    stream.next()
    return null
  }
})

const DSL_WORDS = [
  'query', 'bool', 'must', 'must_not', 'should', 'filter', 'minimum_should_match', 'match', 'match_all', 'match_phrase',
  'multi_match', 'term', 'terms', 'range', 'gte', 'lte', 'gt', 'lt', 'exists', 'field', 'prefix', 'wildcard', 'regexp',
  'query_string', 'nested', 'path', 'ids', 'values', 'size', 'from', 'sort', 'order', 'asc', 'desc', '_source', 'aggs',
  'aggregations', 'date_histogram', 'calendar_interval', 'fixed_interval', 'histogram', 'interval', 'avg', 'sum', 'min',
  'max', 'cardinality', 'value_count', 'stats', 'top_hits', 'track_total_hits', 'highlight', 'fields', 'script', 'format',
  'time_zone', 'mappings', 'settings', 'properties', 'type', 'keyword', 'text', 'long', 'integer', 'double', 'date',
  'boolean', 'number_of_shards', 'number_of_replicas', 'aliases', 'doc', 'upsert'
]
const ES_ENDPOINTS = [
  '_search', '_count', '_mapping', '_settings', '_sql?format=txt', '_doc', '_update', '_bulk', '_delete_by_query',
  '_update_by_query', '_aliases', '_cat/indices?v', '_cat/aliases?v', '_cat/health?v', '_cluster/health', '_stats',
  '_field_caps', '_analyze', '_refresh', '_reindex'
]

function esCompletion(snap: SchemaSnapshot | undefined) {
  const options: Completion[] = [
    ...DSL_WORDS.map((label) => ({ label, type: 'keyword' })),
    ...ES_ENDPOINTS.map((label) => ({ label, type: 'function' })),
    ...(snap?.tables ?? []).map((t) => ({ label: t.name, type: 'class', detail: '索引' })),
    ...[...new Set((snap?.tables ?? []).flatMap((t) => t.columns.map((c) => c.name)))].map((label) => ({ label, type: 'property', detail: '字段' }))
  ]
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[\w.\-?]*/)
    if (!word || (word.from === word.to && !ctx.explicit)) return null
    return { from: word.from, options, validFor: /^[\w.\-?]*$/ }
  }
}

// ---------------- Redis 命令 ----------------

const REDIS_COMMANDS = (
  'GET SET MGET MSET SETNX SETEX GETRANGE STRLEN APPEND INCR INCRBY DECR DECRBY DEL UNLINK EXISTS EXPIRE PEXPIRE PERSIST TTL PTTL TYPE RENAME COPY SCAN DBSIZE RANDOMKEY ' +
  'HGET HSET HMGET HGETALL HDEL HKEYS HVALS HLEN HEXISTS HINCRBY HSCAN LPUSH RPUSH LPOP RPOP LRANGE LLEN LINDEX LSET LREM LTRIM ' +
  'SADD SREM SMEMBERS SCARD SISMEMBER SSCAN SINTER SUNION SDIFF ZADD ZREM ZRANGE ZREVRANGE ZRANGEBYSCORE ZCARD ZCOUNT ZSCORE ZRANK ZINCRBY ZSCAN ' +
  'XADD XRANGE XREVRANGE XLEN XINFO XDEL PFADD PFCOUNT GETBIT SETBIT BITCOUNT GEOADD GEOPOS GEODIST GEOSEARCH ' +
  'INFO PING SELECT OBJECT MEMORY CONFIG CLIENT SLOWLOG MULTI EXEC DISCARD FLUSHDB FLUSHALL PUBLISH EVAL'
).split(' ')
const REDIS_OPTIONS = ['MATCH', 'COUNT', 'TYPE', 'WITHSCORES', 'LIMIT', 'EX', 'PX', 'NX', 'XX', 'KEEPTTL', 'BYSCORE', 'BYLEX', 'REV', 'ENCODING', 'USAGE', 'STREAM']
const REDIS_WORDS = new Set([...REDIS_COMMANDS, ...REDIS_OPTIONS])

const redisCommands = StreamLanguage.define<{ first: boolean }>({
  name: 'redis',
  startState: () => ({ first: true }),
  token(stream, state) {
    if (stream.sol()) {
      state.first = true
      if (stream.match(/^\s*(#|--|\/\/).*/)) return 'comment'
    }
    if (stream.eatSpace()) return null
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/) || stream.match(/^'(?:[^'\\]|\\.)*'?/)) {
      state.first = false
      return 'string'
    }
    const word = stream.match(/^\S+/) as RegExpMatchArray | null
    if (!word) {
      stream.next()
      return null
    }
    const first = state.first
    state.first = false
    if (first) return 'keyword'
    if (/^[+-]?\d+(\.\d+)?$/.test(word[0]) || word[0] === '+inf' || word[0] === '-inf') return 'number'
    return REDIS_WORDS.has(word[0].toUpperCase()) && REDIS_OPTIONS.includes(word[0].toUpperCase()) ? 'atom' : 'variableName'
  }
})

function redisCompletion(snap: SchemaSnapshot | undefined) {
  const options: Completion[] = [
    ...REDIS_COMMANDS.map((label) => ({ label, type: 'keyword' })),
    ...REDIS_OPTIONS.map((label) => ({ label, type: 'constant' })),
    ...(snap?.tables ?? []).map((t) => ({ label: t.name, type: 'class', detail: '键分组' })),
    ...[...new Set((snap?.tables ?? []).flatMap((t) => t.columns.filter((c) => c.type === 'field').map((c) => c.name)))].map((label) => ({ label, type: 'property', detail: 'hash 字段' }))
  ]
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[\w.:*\-]*/)
    if (!word || (word.from === word.to && !ctx.explicit)) return null
    return { from: word.from, options, validFor: /^[\w.:*\-]*$/ }
  }
}

interface Props {
  value: string
  onChange?: (v: string) => void
  /** 连接类型，决定语法高亮与补全 */
  type: DbType
  /** 强制 JSON 模式（查看原始响应） */
  mode?: 'json'
  schema?: SchemaSnapshot
  readOnly?: boolean
  onView?: (view: EditorView) => void
  extensions?: Extension[]
}

export function SqlEditor({ value, onChange, type, mode, schema, readOnly, onView, extensions }: Props) {
  const dark = useDarkMode()
  const exts = useMemo(() => {
    let lang: Extension
    if (mode === 'json') lang = json()
    else if (type === 'elasticsearch') lang = [esConsole, esConsole.data.of({ autocomplete: esCompletion(schema) })]
    else if (type === 'redis') lang = [redisCommands, redisCommands.data.of({ autocomplete: redisCompletion(schema) })]
    else lang = sql({ dialect: SQL_DIALECTS[type], schema: toNamespace(schema, type), upperCaseKeywords: true })
    return [lang, ...(extensions ?? [])]
  }, [type, mode, schema, extensions])
  return (
    <CodeMirror
      className="editor-host"
      value={value}
      height="100%"
      theme={dark ? 'dark' : 'light'}
      extensions={exts}
      editable={!readOnly}
      readOnly={readOnly}
      onChange={onChange}
      onCreateEditor={(view) => onView?.(view)}
      basicSetup={{
        lineNumbers: true,
        foldGutter: mode === 'json',
        highlightActiveLine: !readOnly,
        highlightActiveLineGutter: !readOnly,
        autocompletion: !readOnly,
        bracketMatching: true,
        closeBrackets: true,
        searchKeymap: true,
        tabSize: 2
      }}
    />
  )
}
