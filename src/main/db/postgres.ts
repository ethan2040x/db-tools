import pg from 'pg'
import { randomBytes } from 'node:crypto'
import type {
  CheckConstraintInfo,
  ColumnInfo,
  ConnectionInput,
  DbObject,
  ForeignKeyAction,
  ForeignKeyInfo,
  IndexInfo,
  ResultSet,
  SchemaSnapshot,
  StatementResult,
  TableDetail
} from '@shared/types'
import { quoteIdent, splitStatements } from '@shared/sql'
import { SqlDriver, type Session, type SessionOptions, type WriteConnection, errorMessage, normalizeRows } from './driver'

const READONLY_TIMEOUT_MS = 30_000

// 日期/时间类型保持数据库原样的字符串，避免时区换算造成误解
const RAW_TEXT_OIDS = new Set([1082, 1083, 1114, 1184, 1266, 1186])
const typeParsers = {
  getTypeParser: ((oid: number, format?: string) =>
    RAW_TEXT_OIDS.has(oid) ? (v: string) => v : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser
}

const SYSTEM_SCHEMA_FILTER = `n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'`

interface ArrayQueryResult {
  rows: unknown[][]
  fields: Array<{ name: string; dataTypeID: number }>
  rowCount: number | null
  command: string
}

type Queryable = pg.Pool | pg.PoolClient | pg.Client

async function arrayQuery(conn: Queryable, text: string, extended = false): Promise<ArrayQueryResult> {
  const config = { text, rowMode: 'array', ...(extended ? { queryMode: 'extended' } : {}) } as pg.QueryArrayConfig
  return (await conn.query(config)) as unknown as ArrayQueryResult
}

class TypeNames {
  private map: Map<number, string> | undefined
  private loading: Promise<void> | undefined
  constructor(private readonly pool: pg.Pool) {}
  async resolve(fields: Array<{ dataTypeID: number }>): Promise<(string | undefined)[]> {
    if (!this.map) {
      this.loading ??= this.pool
        .query<{ oid: number; typname: string }>('SELECT oid::int AS oid, typname FROM pg_type')
        .then((r) => {
          this.map = new Map(r.rows.map((x) => [x.oid, x.typname]))
        })
        .catch(() => {
          this.map = new Map()
        })
      await this.loading
    }
    return fields.map((f) => this.map?.get(f.dataTypeID))
  }
}

async function toResultSet(res: ArrayQueryResult, limit: number, types: TypeNames): Promise<ResultSet> {
  const { rows, truncated } = normalizeRows(res.rows, limit)
  const typeNames = await types.resolve(res.fields)
  return { columns: res.fields.map((f, i) => ({ name: f.name, type: typeNames[i] })), rows, truncated }
}

/** 只读连接：会话默认只读事务，之后的每条语句（含自动提交）写入都会被 PostgreSQL 拒绝 */
async function makeReadonly(client: pg.Client): Promise<void> {
  await client.query('SET default_transaction_read_only = on')
}

class PgSession implements Session {
  constructor(
    private client: pg.Client,
    private readonly driver: PostgresDriver,
    public database: string | undefined,
    private readonly readonly = false
  ) {}

  async execute(sql: string, rowLimit: number): Promise<StatementResult[]> {
    const results: StatementResult[] = []
    const types = this.driver.typeNames(this.database ?? this.driver.defaultDb)
    for (const stmt of splitStatements(sql, 'postgres')) {
      const started = performance.now()
      try {
        // 只读会话：每条语句单独放进 BEGIN READ ONLY … ROLLBACK，并且一律用扩展协议（一个字符串只能有一条语句）。
        // 这样即使语句检查漏掉，夹带的 COMMIT / BEGIN READ WRITE / SET … 也会随 ROLLBACK 失效，下一条语句仍在只读事务里。
        if (this.readonly) await this.client.query('BEGIN READ ONLY')
        let res: ArrayQueryResult
        try {
          res = await arrayQuery(this.client, stmt.sql, this.readonly)
        } finally {
          if (this.readonly) await this.client.query('ROLLBACK').catch(() => undefined)
        }
        const durationMs = performance.now() - started
        if (res.fields && res.fields.length > 0) {
          results.push({ sql: stmt.sql, kind: 'rows', resultSet: await toResultSet(res, rowLimit, types), durationMs })
        } else {
          results.push({ sql: stmt.sql, kind: 'ok', affectedRows: res.rowCount ?? 0, durationMs })
        }
      } catch (e) {
        results.push({ sql: stmt.sql, kind: 'error', error: errorMessage(e), durationMs: performance.now() - started })
        break
      }
    }
    return results
  }

  async cancel(): Promise<void> {
    const pid = (this.client as unknown as { processID: number | null }).processID
    if (pid) await this.driver.pool(this.database ?? this.driver.defaultDb).query('SELECT pg_cancel_backend($1)', [pid])
  }

  async useDatabase(db: string): Promise<void> {
    if (db === this.database) return
    const next = this.driver.newClient(db)
    await next.connect()
    if (this.readonly) {
      try {
        await makeReadonly(next)
      } catch (e) {
        await next.end().catch(() => undefined)
        throw e
      }
    }
    await this.client.end().catch(() => undefined)
    this.client = next
    this.database = db
  }

  async close(): Promise<void> {
    await this.client.end().catch(() => undefined)
  }
}

export class PostgresDriver extends SqlDriver {
  readonly type = 'postgres' as const
  readonly dialect = 'postgres' as const
  readonly defaultDb: string
  private pools = new Map<string, pg.Pool>()
  private types = new Map<string, TypeNames>()

  constructor(private cfg: ConnectionInput) {
    super()
    this.defaultDb = cfg.database || 'postgres'
  }

  defaultDatabase(): string {
    return this.defaultDb
  }

  private clientConfig(database: string): pg.ClientConfig {
    return {
      host: this.cfg.host || '127.0.0.1',
      port: this.cfg.port || 5432,
      user: this.cfg.user || undefined,
      password: this.cfg.password || undefined,
      database,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10_000,
      application_name: 'AI DB Tools',
      types: typeParsers
    }
  }

  pool(database: string): pg.Pool {
    let p = this.pools.get(database)
    if (!p) {
      p = new pg.Pool({ ...this.clientConfig(database), max: 5, idleTimeoutMillis: 60_000 })
      p.on('error', () => undefined) // 空闲连接断开时不让进程崩溃
      this.pools.set(database, p)
    }
    return p
  }

  typeNames(database: string): TypeNames {
    let t = this.types.get(database)
    if (!t) {
      t = new TypeNames(this.pool(database))
      this.types.set(database, t)
    }
    return t
  }

  newClient(database: string): pg.Client {
    const c = new pg.Client(this.clientConfig(database))
    c.on('error', () => undefined)
    return c
  }

  private versionNums = new Map<string, Promise<number>>()

  /** server_version_num（如 170011）；按版本决定查询里能用哪些系统表列。读取失败时下次再试 */
  versionNum(database: string): Promise<number> {
    let p = this.versionNums.get(database)
    if (!p) {
      p = this.pool(database)
        .query<{ v: string }>("SELECT current_setting('server_version_num') AS v")
        .then((r) => Number(r.rows[0]?.v) || 0)
      p.catch(() => this.versionNums.delete(database))
      this.versionNums.set(database, p)
    }
    return p
  }

  /** 结构对比用：某个 schema 里的用户自定义类型名（枚举、域、范围、独立的复合类型），只读 */
  async listTypes(database: string, schema = 'public'): Promise<string[]> {
    const r = await this.pool(database).query<{ name: string }>(
      `SELECT t.typname AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        LEFT JOIN pg_class c ON c.oid = t.typrelid
        WHERE n.nspname = $1 AND t.typelem = 0 AND (t.typtype IN ('e', 'd', 'r', 'm') OR (t.typtype = 'c' AND c.relkind = 'c'))
        ORDER BY t.typname`,
      [schema]
    )
    return r.rows.map((x) => x.name)
  }

  async serverVersion(): Promise<string> {
    const r = await this.pool(this.defaultDb).query<{ v: string }>("SELECT current_setting('server_version') AS v")
    return `PostgreSQL ${r.rows[0]?.v ?? ''}`
  }

  async listDatabases(): Promise<string[]> {
    const r = await this.pool(this.defaultDb).query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname'
    )
    return r.rows.map((x) => x.datname)
  }

  async listSchemas(database: string): Promise<string[]> {
    const r = await this.pool(database).query<{ nspname: string }>(
      `SELECT n.nspname FROM pg_namespace n WHERE ${SYSTEM_SCHEMA_FILTER} ORDER BY n.nspname = 'public' DESC, n.nspname`
    )
    return r.rows.map((x) => x.nspname)
  }

  async listObjects(database: string, schema = 'public'): Promise<DbObject[]> {
    const r = await this.pool(database).query<{ name: string; kind: string; comment: string | null }>(
      `SELECT c.relname AS name, c.relkind AS kind, obj_description(c.oid, 'pg_class') AS comment
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        ORDER BY c.relname`,
      [schema]
    )
    return r.rows.map((x) => ({
      name: x.name,
      type: x.kind === 'v' || x.kind === 'm' ? 'view' : 'table',
      comment: x.comment ?? undefined
    }))
  }

  async describeTable(database: string, schema = 'public', table: string): Promise<TableDetail> {
    const pool = this.pool(database)
    const qualified = `${quoteIdent('postgres', schema)}.${quoteIdent('postgres', table)}`
    const rel = await pool.query<{ oid: number; kind: string; comment: string | null }>(
      `SELECT c.oid::int AS oid, c.relkind AS kind, obj_description(c.oid, 'pg_class') AS comment
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table]
    )
    if (rel.rows.length === 0) throw new Error(`表 ${schema}.${table} 不存在`)
    const { oid, kind, comment } = rel.rows[0]
    const isView = kind === 'v' || kind === 'm'

    const [cols, idx, fks, cons] = await Promise.all([
      pool.query<{
        name: string
        type: string
        notnull: boolean
        def: string | null
        identity: string
        generated: string
        comment: string | null
        pk: boolean
        typschema: string | null
        typname: string | null
      }>(pgColumnsSql(await this.versionNum(database)), [oid]),
      pool.query<{
        name: string
        unique: boolean
        primary: boolean
        cols: (string | null)[]
        def: string
        constraint: boolean
        method: string | null
        pred: string | null
      }>(
        `SELECT i.relname AS name, ix.indisunique AS unique, ix.indisprimary AS primary,
                am.amname AS method, pg_get_expr(ix.indpred, ix.indrelid) AS pred,
                ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord)
                        LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
                       ORDER BY k.ord)::text[] AS cols,
                pg_get_indexdef(ix.indexrelid) AS def,
                EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = ix.indexrelid) AS constraint
           FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid LEFT JOIN pg_am am ON am.oid = i.relam
          WHERE ix.indrelid = $1 ORDER BY ix.indisprimary DESC, i.relname`,
        [oid]
      ),
      pool.query<{
        name: string
        cols: string[]
        reftable: string
        refcols: string[]
        refschema: string
        refname: string
        deltype: string
        updtype: string
      }>(
        `SELECT c.conname AS name, rn.nspname AS refschema, rc.relname AS refname,
                c.confdeltype AS deltype, c.confupdtype AS updtype,
                ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, o)
                        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o)::text[] AS cols,
                c.confrelid::regclass::text AS reftable,
                ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, o)
                        JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o)::text[] AS refcols
           FROM pg_constraint c
           JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
          WHERE c.conrelid = $1 AND c.contype = 'f' ORDER BY c.conname`,
        [oid]
      ),
      pool.query<{ name: string; def: string; type: string }>(
        `SELECT conname AS name, pg_get_constraintdef(oid) AS def, contype AS type FROM pg_constraint
          WHERE conrelid = $1 ORDER BY contype = 'p' DESC, conname`,
        [oid]
      )
    ])

    const columns: ColumnInfo[] = cols.rows.map((c) => {
      const col: ColumnInfo = {
        name: c.name,
        dataType: c.type,
        nullable: !c.notnull,
        defaultValue: c.def,
        isPrimaryKey: c.pk,
        autoIncrement: c.identity === 'a' || c.identity === 'd' || /^nextval\(/.test(c.def ?? ''),
        comment: c.comment ?? undefined
      }
      if (c.identity === 'a') col.identity = 'always'
      else if (c.identity === 'd') col.identity = 'by-default'
      // 生成列：pg_attrdef 里存的是生成表达式
      if (c.generated === 's' && c.def !== null) col.generated = { expression: c.def, stored: true }
      // 用户自定义类型（枚举、域等）：记下所在 schema，结构对比据此去掉本侧 schema 的限定、生成脚本时改写成目标 schema
      if (c.typschema && c.typname && c.typschema !== 'pg_catalog' && c.typschema !== 'information_schema') {
        col.typeSchema = c.typschema
        col.typeName = c.typname
      }
      return col
    })
    const indexes: IndexInfo[] = idx.rows.map((i) => ({
      name: i.name,
      columns: i.cols.map((c) => c ?? '(表达式)'),
      unique: i.unique,
      primary: i.primary,
      method: i.method ?? undefined,
      definition: i.def,
      where: i.pred ?? undefined,
      constraint: i.constraint
    }))
    const foreignKeys: ForeignKeyInfo[] = fks.rows.map((f) => ({
      name: f.name,
      columns: f.cols,
      refTable: f.reftable,
      refColumns: f.refcols,
      refSchema: f.refschema,
      refTableName: f.refname,
      onDelete: PG_FK_ACTION[f.deltype],
      onUpdate: PG_FK_ACTION[f.updtype]
    }))
    const checks: CheckConstraintInfo[] = cons.rows.filter((c) => c.type === 'c').map((c) => ({ name: c.name, definition: c.def }))

    let ddl: string
    if (isView) {
      const v = await pool.query<{ def: string }>('SELECT pg_get_viewdef($1::oid, true) AS def', [oid])
      ddl = `CREATE ${kind === 'm' ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW'} ${qualified} AS\n${v.rows[0]?.def ?? ''}`
    } else {
      const lines = columns.map((c) => {
        let line = `  ${quoteIdent('postgres', c.name)} ${c.dataType}`
        const identity = cols.rows.find((x) => x.name === c.name)?.identity
        if (identity === 'a') line += ' GENERATED ALWAYS AS IDENTITY'
        else if (identity === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY'
        else if (c.defaultValue !== null) line += ` DEFAULT ${c.defaultValue}`
        if (!c.nullable) line += ' NOT NULL'
        return line
      })
      for (const c of cons.rows) lines.push(`  CONSTRAINT ${quoteIdent('postgres', c.name)} ${c.def}`)
      ddl = `CREATE TABLE ${qualified} (\n${lines.join(',\n')}\n);`
      for (const i of idx.rows) if (!i.constraint) ddl += `\n${i.def};`
    }
    if (comment) ddl += `\nCOMMENT ON ${isView ? 'VIEW' : 'TABLE'} ${qualified} IS ${literal(comment)};`
    for (const c of columns) {
      if (c.comment) ddl += `\nCOMMENT ON COLUMN ${qualified}.${quoteIdent('postgres', c.name)} IS ${literal(c.comment)};`
    }

    return {
      name: table,
      type: isView ? 'view' : 'table',
      columns,
      indexes,
      foreignKeys,
      primaryKey: indexes.find((i) => i.primary)?.columns ?? [],
      ddl,
      comment: comment ?? undefined,
      checks
    }
  }

  async schemaSnapshot(database: string): Promise<SchemaSnapshot> {
    const r = await this.pool(database).query<{
      schema: string
      name: string
      kind: string
      comment: string | null
      col: string
      type: string
      notnull: boolean
      ccomment: string | null
      pk: boolean
    }>(
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, obj_description(c.oid, 'pg_class') AS comment,
              a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
              col_description(c.oid, a.attnum) AS ccomment,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS pk
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${SYSTEM_SCHEMA_FILTER}
        ORDER BY n.nspname, c.relname, a.attnum`
    )
    const tables = new Map<string, SchemaSnapshot['tables'][number]>()
    for (const row of r.rows) {
      const key = `${row.schema}.${row.name}`
      let t = tables.get(key)
      if (!t) {
        t = {
          schema: row.schema,
          name: row.name,
          type: row.kind === 'v' || row.kind === 'm' ? 'view' : 'table',
          comment: row.comment ?? undefined,
          columns: []
        }
        tables.set(key, t)
      }
      t.columns.push({ name: row.col, type: row.type, pk: row.pk, nullable: !row.notnull, comment: row.ccomment ?? undefined })
    }
    return { database, tables: [...tables.values()] }
  }

  async selectRows(database: string, sql: string, params: unknown[]): Promise<ResultSet> {
    // 扩展协议：表数据页的筛选条件里塞不进第二条语句（values 为空数组时 pg 默认走简单协议）
    const res = (await this.pool(database).query({ text: sql, values: params, rowMode: 'array', queryMode: 'extended' } as pg.QueryArrayConfig)) as unknown as ArrayQueryResult
    return toResultSet(res, Number.MAX_SAFE_INTEGER, this.typeNames(database))
  }

  async countRows(database: string, sql: string): Promise<number> {
    const res = await arrayQuery(this.pool(database), sql, true)
    return Number(res.rows[0]?.[0] ?? 0)
  }

  async runInTransaction(
    database: string,
    statements: Array<{ sql: string; params: unknown[]; expectOne?: boolean }>
  ): Promise<number> {
    const client = await this.pool(database).connect()
    let affected = 0
    try {
      await client.query('BEGIN')
      for (const s of statements) {
        const res = await client.query(s.sql, s.params)
        const n = res.rowCount ?? 0
        if (s.expectOne && n !== 1) throw new Error(`预期影响 1 行，实际影响 ${n} 行，已回滚。\n${s.sql}`)
        affected += n
      }
      await client.query('COMMIT')
      return affected
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw e
    } finally {
      client.release()
    }
  }

  async runReadonly(database: string, sql: string, maxRows: number): Promise<ResultSet> {
    const db = database || this.defaultDb
    const client = await this.pool(db).connect()
    try {
      // 只读事务 + 扩展协议（拒绝一个字符串里塞多条语句）+ 语句超时
      await client.query('BEGIN READ ONLY')
      await client.query(`SET LOCAL statement_timeout = ${READONLY_TIMEOUT_MS}`)
      try {
        const res = await arrayQuery(client, sql, true)
        return await toResultSet(res, maxRows, this.typeNames(db))
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
      }
    } finally {
      client.release()
    }
  }

  async openSession(database?: string, opts?: SessionOptions): Promise<Session> {
    const db = database || this.defaultDb
    const client = this.newClient(db)
    await client.connect()
    if (opts?.readonly) {
      try {
        await makeReadonly(client)
      } catch (e) {
        await client.end().catch(() => undefined)
        throw e
      }
    }
    return new PgSession(client, this, db, !!opts?.readonly)
  }

  /** 数据导入：新建一条独立连接；带参数的语句走扩展协议 */
  async openWriter(database: string): Promise<WriteConnection> {
    const db = database || this.defaultDb
    const client = this.newClient(db)
    await client.connect()
    // 本次导入专属的 application_name：硬取消时核对 pg_stat_activity，确认终止的是这条连接
    const marker = `dbtools-import-${randomBytes(8).toString('hex')}`
    let user = ''
    try {
      await client.query(`SET application_name = '${marker}'`)
      user = String((await client.query<{ u: string }>('SELECT session_user AS u')).rows[0]?.u ?? '')
    } catch (e) {
      await client.end().catch(() => undefined)
      throw e
    }
    return {
      transactional: true,
      async run(sql: string, params: unknown[] = []): Promise<number> {
        const res = await client.query({ text: sql, values: params })
        return res.rowCount ?? 0
      },
      isConnectionError: isPgConnectionError,
      async close(): Promise<void> {
        await client.end().catch(() => undefined)
      },
      destroy: async () => {
        const pid = (client as unknown as { processID: number | null }).processID
        ;(client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy()
        if (!pid) return
        // 服务端：核对这个 pid 是本次导入的连接（同一账号、专属 application_name）后再终止，
        // 等锁中的语句不会在锁释放后继续执行，未提交的事务回滚；核对不上只断开
        const pool = this.pool(db)
        try {
          const r = await pool.query<PgActivityRow>('SELECT pid, usename, application_name FROM pg_stat_activity WHERE pid = $1', [pid])
          if (pgTerminateAllowed(r.rows[0], { pid, user, appName: marker })) await pool.query('SELECT pg_terminate_backend($1)', [pid])
        } catch {
          /* 核对或终止失败：只断开 */
        }
      }
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => undefined)))
    this.pools.clear()
    this.types.clear()
    this.versionNums.clear()
  }
}

interface PgActivityRow {
  pid?: unknown
  usename?: unknown
  application_name?: unknown
}

/** 硬取消前的核对：pg_stat_activity 里这个 pid 的账号是导入用的账号，application_name 是本次导入建连接时设的专属标记 */
export function pgTerminateAllowed(row: PgActivityRow | undefined, expect: { pid: number; user: string; appName: string }): boolean {
  if (!row || !expect.user || !expect.appName) return false
  return Number(row.pid) === expect.pid && String(row.usename ?? '') === expect.user && String(row.application_name ?? '') === expect.appName
}

/**
 * 导入时判断是不是连接层面的错误（应中止，不再逐行重试）：
 * 没有 severity（客户端已关闭、套接字断开等）、severity 为 FATAL / PANIC，或 SQLSTATE 属于 08（连接异常）、57P（管理员关闭等）。
 */
export function isPgConnectionError(e: unknown): boolean {
  const err = e as { severity?: string; code?: string } | null
  if (!err?.severity) return true
  if (err.severity === 'FATAL' || err.severity === 'PANIC') return true
  const code = String(err.code ?? '')
  return code.startsWith('08') || code.startsWith('57P')
}

/** pg_constraint.confdeltype / confupdtype 的取值 */
const PG_FK_ACTION: Record<string, ForeignKeyAction | undefined> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT'
}

/**
 * describeTable 的列查询。按服务器版本拼：attidentity 从 PostgreSQL 10 起才有，attgenerated 从 12 起才有，
 * 老版本上用常量代替，避免 42703（列不存在）让表结构页、AI 的 describe_table、导入等全部失败。
 * 用户自定义类型取元素类型（数组）所在的 schema 和类型名。
 */
export function pgColumnsSql(versionNum: number): string {
  const identity = versionNum >= 100000 ? 'a.attidentity' : "''::\"char\""
  const generated = versionNum >= 120000 ? 'a.attgenerated' : "''::\"char\""
  return `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
                pg_get_expr(d.adbin, d.adrelid) AS def, ${identity} AS identity, ${generated} AS generated,
                col_description(a.attrelid, a.attnum) AS comment,
                EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary
                         AND a.attnum = ANY(i.indkey)) AS pk,
                tn.nspname AS typschema, et.typname AS typname
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           LEFT JOIN pg_type ty ON ty.oid = a.atttypid
           LEFT JOIN pg_type et ON et.oid = CASE WHEN ty.typelem <> 0 AND ty.typlen = -1 THEN ty.typelem ELSE ty.oid END
           LEFT JOIN pg_namespace tn ON tn.oid = et.typnamespace
          WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`
}

function literal(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}
