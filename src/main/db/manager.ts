import type {
  ApplyChangesRequest,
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
import type { AppStore } from '../store'
import type { Driver, Session } from './driver'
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

  tableData(req: TableDataRequest): Promise<TableDataResponse> {
    return this.driver(req.ref.connectionId).tableData(req)
  }

  tableCount(req: TableDataRequest): Promise<number> {
    return this.driver(req.ref.connectionId).tableCount(req)
  }

  applyChanges(req: ApplyChangesRequest): Promise<number> {
    return this.driver(req.ref.connectionId).applyChanges(req.ref, req.changes)
  }

  /** 删除或清空表（由界面上的确认对话框把关） */
  async dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void> {
    await this.driver(ref.connectionId).dropOrTruncate(ref, action, objectType)
    this.snapshots.delete(`${ref.connectionId}::${ref.database}`)
  }

  // ---------- 查询会话（每个查询标签页一个独立连接） ----------

  private async session(connectionId: string, sessionId: string, database?: string): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    if (existing && existing.connectionId === connectionId) {
      if (database && existing.session.database !== database) await existing.session.useDatabase(database)
      return existing.session
    }
    if (existing) {
      this.sessions.delete(sessionId)
      await existing.session.close().catch(() => undefined)
    }
    const session = await this.driver(connectionId).openSession(database)
    this.sessions.set(sessionId, { connectionId, session })
    return session
  }

  async execute(req: ExecuteRequest, rowLimit: number): Promise<ExecuteResponse> {
    const session = await this.session(req.connectionId, req.sessionId, req.database)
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
