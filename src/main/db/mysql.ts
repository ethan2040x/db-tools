import mysql from 'mysql2/promise'
import type { FieldPacket, Pool, PoolConnection, Connection, ResultSetHeader } from 'mysql2/promise'
import type {
  ColumnInfo,
  ConnectionInput,
  DbObject,
  DbType,
  ForeignKeyAction,
  ForeignKeyInfo,
  IndexInfo,
  ResultSet,
  SchemaSnapshot,
  StatementResult,
  TableDetail
} from '@shared/types'
import { DB_TYPE_LABEL } from '@shared/types'
import { firstKeyword, quoteIdent, splitStatements } from '@shared/sql'
import { SqlDriver, type Session, type SessionOptions, type WriteConnection, errorMessage, normalizeRows } from './driver'

const READONLY_TIMEOUT_MS = 30_000

function baseOptions(cfg: ConnectionInput): mysql.ConnectionOptions {
  return {
    host: cfg.host || '127.0.0.1',
    port: cfg.port || (cfg.type === 'mysql' ? 3306 : 9030),
    user: cfg.user || undefined,
    password: cfg.password || undefined,
    database: cfg.database || undefined,
    ssl: cfg.ssl ? { rejectUnauthorized: false } : undefined,
    // MySQL 8 的 caching_sha2_password 在服务器重启后需要获取 RSA 公钥；未启用 SSL 时允许获取（与常见客户端一致）
    allowPublicKeyRetrieval: !cfg.ssl,
    charset: 'utf8mb4',
    connectTimeout: 10_000,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    multipleStatements: false
  }
}

function toResultSet(rows: unknown[][], fields: FieldPacket[] | undefined, limit: number): ResultSet {
  const { rows: normRows, truncated } = normalizeRows(rows, limit)
  return {
    columns: (fields ?? []).map((f) => ({ name: f.name, type: f.typeName })),
    rows: normRows,
    truncated
  }
}

type Queryable = Pool | PoolConnection | Connection

async function queryRows<T = Record<string, unknown>>(conn: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params)
  return rows as T[]
}

/** 执行单条语句，返回统一的结果结构 */
async function runOne(conn: Queryable, sql: string, rowLimit: number): Promise<StatementResult> {
  const started = performance.now()
  try {
    const [rows, fields] = await conn.query({ sql, rowsAsArray: true })
    const durationMs = performance.now() - started
    if (Array.isArray(rows)) {
      // CALL 存储过程会返回 [结果集..., ResultSetHeader]
      if (rows.length > 0 && Array.isArray(rows[0]) && Array.isArray(fields?.[0])) {
        const firstFields = fields[0] as unknown as FieldPacket[]
        return { sql, kind: 'rows', resultSet: toResultSet(rows[0] as unknown[][], firstFields, rowLimit), durationMs }
      }
      return { sql, kind: 'rows', resultSet: toResultSet(rows as unknown[][], fields, rowLimit), durationMs }
    }
    const header = rows as ResultSetHeader
    return { sql, kind: 'ok', affectedRows: header.affectedRows, durationMs }
  } catch (e) {
    return { sql, kind: 'error', error: errorMessage(e), durationMs: performance.now() - started }
  }
}

class MysqlSession implements Session {
  database: string | undefined
  constructor(
    private conn: Connection,
    private pool: Pool,
    database: string | undefined,
    private readonly readonly = false
  ) {
    this.database = database
  }

  /**
   * 只读会话：每条语句前重新设会话只读并开只读事务，语句后回滚。
   * 即使语句检查漏掉，前一条里的 SET SESSION TRANSACTION READ WRITE / START TRANSACTION READ WRITE 也影响不到下一条；
   * DDL 的隐式提交之后也仍在会话级只读下执行。
   */
  private async runGuarded(sql: string, rowLimit: number): Promise<StatementResult> {
    if (!this.readonly) return runOne(this.conn, sql, rowLimit)
    const started = performance.now()
    try {
      await this.conn.query('SET SESSION TRANSACTION READ ONLY')
      await this.conn.query('START TRANSACTION READ ONLY')
    } catch (e) {
      return { sql, kind: 'error', error: `无法开启只读事务：${errorMessage(e)}`, durationMs: performance.now() - started }
    }
    try {
      return await runOne(this.conn, sql, rowLimit)
    } finally {
      await this.conn.query('ROLLBACK').catch(() => undefined)
    }
  }

  async execute(sql: string, rowLimit: number): Promise<StatementResult[]> {
    const results: StatementResult[] = []
    let changedDb = false
    for (const stmt of splitStatements(sql, 'mysql')) {
      const r = await this.runGuarded(stmt.sql, rowLimit)
      results.push(r)
      if (['USE', 'SWITCH'].includes(firstKeyword(stmt.sql, 'mysql'))) changedDb = true
      if (r.kind === 'error') break
    }
    if (changedDb) {
      const rows = await queryRows<{ db: string | null }>(this.conn, 'SELECT DATABASE() AS db').catch(() => [])
      this.database = rows[0]?.db ?? undefined
    }
    return results
  }

  async cancel(): Promise<void> {
    await this.pool.query(`KILL QUERY ${Number(this.conn.threadId)}`)
  }

  async useDatabase(db: string): Promise<void> {
    await this.conn.query(`USE ${quoteIdent('mysql', db)}`)
    this.database = db
  }

  async close(): Promise<void> {
    await this.conn.end().catch(() => this.conn.destroy())
  }
}

interface ProcessRow {
  ID?: unknown
  USER?: unknown
  INFO?: unknown
}

/**
 * 硬取消前的核对：PROCESSLIST 里这个连接号存在、用户是导入用的账号、正在执行的语句以本次导入发出的某条语句开头。
 * 经连接池查到的可能是另一台前端（ProxySQL、多 FE）上撞号的会话，任一条对不上都不 KILL。
 */
export function mysqlKillAllowed(row: ProcessRow | undefined, expect: { id: number; user: string; infoPrefixes: string[] }): boolean {
  if (!row || !expect.user) return false
  if (Number(row.ID) !== expect.id) return false
  if (String(row.USER ?? '') !== expect.user) return false
  if (row.INFO === null || row.INFO === undefined) return false
  const info = String(row.INFO).trimStart()
  return expect.infoPrefixes.some((p) => p.length > 0 && info.startsWith(p))
}

interface StatisticsRow {
  name: string
  nonUnique: number
  col: string | null
  method: string | null
  subPart: number | null
  collation: string | null
  expr?: string | null
}

/**
 * 还原 information_schema 里表达式的转义：MySQL 8 的 GENERATION_EXPRESSION、表达式型 COLUMN_DEFAULT、
 * STATISTICS.EXPRESSION 把整段表达式按字符串规则转义过一遍（' 写成 \'，\ 写成 \\），原样拼进语句会语法错误。
 * 判断方法：转义过的文本里没有“裸”的单引号（每个 ' 前面都是反斜杠）；这时逐字符去掉一层反斜杠。
 * 没有转义（有裸引号，或根本没有字符串）的表达式原样返回，_utf8mb4'…' 之类的字符集前缀不受影响。
 */
export function unescapeMysqlExpression(s: string): string {
  if (!s.includes("'")) return s
  let bare = 0
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && i + 1 < s.length) {
      out += s[i + 1]
      i++
      continue
    }
    if (ch === "'") bare++
    out += ch
  }
  return bare === 0 ? out : s
}

/**
 * 按顺序尝试几种查询写法：老版本的 information_schema 缺少新增的列时（ER_BAD_FIELD_ERROR）退回下一种，
 * 并记住能用的那一种（state.index），之后直接用它。其他错误照常抛出。
 */
export async function queryWithFieldFallback<T>(variants: string[], state: { index: number }, run: (sql: string) => Promise<T>): Promise<T> {
  for (;;) {
    const sql = variants[state.index]
    try {
      return await run(sql)
    } catch (e) {
      if ((e as { code?: string }).code !== 'ER_BAD_FIELD_ERROR' || state.index >= variants.length - 1) throw e
      state.index++
    }
  }
}

/** information_schema.COLUMNS 的查询：依次去掉 SRS_ID（8.0.3+）、GENERATION_EXPRESSION（5.7+） */
export const MYSQL_COLUMN_QUERIES = [
  ', GENERATION_EXPRESSION AS genExpr, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, SRS_ID AS srid',
  ', GENERATION_EXPRESSION AS genExpr, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation',
  ', CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation'
].map(
  (extra) => `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def,
                COLUMN_KEY AS ckey, EXTRA AS extra, COLUMN_COMMENT AS comment${extra}
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`
)

/** Doris / SelectDB 只取基础列（它们的 information_schema 不保证有生成列、字符集等列） */
const MYSQL_COLUMN_QUERY_BASE = `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def,
                COLUMN_KEY AS ckey, EXTRA AS extra, COLUMN_COMMENT AS comment
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`

/** information_schema.STATISTICS 的查询：8.0.13 之前没有 EXPRESSION 列 */
export const MYSQL_STATISTICS_QUERIES = [true, false].map(
  (withExpr) => `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, INDEX_TYPE AS method,
              SUB_PART AS subPart, COLLATION AS collation${withExpr ? ', EXPRESSION AS expr' : ''}
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        ORDER BY INDEX_NAME, SEQ_IN_INDEX`
)

/** EXTRA 里认识的标记；剩下的内容说明有本工具不认识的列属性，结构同步时该列的修改交给人工 */
export function unknownColumnExtra(extra: string): string | undefined {
  const rest = extra
    .replace(/\bauto_increment\b/gi, '')
    .replace(/\bDEFAULT_GENERATED\b/gi, '')
    .replace(/\bon update \S+/gi, '')
    .replace(/\b(VIRTUAL|STORED) GENERATED\b/gi, '')
    .replace(/\bINVISIBLE\b/gi, '')
    .trim()
  return rest || undefined
}

/** information_schema 里外键的 ON DELETE / ON UPDATE 规则 */
function fkRule(v: string | null | undefined): ForeignKeyAction | undefined {
  const s = String(v ?? '').toUpperCase()
  return s === 'NO ACTION' || s === 'RESTRICT' || s === 'CASCADE' || s === 'SET NULL' || s === 'SET DEFAULT' ? s : undefined
}

/**
 * MySQL 协议驱动。Doris / SelectDB 兼容 MySQL 协议，复用本驱动，差异：
 * - 没有只读事务与多语句事务：AI 只读查询靠语句白名单 + 独立连接 + query_timeout；表格内编辑关闭；
 * - 元数据：没有外键；索引用 SHOW INDEX；数据模型（UNIQUE/DUPLICATE/AGGREGATE KEY）从建表语句解析。
 */
export class MysqlDriver extends SqlDriver {
  readonly dialect = 'mysql' as const
  private pool: Pool
  private isDoris: boolean
  /** 连接类型选了 MySQL、实际连的是 Doris / SelectDB 时，按服务端版本标识识别出的引擎 */
  private detectedEngine?: 'doris' | 'selectdb'
  private detecting?: Promise<void>
  /** 引擎识别是否成功完成过（识别失败时为 false，下次再试） */
  private engineKnown = false

  constructor(private cfg: ConnectionInput) {
    super()
    this.isDoris = cfg.type === 'doris' || cfg.type === 'selectdb'
    this.pool = mysql.createPool({ ...baseOptions(cfg), connectionLimit: 5, waitForConnections: true })
  }

  /**
   * Doris / SelectDB 走 MySQL 协议，容易被存成 MySQL 类型的连接；此时只读事务等 MySQL 语法会直接报错。
   * 首次使用时读一次 @@version_comment，识别出来就按 Doris 处理。查询失败不缓存，下次再试。
   */
  private detectEngine(): Promise<void> {
    if (this.isDoris) return Promise.resolve()
    this.detecting ??= queryRows<{ c: string }>(this.pool, 'SELECT @@version_comment AS c').then(
      (rows) => {
        const comment = String(rows[0]?.c ?? '')
        const engine = /selectdb/i.test(comment) ? 'selectdb' : /doris/i.test(comment) ? 'doris' : undefined
        this.engineKnown = true
        if (engine) {
          this.detectedEngine = engine
          this.isDoris = true
        }
      },
      () => {
        this.detecting = undefined
      }
    )
    return this.detecting
  }

  /** 实际引擎：识别出 Doris / SelectDB 后以识别结果为准，AI 的方言提示等据此判断 */
  get type(): DbType {
    return this.detectedEngine ?? this.cfg.type
  }

  private get engineLabel(): string {
    return DB_TYPE_LABEL[this.type]
  }

  defaultDatabase(): string | undefined {
    return this.cfg.database || undefined
  }

  protected rowEditingUnsupported(): string | undefined {
    return this.isDoris
      ? `${this.engineLabel} 不支持多语句事务，表格内编辑已关闭。可以在 SQL 编辑器中用 INSERT / UPDATE / DELETE 修改数据（UPDATE 只适用于 Unique Key 模型）。`
      : undefined
  }

  async serverVersion(): Promise<string> {
    await this.detectEngine()
    if (this.isDoris) {
      const rows = await queryRows<{ c: string; v: string }>(this.pool, 'SELECT @@version_comment AS c, VERSION() AS v')
      const comment = rows[0]?.c ?? ''
      const ver = /version\s+(?:doris-|selectdb-)?(\d[\d.]*)/i.exec(comment)?.[1]
      return `${this.engineLabel} ${ver ?? comment}`.trim()
    }
    const rows = await queryRows<{ v: string }>(this.pool, 'SELECT VERSION() AS v')
    return `MySQL ${rows[0]?.v ?? ''}`
  }

  async listDatabases(): Promise<string[]> {
    const rows = await queryRows<{ Database: string }>(this.pool, 'SHOW DATABASES')
    return rows.map((r) => r.Database ?? Object.values(r)[0])
  }

  async listSchemas(): Promise<string[]> {
    return []
  }

  async listObjects(database: string): Promise<DbObject[]> {
    const rows = await queryRows<{ name: string; type: string; comment: string }>(
      this.pool,
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_COMMENT AS comment
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [database]
    )
    return rows.map((r) => ({
      name: r.name,
      type: /VIEW/i.test(r.type) ? 'view' : 'table',
      comment: r.comment || undefined
    }))
  }

  /** 能用的 STATISTICS / COLUMNS 查询写法（老版本缺列时退回） */
  private statsQuery = { index: 0 }
  private columnsQuery = { index: 0 }

  /** 索引的每个键：列名、唯一性、索引方法、前缀长度、排序方向、函数索引的表达式 */
  private statisticsRows(database: string, table: string): Promise<StatisticsRow[]> {
    return queryWithFieldFallback(MYSQL_STATISTICS_QUERIES, this.statsQuery, (sql) => queryRows<StatisticsRow>(this.pool, sql, [database, table]))
  }

  private async indexesAndKeys(database: string, table: string): Promise<{ indexes: IndexInfo[]; fks: ForeignKeyInfo[] }> {
    await this.detectEngine()
    if (this.isDoris) {
      // Doris：倒排/位图等索引用 SHOW INDEX 查看，没有外键
      const rows = await queryRows<Record<string, unknown>>(
        this.pool,
        `SHOW INDEX FROM ${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)}`
      ).catch(() => [])
      const map = new Map<string, IndexInfo>()
      for (const r of rows) {
        const name = String(r.Key_name ?? r.key_name ?? '')
        const idx = map.get(name) ?? { name, columns: [], unique: Number(r.Non_unique ?? 1) === 0, primary: false }
        idx.columns.push(String(r.Column_name ?? r.column_name ?? ''))
        map.set(name, idx)
      }
      return { indexes: [...map.values()], fks: [] }
    }
    const [idxRows, fkRows] = await Promise.all([
      this.statisticsRows(database, table),
      queryRows<{ name: string; col: string; refSchema: string; refTable: string; refCol: string; delRule: string | null; updRule: string | null }>(
        this.pool,
        `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS refSchema,
                k.REFERENCED_TABLE_NAME AS refTable, k.REFERENCED_COLUMN_NAME AS refCol,
                r.DELETE_RULE AS delRule, r.UPDATE_RULE AS updRule
           FROM information_schema.KEY_COLUMN_USAGE k
           LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        [database, table]
      )
    ])
    const idxMap = new Map<string, IndexInfo>()
    for (const r of idxRows) {
      const idx = idxMap.get(r.name) ?? {
        name: r.name,
        columns: [],
        unique: Number(r.nonUnique) === 0,
        primary: r.name === 'PRIMARY',
        method: r.method || undefined,
        parts: []
      }
      idx.columns.push(r.col ?? '(表达式)')
      // 键的 SQL 片段：函数索引用表达式，普通列带前缀长度和降序
      // SPATIAL 索引的 SUB_PART 是内部值（如 32），建索引时不能带前缀长度
      const prefix = r.subPart && !/^SPATIAL$/i.test(r.method ?? '') ? `(${Number(r.subPart)})` : ''
      const part =
        r.col === null || r.col === undefined
          ? `(${unescapeMysqlExpression(r.expr ?? '')})`
          : `${quoteIdent('mysql', r.col)}${prefix}${r.collation === 'D' ? ' DESC' : ''}`
      idx.parts!.push(part)
      idxMap.set(r.name, idx)
    }
    const fkMap = new Map<string, ForeignKeyInfo>()
    for (const r of fkRows) {
      const fk = fkMap.get(r.name) ?? {
        name: r.name,
        columns: [],
        refTable: r.refTable,
        refColumns: [],
        refSchema: r.refSchema || undefined,
        refTableName: r.refTable,
        onDelete: fkRule(r.delRule),
        onUpdate: fkRule(r.updRule)
      }
      fk.columns.push(r.col)
      fk.refColumns.push(r.refCol)
      fkMap.set(r.name, fk)
    }
    return { indexes: [...idxMap.values()], fks: [...fkMap.values()] }
  }

  async describeTable(database: string, _schema: string | undefined, table: string): Promise<TableDetail> {
    await this.detectEngine()
    type ColumnRow = {
      name: string
      type: string
      nullable: string
      def: string | null
      ckey: string
      extra: string
      comment: string
      genExpr?: string | null
      charset?: string | null
      collation?: string | null
      srid?: number | string | null
    }
    const [colRows, tblRows, keys] = await Promise.all([
      this.isDoris
        ? queryRows<ColumnRow>(this.pool, MYSQL_COLUMN_QUERY_BASE, [database, table])
        : queryWithFieldFallback(MYSQL_COLUMN_QUERIES, this.columnsQuery, (sql) => queryRows<ColumnRow>(this.pool, sql, [database, table])),
      queryRows<{ type: string; comment: string }>(
        this.pool,
        `SELECT TABLE_TYPE AS type, TABLE_COMMENT AS comment FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [database, table]
      ),
      this.indexesAndKeys(database, table)
    ])
    if (tblRows.length === 0) throw new Error(`表 ${database}.${table} 不存在`)
    const isView = /VIEW/i.test(tblRows[0].type)

    const qualified = `${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)}`
    let ddl = ''
    try {
      const [rows] = await this.pool.query(isView && !this.isDoris ? `SHOW CREATE VIEW ${qualified}` : `SHOW CREATE TABLE ${qualified}`)
      const row = (rows as Record<string, string>[])[0] ?? {}
      ddl = (row['Create Table'] ?? row['Create View'] ?? Object.values(row)[1] ?? '') + ';'
    } catch (e) {
      ddl = `-- 无法获取 DDL: ${errorMessage(e)}`
    }

    let primaryKey = keys.indexes.find((i) => i.primary)?.columns ?? []
    let keyCols = new Set(colRows.filter((c) => c.ckey === 'PRI').map((c) => c.name))
    if (this.isDoris) {
      // Doris 的数据模型：UNIQUE KEY / PRIMARY KEY 列能唯一定位行；DUPLICATE / AGGREGATE KEY 只是排序键
      const m = /\b(UNIQUE|PRIMARY|DUPLICATE|AGGREGATE)\s+KEY\s*\(([^)]*)\)/i.exec(ddl)
      const cols = m ? m[2].split(',').map((s) => s.trim().replace(/^`|`$/g, '')) : []
      primaryKey = m && /UNIQUE|PRIMARY/i.test(m[1]) ? cols : []
      keyCols = new Set(primaryKey)
    }

    const columns: ColumnInfo[] = colRows.map((c) => {
      const extra = c.extra ?? ''
      const col: ColumnInfo = {
        name: c.name,
        dataType: c.type,
        nullable: c.nullable === 'YES',
        defaultValue: c.def,
        isPrimaryKey: keyCols.has(c.name),
        autoIncrement: /auto_increment/i.test(extra),
        comment: c.comment || undefined
      }
      if (this.isDoris) return col
      // 表达式默认值：MySQL 8 在 EXTRA 里标 DEFAULT_GENERATED；5.7 的 CURRENT_TIMESTAMP 没有这个标记
      if (c.def !== null && (/DEFAULT_GENERATED/i.test(extra) || (/^(datetime|timestamp)/i.test(c.type) && /^current_timestamp/i.test(c.def)))) {
        col.defaultIsExpression = true
        col.defaultValue = unescapeMysqlExpression(c.def)
      }
      const onUpdate = /\bon update (\S+)/i.exec(extra)?.[1]
      if (onUpdate) col.onUpdate = onUpdate
      if (/\b(VIRTUAL|STORED) GENERATED\b/i.test(extra) && c.genExpr) {
        col.generated = { expression: unescapeMysqlExpression(c.genExpr), stored: /STORED GENERATED/i.test(extra) }
      }
      if (c.charset) col.charset = c.charset
      if (c.collation) col.collation = c.collation
      if (/\bINVISIBLE\b/i.test(extra)) col.invisible = true
      if (c.srid !== null && c.srid !== undefined && c.srid !== '') col.srid = Number(c.srid)
      const unknown = unknownColumnExtra(extra)
      if (unknown) col.unknownAttributes = unknown
      return col
    })

    return {
      name: table,
      type: isView ? 'view' : 'table',
      columns,
      indexes: keys.indexes,
      foreignKeys: keys.fks,
      primaryKey,
      ddl,
      comment: tblRows[0].comment || undefined
    }
  }

  async schemaSnapshot(database: string): Promise<SchemaSnapshot> {
    await this.detectEngine()
    const rows = await queryRows<{
      tname: string
      ttype: string
      tcomment: string
      cname: string
      ctype: string
      ckey: string
      nullable: string
      ccomment: string
    }>(
      this.pool,
      `SELECT t.TABLE_NAME AS tname, t.TABLE_TYPE AS ttype, t.TABLE_COMMENT AS tcomment,
              c.COLUMN_NAME AS cname, c.COLUMN_TYPE AS ctype, c.COLUMN_KEY AS ckey,
              c.IS_NULLABLE AS nullable, c.COLUMN_COMMENT AS ccomment
         FROM information_schema.TABLES t
         JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
        WHERE t.TABLE_SCHEMA = ?
        ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`,
      [database]
    )
    const tables = new Map<string, SchemaSnapshot['tables'][number]>()
    for (const r of rows) {
      let t = tables.get(r.tname)
      if (!t) {
        t = { name: r.tname, type: /VIEW/i.test(r.ttype) ? 'view' : 'table', comment: r.tcomment || undefined, columns: [] }
        tables.set(r.tname, t)
      }
      t.columns.push({
        name: r.cname,
        type: r.ctype,
        pk: r.ckey === 'PRI' || (this.isDoris && r.ckey === 'UNI'),
        nullable: r.nullable === 'YES',
        comment: r.ccomment || undefined
      })
    }
    return { database, tables: [...tables.values()] }
  }

  async selectRows(_database: string, sql: string, params: unknown[]): Promise<ResultSet> {
    const [rows, fields] = await this.pool.query({ sql, rowsAsArray: true }, params)
    return toResultSet(rows as unknown[][], fields, Number.MAX_SAFE_INTEGER)
  }

  async countRows(_database: string, sql: string): Promise<number> {
    const [rows] = await this.pool.query({ sql, rowsAsArray: true })
    return Number((rows as unknown[][])[0]?.[0] ?? 0)
  }

  async runInTransaction(
    _database: string,
    statements: Array<{ sql: string; params: unknown[]; expectOne?: boolean }>
  ): Promise<number> {
    await this.detectEngine()
    const unsupported = this.rowEditingUnsupported()
    if (unsupported) throw new Error(unsupported)
    const conn = await this.pool.getConnection()
    let affected = 0
    try {
      await conn.beginTransaction()
      for (const s of statements) {
        const [res] = await conn.query(s.sql, s.params)
        const n = (res as ResultSetHeader).affectedRows
        if (s.expectOne && n !== 1) throw new Error(`预期影响 1 行，实际影响 ${n} 行，已回滚。\n${s.sql}`)
        affected += n
      }
      await conn.commit()
      return affected
    } catch (e) {
      await conn.rollback().catch(() => undefined)
      throw e
    } finally {
      conn.release()
    }
  }

  async runReadonly(database: string, sql: string, maxRows: number): Promise<ResultSet> {
    await this.detectEngine()
    if (this.isDoris) return this.runReadonlyDoris(database, sql, maxRows)
    const conn = await this.pool.getConnection()
    let broken = false
    try {
      if (database) await conn.query(`USE ${quoteIdent('mysql', database)}`)
      // 只读事务：任何写操作都会报错（DDL 已在上层被关键字白名单拦截）
      await conn.query('START TRANSACTION READ ONLY')
      try {
        const [rows, fields] = await conn.query({ sql, rowsAsArray: true, timeout: READONLY_TIMEOUT_MS })
        if (!Array.isArray(rows)) return { columns: [], rows: [], truncated: false }
        return toResultSet(rows as unknown[][], fields, maxRows)
      } finally {
        await conn.query('ROLLBACK').catch(() => undefined)
      }
    } catch (e) {
      const err = e as { fatal?: boolean; code?: string }
      // 超时或协议错误会破坏连接状态，不能放回连接池
      if (err.fatal || err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') broken = true
      throw e
    } finally {
      if (broken) conn.destroy()
      else conn.release()
    }
  }

  /**
   * 执行计划（不带 ANALYZE，目标语句不会被执行）：MySQL 在只读事务里不允许 EXPLAIN 写语句，
   * 所以写语句的执行计划在连接池的独立连接上直接执行，带超时；只读语句的执行计划仍走 runReadonly。
   */
  async runExplain(database: string, explainSql: string, maxRows: number): Promise<ResultSet> {
    // 只接受主进程拼好的 EXPLAIN FORMAT=JSON（MySQL 不支持在这个前缀后再写 ANALYZE）
    if (!/^EXPLAIN FORMAT=JSON\s/.test(explainSql)) throw new Error('内部错误：runExplain 只能执行 EXPLAIN FORMAT=JSON')
    await this.detectEngine()
    if (this.isDoris) throw new Error(`${this.engineLabel} 暂不支持执行计划可视化`)
    // 与只读会话一致：引擎识别失败时不能当成 MySQL 将就
    if (!this.engineKnown) throw new Error('无法识别数据库引擎（查询 @@version_comment 失败），为安全起见没有执行，请检查连接后重试。')
    const conn = await this.pool.getConnection()
    let broken = false
    try {
      if (database) await conn.query(`USE ${quoteIdent('mysql', database)}`)
      const [rows, fields] = await conn.query({ sql: explainSql, rowsAsArray: true, timeout: READONLY_TIMEOUT_MS })
      if (!Array.isArray(rows)) return { columns: [], rows: [], truncated: false }
      return toResultSet(rows as unknown[][], fields, maxRows)
    } catch (e) {
      const err = e as { fatal?: boolean; code?: string }
      if (err.fatal || err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') broken = true
      throw e
    } finally {
      if (broken) conn.destroy()
      else conn.release()
    }
  }

  /** Doris 没有只读事务：用独立连接 + 服务端 query_timeout，语句由上层白名单保证只读 */
  private async runReadonlyDoris(database: string, sql: string, maxRows: number): Promise<ResultSet> {
    const conn = await mysql.createConnection({ ...baseOptions(this.cfg), database: database || this.cfg.database || undefined })
    try {
      await conn.query(`SET query_timeout = ${READONLY_TIMEOUT_MS / 1000}`)
      const [rows, fields] = await conn.query({ sql, rowsAsArray: true, timeout: READONLY_TIMEOUT_MS + 5000 })
      if (!Array.isArray(rows)) return { columns: [], rows: [], truncated: false }
      return toResultSet(rows as unknown[][], fields, maxRows)
    } finally {
      await conn.end().catch(() => conn.destroy())
    }
  }

  async openSession(database?: string, opts?: SessionOptions): Promise<Session> {
    const db = database ?? this.cfg.database
    if (opts?.readonly) {
      // 只读会话需要先识别引擎：存成 MySQL 类型的 Doris 不支持只读事务语法。识别失败时不能当成 MySQL 将就，直接报错
      await this.detectEngine()
      if (!this.isDoris && !this.engineKnown) {
        throw new Error('无法识别数据库引擎（查询 @@version_comment 失败），为安全起见没有打开只读会话，请检查连接后重试。')
      }
    }
    const conn = await mysql.createConnection({ ...baseOptions(this.cfg), database: db || undefined })
    if (opts?.readonly && !this.isDoris) {
      // 只读连接：会话级只读，之后的每条语句（含自动提交）写非临时表都会被 MySQL 拒绝。
      // Doris / SelectDB 没有只读事务，只靠上层的语句检查。
      try {
        await conn.query('SET SESSION TRANSACTION READ ONLY')
      } catch (e) {
        await conn.end().catch(() => conn.destroy())
        throw new Error(
          `这个服务器不支持会话级只读（SET SESSION TRANSACTION READ ONLY 失败：${errorMessage(e)}），无法为只读连接打开查询会话。` +
            '可能是以 MySQL 类型保存的 TiDB、StarRocks 等兼容引擎；如需只读访问，请改用只有 SELECT 权限的账号并取消连接的“只读”设置。'
        )
      }
    }
    return new MysqlSession(conn, this.pool, db || undefined, !!opts?.readonly && !this.isDoris)
  }

  /**
   * 数据导入：新建一条独立连接。MySQL 用服务端预处理语句（execute）绑定参数；
   * Doris / SelectDB 不一定支持服务端预处理，用 mysql2 的客户端转义（query），此时表名 / 列名里不能有问号。
   */
  async openWriter(database: string): Promise<WriteConnection> {
    await this.detectEngine()
    if (!this.isDoris && !this.engineKnown) {
      throw new Error('无法识别数据库引擎（查询 @@version_comment 失败），为安全起见没有开始导入，请检查连接后重试。')
    }
    const doris = this.isDoris
    const conn = await mysql.createConnection({ ...baseOptions(this.cfg), database: database || this.cfg.database || undefined })
    conn.on('error', () => undefined)
    let maxBatchBytes: number | undefined
    let user = ''
    try {
      if (doris) {
        // Doris / SelectDB：严格导入模式，坏值报错而不是写成 NULL；开不了就不导入
        try {
          await conn.query('SET enable_insert_strict = true')
        } catch (e) {
          throw new Error(`无法开启 ${this.engineLabel} 的严格导入模式（SET enable_insert_strict = true 失败：${errorMessage(e)}），为避免坏值被悄悄改写，没有开始导入。`)
        }
        // 客户端转义按默认的反斜杠规则：服务器开了 NO_BACKSLASH_ESCAPES 时不可靠
        const mode = await queryRows<{ m: string | null }>(conn, 'SELECT @@sql_mode AS m')
        if (/NO_BACKSLASH_ESCAPES/i.test(String(mode[0]?.m ?? ''))) {
          throw new Error(`${this.engineLabel} 的 sql_mode 含 NO_BACKSLASH_ESCAPES，导入使用的客户端转义在这种模式下不可靠，已拒绝导入。`)
        }
      } else {
        // 严格模式：坏值（如把 abc 写进 INT）报错，不被悄悄改成 0 或截断
        await conn.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'STRICT_ALL_TABLES')")
      }
      const packet = await queryRows<{ p: number | string | null }>(conn, 'SELECT @@max_allowed_packet AS p').catch(() => [])
      const p = Number(packet[0]?.p)
      if (Number.isFinite(p) && p > 0) maxBatchBytes = Math.floor(p / 2)
      // 硬取消时核对 PROCESSLIST 用：登录用户名（PROCESSLIST.USER 不带主机部分）
      const who = await queryRows<{ u: string | null }>(conn, "SELECT SUBSTRING_INDEX(USER(), '@', 1) AS u")
      user = String(who[0]?.u ?? '')
    } catch (e) {
      await conn.end().catch(() => conn.destroy())
      throw e
    }
    const pool = this.pool
    return {
      transactional: !doris,
      maxBatchBytes,
      async run(sql: string, params: unknown[] = []): Promise<number> {
        if (params.length === 0) {
          const [res] = await conn.query(sql)
          return (res as ResultSetHeader).affectedRows ?? 0
        }
        if (doris) {
          if (/`[^`]*\?[^`]*`/.test(sql)) throw new Error('表名或列名里有问号，导入到 Doris / SelectDB 时不支持')
          const [res] = await conn.query(sql, params)
          return (res as ResultSetHeader).affectedRows ?? 0
        }
        const [res] = await conn.execute(sql, params as never[])
        return (res as ResultSetHeader).affectedRows ?? 0
      },
      isConnectionError: (e) => !!(e as { fatal?: boolean } | null)?.fatal,
      async close(): Promise<void> {
        await conn.end().catch(() => conn.destroy())
      },
      async destroy(expect?: { infoPrefixes: string[] }): Promise<void> {
        const id = Number(conn.threadId)
        conn.destroy()
        // Doris / SelectDB 可能有多个 FE，连接号在别的 FE 上可能撞号：不做服务端 KILL，只断开
        if (doris || !id || !expect?.infoPrefixes.length) return
        // MySQL：经旁路连接核对这个连接号确实是本次导入（同一账号、正在执行本次导入的语句），核对上才 KILL
        try {
          const rows = await queryRows<ProcessRow>(pool, 'SELECT ID, USER, INFO FROM information_schema.PROCESSLIST WHERE ID = ?', [id])
          if (mysqlKillAllowed(rows[0], { id, user, infoPrefixes: expect.infoPrefixes })) await pool.query(`KILL ${id}`)
        } catch {
          /* 核对或 KILL 失败：只断开 */
        }
      }
    }
  }

  async tableEngine(database: string, table: string): Promise<string | null> {
    await this.detectEngine()
    if (this.isDoris) return null
    const rows = await queryRows<{ e: string | null }>(
      this.pool,
      'SELECT ENGINE AS e FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [database, table]
    )
    return rows[0]?.e ?? null
  }

  async close(): Promise<void> {
    await this.pool.end().catch(() => undefined)
  }
}
