import type {
  CellValue,
  DbObject,
  DbType,
  ResultSet,
  RowChange,
  SchemaSnapshot,
  SqlDialect,
  StatementResult,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from '@shared/types'
import { checkReadonlySql, quoteIdent, type ReadonlyCheck } from '@shared/sql'

/** 编辑器标签页独占的连接：保持 USE / 事务 / 临时表等会话状态 */
export interface Session {
  readonly database: string | undefined
  execute(text: string, rowLimit: number): Promise<StatementResult[]>
  cancel(): Promise<void>
  useDatabase(db: string): Promise<void>
  close(): Promise<void>
}

export interface Driver {
  readonly type: DbType
  serverVersion(): Promise<string>
  listDatabases(): Promise<string[]>
  listSchemas(database: string): Promise<string[]>
  listObjects(database: string, schema?: string): Promise<DbObject[]>
  describeTable(database: string, schema: string | undefined, table: string): Promise<TableDetail>
  schemaSnapshot(database: string): Promise<SchemaSnapshot>
  /** 表数据浏览（分页/排序/筛选） */
  tableData(req: TableDataRequest): Promise<TableDataResponse>
  tableCount(req: TableDataRequest): Promise<number>
  /** 提交表格里的修改 */
  applyChanges(ref: TableRef, changes: RowChange[]): Promise<number>
  dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void>
  /** AI 自动执行前的只读检查 */
  checkReadonly(text: string): ReadonlyCheck
  /** AI 用：在只读环境中执行一条查询 */
  runReadonly(database: string, text: string, maxRows: number): Promise<ResultSet>
  /**
   * 执行计划：在独立连接上执行一条主进程拼好的、不带 ANALYZE 的 EXPLAIN，不开只读事务（不占用查询会话）。
   * 只有 MySQL 需要：MySQL 不允许在只读事务里 EXPLAIN 写语句；其余数据库和只读语句都走 runReadonly。
   */
  runExplain?(database: string, explainSql: string, maxRows: number): Promise<ResultSet>
  /**
   * 打开查询会话。readonly 为 true 时在数据库层面把会话设为只读（只读连接的第二层保护）：
   * SQLite 用 PRAGMA query_only，MySQL 用 SET SESSION TRANSACTION READ ONLY，PostgreSQL 用 default_transaction_read_only；
   * Doris / SelectDB 没有只读事务，Elasticsearch / Redis 没有对应机制，这几种只靠语句检查。
   */
  openSession(database?: string, opts?: SessionOptions): Promise<Session>
  /**
   * 数据导入用的独占写连接：每次新建一条连接（不占用查询会话，也不从连接池借），用完由调用方关闭。
   * 只有 SQL 类驱动提供；只读连接的拦截在 ImportService 入口（ConnectionManager.assertWritable）。
   */
  openWriter?(database: string): Promise<WriteConnection>
  /** MySQL：表的存储引擎（information_schema.TABLES.ENGINE）；其他数据库不提供，Doris / SelectDB 返回 null */
  tableEngine?(database: string, table: string): Promise<string | null>
  /** PostgreSQL：某个 schema 里的用户自定义类型名（结构对比用，只读） */
  listTypes?(database: string, schema?: string): Promise<string[]>
  defaultDatabase(): string | undefined
  close(): Promise<void>
}

export interface SessionOptions {
  readonly?: boolean
}

/** 数据导入的写连接 */
export interface WriteConnection {
  /** 是否支持多语句事务（Doris / SelectDB 为 false，只能按批提交） */
  readonly transactional: boolean
  /** 执行一条语句，值全部走参数绑定（PostgreSQL 用 $n，其余用 ?），返回影响行数 */
  run(sql: string, params?: unknown[]): Promise<number>
  /** 语句出错后判断：是连接断开（应中止导入），还是这条语句的数据错误 */
  isConnectionError(e: unknown): boolean
  /** 一批值的字节数上限（MySQL 为 max_allowed_packet 的一半）；不提供时用默认常量 */
  readonly maxBatchBytes?: number
  close(): Promise<void>
  /**
   * 硬取消：语句迟迟不返回时调用。先销毁本地套接字；再在服务端结束这条连接（MySQL 的 KILL、PostgreSQL 的
   * pg_terminate_backend），但只在核对过「确实是本次导入的那条连接」后才做（见 mysqlKillAllowed / pgTerminateAllowed），
   * 核对不上就只断开。Doris / SelectDB 一律不做服务端 KILL。未提交的事务由数据库回滚。调用后不要再 close。
   * infoPrefixes：MySQL 核对用，本次导入可能正在执行的语句开头（INSERT INTO 目标表、事务控制语句等）。
   * 返回的 Promise 在服务端终止完成（或决定不终止）后结束，不会 reject。
   */
  destroy(expect?: { infoPrefixes: string[] }): Promise<void>
}

// ---------------- 值归一化 ----------------

const MAX_BINARY_PREVIEW = 64

export function normalizeValue(v: unknown): CellValue {
  if (v === null || v === undefined) return null
  switch (typeof v) {
    case 'string':
    case 'number':
    case 'boolean':
      return v
    case 'bigint':
      return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString()
  }
  if (v instanceof Date) return isNaN(v.getTime()) ? String(v) : v.toISOString()
  if (v instanceof Uint8Array) {
    const hex = Buffer.from(v.subarray(0, MAX_BINARY_PREVIEW)).toString('hex')
    return v.length > MAX_BINARY_PREVIEW ? `0x${hex}…(${v.length} bytes)` : `0x${hex}`
  }
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export function normalizeRows(rows: unknown[][], limit: number): { rows: CellValue[][]; truncated: boolean } {
  const truncated = rows.length > limit
  const slice = truncated ? rows.slice(0, limit) : rows
  return { rows: slice.map((r) => r.map(normalizeValue)), truncated }
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const anyErr = e as Error & { code?: string; sqlMessage?: string; detail?: string; hint?: string; position?: string }
    let msg = anyErr.sqlMessage || anyErr.message || String(e)
    if (anyErr.code && !msg.includes(anyErr.code)) msg = `[${anyErr.code}] ${msg}`
    if (anyErr.detail) msg += `\n详情: ${anyErr.detail}`
    if (anyErr.hint) msg += `\n提示: ${anyErr.hint}`
    if (anyErr.position) msg += `\n位置: 第 ${anyErr.position} 个字符`
    return msg
  }
  return String(e)
}

// ---------------- SQL 生成（表数据浏览与编辑） ----------------

export function qualifiedName(dialect: SqlDialect, ref: Pick<TableRef, 'database' | 'schema' | 'table'>): string {
  const q = (s: string) => quoteIdent(dialect, s)
  if (dialect === 'mysql') return `${q(ref.database)}.${q(ref.table)}`
  if (dialect === 'postgres') return `${q(ref.schema || 'public')}.${q(ref.table)}`
  return q(ref.table)
}

export const SQLITE_ROWID = '__rowid__'

export function buildSelect(dialect: SqlDialect, req: TableDataRequest, withRowId: boolean): { sql: string; countSql: string } {
  const from = qualifiedName(dialect, req.ref)
  const where = req.where?.trim() ? ` WHERE ${req.where.trim()}` : ''
  const order = req.orderBy ? ` ORDER BY ${quoteIdent(dialect, req.orderBy)} ${req.orderDir === 'DESC' ? 'DESC' : 'ASC'}` : ''
  const cols = withRowId ? `rowid AS ${quoteIdent(dialect, SQLITE_ROWID)}, *` : '*'
  const sql = `SELECT ${cols} FROM ${from}${where}${order} LIMIT ${Math.max(1, Math.floor(req.limit))} OFFSET ${Math.max(0, Math.floor(req.offset))}`
  const countSql = `SELECT COUNT(*) FROM ${from}${where}`
  return { sql, countSql }
}

export function buildChangeStatements(
  dialect: SqlDialect,
  ref: TableRef,
  changes: RowChange[]
): Array<{ sql: string; params: unknown[]; expectOne: boolean }> {
  const from = qualifiedName(dialect, ref)
  const q = (s: string) => quoteIdent(dialect, s)
  const keyName = (k: string) => (dialect === 'sqlite' && k === SQLITE_ROWID ? 'rowid' : q(k))
  return changes.map((ch) => {
    const params: unknown[] = []
    const p = (v: CellValue) => {
      params.push(v)
      return dialect === 'postgres' ? `$${params.length}` : '?'
    }
    const whereKey = (key: Record<string, CellValue>) => {
      const parts = Object.entries(key).map(([k, v]) => (v === null ? `${keyName(k)} IS NULL` : `${keyName(k)} = ${p(v)}`))
      if (parts.length === 0) throw new Error('缺少主键，无法定位要修改的行')
      return parts.join(' AND ')
    }
    if (ch.type === 'update') {
      const sets = Object.entries(ch.values).map(([k, v]) => `${q(k)} = ${p(v)}`)
      if (sets.length === 0) throw new Error('没有需要更新的列')
      const setSql = sets.join(', ')
      return { sql: `UPDATE ${from} SET ${setSql} WHERE ${whereKey(ch.key)}`, params, expectOne: true }
    }
    if (ch.type === 'delete') {
      return { sql: `DELETE FROM ${from} WHERE ${whereKey(ch.key)}`, params, expectOne: true }
    }
    const entries = Object.entries(ch.values)
    if (entries.length === 0) {
      return {
        sql: dialect === 'mysql' ? `INSERT INTO ${from} () VALUES ()` : `INSERT INTO ${from} DEFAULT VALUES`,
        params,
        expectOne: true
      }
    }
    const cols = entries.map(([k]) => q(k)).join(', ')
    const vals = entries.map(([, v]) => p(v)).join(', ')
    return { sql: `INSERT INTO ${from} (${cols}) VALUES (${vals})`, params, expectOne: true }
  })
}

/** MySQL / PostgreSQL / SQLite / Doris 共用的表浏览与编辑实现 */
export abstract class SqlDriver implements Driver {
  abstract readonly type: DbType
  abstract readonly dialect: SqlDialect

  abstract serverVersion(): Promise<string>
  abstract listDatabases(): Promise<string[]>
  abstract listSchemas(database: string): Promise<string[]>
  abstract listObjects(database: string, schema?: string): Promise<DbObject[]>
  abstract describeTable(database: string, schema: string | undefined, table: string): Promise<TableDetail>
  abstract schemaSnapshot(database: string): Promise<SchemaSnapshot>
  abstract runReadonly(database: string, text: string, maxRows: number): Promise<ResultSet>
  abstract openSession(database?: string, opts?: SessionOptions): Promise<Session>
  abstract openWriter(database: string): Promise<WriteConnection>
  abstract defaultDatabase(): string | undefined
  abstract close(): Promise<void>
  /** 运行一条已生成好的 SELECT（表数据浏览） */
  abstract selectRows(database: string, sql: string, params: unknown[]): Promise<ResultSet>
  abstract countRows(database: string, sql: string): Promise<number>
  /** 在一个事务中执行多条带参数的写语句 */
  abstract runInTransaction(database: string, statements: Array<{ sql: string; params: unknown[]; expectOne?: boolean }>): Promise<number>

  /** 不支持行级编辑时返回原因（例如 Doris 没有多语句事务） */
  protected rowEditingUnsupported(): string | undefined {
    return undefined
  }

  checkReadonly(text: string): ReadonlyCheck {
    return checkReadonlySql(text, this.dialect)
  }

  async tableData(req: TableDataRequest): Promise<TableDataResponse> {
    const detail = await this.describeTable(req.ref.database, req.ref.schema, req.ref.table)
    let keyColumns = detail.type === 'table' ? detail.primaryKey : []
    let readonlyReason: string | undefined
    const unsupported = this.rowEditingUnsupported()
    if (unsupported) {
      keyColumns = []
      readonlyReason = unsupported
    }
    const useRowId = this.type === 'sqlite' && detail.type === 'table' && keyColumns.length === 0
    if (useRowId) keyColumns = [SQLITE_ROWID]
    if (!readonlyReason && keyColumns.length === 0) {
      readonlyReason = detail.type === 'view' ? '视图为只读。' : '这张表没有主键，无法安全地定位行，数据为只读。'
    }
    const { sql } = buildSelect(this.dialect, req, useRowId)
    const resultSet = await this.selectRows(req.ref.database, sql, [])
    return { resultSet, keyColumns, hiddenColumns: useRowId ? [SQLITE_ROWID] : undefined, readonlyReason, sql }
  }

  async tableCount(req: TableDataRequest): Promise<number> {
    return this.countRows(req.ref.database, buildSelect(this.dialect, req, false).countSql)
  }

  async applyChanges(ref: TableRef, changes: RowChange[]): Promise<number> {
    const unsupported = this.rowEditingUnsupported()
    if (unsupported) throw new Error(unsupported)
    return this.runInTransaction(ref.database, buildChangeStatements(this.dialect, ref, changes))
  }

  async dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void> {
    const name = qualifiedName(this.dialect, ref)
    let sql: string
    if (action === 'drop') sql = `DROP ${objectType === 'view' ? 'VIEW' : 'TABLE'} ${name}`
    else sql = this.dialect === 'sqlite' ? `DELETE FROM ${name}` : `TRUNCATE TABLE ${name}`
    const session = await this.openSession(ref.database)
    try {
      const [r] = await session.execute(sql, 1)
      if (r?.kind === 'error') throw new Error(r.error)
    } finally {
      await session.close()
    }
  }
}
