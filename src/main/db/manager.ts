import type {
  ApplyChangesRequest,
  ConnectionInfo,
  ConnectionInput,
  DbObject,
  ExecuteRequest,
  ExecuteResponse,
  SchemaSnapshot,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from '@shared/types'
import { findWriteStatements, shortStatement } from '@shared/readonly'
import { sqlDialect } from '@shared/types'
import type { AppStore } from '../store'
import { buildSelect, type Driver, type Session } from './driver'
import { MysqlDriver } from './mysql'
import { PostgresDriver } from './postgres'
import { SqliteDriver } from './sqlite'
import { ElasticsearchDriver } from './elasticsearch'
import { RedisDriver } from './redis'

export function createDriver(cfg: ConnectionInput): Driver {
  switch (cfg.type) {
    case 'mysql':
    case 'doris':
    case 'selectdb':
      return new MysqlDriver(cfg)
    case 'postgres':
      return new PostgresDriver(cfg)
    case 'sqlite':
      return new SqliteDriver(cfg)
    case 'elasticsearch':
      return new ElasticsearchDriver(cfg)
    case 'redis':
      return new RedisDriver(cfg)
  }
}

interface SessionEntry {
  connectionId: string
  session: Session
  /** 会话打开时是否在数据库层面设为只读 */
  readonly: boolean
}

export class ConnectionManager {
  private drivers = new Map<string, Driver>()
  private sessions = new Map<string, SessionEntry>()
  private snapshots = new Map<string, { at: number; snap: SchemaSnapshot }>()

  constructor(private readonly store: AppStore) {}

  async test(input: ConnectionInput): Promise<string> {
    const cfg = this.store.resolveInput(input)
    const driver = createDriver(cfg)
    try {
      return await driver.serverVersion()
    } finally {
      await driver.close()
    }
  }

  driver(connectionId: string): Driver {
    let d = this.drivers.get(connectionId)
    if (!d) {
      d = createDriver(this.store.getConnectionConfig(connectionId))
      this.drivers.set(connectionId, d)
    }
    return d
  }

  isConnected(connectionId: string): boolean {
    return this.drivers.has(connectionId)
  }

  async connect(connectionId: string): Promise<string> {
    try {
      return await this.driver(connectionId).serverVersion()
    } catch (e) {
      await this.disconnect(connectionId)
      throw e
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    for (const [id, s] of this.sessions) {
      if (s.connectionId === connectionId) {
        this.sessions.delete(id)
        await s.session.close().catch(() => undefined)
      }
    }
    const d = this.drivers.get(connectionId)
    this.drivers.delete(connectionId)
    for (const key of this.snapshots.keys()) if (key.startsWith(connectionId + '::')) this.snapshots.delete(key)
    await d?.close().catch(() => undefined)
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.drivers.keys()].map((id) => this.disconnect(id)))
  }

  listDatabases(connectionId: string): Promise<string[]> {
    return this.driver(connectionId).listDatabases()
  }

  listSchemas(connectionId: string, database: string): Promise<string[]> {
    return this.driver(connectionId).listSchemas(database)
  }

  listObjects(connectionId: string, database: string, schema?: string): Promise<DbObject[]> {
    return this.driver(connectionId).listObjects(database, schema)
  }

  describeTable(ref: TableRef): Promise<TableDetail> {
    return this.driver(ref.connectionId).describeTable(ref.database, ref.schema, ref.table)
  }

  defaultDatabase(connectionId: string): string | undefined {
    return this.driver(connectionId).defaultDatabase()
  }

  /** 库结构快照，带 60 秒缓存（AI 上下文与自动补全共用） */
  async schemaSnapshot(connectionId: string, database: string, force = false): Promise<SchemaSnapshot> {
    const key = `${connectionId}::${database}`
    const cached = this.snapshots.get(key)
    if (!force && cached && Date.now() - cached.at < 60_000) return cached.snap
    const snap = await this.driver(connectionId).schemaSnapshot(database)
    this.snapshots.set(key, { at: Date.now(), snap })
    return snap
  }

  // ---------- 表数据 ----------

  async tableData(req: TableDataRequest): Promise<TableDataResponse> {
    const ro = this.readonlyConnection(req.ref.connectionId)
    if (ro) this.assertReadonlyBrowse(ro, req)
    const res = await this.driver(req.ref.connectionId).tableData(req)
    // 只读连接：不给可定位行的键列，界面据此禁止编辑；辅助列（如 rowid）仍保持隐藏
    if (ro) return { ...res, keyColumns: [], readonlyReason: `「${ro.name}」是只读连接，表数据不能编辑。`, editNote: undefined }
    return res
  }

  async tableCount(req: TableDataRequest): Promise<number> {
    const ro = this.readonlyConnection(req.ref.connectionId)
    if (ro) this.assertReadonlyBrowse(ro, req)
    return this.driver(req.ref.connectionId).tableCount(req)
  }

  async applyChanges(req: ApplyChangesRequest): Promise<number> {
    this.assertWritable(req.ref.connectionId, '修改表数据')
    return this.driver(req.ref.connectionId).applyChanges(req.ref, req.changes)
  }

  /** 删除或清空表（由界面上的确认对话框把关） */
  async dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void> {
    this.assertWritable(ref.connectionId, action === 'drop' ? '删除对象' : '清空数据')
    await this.driver(ref.connectionId).dropOrTruncate(ref, action, objectType)
    this.snapshots.delete(`${ref.connectionId}::${ref.database}`)
  }

  // ---------- 只读连接 ----------

  /** 连接设为只读时返回其信息；每次从已保存的配置读取，修改设置后立即生效 */
  private readonlyConnection(connectionId: string): ConnectionInfo | undefined {
    const c = this.store.getConnection(connectionId)
    return c?.readonly ? c : undefined
  }

  /**
   * 表数据浏览会把用户写的筛选条件原样拼进 SQL：只读连接上先用驱动的 checkReadonly 检查拼好的查询和计数语句。
   * Elasticsearch（筛选条件放进 _search 请求体的 query_string）和 Redis（筛选条件只作为 SCAN 的匹配模式）不拼 SQL，不需要检查。
   */
  private assertReadonlyBrowse(ro: ConnectionInfo, req: TableDataRequest): void {
    const driver = this.driver(req.ref.connectionId)
    const dialect = sqlDialect(driver.type)
    if (!dialect) return
    const { sql, countSql } = buildSelect(dialect, req, false)
    for (const text of [sql, countSql]) {
      const check = driver.checkReadonly(text)
      if (!check.ok) throw new Error(`「${ro.name}」是只读连接，筛选条件不是只读的，已拒绝执行。\n原因：${check.reason}`)
    }
  }

  private assertWritable(connectionId: string, action: string): void {
    const ro = this.readonlyConnection(connectionId)
    if (ro) throw new Error(`「${ro.name}」是只读连接，不能${action}。如确需修改，请先在连接设置里取消“只读”。`)
  }

  // ---------- 查询会话（每个查询标签页一个独立连接） ----------

  private async session(connectionId: string, sessionId: string, database: string | undefined, readonly: boolean): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    // 只读设置变了（保存连接时本来会断开重连，这里再兜一层）：旧会话作废重建
    if (existing && existing.connectionId === connectionId && existing.readonly === readonly) {
      if (database && existing.session.database !== database) await existing.session.useDatabase(database)
      return existing.session
    }
    if (existing) {
      this.sessions.delete(sessionId)
      await existing.session.close().catch(() => undefined)
    }
    const session = await this.driver(connectionId).openSession(database, { readonly })
    this.sessions.set(sessionId, { connectionId, session, readonly })
    return session
  }

  async execute(req: ExecuteRequest, rowLimit: number): Promise<ExecuteResponse> {
    const ro = this.readonlyConnection(req.connectionId)
    if (ro) {
      // 逐条用驱动自己的只读检查；只要有一条不是只读，整体拒绝，一条都不执行
      const driver = this.driver(req.connectionId)
      const [first] = findWriteStatements(driver.type, req.sql, (piece) => driver.checkReadonly(piece))
      if (first) {
        throw new Error(
          `「${ro.name}」是只读连接，已拒绝执行（本次提交的语句一条都没有执行）。\n原因：${first.reason}\n语句：${shortStatement(first.sql)}`
        )
      }
    }
    // 第二层保护：只读连接的会话在数据库层面也是只读（Doris / SelectDB、ES、Redis 除外，见 Driver.openSession）
    const session = await this.session(req.connectionId, req.sessionId, req.database, !!ro)
    const results = await session.execute(req.sql, rowLimit)
    if (results.some((r) => r.kind === 'ok')) {
      // 可能执行了 DDL，结构缓存失效
      for (const key of this.snapshots.keys()) if (key.startsWith(req.connectionId + '::')) this.snapshots.delete(key)
    }
    return { results, database: session.database }
  }

  async cancel(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId)
    if (!s) return
    await s.session.cancel()
  }

  async closeSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    await s?.session.close().catch(() => undefined)
  }
}
