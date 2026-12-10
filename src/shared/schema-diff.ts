// 结构对比：规范化规则与差异计算（纯函数，主进程、界面和测试共用）
import type { ColumnInfo, DbType, ForeignKeyAction, ForeignKeyInfo, IndexInfo, SqlDialect, TableDetail } from './types'
import { DB_TYPE_LABEL, sqlDialect } from './types'
import { quoteIdent } from './sql'

// ---------------- 输入与结果 ----------------

/** 一侧（源或目标）的结构：某个库（PostgreSQL 为库下的某个 schema）里全部表的结构和视图名 */
export interface SchemaSide {
  dialect: SqlDialect
  database: string
  /** 只有 PostgreSQL 有 */
  schema?: string
  /** 只含 type 为 table 的对象 */
  tables: TableDetail[]
  views: string[]
  /** PostgreSQL：本 schema 里的用户自定义类型名（生成脚本时检查目标里有没有同名类型） */
  types?: string[]
  /** 读取失败的表：对比时从两侧都剔除，列为「无法对比」 */
  failed?: string[]
}

export type DiffKind =
  | 'create-table'
  | 'drop-table'
  | 'create-view'
  | 'drop-view'
  | 'add-column'
  | 'drop-column'
  | 'modify-column'
  | 'primary-key'
  | 'add-index'
  | 'drop-index'
  | 'modify-index'
  | 'add-fk'
  | 'drop-fk'
  | 'modify-fk'
  | 'table-comment'

export const DIFF_KIND_LABEL: Record<DiffKind, string> = {
  'create-table': '新建表',
  'drop-table': '删除表',
  'create-view': '新建视图',
  'drop-view': '删除视图',
  'add-column': '新增列',
  'drop-column': '删除列',
  'modify-column': '修改列',
  'primary-key': '主键',
  'add-index': '新增索引',
  'drop-index': '删除索引',
  'modify-index': '修改索引',
  'add-fk': '新增外键',
  'drop-fk': '删除外键',
  'modify-fk': '修改外键',
  'table-comment': '表注释'
}

/** 一项可勾选的差异 */
export interface DiffItem {
  /** 在整个对比结果里唯一 */
  id: string
  objectType: 'table' | 'view'
  table: string
  kind: DiffKind
  /** 列 / 索引 / 外键名；表级改动为空 */
  name?: string
  /** 变化明细，如「类型：int → bigint」 */
  changes: string[]
  /** 源、目标里的定义摘要（并排显示）；不存在的一侧为空 */
  source?: string
  target?: string
  /** 会丢数据或可能因已有数据失败的原因；有值时默认不勾选，勾选后脚本里该语句上方加警告注释 */
  danger?: string
  /** 无法可靠地自动生成语句的原因：脚本里只写注释，需要人工处理 */
  manual?: string
  /** 不算危险、但执行时可能因已有数据失败的提示（界面显示，脚本里写成注释） */
  hint?: string
  /** 生成脚本用的原始定义 */
  sourceColumn?: ColumnInfo
  targetColumn?: ColumnInfo
  sourceIndex?: IndexInfo
  targetIndex?: IndexInfo
  sourceFk?: ForeignKeyInfo
  targetFk?: ForeignKeyInfo
}

export interface TableDiff {
  /** 列表里的键：objectType:name */
  key: string
  name: string
  objectType: 'table' | 'view'
  /** added：只在源里有；removed：只在目标里有；modified：两边都有但不同 */
  status: 'added' | 'removed' | 'modified'
  items: DiffItem[]
  source?: TableDetail
  target?: TableDetail
}

export interface SchemaDiff {
  dialect: SqlDialect
  tables: TableDiff[]
  /** 任一侧读取失败、因此没有参与对比的表（不可勾选） */
  unavailable: string[]
  /** 两边都有且没有差异的表 / 视图数 */
  unchanged: number
}

// ---------------- 支持范围 ----------------

/** 结构对比支持的数据库（按实际引擎）；不支持时给出原因 */
export function schemaDiffSupport(type: DbType): { ok: true; dialect: SqlDialect } | { ok: false; reason: string } {
  if (type === 'mysql' || type === 'postgres' || type === 'sqlite') return { ok: true, dialect: sqlDialect(type)! }
  if (type === 'doris' || type === 'selectdb') {
    return { ok: false, reason: `${DB_TYPE_LABEL[type]} 的数据模型、分区和分桶与 MySQL 不同，暂不支持结构对比` }
  }
  return { ok: false, reason: `${DB_TYPE_LABEL[type]} 不是关系型数据库，不支持结构对比` }
}

// ---------------- 规范化（所有“同义写法”集中在这里，避免假差异） ----------------

const MYSQL_TYPE_ALIAS: Record<string, string> = {
  integer: 'int',
  int4: 'int',
  int1: 'tinyint',
  int2: 'smallint',
  int3: 'mediumint',
  middleint: 'mediumint',
  int8: 'bigint',
  bool: 'tinyint(1)',
  boolean: 'tinyint(1)',
  dec: 'decimal',
  numeric: 'decimal',
  fixed: 'decimal',
  'double precision': 'double',
  'character varying': 'varchar',
  character: 'char',
  'national varchar': 'varchar',
  'national char': 'char',
  nvarchar: 'varchar',
  nchar: 'char'
}

const MYSQL_INT_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint'])

const PG_TYPE_ALIAS: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  serial: 'integer',
  serial4: 'integer',
  int8: 'bigint',
  bigserial: 'bigint',
  serial8: 'bigint',
  int2: 'smallint',
  smallserial: 'smallint',
  serial2: 'smallint',
  varchar: 'character varying',
  char: 'character',
  bpchar: 'character',
  bool: 'boolean',
  float8: 'double precision',
  float4: 'real',
  decimal: 'numeric',
  timestamptz: 'timestamp with time zone',
  timetz: 'time with time zone'
}

/**
 * 类型名规范化：
 * - MySQL：小写；去掉整数类型的显示宽度（int(11) → int，tinyint(1) 保留，它常被当作布尔）；integer / bool / numeric 等同义词换成标准名；decimal 不带精度时补成 decimal(10,0)。
 * - PostgreSQL：int4 / int / serial → integer，varchar → character varying，timestamp → timestamp without time zone 等。
 * - SQLite：小写、合并空白；空类型视为 any。
 * 括号里的内容（如 enum 的取值）保持原样，不改大小写。
 */
export function normalizeType(dialect: SqlDialect, raw: string): string {
  const t = raw.trim().replace(/\s+/g, ' ')
  if (dialect === 'sqlite') return t ? t.toLowerCase() : 'any'
  if (dialect === 'mysql') {
    const m = /^([A-Za-z][A-Za-z0-9_ ]*?)\s*(\(.*\))?((?:\s+(?:unsigned|signed|zerofill))*)$/is.exec(t)
    if (!m) return t.toLowerCase()
    let base = m[1].toLowerCase()
    let args = m[2] ?? ''
    const mods = m[3].toLowerCase().trim().split(/\s+/).filter((x) => x && x !== 'signed')
    const alias = MYSQL_TYPE_ALIAS[base]
    if (alias) {
      if (alias.includes('(')) {
        base = alias.replace(/\(.*$/, '')
        args = alias.slice(base.length)
      } else base = alias
    }
    if (MYSQL_INT_TYPES.has(base) && args && !(base === 'tinyint' && args.replace(/\s/g, '') === '(1)')) args = ''
    if (base === 'decimal') {
      const a = args.replace(/\s/g, '')
      if (!a) args = '(10,0)'
      else if (/^\(\d+\)$/.test(a)) args = `${a.slice(0, -1)},0)`
      else args = a
    } else if (args && !/^\(\s*'/.test(args)) args = args.replace(/\s/g, '').toLowerCase()
    return [base + args, ...mods].join(' ')
  }
  // PostgreSQL
  let arr = ''
  let body = t
  while (/\[\d*\]$/.test(body)) {
    arr += '[]'
    body = body.replace(/\[\d*\]$/, '').trim()
  }
  const m = /^([A-Za-z_][A-Za-z0-9_ ]*?)\s*(\([^)]*\))?(\s+with(?:out)? time zone)?$/i.exec(body)
  if (!m) return t
  let base = m[1].toLowerCase().trim()
  const args = (m[2] ?? '').replace(/\s/g, '')
  let tz = (m[3] ?? '').trim().toLowerCase()
  const alias = PG_TYPE_ALIAS[base]
  if (alias) {
    if (alias.endsWith('time zone')) {
      tz = 'with time zone'
      base = alias.replace(/ with time zone$/, '')
    } else base = alias
  }
  if ((base === 'timestamp' || base === 'time') && !tz) tz = 'without time zone'
  return `${base}${args}${tz ? ` ${tz}` : ''}${arr}`
}

/** 规范化后的“自增序列”默认值（PostgreSQL 的 nextval(...)，序列名随表和 schema 变化，不参与比较） */
export const AUTO_SEQUENCE_DEFAULT = 'nextval(…)'

/** 去掉 PostgreSQL 默认值末尾的类型转换（'x'::character varying → 'x'），可能有多层 */
function stripPgCasts(s: string): string {
  let out = s.trim()
  for (;;) {
    const next = out.replace(/::\s*"?[A-Za-z_][A-Za-z0-9_ ."]*?"?(\(\d+(,\s*\d+)?\))?(\[\])*$/, '').trim()
    if (next === out) break
    out = next
  }
  // 整体包在一层括号里：('x'::text) → 'x'
  if (/^\(.*\)$/.test(out) && balanced(out.slice(1, -1))) return stripPgCasts(out.slice(1, -1))
  return out
}

function balanced(s: string): boolean {
  let depth = 0
  let quote = false
  for (const ch of s) {
    if (ch === "'") quote = !quote
    if (quote) continue
    if (ch === '(') depth++
    if (ch === ')' && --depth < 0) return false
  }
  return depth === 0
}

/** 字面量 '123' / '1.50' 与数字 123 / 1.50 视为相同 */
function unquoteNumber(s: string): string {
  const m = /^'(-?\d+(?:\.\d+)?)'$/.exec(s)
  return m ? m[1] : s
}

const NOW_SYNONYMS = /^(now\(\)|current_timestamp(\(\))?|transaction_timestamp\(\)|localtimestamp(\(\))?)$/i

/**
 * 默认值规范化，返回 null 表示没有默认值（或默认 NULL）：
 * - 生成列的默认值不参与比较（由 generated 比较）；
 * - PostgreSQL：去掉类型转换后缀，nextval(...) 统一为 AUTO_SEQUENCE_DEFAULT，now() 与 CURRENT_TIMESTAMP 视为相同；
 * - MySQL：区分字面量与表达式（defaultIsExpression），CURRENT_TIMESTAMP 与 current_timestamp() 视为相同；
 * - 数字的引号不参与比较。
 */
export function normalizeDefault(dialect: SqlDialect, col: ColumnInfo): string | null {
  if (col.generated) return null
  const raw = col.defaultValue
  if (raw === null || raw === undefined) return null
  if (dialect === 'mysql') {
    if (col.defaultIsExpression) {
      const e = raw.trim()
      if (/^current_timestamp(\(\s*\))?$/i.test(e) || /^now\(\s*\)$/i.test(e)) return 'expr:current_timestamp'
      const p = /^current_timestamp\(\s*(\d+)\s*\)$/i.exec(e)
      if (p) return `expr:current_timestamp(${p[1]})`
      return `expr:${e.replace(/\s+/g, ' ').toLowerCase()}`
    }
    return `lit:${raw}`
  }
  let s = raw.trim()
  if (dialect === 'postgres') {
    if (/^nextval\(/i.test(s)) return AUTO_SEQUENCE_DEFAULT
    s = stripPgCasts(s)
    if (/^null$/i.test(s)) return null
  } else {
    if (/^null$/i.test(s)) return null
    if (/^\(.*\)$/.test(s) && balanced(s.slice(1, -1))) s = s.slice(1, -1).trim()
  }
  if (NOW_SYNONYMS.test(s)) return 'current_timestamp'
  if (/^(true|false)$/i.test(s)) return s.toLowerCase()
  return unquoteNumber(s)
}

/** 注释规范化：空串与没有注释相同 */
export function normalizeComment(c: string | null | undefined): string {
  return (c ?? '').trim()
}

/** 外键规则规范化：没写等于 NO ACTION；MySQL（InnoDB）里 RESTRICT 与 NO ACTION 等价 */
export function normalizeFkAction(dialect: SqlDialect, a: ForeignKeyAction | undefined): ForeignKeyAction {
  const v = a ?? 'NO ACTION'
  return dialect === 'mysql' && v === 'RESTRICT' ? 'NO ACTION' : v
}

/** PostgreSQL 的 pg_get_indexdef 去掉「CREATE [UNIQUE] INDEX 名字 ON [ONLY] 表」之后的部分，如 USING btree (a, b DESC) WHERE … */
export function pgIndexTail(definition: string): string | undefined {
  const at = definition.indexOf(' USING ')
  return at >= 0 ? definition.slice(at + 1).trim() : undefined
}

// ---------------- schema 限定名 ----------------

function schemaPrefixes(schema: string): string[] {
  const quoted = `"${schema.replace(/"/g, '""')}".`
  return /^[a-z_][a-z0-9_$]*$/.test(schema) ? [quoted, `${schema}.`] : [quoted]
}

/**
 * PostgreSQL 代码的改写扫描：从左到右，每个位置先问 match 要不要在这里改写（返回替换文本和吃掉的长度）；
 * 不改写时跳过整个单引号字符串（E'…' 里的反斜杠转义）、双引号标识符和美元引号 $tag$…$tag$，它们内部不会被改写。
 * match 会在双引号标识符的起点被调用（限定前缀可能是 "schema".），但不会在字符串和标识符内部被调用。
 */
export function rewritePgCode(text: string, match: (text: string, i: number) => { out: string; len: number } | undefined): string {
  const identChar = /[A-Za-z0-9_$]/
  let out = ''
  let i = 0
  while (i < text.length) {
    const m = match(text, i)
    if (m) {
      out += m.out
      i += m.len
      continue
    }
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      const backslash = ch === "'" && (text[i - 1] === 'E' || text[i - 1] === 'e') && !identChar.test(text[i - 2] ?? '')
      let j = i + 1
      while (j < text.length) {
        if (backslash && text[j] === '\\') j += 2
        else if (text[j] === ch) {
          if (text[j + 1] === ch) j += 2
          else break
        } else j++
      }
      out += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (ch === '$' && !identChar.test(text[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))?.[0]
      if (tag) {
        const close = text.indexOf(tag, i + tag.length)
        const end = close === -1 ? text.length : close + tag.length
        out += text.slice(i, end)
        i = end
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

/**
 * 把文本里指向 from schema 的限定前缀（from. 或 "from".）换成 to（to 为 null 时去掉）。
 * 字符串、双引号标识符、美元引号内部不动；前一个字符是标识符的一部分时不算前缀（如 abc_from.x）。
 * PostgreSQL 的类型名、默认值、索引定义里，不在 search_path 上的 schema 会带限定名：
 * 比较时去掉本侧 schema 的限定，生成脚本时把源 schema 改写成目标 schema，避免目标依赖源 schema。
 */
export function replaceSchemaRefs(text: string, from: string, to: string | null): string {
  const prefixes = schemaPrefixes(from)
  return rewritePgCode(text, (t, i) => {
    if (i > 0 && /[A-Za-z0-9_$."]/.test(t[i - 1])) return undefined
    const p = prefixes.find((x) => t.startsWith(x, i))
    return p ? { out: to === null ? '' : `${quoteIdent('postgres', to)}.`, len: p.length } : undefined
  })
}

/** MySQL 表达式比较前去掉字符串的字符集前缀（_utf8mb4'x' 与 _latin1'x' 取决于建表时的连接字符集） */
export function normalizeMysqlExpr(e: string): string {
  return e.replace(/\b_[a-z0-9]+(?=')/gi, '').replace(/\s+/g, ' ').trim()
}

/** 比较用的列视图：PostgreSQL 去掉本侧 schema 的限定，MySQL 去掉表达式里的字符集前缀 */
function comparableColumn(side: SchemaSide, c: ColumnInfo): ColumnInfo {
  if (side.dialect === 'postgres' && side.schema) {
    const strip = (x: string) => replaceSchemaRefs(x, side.schema!, null)
    return {
      ...c,
      dataType: strip(c.dataType),
      defaultValue: c.defaultValue === null ? null : strip(c.defaultValue),
      generated: c.generated ? { ...c.generated, expression: strip(c.generated.expression) } : undefined
    }
  }
  if (side.dialect === 'mysql') {
    return {
      ...c,
      defaultValue: c.defaultIsExpression && c.defaultValue !== null ? normalizeMysqlExpr(c.defaultValue) : c.defaultValue,
      generated: c.generated ? { ...c.generated, expression: normalizeMysqlExpr(c.generated.expression) } : undefined
    }
  }
  return c
}

/**
 * 索引的比较签名（不含名字，名字由调用方匹配）。列顺序有意义，不排序。
 * MySQL：唯一性 + 索引方法（默认 BTREE）+ 每个键的片段（含前缀长度、DESC、表达式）；
 * PostgreSQL：唯一性 + 是否约束 + 定义中 USING 之后的部分（含方法、列、表达式、部分索引条件）；
 * SQLite：唯一性 + 是否约束 + 建索引语句（合并空白、小写）。
 */
export function indexSignature(dialect: SqlDialect, idx: IndexInfo, ownSchema?: string): string {
  const unique = idx.unique ? 'unique' : 'plain'
  if (dialect === 'mysql') {
    const method = (idx.method || 'BTREE').toUpperCase()
    const parts = idx.parts?.length ? idx.parts.map(normalizeMysqlExpr) : idx.columns.map((c) => quoteIdent('mysql', c))
    return `${unique}|${method}|${parts.join(', ')}`
  }
  const constraint = idx.constraint ? 'constraint' : 'index'
  if (dialect === 'postgres') {
    let tail = idx.definition ? pgIndexTail(idx.definition) : undefined
    if (tail && ownSchema) tail = replaceSchemaRefs(tail, ownSchema, null)
    return `${unique}|${constraint}|${(tail ?? `USING ${idx.method ?? 'btree'} (${idx.columns.join(', ')})${idx.where ? ` WHERE ${idx.where}` : ''}`).replace(/\s+/g, ' ')}`
  }
  const def = idx.definition ? idx.definition.replace(/\s+/g, ' ').trim().replace(/;$/, '').toLowerCase() : idx.columns.join(', ')
  return `${unique}|${constraint}|${def}`
}

/** 外键的被引用表是不是和自己在同一个库 / schema（同一个时跨库对比按同名表处理） */
function fkSameSchema(side: SchemaSide, fk: ForeignKeyInfo): boolean {
  if (side.dialect === 'sqlite' || !fk.refSchema) return true
  return fk.refSchema === (side.dialect === 'mysql' ? side.database : side.schema)
}

export function fkRefName(fk: ForeignKeyInfo): string {
  return fk.refTableName ?? fk.refTable
}

/** 外键的比较签名（不含名字） */
export function fkSignature(side: SchemaSide, fk: ForeignKeyInfo): string {
  const ref = fkSameSchema(side, fk) ? fkRefName(fk) : `${fk.refSchema}.${fkRefName(fk)}`
  return [
    fk.columns.join(','),
    ref,
    fk.refColumns.join(','),
    normalizeFkAction(side.dialect, fk.onDelete),
    normalizeFkAction(side.dialect, fk.onUpdate)
  ].join('|')
}

// ---------------- 类型是否只是“放宽” ----------------

const INT_RANK: Record<string, number> = {
  tinyint: 1,
  smallint: 2,
  mediumint: 3,
  int: 4,
  integer: 4,
  bigint: 5
}
const MYSQL_TEXT_RANK: Record<string, number> = { tinytext: 1, text: 2, mediumtext: 3, longtext: 4 }
const MYSQL_BLOB_RANK: Record<string, number> = { tinyblob: 1, blob: 2, mediumblob: 3, longblob: 4 }

function splitType(t: string): { base: string; args: number[]; unsigned: boolean } {
  const m = /^([a-z ]+?)(?:\(([\d,\s]+)\))?((?: (?:unsigned|zerofill))*)$/.exec(t)
  if (!m) return { base: t, args: [], unsigned: false }
  return {
    base: m[1].trim(),
    args: m[2] ? m[2].split(',').map((x) => Number(x.trim())) : [],
    unsigned: /\bunsigned\b/.test(m[3] ?? '')
  }
}

/**
 * 类型变化是否只是放宽（不会截断已有数据）：整数变宽、varchar / char 变长、decimal 整数位和小数位都不减少、
 * float → double、字符串 → 更大的文本类型。判断不了的一律当作可能丢数据。
 * 参数为 normalizeType 之后的类型名。
 */
export function isWideningType(dialect: SqlDialect, from: string, to: string): boolean {
  if (from === to) return true
  if (dialect === 'sqlite') return false
  const a = splitType(from)
  const b = splitType(to)
  const ia = INT_RANK[a.base]
  const ib = INT_RANK[b.base]
  if (ia && ib && !(a.base === 'tinyint' && a.args[0] === 1)) {
    if (dialect === 'postgres') return ib >= ia
    if (a.unsigned === b.unsigned) return ib >= ia
    return a.unsigned && !b.unsigned && ib > ia
  }
  const strBase = (x: string) => (x === 'character varying' || x === 'varchar' ? 'varchar' : x === 'character' || x === 'char' ? 'char' : x)
  const sa = strBase(a.base)
  const sb = strBase(b.base)
  if ((sa === 'varchar' || sa === 'char') && (sb === 'varchar' || (sb === 'char' && sa === 'char'))) {
    if (b.args.length === 0) return dialect === 'postgres' && sb === 'varchar'
    return a.args.length > 0 && b.args[0] >= a.args[0]
  }
  if (sa === 'varchar' || sa === 'char') {
    if (dialect === 'postgres') return b.base === 'text'
    if (MYSQL_TEXT_RANK[b.base]) return a.args.length > 0 && (b.base !== 'tinytext' || a.args[0] <= 63)
  }
  if (dialect === 'postgres' && a.base === 'character varying' && b.base === 'text') return true
  if (dialect === 'mysql' && MYSQL_TEXT_RANK[a.base] && MYSQL_TEXT_RANK[b.base]) return MYSQL_TEXT_RANK[b.base] >= MYSQL_TEXT_RANK[a.base]
  if (dialect === 'mysql' && MYSQL_BLOB_RANK[a.base] && MYSQL_BLOB_RANK[b.base]) return MYSQL_BLOB_RANK[b.base] >= MYSQL_BLOB_RANK[a.base]
  if ((a.base === 'decimal' || a.base === 'numeric') && a.base === b.base) {
    if (b.args.length === 0) return dialect === 'postgres'
    if (a.args.length === 0) return false
    const [pa, sa2 = 0] = a.args
    const [pb, sb2 = 0] = b.args
    return sb2 >= sa2 && pb - sb2 >= pa - sa2 && a.unsigned === b.unsigned
  }
  if (dialect === 'mysql' && a.base === 'float' && b.base === 'double') return a.unsigned === b.unsigned
  if (dialect === 'postgres' && a.base === 'real' && b.base === 'double precision') return true
  return false
}

// ---------------- 展示用的定义摘要 ----------------

function showDefault(dialect: SqlDialect, col: ColumnInfo): string | undefined {
  if (col.generated || col.defaultValue === null || col.defaultValue === undefined) return undefined
  if (dialect === 'mysql' && !col.defaultIsExpression) return `'${col.defaultValue}'`
  return col.defaultValue
}

export function describeColumn(dialect: SqlDialect, col: ColumnInfo): string {
  const parts = [col.dataType]
  if (col.charset || col.collation) parts.push([col.charset, col.collation].filter(Boolean).join(' / '))
  if (col.generated) parts.push(`GENERATED (${col.generated.expression}) ${col.generated.stored ? 'STORED' : 'VIRTUAL'}`)
  if (col.identity) parts.push(col.identity === 'always' ? 'IDENTITY ALWAYS' : 'IDENTITY BY DEFAULT')
  parts.push(col.nullable ? 'NULL' : 'NOT NULL')
  const def = showDefault(dialect, col)
  if (def !== undefined) parts.push(`DEFAULT ${def}`)
  if (col.onUpdate) parts.push(`ON UPDATE ${col.onUpdate}`)
  if (dialect === 'mysql' && col.autoIncrement) parts.push('AUTO_INCREMENT')
  if (col.comment) parts.push(`注释「${col.comment}」`)
  return parts.join(' ')
}

export function describeIndex(idx: IndexInfo): string {
  const kind = idx.primary ? 'PRIMARY' : idx.unique ? 'UNIQUE' : 'INDEX'
  const method = idx.method && !/^btree$/i.test(idx.method) ? ` ${idx.method.toUpperCase()}` : ''
  const cols = idx.parts?.length ? idx.parts.join(', ') : idx.columns.join(', ')
  return `${kind}${method} (${cols})${idx.where ? ` WHERE ${idx.where}` : ''}${idx.constraint && !idx.primary ? ' 约束' : ''}`
}

export function describeFk(fk: ForeignKeyInfo): string {
  const ref = fk.refSchema && fk.refTableName ? `${fk.refSchema}.${fk.refTableName}` : fk.refTable
  const rules = [
    fk.onDelete && fk.onDelete !== 'NO ACTION' ? `ON DELETE ${fk.onDelete}` : '',
    fk.onUpdate && fk.onUpdate !== 'NO ACTION' ? `ON UPDATE ${fk.onUpdate}` : ''
  ].filter(Boolean)
  return `(${fk.columns.join(', ')}) → ${ref}(${fk.refColumns.join(', ')})${rules.length ? ' ' + rules.join(' ') : ''}`
}

// ---------------- 差异计算 ----------------

function itemId(objectType: string, table: string, kind: DiffKind, name = ''): string {
  return `${objectType}:${table}:${kind}:${name}`
}

/** 列的差异明细；没有差异时返回空数组 */
function columnChanges(dialect: SqlDialect, s: ColumnInfo, t: ColumnInfo): { changes: string[]; danger?: string; manual?: string } {
  const changes: string[] = []
  const dangers: string[] = []
  const manual: string[] = []
  const st = normalizeType(dialect, s.dataType)
  const tt = normalizeType(dialect, t.dataType)
  if (st !== tt) {
    changes.push(`类型：${t.dataType} → ${s.dataType}`)
    if (!isWideningType(dialect, tt, st)) dangers.push(`类型从 ${t.dataType} 改为 ${s.dataType}，可能截断或无法转换已有数据`)
  }
  if (s.nullable !== t.nullable) {
    changes.push(`可空：${t.nullable ? '允许 NULL' : '不允许 NULL'} → ${s.nullable ? '允许 NULL' : '不允许 NULL'}`)
    if (!s.nullable) dangers.push('改为不允许 NULL：目标表已有 NULL 值时语句会失败')
  }
  const sd = normalizeDefault(dialect, s)
  const td = normalizeDefault(dialect, t)
  if (sd !== td) {
    changes.push(`默认值：${showDefault(dialect, t) ?? '无'} → ${showDefault(dialect, s) ?? '无'}`)
    if (dialect === 'postgres' && (sd === AUTO_SEQUENCE_DEFAULT || td === AUTO_SEQUENCE_DEFAULT)) {
      manual.push('自增序列（serial / nextval）的增减需要人工建立或删除序列')
    }
  }
  if (dialect !== 'sqlite' && normalizeComment(s.comment) !== normalizeComment(t.comment)) {
    changes.push(`注释：${t.comment ? `「${t.comment}」` : '无'} → ${s.comment ? `「${s.comment}」` : '无'}`)
  }
  if (dialect === 'mysql') {
    if (!!s.autoIncrement !== !!t.autoIncrement) changes.push(`自增：${t.autoIncrement ? '是' : '否'} → ${s.autoIncrement ? '是' : '否'}`)
    if ((s.charset ?? '') !== (t.charset ?? '') || (s.collation ?? '') !== (t.collation ?? '')) {
      changes.push(`字符集：${[t.charset, t.collation].filter(Boolean).join(' / ') || '无'} → ${[s.charset, s.collation].filter(Boolean).join(' / ') || '无'}`)
      dangers.push('字符集或排序规则变化会转换已有数据，可能丢失无法表示的字符')
    }
    if ((s.onUpdate ?? '').toLowerCase() !== (t.onUpdate ?? '').toLowerCase()) {
      changes.push(`ON UPDATE：${t.onUpdate ?? '无'} → ${s.onUpdate ?? '无'}`)
    }
    if (!!s.invisible !== !!t.invisible) changes.push(`可见性：${t.invisible ? 'INVISIBLE' : 'VISIBLE'} → ${s.invisible ? 'INVISIBLE' : 'VISIBLE'}`)
    if ((s.srid ?? null) !== (t.srid ?? null)) changes.push(`SRID：${t.srid ?? '无'} → ${s.srid ?? '无'}`)
  }
  if (dialect === 'postgres' && (s.identity ?? '') !== (t.identity ?? '')) {
    changes.push(`标识列：${t.identity ?? '否'} → ${s.identity ?? '否'}`)
    manual.push('标识列（IDENTITY）的增减需要人工处理')
  }
  const sg = s.generated ? `${s.generated.expression}|${s.generated.stored}` : ''
  const tg = t.generated ? `${t.generated.expression}|${t.generated.stored}` : ''
  if (sg !== tg) {
    changes.push(`生成列：${t.generated ? t.generated.expression : '否'} → ${s.generated ? s.generated.expression : '否'}`)
    dangers.push('生成列的变化会重算或丢弃列里的数据')
    if (dialect === 'postgres') manual.push('PostgreSQL 的生成列需要先删除再重新添加')
  }
  // 有本工具不认识的列属性：MODIFY COLUMN 必须带全定义，拿不准时交给人工，免得把它悄悄改掉
  if (changes.length && dialect === 'mysql' && (s.unknownAttributes || t.unknownAttributes)) {
    manual.push(`列有本工具不认识的属性（${s.unknownAttributes ?? t.unknownAttributes}），MODIFY COLUMN 可能把它改掉`)
  }
  return { changes, danger: dangers.length ? dangers.join('；') : undefined, manual: manual.length ? manual.join('；') : undefined }
}

const FK_HINT = '目标表已有不满足引用关系的数据时，添加外键会失败'

function diffTable(src: SchemaSide, tgt: SchemaSide, s: TableDetail, t: TableDetail): DiffItem[] {
  const dialect = src.dialect
  const items: DiffItem[] = []
  const id = (kind: DiffKind, name?: string) => itemId('table', s.name, kind, name)
  const base = { objectType: 'table' as const, table: s.name }

  // 列（不做重命名检测：改名按删一个、加一个处理）
  const tCols = new Map(t.columns.map((c) => [c.name, c]))
  const sColNames = new Set(s.columns.map((c) => c.name))
  for (const c of s.columns) {
    const tc = tCols.get(c.name)
    if (!tc) {
      items.push({ ...base, id: id('add-column', c.name), kind: 'add-column', name: c.name, changes: [], source: describeColumn(dialect, c), sourceColumn: c })
      continue
    }
    const r = columnChanges(dialect, comparableColumn(src, c), comparableColumn(tgt, tc))
    if (r.changes.length) {
      items.push({
        ...base,
        id: id('modify-column', c.name),
        kind: 'modify-column',
        name: c.name,
        changes: r.changes,
        source: describeColumn(dialect, c),
        target: describeColumn(dialect, tc),
        danger: r.danger,
        manual: r.manual,
        sourceColumn: c,
        targetColumn: tc
      })
    }
  }
  for (const c of t.columns) {
    if (sColNames.has(c.name)) continue
    items.push({
      ...base,
      id: id('drop-column', c.name),
      kind: 'drop-column',
      name: c.name,
      changes: [],
      target: describeColumn(dialect, c),
      danger: '删除列会丢失这一列的全部数据',
      targetColumn: c
    })
  }

  // 主键（主键隐含的唯一索引不在索引里重复报）
  if (s.primaryKey.join('\u0000') !== t.primaryKey.join('\u0000')) {
    const sIdx = s.indexes.find((i) => i.primary)
    const tIdx = t.indexes.find((i) => i.primary)
    items.push({
      ...base,
      id: id('primary-key'),
      kind: 'primary-key',
      changes: [`主键：${t.primaryKey.length ? `(${t.primaryKey.join(', ')})` : '无'} → ${s.primaryKey.length ? `(${s.primaryKey.join(', ')})` : '无'}`],
      source: s.primaryKey.length ? `PRIMARY KEY (${s.primaryKey.join(', ')})` : undefined,
      target: t.primaryKey.length ? `PRIMARY KEY (${t.primaryKey.join(', ')})` : undefined,
      danger: s.primaryKey.length ? '目标表已有重复或 NULL 的主键值时语句会失败' : undefined,
      sourceIndex: sIdx,
      targetIndex: tIdx
    })
  }

  // 索引：按名字匹配，签名不同算修改
  const sIdx = s.indexes.filter((i) => !i.primary)
  const tIdx = new Map(t.indexes.filter((i) => !i.primary).map((i) => [i.name, i]))
  const sIdxNames = new Set(sIdx.map((i) => i.name))
  for (const i of sIdx) {
    const ti = tIdx.get(i.name)
    if (!ti) {
      items.push({
        ...base,
        id: id('add-index', i.name),
        kind: 'add-index',
        name: i.name,
        changes: [],
        source: describeIndex(i),
        danger: i.unique ? '新增唯一索引：目标表已有重复数据时语句会失败' : undefined,
        sourceIndex: i
      })
    } else if (indexSignature(dialect, i, src.schema) !== indexSignature(dialect, ti, tgt.schema)) {
      items.push({
        ...base,
        id: id('modify-index', i.name),
        kind: 'modify-index',
        name: i.name,
        changes: [`定义：${describeIndex(ti)} → ${describeIndex(i)}`],
        source: describeIndex(i),
        target: describeIndex(ti),
        danger: i.unique && !ti.unique ? '改为唯一索引：目标表已有重复值时语句会失败' : undefined,
        sourceIndex: i,
        targetIndex: ti
      })
    }
  }
  for (const [name, i] of tIdx) {
    if (sIdxNames.has(name)) continue
    items.push({ ...base, id: id('drop-index', name), kind: 'drop-index', name, changes: [], target: describeIndex(i), targetIndex: i })
  }

  // 外键：SQLite 的外键没有名字（驱动按序号编的），按定义匹配；其余按名字匹配
  const fkKey = (side: SchemaSide, fk: ForeignKeyInfo) => (dialect === 'sqlite' ? fkSignature(side, fk) : fk.name)
  const tFks = new Map(t.foreignKeys.map((f) => [fkKey(tgt, f), f]))
  const sFkKeys = new Set(s.foreignKeys.map((f) => fkKey(src, f)))
  for (const f of s.foreignKeys) {
    const key = fkKey(src, f)
    const tf = tFks.get(key)
    const name = dialect === 'sqlite' ? undefined : f.name
    if (!tf) {
      items.push({ ...base, id: id('add-fk', key), kind: 'add-fk', name, changes: [], source: describeFk(f), hint: FK_HINT, sourceFk: f })
    } else if (fkSignature(src, f) !== fkSignature(tgt, tf)) {
      items.push({
        ...base,
        id: id('modify-fk', key),
        kind: 'modify-fk',
        name,
        hint: FK_HINT,
        changes: [`定义：${describeFk(tf)} → ${describeFk(f)}`],
        source: describeFk(f),
        target: describeFk(tf),
        sourceFk: f,
        targetFk: tf
      })
    }
  }
  for (const [key, f] of tFks) {
    if (sFkKeys.has(key)) continue
    items.push({ ...base, id: id('drop-fk', key), kind: 'drop-fk', name: dialect === 'sqlite' ? undefined : f.name, changes: [], target: describeFk(f), targetFk: f })
  }

  if (dialect !== 'sqlite' && normalizeComment(s.comment) !== normalizeComment(t.comment)) {
    items.push({
      ...base,
      id: id('table-comment'),
      kind: 'table-comment',
      changes: [`表注释：${t.comment ? `「${t.comment}」` : '无'} → ${s.comment ? `「${s.comment}」` : '无'}`],
      source: s.comment,
      target: t.comment
    })
  }
  return items
}

/**
 * 计算把目标同步成源需要的差异。源和目标必须是同一种方言（调用方保证）。
 * 结果按状态（新增、删除、修改）再按名字排序。
 */
export function diffSchemas(sourceIn: SchemaSide, targetIn: SchemaSide): SchemaDiff {
  const dialect = sourceIn.dialect
  const tables: TableDiff[] = []
  let unchanged = 0
  // 任一侧读取失败的表从两侧都剔除：否则另一侧的同名表会被当成独有，生成 CREATE / DROP TABLE
  const unavailable = [...new Set([...(sourceIn.failed ?? []), ...(targetIn.failed ?? [])])].sort((a, b) => a.localeCompare(b))
  const skip = new Set(unavailable)
  const source = { ...sourceIn, tables: sourceIn.tables.filter((t) => !skip.has(t.name)) }
  const target = { ...targetIn, tables: targetIn.tables.filter((t) => !skip.has(t.name)) }
  const tMap = new Map(target.tables.map((t) => [t.name, t]))
  const sNames = new Set(source.tables.map((t) => t.name))
  for (const s of source.tables) {
    const t = tMap.get(s.name)
    if (!t) {
      tables.push({
        key: `table:${s.name}`,
        name: s.name,
        objectType: 'table',
        status: 'added',
        source: s,
        items: [{ id: itemId('table', s.name, 'create-table'), objectType: 'table', table: s.name, kind: 'create-table', changes: [], source: `${s.columns.length} 列` }]
      })
      continue
    }
    const items = diffTable(source, target, s, t)
    if (items.length) tables.push({ key: `table:${s.name}`, name: s.name, objectType: 'table', status: 'modified', source: s, target: t, items })
    else unchanged++
  }
  for (const t of target.tables) {
    if (sNames.has(t.name)) continue
    tables.push({
      key: `table:${t.name}`,
      name: t.name,
      objectType: 'table',
      status: 'removed',
      target: t,
      items: [
        {
          id: itemId('table', t.name, 'drop-table'),
          objectType: 'table',
          table: t.name,
          kind: 'drop-table',
          changes: [],
          target: `${t.columns.length} 列`,
          danger: '删除表会丢失表里的全部数据'
        }
      ]
    })
  }
  // 视图只比较有无
  const tViews = new Set(target.views)
  const sViews = new Set(source.views)
  for (const v of source.views) {
    if (tViews.has(v)) {
      unchanged++
      continue
    }
    tables.push({
      key: `view:${v}`,
      name: v,
      objectType: 'view',
      status: 'added',
      items: [
        {
          id: itemId('view', v, 'create-view'),
          objectType: 'view',
          table: v,
          kind: 'create-view',
          changes: [],
          manual: '视图定义里可能引用了源库的库名或 schema，需要人工确认后再创建'
        }
      ]
    })
  }
  for (const v of target.views) {
    if (sViews.has(v)) continue
    tables.push({
      key: `view:${v}`,
      name: v,
      objectType: 'view',
      status: 'removed',
      items: [
        {
          id: itemId('view', v, 'drop-view'),
          objectType: 'view',
          table: v,
          kind: 'drop-view',
          changes: [],
          danger: '删除视图后依赖它的查询和程序会报错'
        }
      ]
    })
  }
  const order = { added: 0, removed: 1, modified: 2 }
  tables.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name) || a.objectType.localeCompare(b.objectType))
  return { dialect, tables, unchanged, unavailable }
}

/** 默认勾选：没有危险标记的全部改动（危险操作默认不勾选） */
export function defaultSelection(diff: SchemaDiff): Set<string> {
  const ids = new Set<string>()
  for (const t of diff.tables) for (const i of t.items) if (!i.danger) ids.add(i.id)
  return ids
}

export function allItems(diff: SchemaDiff): DiffItem[] {
  return diff.tables.flatMap((t) => t.items)
}

/** 按状态计数（界面左侧分组标题用） */
export function diffCounts(diff: SchemaDiff): { added: number; removed: number; modified: number; items: number } {
  const c = { added: 0, removed: 0, modified: 0, items: 0 }
  for (const t of diff.tables) {
    c[t.status]++
    c.items += t.items.length
  }
  return c
}
