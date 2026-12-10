import type {
  ApplyChangesRequest,
  ConnectionInfo,
  ConnectionInput,
  DatabaseAnnotations,
  DbObject,
  DbType,
  ExecuteRequest,
  ExecuteResponse,
  ExplainRequest,
  ExplainResponse,
  SchemaSnapshot,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from '@shared/types'
import { findWriteStatements, shortStatement } from '@shared/readonly'
import { buildExplainSql, EXPLAIN_MAX_ROWS, explainSupport, prepareExplainTarget, sqlitePlanRaw, supportsAnalyze } from '@shared/explain'
import { sqlDialect, sshUnsupportedReason, usesSshTunnel } from '@shared/types'
import type { AppStore, HostKeyStore } from '../store'
import { buildSelect, type Driver, type Session } from './driver'
import { MysqlDriver } from './mysql'
import { PostgresDriver } from './postgres'
import { SqliteDriver } from './sqlite'
import { ElasticsearchDriver } from './elasticsearch'
import { RedisDriver } from './redis'
import { rewriteForTunnel, SshTunnel, tunnelTarget, type TunnelOptions } from './tunnel'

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

/** 正在建立的连接（打开隧道 + 创建驱动）；disconnect 时标记作废 */
interface PendingOpen {
  promise: Promise<Driver>
  cancelled: boolean
}

export class ConnectionManager {
  private drivers = new Map<string, Driver>()
  private sessions = new Map<string, SessionEntry>()
  private snapshots = new Map<string, { at: number; snap: SchemaSnapshot }>()
  /** 一条已保存的连接对应一条 SSH 隧道，驱动的连接池和查询会话共用 */
  private tunnels = new Map<string, SshTunnel>()
  private pending = new Map<string, PendingOpen>()

  constructor(
    private readonly store: AppStore,
    /** SSH 主机指纹的存取，默认就是 store（known_hosts.json） */
    private readonly hostKeys: HostKeyStore = store,
    private readonly tunnelOptions: TunnelOptions = {}
  ) {}

  private openTunnel(cfg: ConnectionInput): Promise<SshTunnel> {
    return SshTunnel.open(cfg.ssh!, tunnelTarget(cfg), this.hostKeys, this.tunnelOptions)
  }

  async test(input: ConnectionInput): Promise<string> {
    const cfg = this.store.resolveInput(input)
    // Redis Cluster / Sentinel 不能走 SSH 隧道：主进程这里也拒绝，不只靠界面
    const unsupported = sshUnsupportedReason(cfg)
    if (unsupported) throw new Error(unsupported)
    // 需要隧道时临时开一条，测完关闭
    const tunnel = usesSshTunnel(cfg) ? await this.openTunnel(cfg) : undefined
    try {
      const driver = createDriver(tunnel ? rewriteForTunnel(cfg, tunnel.localPort) : cfg)
      try {
        return await driver.serverVersion()
      } finally {
        await driver.close()
      }
    } catch (e) {
      throw tunnel ? tunnel.explain(e) : e
    } finally {
      await tunnel?.close()
    }
  }

  /**
   * 取得连接的驱动：需要 SSH 隧道时先打开隧道，再用改写过的地址（127.0.0.1:本地端口）创建驱动。
   * 并发调用共用同一个进行中的 Promise。
   */
  async ready(connectionId: string): Promise<Driver> {
    const existing = this.drivers.get(connectionId)
    if (existing) return existing
    const inflight = this.pending.get(connectionId)
    if (inflight) return inflight.promise
    const cfg = this.store.getConnectionConfig(connectionId)
    const unsupported = sshUnsupportedReason(cfg)
    if (unsupported) throw new Error(unsupported)
    if (!usesSshTunnel(cfg)) return this.driver(connectionId)
    const entry: PendingOpen = { promise: undefined as unknown as Promise<Driver>, cancelled: false }
    entry.promise = (async () => {
      try {
        const tunnel = await this.openTunnel(cfg)
        if (entry.cancelled) {
          await tunnel.close()
          throw new Error(`连接「${cfg.name}」已断开`)
        }
        const driver = createDriver(rewriteForTunnel(cfg, tunnel.localPort))
        this.tunnels.set(connectionId, tunnel)
        this.drivers.set(connectionId, driver)
        // 隧道意外断开：清掉该连接的驱动和会话，下次使用时自动重连
        tunnel.onClose(() => {
          if (this.tunnels.get(connectionId) === tunnel) void this.disconnect(connectionId)
        })
        return driver
      } finally {
        if (this.pending.get(connectionId) === entry) this.pending.delete(connectionId)
      }
    })()
    this.pending.set(connectionId, entry)
    return entry.promise
  }

  /**
   * 同步取得驱动。走 SSH 隧道的连接必须先 await ready()，否则抛错；其他连接按需创建。
   */
  driver(connectionId: string): Driver {
    let d = this.drivers.get(connectionId)
    if (!d) {
      const cfg = this.store.getConnectionConfig(connectionId)
      const unsupported = sshUnsupportedReason(cfg)
      if (unsupported) throw new Error(unsupported)
      if (usesSshTunnel(cfg)) {
        throw new Error(`连接「${cfg.name}」经 SSH 隧道访问，隧道还没有建立（内部错误：应先 await ready()）`)
      }
      d = createDriver(cfg)
      this.drivers.set(connectionId, d)
    }
    return d
  }

  /** 在连接的驱动上执行；走隧道且转发失败时把错误换成“跳板机到数据库不通” */
  private async use<T>(connectionId: string, fn: (driver: Driver) => Promise<T>): Promise<T> {
    const driver = await this.ready(connectionId)
    try {
      return await fn(driver)
    } catch (e) {
      throw this.explain(connectionId, e)
    }
  }

  private explain(connectionId: string, e: unknown): unknown {
    return this.tunnels.get(connectionId)?.explain(e) ?? e
  }

  isConnected(connectionId: string): boolean {
    return this.drivers.has(connectionId)
  }

  async connect(connectionId: string): Promise<string> {
    try {
      return await this.use(connectionId, (d) => d.serverVersion())
    } catch (e) {
      await this.disconnect(connectionId)
      throw e
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    const inflight = this.pending.get(connectionId)
    if (inflight) {
      inflight.cancelled = true
      this.pending.delete(connectionId)
    }
    for (const [id, s] of this.sessions) {
      if (s.connectionId === connectionId) {
        this.sessions.delete(id)
        await s.session.close().catch(() => undefined)
      }
    }
    const d = this.drivers.get(connectionId)
    this.drivers.delete(connectionId)
    const tunnel = this.tunnels.get(connectionId)
    this.tunnels.delete(connectionId)
    for (const key of this.snapshots.keys()) if (key.startsWith(connectionId + '::')) this.snapshots.delete(key)
    await d?.close().catch(() => undefined)
    // 驱动先关（连接池正常收尾），再关隧道
    await tunnel?.close()
  }

  async closeAll(): Promise<void> {
    const ids = new Set([...this.drivers.keys(), ...this.pending.keys(), ...this.tunnels.keys()])
    await Promise.all([...ids].map((id) => this.disconnect(id)))
  }

  listDatabases(connectionId: string): Promise<string[]> {
    return this.use(connectionId, (d) => d.listDatabases())
  }

  listSchemas(connectionId: string, database: string): Promise<string[]> {
    return this.use(connectionId, (d) => d.listSchemas(database))
  }

  listObjects(connectionId: string, database: string, schema?: string): Promise<DbObject[]> {
    return this.use(connectionId, (d) => d.listObjects(database, schema))
  }

  /** 某个 schema 里的用户自定义类型名（只有 PostgreSQL 有，其余返回空数组） */
  listTypes(connectionId: string, database: string, schema?: string): Promise<string[]> {
    return this.use(connectionId, async (d) => (d.listTypes ? d.listTypes(database, schema) : []))
  }

  describeTable(ref: TableRef): Promise<TableDetail> {
    return this.use(ref.connectionId, (d) => d.describeTable(ref.database, ref.schema, ref.table))
  }

  /** 同步方法：走 SSH 隧道的连接要先 await ready() */
  defaultDatabase(connectionId: string): string | undefined {
    return this.driver(connectionId).defaultDatabase()
  }

  /** 库结构快照，带 60 秒缓存（AI 上下文与自动补全共用） */
  async schemaSnapshot(connectionId: string, database: string, force = false): Promise<SchemaSnapshot> {
    const key = `${connectionId}::${database}`
    const cached = this.snapshots.get(key)
    if (!force && cached && Date.now() - cached.at < 60_000) return cached.snap
    const snap = await this.use(connectionId, (d) => d.schemaSnapshot(database))
    this.snapshots.set(key, { at: Date.now(), snap })
    return snap
  }

  /** 一个库的业务备注（本机 annotations.json；AI 上下文和 describe_table 用） */
  annotations(connectionId: string, database: string): DatabaseAnnotations {
    return this.store.getAnnotations(connectionId, database)
  }

  /** 已保存连接的类型（同步读取，不建立连接）；连接不存在时为 undefined */
  connectionType(connectionId: string): DbType | undefined {
    return this.store.getConnection(connectionId)?.type
  }

  /** 结构有变化（例如导入时新建了表）：丢掉这个库的结构快照缓存 */
  invalidateSnapshot(connectionId: string, database: string): void {
    this.snapshots.delete(`${connectionId}::${database}`)
  }

  // ---------- 表数据 ----------

  async tableData(req: TableDataRequest): Promise<TableDataResponse> {
    const driver = await this.ready(req.ref.connectionId)
    const ro = this.readonlyConnection(req.ref.connectionId)
    if (ro) this.assertReadonlyBrowse(ro, driver, req)
    const res = await this.use(req.ref.connectionId, (d) => d.tableData(req))
    // 只读连接：不给可定位行的键列，界面据此禁止编辑；辅助列（如 rowid）仍保持隐藏
    if (ro) return { ...res, keyColumns: [], readonlyReason: `「${ro.name}」是只读连接，表数据不能编辑。`, editNote: undefined }
    return res
  }

  async tableCount(req: TableDataRequest): Promise<number> {
    const driver = await this.ready(req.ref.connectionId)
    const ro = this.readonlyConnection(req.ref.connectionId)
    if (ro) this.assertReadonlyBrowse(ro, driver, req)
    return this.use(req.ref.connectionId, (d) => d.tableCount(req))
  }

  async applyChanges(req: ApplyChangesRequest): Promise<number> {
    this.assertWritable(req.ref.connectionId, '修改表数据')
    return this.use(req.ref.connectionId, (d) => d.applyChanges(req.ref, req.changes))
  }

  /** 删除或清空表（由界面上的确认对话框把关） */
  async dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void> {
    this.assertWritable(ref.connectionId, action === 'drop' ? '删除对象' : '清空数据')
    await this.use(ref.connectionId, (d) => d.dropOrTruncate(ref, action, objectType))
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
  private assertReadonlyBrowse(ro: ConnectionInfo, driver: Driver, req: TableDataRequest): void {
    const dialect = sqlDialect(driver.type)
    if (!dialect) return
    const { sql, countSql } = buildSelect(dialect, req, false)
    for (const text of [sql, countSql]) {
      const check = driver.checkReadonly(text)
      if (!check.ok) throw new Error(`「${ro.name}」是只读连接，筛选条件不是只读的，已拒绝执行。\n原因：${check.reason}`)
    }
  }

  /** 只读连接上拒绝写操作（表数据编辑、清空 / 删除、数据导入共用） */
  assertWritable(connectionId: string, action: string): void {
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
    const session = await this.use(connectionId, (d) => d.openSession(database, { readonly }))
    this.sessions.set(sessionId, { connectionId, session, readonly })
    return session
  }

  async execute(req: ExecuteRequest, rowLimit: number): Promise<ExecuteResponse> {
    const driver = await this.ready(req.connectionId)
    const ro = this.readonlyConnection(req.connectionId)
    if (ro) {
      // 逐条用驱动自己的只读检查；只要有一条不是只读，整体拒绝，一条都不执行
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

  // ---------- 执行计划 ----------

  /**
   * 查看一条语句的执行计划。由主进程拼 EXPLAIN，不占用查询页的会话：
   * - 被解释的语句先过驱动的 checkReadonly；通过的走 runReadonly（只读事务 + 超时）。
   * - 不带 ANALYZE 时写语句也可以看计划（不会真正执行）；只读连接上一律只允许只读语句。
   * - 带 ANALYZE 会真正执行语句：只支持 PostgreSQL，且只允许只读语句，这里强制校验。
   */
  async explainPlan(req: ExplainRequest): Promise<ExplainResponse> {
    const driver = await this.ready(req.connectionId)
    const support = explainSupport(driver.type)
    if (!support.ok) throw new Error(support.reason)
    const dialect = support.dialect
    const target = prepareExplainTarget(req.sql, dialect)
    if (!target.ok) throw new Error(target.reason)
    const analyze = !!req.analyze
    if (analyze && !supportsAnalyze(dialect)) throw new Error('只有 PostgreSQL 支持带 ANALYZE 的执行计划')
    const check = driver.checkReadonly(target.sql)
    if (analyze && !check.ok) {
      throw new Error(`EXPLAIN ANALYZE 会真正执行语句，只能用于只读语句，已拒绝。\n原因：${check.reason}`)
    }
    const ro = this.readonlyConnection(req.connectionId)
    if (ro && !check.ok) {
      throw new Error(`「${ro.name}」是只读连接，只能查看只读语句的执行计划，已拒绝。\n原因：${check.reason}`)
    }
    const explainSql = buildExplainSql(dialect, target.sql, analyze)
    const database = req.database || driver.defaultDatabase() || ''
    const started = performance.now()
    const rs = await this.use(req.connectionId, (d) =>
      // 只读语句走只读执行路径；写语句（只可能是不带 ANALYZE、非只读连接）在 MySQL 上需要不开只读事务的独立连接
      check.ok || !d.runExplain ? d.runReadonly(database, explainSql, EXPLAIN_MAX_ROWS) : d.runExplain(database, explainSql, EXPLAIN_MAX_ROWS)
    )
    const durationMs = performance.now() - started
    const raw =
      dialect === 'sqlite'
        ? sqlitePlanRaw(
            rs.columns.map((c) => c.name),
            rs.rows
          )
        : rs.rows.map((r) => String(r[0] ?? '')).join('\n')
    return { dialect, sql: target.sql, explainSql, analyze, readonly: check.ok, raw, durationMs }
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
