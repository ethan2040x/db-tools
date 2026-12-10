import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import type {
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

const MAIN_DB = 'main'

function open(path: string, readOnly = false): DatabaseSync {
  if (readOnly && !existsSync(path)) throw new Error(`SQLite 文件不存在: ${path}`)
  const db = new DatabaseSync(path, { readOnly })
  db.exec('PRAGMA busy_timeout = 5000')
  if (!readOnly) db.exec('PRAGMA foreign_keys = ON')
  return db
}

/** 执行一条已编译语句：有结果列则取行（带上限），否则执行并返回影响行数 */
function runStatement(stmt: StatementSync, params: unknown[], rowLimit: number): { rs?: ResultSet; changes?: number } {
  const cols = stmt.columns()
  if (cols.length > 0) {
    stmt.setReturnArrays(true)
    stmt.setReadBigInts(true)
    const raw: unknown[][] = []
    for (const row of stmt.iterate(...(params as never[]))) {
      raw.push(row as unknown as unknown[])
      if (raw.length > rowLimit) break
    }
    const { rows, truncated } = normalizeRows(raw, rowLimit)
    return {
      rs: { columns: cols.map((c) => ({ name: c.name, type: c.type ?? undefined })), rows, truncated }
    }
  }
  const res = stmt.run(...(params as never[]))
  return { changes: Number(res.changes) }
}

function sqliteFkAction(v: string | undefined): ForeignKeyAction | undefined {
  const s = String(v ?? '').toUpperCase()
  return s === 'NO ACTION' || s === 'RESTRICT' || s === 'CASCADE' || s === 'SET NULL' || s === 'SET DEFAULT' ? s : undefined
}

class SqliteSession implements Session {
  readonly database = MAIN_DB
  constructor(
    private db: DatabaseSync,
    private readonly readonly = false
  ) {}

  async execute(sql: string, rowLimit: number): Promise<StatementResult[]> {
    const results: StatementResult[] = []
    for (const s of splitStatements(sql, 'sqlite')) {
      const started = performance.now()
      try {
        // 只读会话：每条语句前重新打开 query_only，即使语句检查漏掉、前一条把它关掉，下一条仍是只读
        if (this.readonly) this.db.exec('PRAGMA query_only = ON')
        const { rs, changes } = runStatement(this.db.prepare(s.sql), [], rowLimit)
        const durationMs = performance.now() - started
        results.push(
          rs ? { sql: s.sql, kind: 'rows', resultSet: rs, durationMs } : { sql: s.sql, kind: 'ok', affectedRows: changes, durationMs }
        )
      } catch (e) {
        results.push({ sql: s.sql, kind: 'error', error: errorMessage(e), durationMs: performance.now() - started })
        break
      }
    }
    return results
  }

  async cancel(): Promise<void> {
    throw new Error('SQLite 查询在本地同步执行，暂不支持中途取消')
  }

  async useDatabase(): Promise<void> {
    /* SQLite 只有一个 main 库 */
  }

  async close(): Promise<void> {
    if (this.db.isOpen) this.db.close()
  }
}

export class SqliteDriver extends SqlDriver {
  readonly type = 'sqlite' as const
  readonly dialect = 'sqlite' as const
  private db: DatabaseSync
  private ro: DatabaseSync | undefined

  constructor(private cfg: ConnectionInput) {
    super()
    if (!cfg.filePath) throw new Error('请选择 SQLite 数据库文件')
    this.db = open(cfg.filePath)
  }

  defaultDatabase(): string {
    return MAIN_DB
  }

  private readonlyDb(): DatabaseSync {
    if (!this.ro || !this.ro.isOpen) {
      this.ro = open(this.cfg.filePath!, true)
      this.ro.exec('PRAGMA query_only = ON')
    }
    return this.ro
  }

  private all<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  async serverVersion(): Promise<string> {
    const r = this.all<{ v: string }>('SELECT sqlite_version() AS v')
    return `SQLite ${r[0]?.v ?? ''}`
  }

  async listDatabases(): Promise<string[]> {
    return [MAIN_DB]
  }

  async listSchemas(): Promise<string[]> {
    return []
  }

  async listObjects(): Promise<DbObject[]> {
    const rows = this.all<{ name: string; type: string }>(
      `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`
    )
    return rows.map((r) => ({ name: r.name, type: r.type === 'view' ? 'view' : 'table' }))
  }

  async describeTable(_database: string, _schema: string | undefined, table: string): Promise<TableDetail> {
    const master = this.all<{ type: string; sql: string | null }>(
      `SELECT type, sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')`,
      table
    )
    if (master.length === 0) throw new Error(`表 ${table} 不存在`)
    const q = quoteIdent('sqlite', table)
    const info = this.all<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>(
      `PRAGMA table_info(${q})`
    )
    const pkCols = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)
    const columns: ColumnInfo[] = info.map((c) => ({
      name: c.name,
      dataType: c.type || 'ANY',
      nullable: c.notnull === 0 && c.pk === 0,
      defaultValue: c.dflt_value,
      isPrimaryKey: c.pk > 0,
      autoIncrement: pkCols.length === 1 && c.pk === 1 && /^integer$/i.test(c.type)
    }))

    const indexes: IndexInfo[] = []
    const indexSql = new Map(
      this.all<{ name: string; sql: string | null }>(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`, table).map(
        (r) => [r.name, r.sql]
      )
    )
    for (const idx of this.all<{ name: string; unique: number; origin: string }>(`PRAGMA index_list(${q})`)) {
      const cols = this.all<{ name: string | null }>(`PRAGMA index_info(${quoteIdent('sqlite', idx.name)})`)
      indexes.push({
        name: idx.name,
        columns: cols.map((c) => c.name ?? '(表达式)'),
        unique: idx.unique === 1,
        primary: idx.origin === 'pk',
        // origin：c 为 CREATE INDEX；u / pk 为 UNIQUE / 主键约束自动建立（没有建索引语句）
        constraint: idx.origin !== 'c',
        definition: indexSql.get(idx.name) ?? undefined
      })
    }
    if (pkCols.length > 0 && !indexes.some((i) => i.primary)) {
      indexes.unshift({ name: 'PRIMARY KEY', columns: pkCols.map((c) => c.name), unique: true, primary: true })
    }

    const fkMap = new Map<number, ForeignKeyInfo>()
    for (const fk of this.all<{ id: number; table: string; from: string; to: string | null; on_update: string; on_delete: string }>(
      `PRAGMA foreign_key_list(${q})`
    )) {
      const item = fkMap.get(fk.id) ?? {
        name: `fk_${table}_${fk.id}`,
        columns: [],
        refTable: fk.table,
        refColumns: [],
        refTableName: fk.table,
        onDelete: sqliteFkAction(fk.on_delete),
        onUpdate: sqliteFkAction(fk.on_update)
      }
      item.columns.push(fk.from)
      item.refColumns.push(fk.to ?? '')
      fkMap.set(fk.id, item)
    }

    const extraSql = this.all<{ sql: string }>(
      `SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL`,
      table
    )
    const ddl = [master[0].sql ?? '', ...extraSql.map((x) => x.sql)].map((s) => s.trim().replace(/;?$/, ';')).join('\n\n')

    return {
      name: table,
      type: master[0].type === 'view' ? 'view' : 'table',
      columns,
      indexes,
      foreignKeys: [...fkMap.values()],
      primaryKey: pkCols.map((c) => c.name),
      ddl
    }
  }

  async schemaSnapshot(): Promise<SchemaSnapshot> {
    const objects = await this.listObjects()
    const tables: SchemaSnapshot['tables'] = []
    for (const o of objects) {
      const info = this.all<{ name: string; type: string; notnull: number; pk: number }>(
        `PRAGMA table_info(${quoteIdent('sqlite', o.name)})`
      )
      tables.push({
        name: o.name,
        type: o.type,
        columns: info.map((c) => ({ name: c.name, type: c.type || 'ANY', pk: c.pk > 0, nullable: c.notnull === 0 }))
      })
    }
    return { database: MAIN_DB, tables }
  }

  async selectRows(_database: string, sql: string, params: unknown[]): Promise<ResultSet> {
    return runStatement(this.db.prepare(sql), params, Number.MAX_SAFE_INTEGER).rs ?? { columns: [], rows: [], truncated: false }
  }

  async countRows(_database: string, sql: string): Promise<number> {
    const row = this.db.prepare(sql).get() as Record<string, unknown> | undefined
    return Number(row ? Object.values(row)[0] : 0)
  }

  async runInTransaction(
    _database: string,
    statements: Array<{ sql: string; params: unknown[]; expectOne?: boolean }>
  ): Promise<number> {
    let affected = 0
    this.db.exec('BEGIN')
    try {
      for (const s of statements) {
        const n = Number(this.db.prepare(s.sql).run(...(s.params as never[])).changes)
        if (s.expectOne && n !== 1) throw new Error(`预期影响 1 行，实际影响 ${n} 行，已回滚。\n${s.sql}`)
        affected += n
      }
      this.db.exec('COMMIT')
      return affected
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  async runReadonly(_database: string, sql: string, maxRows: number): Promise<ResultSet> {
    const stmt = this.readonlyDb().prepare(sql)
    return runStatement(stmt, [], maxRows).rs ?? { columns: [], rows: [], truncated: false }
  }

  async openSession(_database?: string, opts?: SessionOptions): Promise<Session> {
    const db = open(this.cfg.filePath!)
    // 只读连接：连接级 query_only，任何写入都由 SQLite 本身拒绝（PRAGMA 语句会被上层只读检查拦住，用户关不掉）
    if (opts?.readonly) db.exec('PRAGMA query_only = ON')
    return new SqliteSession(db, !!opts?.readonly)
  }

  /** 数据导入：单独打开一个连接（同步执行，导入方在批与批之间让出事件循环） */
  async openWriter(): Promise<WriteConnection> {
    const db = open(this.cfg.filePath!)
    const cache = new Map<string, StatementSync>()
    return {
      transactional: true,
      async run(sql: string, params: unknown[] = []): Promise<number> {
        let stmt = cache.get(sql)
        if (!stmt) {
          if (cache.size >= 16) cache.clear()
          stmt = db.prepare(sql)
          cache.set(sql, stmt)
        }
        return Number(stmt.run(...(params as never[])).changes)
      },
      isConnectionError: () => !db.isOpen,
      async close(): Promise<void> {
        if (db.isOpen) db.close()
      },
      // SQLite 同步执行，不存在“语句执行中”的时刻可以打断；关闭连接即回滚未提交的事务
      async destroy(): Promise<void> {
        if (db.isOpen) db.close()
      }
    }
  }

  async close(): Promise<void> {
    if (this.db.isOpen) this.db.close()
    if (this.ro?.isOpen) this.ro.close()
  }
}
