/**
 * 数据导入的纯逻辑：列名匹配、类型推断与转换、批量 INSERT 生成、建表语句检查、AI 映射草稿的采纳。
 * 主进程（执行导入）和界面（向导）共用。
 */
import type { SqlDialect } from './types'
import { hasExecutableComment, hasInnerSemicolon, quoteIdent, splitStatements, tokenize, type SqlToken } from './sql'

/** 目标列按类型归类，决定值的转换方式 */
export type ColumnKind = 'integer' | 'decimal' | 'boolean' | 'date' | 'datetime' | 'time' | 'json' | 'text' | 'other'

/** 预览里每列推断出的类型（新建表用） */
export type InferredKind = 'integer' | 'decimal' | 'boolean' | 'date' | 'datetime' | 'text'

/** 单条多行 INSERT 允许的参数个数上限（占位符数） */
export const PARAM_LIMIT: Record<SqlDialect, number> = {
  postgres: 65535,
  // SQLite 3.32 起 SQLITE_MAX_VARIABLE_NUMBER 默认 32766
  sqlite: 32766,
  mysql: 65535
}

export const DEFAULT_BATCH_ROWS = 500
export const MAX_BATCH_ROWS = 10_000
/** 一批的值总字节数上限，超过就提前提交这一批（MySQL 另外不超过 max_allowed_packet 的一半） */
export const MAX_BATCH_BYTES = 4_000_000

/** MySQL 支持事务的存储引擎（白名单，不区分大小写）；其余一律视为不支持事务 */
const TRANSACTIONAL_ENGINES = new Set(['innodb', 'ndbcluster', 'ndb'])

export function isTransactionalEngine(engine: string | null | undefined): boolean {
  return !!engine && TRANSACTIONAL_ENGINES.has(engine.trim().toLowerCase())
}
/** 发给模型的样例：最多 5 行，每个值最多 200 字符 */
export const AI_SAMPLE_ROWS = 5
export const AI_SAMPLE_CELL_CHARS = 200

// ---------------- 列名匹配 ----------------

/** 列名比较用的归一化：忽略大小写、下划线、连字符和空白 */
export function normalizeColumnName(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+/g, '')
}

/**
 * 默认映射：文件列 → 表字段，按归一化后的名称匹配。每个表字段最多被一个文件列使用（先到先得）。
 * 返回与 fileColumns 等长的数组，匹配不到为 null。
 */
export function autoMatchColumns(fileColumns: string[], tableColumns: string[]): (string | null)[] {
  const byNorm = new Map<string, string>()
  for (const c of tableColumns) {
    const k = normalizeColumnName(c)
    if (!byNorm.has(k)) byNorm.set(k, c)
  }
  const used = new Set<string>()
  return fileColumns.map((f) => {
    const exact = tableColumns.find((c) => c === f && !used.has(c))
    const hit = exact ?? byNorm.get(normalizeColumnName(f))
    if (!hit || used.has(hit)) return null
    used.add(hit)
    return hit
  })
}

/**
 * 采纳 AI 给出的映射草稿：只接受 `{"文件列": "表字段" | null}` 形式的 JSON 对象，
 * 且文件列、表字段都必须真实存在；同一个表字段只采纳第一次。返回与 fileColumns 等长的数组，未给出的为 undefined。
 */
export function acceptAiMapping(text: string, fileColumns: string[], tableColumns: string[]): (string | null | undefined)[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripFence(text))
  } catch {
    throw new Error('AI 返回的不是 JSON，无法解析映射')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AI 返回的映射格式不对')
  const obj = parsed as Record<string, unknown>
  const tableSet = new Set(tableColumns)
  const used = new Set<string>()
  return fileColumns.map((f) => {
    if (!Object.prototype.hasOwnProperty.call(obj, f)) return undefined
    const v = obj[f]
    if (v === null || v === '') return null
    if (typeof v !== 'string' || !tableSet.has(v) || used.has(v)) return undefined
    used.add(v)
    return v
  })
}

function stripFence(text: string): string {
  const t = text.trim()
  const m = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/.exec(t)
  return m ? m[1].trim() : t
}

/** 发给模型前的样例：最多 5 行，每个值最多 200 字符 */
export function clipSamples(rows: (string | null)[][], maxRows = AI_SAMPLE_ROWS, maxChars = AI_SAMPLE_CELL_CHARS): (string | null)[][] {
  return rows.slice(0, maxRows).map((r) => r.map((v) => (v === null || v === undefined ? null : clipText(String(v), maxChars))))
}

export function clipText(s: string, maxChars: number): string {
  return s.length > maxChars ? s.slice(0, maxChars) + '…' : s
}

// ---------------- 类型 ----------------

/** 按数据库列类型归类 */
export function columnKind(dataType: string, dialect: SqlDialect): ColumnKind {
  const t = dataType.toLowerCase().trim()
  if (/^(bool|boolean)\b/.test(t) || (dialect === 'mysql' && /^tinyint\(1\)/.test(t))) return 'boolean'
  if (/^(json|jsonb)\b/.test(t)) return 'json'
  if (/^(date)$/.test(t)) return 'date'
  if (/^(timestamp|datetime)/.test(t)) return 'datetime'
  if (/^time\b/.test(t)) return 'time'
  if (/(^|[^a-z])(int|integer|serial|bigserial|smallserial)\b|^(tinyint|smallint|mediumint|bigint|int\d)/.test(t)) return 'integer'
  if (/^(dec|decimal|numeric|real|double|float|money|number)/.test(t)) return 'decimal'
  if (/(char|text|clob|string|uuid|enum|set|xml|citext)/.test(t)) return 'text'
  return 'other'
}

const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', '1', 'on'])
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', '0', 'off'])
const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const INTEGER_RE = /^[+-]?\d+$/
const DATE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/
const DATETIME_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

/** 斜杠分隔的日期改成连字符（2024/1/2 → 2024-01-02）；其他格式原样返回 */
function normalizeDate(s: string): string {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(.*)$/.exec(s)
  if (!m) return s
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}${m[4]}`
}

/**
 * 把文件里的一个值转换成绑定参数。原则：保守转换，转不了就原样交给数据库，由数据库报错（计入该行错误），不悄悄改值。
 * - undefined（JSON 里缺这个键）和 null → NULL；空字符串按 emptyAsNull 决定；
 * - 嵌套对象 / 数组 → JSON 字符串；
 * - 布尔列：true/false/1/0/yes/no/t/f/on/off（不区分大小写）→ 布尔（MySQL / SQLite 用 1 / 0）；
 * - 数值列：去掉首尾空白，是合法数字时用去空白后的字符串；JSON 数字原样；
 * - 日期 / 时间列：去掉首尾空白，2024/1/2 这类斜杠日期改成 2024-01-02；
 * - 文本和其他列：字符串原样；JSON 的数字 / 布尔转成文本。
 */
export function convertValue(raw: unknown, kind: ColumnKind, dialect: SqlDialect, emptyAsNull: boolean): string | number | boolean | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'object') return JSON.stringify(raw)
  if (typeof raw === 'string' && raw === '' && emptyAsNull) return null
  const asBool = (b: boolean) => (dialect === 'postgres' ? b : b ? 1 : 0)
  switch (kind) {
    case 'boolean': {
      if (typeof raw === 'boolean') return asBool(raw)
      if (typeof raw === 'number') return raw === 1 ? asBool(true) : raw === 0 ? asBool(false) : raw
      const w = String(raw).trim().toLowerCase()
      if (TRUE_WORDS.has(w)) return asBool(true)
      if (FALSE_WORDS.has(w)) return asBool(false)
      return String(raw)
    }
    case 'integer':
    case 'decimal': {
      if (typeof raw === 'number') return raw
      if (typeof raw !== 'string') return String(raw)
      const t = raw.trim()
      return NUMBER_RE.test(t) ? t : raw
    }
    case 'date':
    case 'datetime':
    case 'time': {
      if (typeof raw !== 'string') return String(raw)
      const t = raw.trim()
      return kind === 'time' ? t : normalizeDate(t)
    }
    default:
      return typeof raw === 'string' ? raw : String(raw)
  }
}

/** 按样例值推断一列的类型（新建表的默认草稿用）；空值不参与 */
export function inferKind(values: unknown[]): InferredKind {
  const vals = values.filter((v) => v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === ''))
  if (vals.length === 0) return 'text'
  const strs = vals.map((v) => (typeof v === 'object' ? null : String(v).trim()))
  if (strs.some((s) => s === null)) return 'text'
  const s = strs as string[]
  if (vals.every((v) => typeof v === 'boolean') || s.every((x) => /^(true|false)$/i.test(x))) return 'boolean'
  if (s.every((x) => INTEGER_RE.test(x) && !/^[+-]?0\d/.test(x))) {
    // 超出 64 位整数范围的按文本处理（例如超长的编号）
    return s.every((x) => x.replace(/^[+-]/, '').length <= 18) ? 'integer' : 'text'
  }
  if (s.every((x) => NUMBER_RE.test(x) && !/^[+-]?0\d/.test(x))) return 'decimal'
  if (s.every((x) => DATE_RE.test(x))) return 'date'
  if (s.every((x) => DATETIME_RE.test(x) || DATE_RE.test(x))) return 'datetime'
  return 'text'
}

/** 推断类型对应的列类型（新建表草稿用） */
export function sqlTypeFor(kind: InferredKind, dialect: SqlDialect): string {
  switch (kind) {
    case 'integer':
      return dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
    case 'decimal':
      return dialect === 'sqlite' ? 'REAL' : dialect === 'postgres' ? 'NUMERIC' : 'DECIMAL(20, 6)'
    case 'boolean':
      return dialect === 'sqlite' ? 'INTEGER' : 'BOOLEAN'
    case 'date':
      return dialect === 'sqlite' ? 'TEXT' : 'DATE'
    case 'datetime':
      return dialect === 'sqlite' ? 'TEXT' : dialect === 'postgres' ? 'TIMESTAMP' : 'DATETIME'
    default:
      return 'TEXT'
  }
}

/** 本地生成的建表语句草稿（列名与文件列名一致，类型按样例推断） */
export function draftCreateTable(dialect: SqlDialect, table: string, schema: string | undefined, columns: string[], kinds: InferredKind[]): string {
  const name = dialect === 'postgres' && schema ? `${quoteIdent(dialect, schema)}.${quoteIdent(dialect, table)}` : quoteIdent(dialect, table)
  const lines = columns.map((c, i) => `  ${quoteIdent(dialect, c)} ${sqlTypeFor(kinds[i] ?? 'text', dialect)}`)
  return `CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`
}

// ---------------- SQL 生成 ----------------

/** 一批的行数：不超过用户设置，也不让占位符数超过数据库的参数个数上限 */
export function effectiveBatchRows(dialect: SqlDialect, columnCount: number, requested: number): number {
  const want = Math.max(1, Math.min(MAX_BATCH_ROWS, Math.floor(requested) || DEFAULT_BATCH_ROWS))
  const cap = Math.max(1, Math.floor(PARAM_LIMIT[dialect] / Math.max(1, columnCount)))
  return Math.min(want, cap)
}

/** 多行 VALUES 的 INSERT：表名、列名加引号，值全部是占位符 */
export function buildInsertSql(dialect: SqlDialect, qualifiedTable: string, columns: string[], rows: number): string {
  if (columns.length === 0) throw new Error('没有要导入的列')
  if (rows < 1) throw new Error('内部错误：一批至少一行')
  if (rows * columns.length > PARAM_LIMIT[dialect]) throw new Error('内部错误：参数个数超过上限')
  const cols = columns.map((c) => quoteIdent(dialect, c)).join(', ')
  const groups: string[] = []
  let n = 0
  for (let r = 0; r < rows; r++) {
    const ph: string[] = []
    for (let c = 0; c < columns.length; c++) ph.push(dialect === 'postgres' ? `$${++n}` : '?')
    groups.push(`(${ph.join(', ')})`)
  }
  return `INSERT INTO ${qualifiedTable} (${cols}) VALUES ${groups.join(', ')}`
}

/** 事务控制语句 */
export function beginSql(dialect: SqlDialect): string {
  return dialect === 'mysql' ? 'START TRANSACTION' : 'BEGIN'
}

export interface CreateTableTarget {
  table: string
  /** PostgreSQL 的 schema */
  schema?: string
  /** MySQL 的库名 */
  database?: string
  /** MySQL 方言下的引擎家族：决定 ENGINE 白名单；不给时取 MySQL 与 Doris 的并集（连接类型存成 MySQL、实际是 Doris 的情况） */
  engineFamily?: 'mysql' | 'doris'
}

/** 建表时允许的存储引擎：其余引擎可能把数据写到别的表、外部服务器或文件（MERGE、FEDERATED、CONNECT、Doris 的 MYSQL / ODBC / JDBC 等） */
const ENGINE_WHITELIST: Record<'mysql' | 'doris', string[]> = {
  mysql: ['innodb', 'myisam', 'aria', 'memory', 'ndbcluster', 'ndb'],
  doris: ['olap']
}

/** 列定义之后不允许出现的表选项（会把数据写到别的表或文件） */
const BLOCKED_TABLE_OPTIONS: Record<string, string> = {
  INHERITS: '不支持 INHERITS（会让数据出现在父表里）',
  UNION: '不支持 UNION 表选项（MERGE 表会把数据写到别的表）',
  INSERT_METHOD: '不支持 INSERT_METHOD 表选项（MERGE 表会把数据写到别的表）',
  CONNECTION: '不支持 CONNECTION 表选项（会连接外部服务器）'
}

/** 带引号的标识符去掉引号；不是标识符（如字符串）返回 undefined */
function unquoteIdent(t: SqlToken, dialect: SqlDialect): string | undefined {
  if (t.kind === 'word') return dialect === 'postgres' ? t.raw.toLowerCase() : t.raw
  if (t.kind !== 'quoted') return undefined
  const q = t.raw[0]
  const ok = q === '`' ? dialect !== 'postgres' : q === '"' ? dialect !== 'mysql' : q === '[' && dialect === 'sqlite'
  if (!ok || t.raw.length < 2) return undefined
  const body = t.raw.slice(1, -1)
  return q === '[' ? body : body.split(q + q).join(q)
}

/** 表名比较：PostgreSQL 区分大小写（未加引号的已折成小写），MySQL / SQLite 不区分 */
function sameName(a: string, b: string | undefined, dialect: SqlDialect): boolean {
  if (b === undefined) return false
  return dialect === 'postgres' ? a === b : a.toLowerCase() === b.toLowerCase()
}

/**
 * 「导入为新表」的建表语句检查（按词法结构，跳过字符串、带引号的标识符和注释）：
 * - 只能是一条 `CREATE TABLE 表名 (列定义…) [表选项]`；表名可带引号、可带 schema（PostgreSQL）或库名（MySQL）限定；
 * - 表名去引号后与填写的表名一致（PostgreSQL 区分大小写，MySQL / SQLite 不区分），限定名里的 schema / 库与目标一致；
 * - 拒绝 IF NOT EXISTS、TEMP / TEMPORARY、AS / SELECT / LIKE（用查询结果或别的表建表）、WITH（PostgreSQL 的
 *   `WITH (存储参数 = 值, …)` 除外）、可执行注释、语句内分号；
 * - ENGINE 只允许白名单（MySQL / MariaDB：InnoDB、MyISAM、Aria、MEMORY、NDB；Doris / SelectDB：OLAP），
 *   并拒绝 INHERITS、UNION、INSERT_METHOD、DATA / INDEX DIRECTORY、CONNECTION 这些会把数据写到别处的表选项。
 * 列默认值和 CHECK 约束里的表达式不做限制，由用户在确认前检查。
 */
export function checkCreateTableSql(
  sql: string,
  dialect: SqlDialect,
  target?: CreateTableTarget
): { ok: true; sql: string } | { ok: false; reason: string } {
  const fail = (reason: string) => ({ ok: false as const, reason })
  const stmts = splitStatements(sql ?? '', dialect)
  if (stmts.length === 0) return fail('建表语句是空的')
  if (stmts.length > 1) return fail(`只能是一条 CREATE TABLE 语句，现在有 ${stmts.length} 条`)
  const one = stmts[0].sql
  if (hasExecutableComment(one, dialect)) return fail('建表语句里不能有 MySQL 可执行注释（/*! … */）')
  if (hasInnerSemicolon(one, dialect)) return fail('建表语句中间不能有分号')
  const tokens = tokenize(one, dialect)
  while (tokens.length && tokens[tokens.length - 1].kind === 'punct' && tokens[tokens.length - 1].text === ';') tokens.pop()
  const word = (i: number) => (tokens[i]?.kind === 'word' ? tokens[i].text : undefined)
  const punct = (i: number) => (tokens[i]?.kind === 'punct' ? tokens[i].text : undefined)

  if (word(0) !== 'CREATE') return fail('只能是 CREATE TABLE 语句')
  if (['TEMP', 'TEMPORARY'].includes(word(1) ?? '') || ['TEMP', 'TEMPORARY'].includes(word(2) ?? '')) return fail('不支持临时表（TEMP / TEMPORARY）')
  if (word(1) !== 'TABLE') return fail('CREATE 后面必须紧跟 TABLE（不支持视图、索引、UNLOGGED 等）')
  let i = 2
  if (word(i) === 'IF') return fail('不支持 IF NOT EXISTS：表必须是新建的')

  // 表名：标识符（. 标识符）最多两段
  const parts: string[] = []
  for (;;) {
    const t = tokens[i]
    const name = t ? unquoteIdent(t, dialect) : undefined
    if (name === undefined || name === '') return fail('CREATE TABLE 后面应是表名（包含非 ASCII 字符的表名请加引号）')
    parts.push(name)
    i++
    if (punct(i) !== '.') break
    i++
  }
  if (parts.length > 2) return fail('表名最多带一级限定（schema.表名 或 库名.表名）')
  const [qualifier, table] = parts.length === 2 ? parts : [undefined, parts[0]]
  if (target) {
    if (!sameName(table, target.table, dialect)) return fail(`语句里的表名「${table}」与填写的表名「${target.table}」不一致`)
    if (qualifier !== undefined) {
      const want = dialect === 'postgres' ? target.schema || 'public' : dialect === 'mysql' ? target.database : 'main'
      if (!sameName(qualifier, want, dialect)) return fail(`语句里的限定名「${qualifier}」与导入目标「${want ?? ''}」不一致`)
    }
  }

  if (punct(i) !== '(') {
    const w = word(i)
    if (w === 'AS' || w === 'SELECT' || w === 'WITH' || w === 'TABLE') return fail('不支持 CREATE TABLE … AS / SELECT（用查询结果建表）')
    if (w === 'LIKE') return fail('不支持 CREATE TABLE … LIKE')
    return fail('表名后面必须紧跟列定义的左括号')
  }
  const listDepth = tokens[i].depth
  const engines =
    dialect !== 'mysql'
      ? [...ENGINE_WHITELIST.mysql, ...ENGINE_WHITELIST.doris]
      : target?.engineFamily
        ? ENGINE_WHITELIST[target.engineFamily]
        : [...ENGINE_WHITELIST.mysql, ...ENGINE_WHITELIST.doris]
  let closed = false
  for (let k = i + 1; k < tokens.length; k++) {
    const t = tokens[k]
    if (t.kind === 'punct' && t.text === ')' && t.depth === listDepth && !closed) {
      closed = true
      continue
    }
    if (t.kind !== 'word') continue
    // 任何位置的子查询、LIKE（含列定义里的 LIKE 子句）都拒绝
    if (t.text === 'SELECT') return fail('建表语句里不能有 SELECT 子查询')
    if (t.text === 'LIKE') return fail('不支持 LIKE（会复制别的表的结构）')
    // 列定义里的 WITH 只可能是约束语法（如 PostgreSQL 的 EXCLUDE … WITH &&）
    if (!closed) continue
    if (t.text === 'WITH') {
      // PostgreSQL 的存储参数 WITH (名字 = 值, …) 放行，其余 WITH 一律拒绝
      const end = dialect === 'postgres' && t.depth === listDepth ? storageParamsEnd(tokens, k + 1) : -1
      if (end < 0) return fail('不支持 WITH（只允许 PostgreSQL 的 WITH (存储参数 = 值, …)）')
      k = end
      continue
    }
    // 列定义之后（顶层）的表选项
    if (['AS', 'TABLE', 'VALUES', 'IGNORE', 'REPLACE'].includes(t.text) && t.depth === listDepth) return fail(`不支持在建表语句里用 ${t.text} 带出数据`)
    if (BLOCKED_TABLE_OPTIONS[t.text]) return fail(BLOCKED_TABLE_OPTIONS[t.text])
    if ((t.text === 'DATA' || t.text === 'INDEX') && word(k + 1) === 'DIRECTORY') return fail(`不支持 ${t.text} DIRECTORY 表选项（会把数据写到指定目录）`)
    if (t.text === 'ENGINE') {
      let j = k + 1
      if (punct(j) === '=') j++
      const eng = tokens[j] ? (unquoteIdent(tokens[j], dialect) ?? tokens[j].raw.replace(/^['"]|['"]$/g, '')) : ''
      if (!engines.includes(eng.toLowerCase())) {
        return fail(`不支持 ENGINE=${eng || '(空)'}：只允许 ${engines.map((e) => (e === 'olap' ? 'OLAP' : e === 'innodb' ? 'InnoDB' : e === 'myisam' ? 'MyISAM' : e)).join('、')}（其他引擎可能把数据写到别的表、外部服务器或文件）`)
      }
    }
  }
  if (!closed) return fail('列定义的括号没有闭合')
  return { ok: true, sql: one.replace(/;\s*$/, '') }
}

/**
 * PostgreSQL 的 `WITH (名字 = 值, …)`：从左括号开始检查，括号内只允许「名字[.名字] = 值」以逗号分隔，
 * 值是单个词、数字（可带负号）或字符串。合法时返回右括号的下标，否则返回 -1。
 */
function storageParamsEnd(tokens: SqlToken[], open: number): number {
  const t0 = tokens[open]
  if (!t0 || t0.kind !== 'punct' || t0.text !== '(') return -1
  const inner = t0.depth + 1
  let k = open + 1
  for (;;) {
    if (tokens[k]?.kind !== 'word' || tokens[k].depth !== inner) return -1
    k++
    if (tokens[k]?.kind === 'punct' && tokens[k].text === '.') {
      if (tokens[k + 1]?.kind !== 'word') return -1
      k += 2
    }
    if (!(tokens[k]?.kind === 'punct' && tokens[k].text === '=')) return -1
    k++
    if (tokens[k]?.kind === 'punct' && tokens[k].text === '-') k++
    const v = tokens[k]
    if (!v || v.depth !== inner) return -1
    const isNumber = v.kind === 'punct' && /^[0-9][0-9.]*$/.test(v.text)
    const isString = v.kind === 'quoted' && v.raw[0] === "'"
    if (v.kind !== 'word' && !isNumber && !isString) return -1
    k++
    const sep = tokens[k]
    if (sep?.kind === 'punct' && sep.text === ',' && sep.depth === inner) {
      k++
      continue
    }
    if (sep?.kind === 'punct' && sep.text === ')' && sep.depth === t0.depth) return k
    return -1
  }
}
