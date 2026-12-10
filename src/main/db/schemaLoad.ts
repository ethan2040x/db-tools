import type { SchemaLoadProgress, SchemaLoadRequest, SchemaLoadResult, TableDetail } from '@shared/types'
import { effectiveDbType } from '@shared/types'
import { schemaDiffSupport } from '@shared/schema-diff'
import type { ConnectionManager } from './manager'
import { errorMessage } from './driver'

/** 同时读取的表数上限：表很多时不压垮数据库，也不让主进程长时间占满 */
export const SCHEMA_LOAD_CONCURRENCY = 4
/** 进度事件的最小间隔 */
const PROGRESS_INTERVAL_MS = 100

export interface SchemaLoaderDeps {
  manager: ConnectionManager
  emit(e: SchemaLoadProgress): void
  concurrency?: number
}

/**
 * 结构对比读取一侧的全部表结构：只用驱动已有的只读元数据接口（listObjects、describeTable），
 * 带并发上限和进度，可以取消；单张表读取失败时记入 failures，不让整个对比失败。
 */
export class SchemaLoader {
  private jobs = new Map<string, { cancelled: boolean }>()

  constructor(private readonly deps: SchemaLoaderDeps) {}

  cancel(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (job) job.cancelled = true
  }

  async load(req: SchemaLoadRequest): Promise<SchemaLoadResult> {
    const jobId = String(req?.jobId ?? '')
    if (!jobId || !req.connectionId || !req.database) throw new Error('缺少连接或库')
    if (this.jobs.has(jobId)) throw new Error('任务 id 重复')
    const job = { cancelled: false }
    this.jobs.set(jobId, job)
    try {
      const { manager } = this.deps
      const driver = await manager.ready(req.connectionId)
      const serverVersion = await driver.serverVersion()
      const dbType = effectiveDbType(driver.type, serverVersion)
      const support = schemaDiffSupport(dbType)
      if (!support.ok) throw new Error(support.reason)
      const schema = support.dialect === 'postgres' ? req.schema || 'public' : undefined
      const objects = await manager.listObjects(req.connectionId, req.database, schema)
      const names = objects.filter((o) => o.type === 'table').map((o) => o.name)
      const views = objects.filter((o) => o.type === 'view').map((o) => o.name)
      const types = support.dialect === 'postgres' ? await manager.listTypes(req.connectionId, req.database, schema) : undefined
      const tables: Array<TableDetail | undefined> = new Array(names.length)
      const failures: SchemaLoadResult['failures'] = []
      let done = 0
      let lastEmit = 0
      const progress = (force = false) => {
        const now = Date.now()
        if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return
        lastEmit = now
        this.deps.emit({ jobId, done, total: names.length })
      }
      progress(true)
      let next = 0
      const worker = async () => {
        while (!job.cancelled && next < names.length) {
          const i = next++
          const table = names[i]
          try {
            const detail = await manager.describeTable({ connectionId: req.connectionId, database: req.database, schema, table })
            if (detail.type === 'table') tables[i] = detail
          } catch (e) {
            failures.push({ table, error: errorMessage(e) })
          }
          done++
          progress()
        }
      }
      const n = Math.max(1, Math.min(this.deps.concurrency ?? SCHEMA_LOAD_CONCURRENCY, names.length))
      await Promise.all(Array.from({ length: n }, worker))
      progress(true)
      failures.sort((a, b) => a.table.localeCompare(b.table))
      return {
        dbType,
        serverVersion,
        database: req.database,
        schema,
        tables: tables.filter((t): t is TableDetail => !!t),
        views,
        types,
        failures,
        cancelled: job.cancelled
      }
    } finally {
      this.jobs.delete(jobId)
    }
  }
}
