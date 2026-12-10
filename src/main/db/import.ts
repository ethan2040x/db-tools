import { randomUUID } from 'node:crypto'
import type {
  DbType,
  ImportErrorMode,
  ImportEvent,
  ImportProgress,
  ImportResult,
  ImportRowError,
  ImportStartRequest,
  SqlDialect,
  TableDetail,
  TableRef
} from '@shared/types'
import { DB_TYPE_LABEL, sqlDialect } from '@shared/types'
import {
  MAX_BATCH_BYTES,
  beginSql,
  buildInsertSql,
  checkCreateTableSql,
  columnKind,
  convertValue,
  effectiveBatchRows,
  isTransactionalEngine,
  normalizeColumnName,
  type ColumnKind
} from '@shared/importing'
import type { ConnectionManager } from './manager'
import { errorMessage, qualifiedName, type Driver, type WriteConnection } from './driver'
import { type ImportFiles, readSourceRows } from './importSource'

/** 结果里最多带多少条错误 */
export const MAX_REPORTED_ERRORS = 20
/** 取消后等当前语句返回的最长时间，超过就断开写连接（硬取消） */
export const HARD_CANCEL_MS = 3000
/** 硬取消时等服务端终止连接（KILL / pg_terminate_backend）的最长时间 */
const DESTROY_WAIT_MS = 2000
/** 准备阶段（读表结构、查存储引擎、打开写连接）每一步的最长等待：超时多半是目标表被锁住 */
export const PREPARE_TIMEOUT_MS = 15_000
const SAVEPOINT = 'dbtools_import_batch'
const PROGRESS_INTERVAL_MS = 150

export interface ImportServiceDeps {
  manager: ConnectionManager
  files: ImportFiles
  emit(e: ImportEvent): void
  /** 测试用：覆盖 PREPARE_TIMEOUT_MS */
  prepareTimeoutMs?: number
}

interface Job {
  id: string
  key: string
  req: ImportStartRequest
  path: string
  size: number
  type: DbType
  dialect: SqlDialect
  mode: ImportErrorMode
  /** 准备阶段打开 */
  writer?: WriteConnection
  /** 已通过语法检查的建表语句 */
  createSql?: string
  /** 目标表不支持事务时的存储引擎名（查不到为「未知」）：只能逐行写入 */
  nonTxEngine?: string
  /** 硬取消时核对 MySQL PROCESSLIST 用：本次导入可能正在执行的语句开头 */
  infoPrefixes: string[]
  abort: AbortController
  /** 已硬取消（写连接已销毁） */
  killed: boolean
  done: Promise<ImportResult>
}

/** 整体回滚模式下某一行出错：中止并回滚 */
class RowFailure extends Error {
  constructor(
    readonly line: number,
    message: string
  ) {
    super(message)
  }
}

/** 连接断开等无法继续的错误 */
class FatalError extends Error {}

/** 取消后语句迟迟不返回，已断开写连接 */
class HardCancel extends Error {}

/** 准备阶段收到取消 */
class PrepareCancelled extends Error {}

/** 准备阶段的一步等待数据库超时 */
class PrepareTimeout extends Error {}

interface Plan {
  table: string
  columns: string[]
  kinds: ColumnKind[]
  sources: number[]
}

interface PendingRow {
  line: number
  params: unknown[]
}

/**
 * 数据导入（CSV / JSON → MySQL / PostgreSQL / SQLite / Doris / SelectDB）。
 * 这是用户在向导里确认后由应用执行的写操作，不经过模型；只读连接在入口直接拒绝。
 * 每个任务独占一条新建的写连接（driver.openWriter），不占用查询页会话。
 *
 * start 只做不碰数据库的同步校验并立即返回任务 id；读表结构、查存储引擎、打开写连接、建表都在任务里进行，
 * 整个过程都可以取消（准备阶段的查询挂住时放弃它的结果，之后绝不开始写入）。
 */
export class ImportService {
  private jobs = new Map<string, Job>()
  /** 正在导入的表（同一张表同时只允许一个导入任务） */
  private busyTables = new Set<string>()
  private readonly prepareTimeoutMs: number

  constructor(private readonly deps: ImportServiceDeps) {
    this.prepareTimeoutMs = deps.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS
  }

  /**
   * 目标表的事务支持（向导选表后据此置灰「整体回滚」；以导入时主进程的校验为准）。
   * 只有 MySQL 按存储引擎判断：查不到引擎（或查询失败）时 targetTransactional 为 false、没有 targetEngine；
   * Doris / SelectDB 和其他数据库不返回。
   */
  async targetInfo(ref: TableRef): Promise<{ targetEngine?: string; targetTransactional?: boolean }> {
    const driver = await this.deps.manager.ready(ref.connectionId)
    if (!driver.tableEngine || sqlDialect(driver.type) !== 'mysql') return {}
    const database = ref.database || driver.defaultDatabase() || ''
    let engine: string | null
    try {
      engine = await withTimeout(driver.tableEngine(database, ref.table), this.prepareTimeoutMs, '查询存储引擎超时')
    } catch {
      engine = null
    }
    // tableEngine 会先识别引擎：识别出 Doris / SelectDB 时不返回
    if (driver.type !== 'mysql') return {}
    return engine ? { targetEngine: engine, targetTransactional: isTransactionalEngine(engine) } : { targetTransactional: false }
  }

  /**
   * 检查请求并开始导入，立即返回任务 id；进度和结果通过事件推送。
   * 这里只做不碰数据库的检查（路径令牌、只读连接、参数形状、建表语句语法、同表互斥），不通过时直接抛错。
   */
  start(req: ImportStartRequest): string {
    const { manager, files } = this.deps
    const file = files.resolve(req?.token)
    const ref = req.target
    if (!ref?.connectionId || !ref.table?.trim()) throw new Error('请选择导入的目标表')
    // 只读连接：在入口直接拒绝（包括「导入为新表」的建表语句）
    manager.assertWritable(ref.connectionId, '导入数据')
    const type = manager.connectionType(ref.connectionId)
    if (!type) throw new Error('连接不存在')
    const dialect = sqlDialect(type)
    if (!dialect) throw new Error(`${DB_TYPE_LABEL[type]} 不支持数据导入`)
    const isDorisType = type === 'doris' || type === 'selectdb'
    const mode: ImportErrorMode = req.onError === 'skip' ? 'skip' : 'rollback'
    if (mode === 'rollback' && isDorisType) throw new Error(noTxMessage(type))
    const target = { ...ref, database: ref.database || '', schema: dialect === 'postgres' ? ref.schema || 'public' : undefined, table: ref.table.trim() }

    if (!Array.isArray(req.mapping) || req.mapping.length === 0) throw new Error('至少要映射一列')
    const targets = new Set<string>()
    for (const m of req.mapping) {
      if (!Number.isInteger(m.source) || m.source < 0 || m.source >= (req.fileColumns?.length ?? 0)) throw new Error('列映射里的文件列不存在')
      if (!m.target) throw new Error('列映射里缺少表字段')
      if (targets.has(m.target)) throw new Error(`表字段「${m.target}」被映射了多次`)
      targets.add(m.target)
    }

    let createSql: string | undefined
    if (req.createTableSql !== undefined) {
      // 按结构检查：一条 CREATE TABLE、表名与填写的一致、不带出别的表的数据或结构；识别出实际引擎后在任务里再查一次
      const check = checkCreateTableSql(req.createTableSql, dialect, {
        table: target.table,
        schema: target.schema,
        database: target.database,
        engineFamily: isDorisType ? 'doris' : undefined
      })
      if (!check.ok) throw new Error(`建表语句不能执行：${check.reason}`)
      createSql = check.sql
    }

    const key = [ref.connectionId, target.database, target.schema ?? '', target.table.toLowerCase()].join('\u0000')
    if (this.busyTables.has(key)) throw new Error(`表「${target.table}」正在导入，请等它结束后再试`)
    this.busyTables.add(key)

    const job: Job = {
      id: randomUUID(),
      key,
      req: { ...req, target },
      path: file.path,
      size: file.size,
      type,
      dialect,
      mode,
      createSql,
      infoPrefixes: [],
      abort: new AbortController(),
      killed: false,
      done: undefined as unknown as Promise<ImportResult>
    }
    this.jobs.set(job.id, job)
    job.done = this.run(job).then((result) => {
      this.jobs.delete(job.id)
      this.busyTables.delete(job.key)
      this.deps.emit({ jobId: job.id, type: 'done', result })
      return result
    })
    return job.id
  }

  /**
   * 取消：准备阶段立即结束（不会开始写入）；写入阶段当前批结束即停，整体回滚模式回滚，按批提交模式保留已提交的批。
   * 当前语句超过 HARD_CANCEL_MS 还没返回时断开写连接（硬取消）。
   */
  cancel(jobId: string): void {
    this.jobs.get(jobId)?.abort.abort()
  }

  /** 等待任务结束（测试用） */
  wait(jobId: string): Promise<ImportResult> | undefined {
    return this.jobs.get(jobId)?.done
  }

  /** 应用退出：中止所有进行中的导入并等待回滚（最多 15 秒） */
  async abortAll(timeoutMs = 15_000): Promise<void> {
    const pending = [...this.jobs.values()].map((j) => {
      j.abort.abort()
      return j.done.catch(() => undefined)
    })
    if (pending.length === 0) return
    await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, timeoutMs))])
  }

  /**
   * 准备阶段的一步：带超时，并且一收到取消就以 PrepareCancelled 结束，不再等这一步的结果。
   * 被放弃的结果晚到时交给 onLate（例如关闭晚到的写连接）。
   */
  private prep<T>(job: Job, p: Promise<T>, onLate?: (v: T) => void): Promise<T> {
    const signal = job.abort.signal
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        fn()
      }
      const timer = setTimeout(
        () => settle(() => reject(new PrepareTimeout(`准备阶段等待数据库超过 ${Math.round(this.prepareTimeoutMs / 1000)} 秒：目标表可能被锁住，请稍后再试`))),
        this.prepareTimeoutMs
      )
      const onAbort = () => settle(() => reject(new PrepareCancelled('已取消')))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      p.then(
        (v) => {
          if (settled) onLate?.(v)
          else settle(() => resolve(v))
        },
        (e) => settle(() => reject(e))
      )
    })
  }

  /**
   * 带硬取消的执行：任务取消后，这条语句最多再等 HARD_CANCEL_MS，仍未返回就销毁写连接并以 HardCancel 结束。
   * 写连接销毁后，后续语句一律立即以 HardCancel 失败。
   */
  private runGuarded(job: Job, writer: WriteConnection, sql: string, params?: unknown[]): Promise<number> {
    const signal = job.abort.signal
    return new Promise<number>((resolve, reject) => {
      if (job.killed) return reject(new HardCancel('写连接已断开'))
      let timer: ReturnType<typeof setTimeout> | undefined
      /** 硬取消已触发：这条语句之后的成功或报错（例如连接被断开）一律不再采用 */
      let hard = false
      const onAbort = () => {
        timer = setTimeout(() => {
          hard = true
          let destroyed: Promise<void> = Promise.resolve()
          if (!job.killed) {
            job.killed = true
            try {
              destroyed = writer.destroy({ infoPrefixes: job.infoPrefixes }).catch(() => undefined)
            } catch {
              /* 已经断开 */
            }
          }
          // 等服务端终止完成（最多 DESTROY_WAIT_MS）再报告取消：之后被锁挡住的语句不会在锁释放后继续执行
          void Promise.race([destroyed, new Promise((r) => setTimeout(r, DESTROY_WAIT_MS))]).then(() =>
            reject(new HardCancel('等待数据库超时，已断开写连接'))
          )
        }, HARD_CANCEL_MS)
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      writer.run(sql, params).then(
        (v) => {
          if (hard) return
          cleanup()
          resolve(v)
        },
        (e) => {
          if (hard) return
          cleanup()
          reject(e)
        }
      )
    })
  }

  private async run(job: Job): Promise<ImportResult> {
    const { req, dialect, mode } = job
    const { manager } = this.deps
    const target = req.target
    const started = Date.now()
    const progress: ImportProgress = { phase: 'preparing', processed: 0, inserted: 0, skipped: 0, bytesRead: 0, totalBytes: job.size }
    const errors: ImportRowError[] = []
    let tableCreated = false
    let inTx = false
    let committing = false
    /** 准备阶段是否已结束（之前的失败都是「没有开始」） */
    let prepared = false
    /** 正在写入的行（硬取消时这些行的结果未知） */
    let inflight: PendingRow[] = []
    let lastEmit = 0
    /** 每批一次，两次之间至少隔 PROGRESS_INTERVAL_MS；force 的（阶段变化、结束）不计入间隔 */
    const emitProgress = (force = false) => {
      const now = Date.now()
      if (!force) {
        if (now - lastEmit < PROGRESS_INTERVAL_MS) return
        lastEmit = now
      }
      this.deps.emit({ jobId: job.id, type: 'progress', progress: { ...progress } })
    }
    let unknownRows: number | undefined
    const engineNote = () =>
      job.nonTxEngine && mode === 'skip' ? `\n表「${target.table}」的存储引擎是 ${job.nonTxEngine}，不支持事务：已逐行写入（每批 1 行），每行单独生效。` : ''
    const finish = (status: ImportResult['status'], message: string): ImportResult => ({
      ...progress,
      status,
      mode,
      errors,
      message: message + (prepared ? engineNote() : ''),
      tableCreated,
      unknownRows,
      durationMs: Date.now() - started
    })
    const pushError = (line: number, message: string) => {
      if (errors.length < MAX_REPORTED_ERRORS) errors.push({ line, message })
    }
    const createdNote = () => (tableCreated ? `表「${target.table}」已创建但没有数据。` : '')
    emitProgress(true)

    let writer: WriteConnection | undefined
    try {
      // ---------------- 准备阶段：只读查询和打开写连接，任何一步都可以被取消或超时 ----------------
      const driver: Driver = await this.prep(job, manager.ready(target.connectionId))
      if (!driver.openWriter) throw new Error(`${DB_TYPE_LABEL[driver.type]} 不支持数据导入`)
      if (!target.database) target.database = driver.defaultDatabase() || ''
      if (job.createSql) {
        const existing = await this.prep(job, manager.listObjects(target.connectionId, target.database, target.schema))
        const lower = target.table.toLowerCase()
        if (existing.some((o) => o.name === target.table || (dialect !== 'postgres' && o.name.toLowerCase() === lower))) {
          throw new Error(`表「${target.table}」已经存在。导入到已有的表请在对象树里右键这张表选「导入数据…」`)
        }
      } else {
        const detail = await this.prep(job, manager.describeTable(target))
        if (detail.type !== 'table') throw new Error('只能导入到表，不能导入到视图')
        const names = new Set(detail.columns.map((c) => c.name))
        for (const m of req.mapping) if (!names.has(m.target)) throw new Error(`表「${target.table}」没有字段「${m.target}」`)
      }
      writer = await this.prep(job, driver.openWriter(target.database), (late) => void late.close().catch(() => undefined))
      job.writer = writer
      if (mode === 'rollback' && !writer.transactional) throw new Error(noTxMessage(driver.type))
      if (job.createSql && dialect === 'mysql') {
        // 识别出实际引擎后按对应的 ENGINE 白名单再查一次（连接类型存成 MySQL、实际是 Doris 的情况）
        const family = driver.type === 'doris' || driver.type === 'selectdb' ? 'doris' : 'mysql'
        const check = checkCreateTableSql(job.createSql, dialect, { table: target.table, database: target.database, engineFamily: family })
        if (!check.ok) throw new Error(`建表语句不能执行：${check.reason}`)
      }
      // MySQL 已有的表：按存储引擎判断能不能回滚（MyISAM 等不支持事务；查不到引擎也按不支持处理）
      const engineOf = writer.transactional && driver.tableEngine ? driver.tableEngine.bind(driver) : undefined
      if (engineOf && !job.createSql) {
        const engine = await this.prep(job, engineOf(target.database, target.table))
        if (!isTransactionalEngine(engine)) {
          job.nonTxEngine = engine ?? '未知'
          if (mode === 'rollback') throw new Error(nonTxRollbackMessage(target.table, engine))
        }
      }
      if (job.abort.signal.aborted) throw new PrepareCancelled('已取消')
      prepared = true
      progress.phase = 'importing'
      emitProgress(true)

      // ---------------- 写入阶段 ----------------
      const w = writer
      const run = (sql: string, params?: unknown[]) => this.runGuarded(job, w, sql, params)
      const table = qualifiedName(dialect, target)
      job.infoPrefixes = [`INSERT INTO ${table}`, beginSql(dialect), `SAVEPOINT ${SAVEPOINT}`, `RELEASE SAVEPOINT ${SAVEPOINT}`, 'ROLLBACK', 'COMMIT']
      if (job.createSql) {
        // 建表单独执行（MySQL 的 DDL 会隐式提交，无法和数据一起回滚）；之后导入失败也不自动删表
        job.infoPrefixes.push(job.createSql.trimStart().slice(0, 64))
        await run(job.createSql)
        tableCreated = true
        manager.invalidateSnapshot(target.connectionId, target.database)
      }
      let detail: TableDetail
      try {
        detail = await this.prep(job, manager.describeTable(target))
      } catch (e) {
        if (!tableCreated || e instanceof PrepareCancelled) throw e
        // 超时：表确实已经建好，只是读结构时等不到数据库（多半被锁住），不要报成需要自行清理建表语句
        if (e instanceof PrepareTimeout) {
          throw new Error(`表「${target.table}」已创建，但读取表结构超时（等待数据库超过 ${Math.round(this.prepareTimeoutMs / 1000)} 秒，表可能被锁住），没有开始写入数据。稍后可以右键这张表选「导入数据…」重新导入`)
        }
        tableCreated = false
        throw new Error(`建表语句已执行，但找不到表「${target.table}」（${errorMessage(e)}）。请检查语句里的表名，语句建出的表需要自行清理`)
      }
      if (tableCreated && engineOf) {
        // 新建的表：建表语句可能指定了 MyISAM 等不支持事务的引擎
        const engine = await this.prep(job, engineOf(target.database, target.table))
        if (!isTransactionalEngine(engine)) {
          job.nonTxEngine = engine ?? '未知'
          if (mode === 'rollback') throw new Error(nonTxRollbackMessage(target.table, engine))
        }
      }
      const plan = this.plan(job, detail, tableCreated)
      // 不支持事务的表：单行 INSERT 是原子的，不会出现一批写了一部分、逐行重试又写一遍的重复
      const batchRows = job.nonTxEngine ? 1 : effectiveBatchRows(dialect, plan.columns.length, req.batchSize)
      const maxBytes = Math.min(MAX_BATCH_BYTES, w.maxBatchBytes ?? Infinity)
      const insertSql = new Map<number, string>()
      const sqlFor = (rows: number) => {
        let s = insertSql.get(rows)
        if (!s) {
          s = buildInsertSql(dialect, plan.table, plan.columns, rows)
          if (insertSql.size > 4) insertSql.clear()
          insertSql.set(rows, s)
        }
        return s
      }
      const runRow = (row: PendingRow) => {
        inflight = [row]
        return run(sqlFor(1), row.params)
      }

      if (mode === 'rollback') {
        await run(beginSql(dialect))
        inTx = true
      }

      /** 一行在写入前就出错（解析失败、列数不对） */
      const rowFailed = (line: number, message: string) => {
        if (mode === 'rollback') throw new RowFailure(line, message)
        progress.skipped++
        pushError(line, message)
      }

      let batch: PendingRow[] = []
      let batchBytes = 0
      const flush = async () => {
        if (batch.length === 0) return
        const rows = batch
        batch = []
        batchBytes = 0
        const params = rows.flatMap((r) => r.params)
        if (mode === 'rollback') {
          // 保存点：这一批出错时回到批开始，逐行重试找出出错的行（PostgreSQL 事务出错后必须回到保存点才能继续）
          await run(`SAVEPOINT ${SAVEPOINT}`)
          try {
            inflight = rows
            await run(sqlFor(rows.length), params)
            await run(`RELEASE SAVEPOINT ${SAVEPOINT}`)
            progress.inserted += rows.length
          } catch (e) {
            if (e instanceof HardCancel) throw e
            if (w.isConnectionError(e)) throw new FatalError(errorMessage(e))
            await run(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
            for (const row of rows) {
              try {
                await runRow(row)
              } catch (re) {
                if (re instanceof HardCancel) throw re
                if (w.isConnectionError(re)) throw new FatalError(errorMessage(re))
                throw new RowFailure(row.line, errorMessage(re))
              }
            }
            throw new RowFailure(rows[0].line, errorMessage(e))
          }
        } else {
          // 按批提交：一批是一条多行 INSERT，自动提交（单条语句本身是原子的）；失败时逐行重试，坏行跳过
          try {
            inflight = rows
            await run(sqlFor(rows.length), params)
            progress.inserted += rows.length
          } catch (e) {
            if (e instanceof HardCancel) throw e
            if (w.isConnectionError(e)) throw new FatalError(errorMessage(e))
            for (const row of rows) {
              try {
                await runRow(row)
                progress.inserted++
              } catch (re) {
                if (re instanceof HardCancel) throw re
                if (w.isConnectionError(re)) throw new FatalError(errorMessage(re))
                progress.skipped++
                pushError(row.line, errorMessage(re))
              }
            }
          }
        }
        inflight = []
        emitProgress()
        // SQLite 同步执行：批与批之间让出事件循环，进度和取消才能及时处理
        await new Promise((r) => setImmediate(r))
      }

      const signal = job.abort.signal
      const cancelled = async (): Promise<ImportResult> => {
        if (inTx) {
          await run('ROLLBACK')
          inTx = false
          progress.inserted = 0
          return finish('cancelled', `已取消，已整体回滚，没有写入任何数据。${createdNote()}`)
        }
        return finish(
          'cancelled',
          `已取消。取消前已写入 ${progress.inserted} 行（按批提交，已写入的不会回滚）${progress.skipped ? `，跳过 ${progress.skipped} 行` : ''}。`
        )
      }
      for await (const row of readSourceRows(job.path, req.parse, req.fileColumns, signal, (b) => (progress.bytesRead = b))) {
        if (signal.aborted) break
        progress.processed++
        if (row.error !== undefined) {
          rowFailed(row.line, row.error)
          continue
        }
        const params = plan.sources.map((src, i) => convertValue(row.values[src], plan.kinds[i], dialect, req.emptyAsNull))
        batch.push({ line: row.line, params })
        for (const p of params) if (typeof p === 'string') batchBytes += Buffer.byteLength(p)
        if (batch.length >= batchRows || batchBytes >= maxBytes) await flush()
        if (signal.aborted) break
      }

      if (signal.aborted) return await cancelled()
      await flush()
      // 最后一批写完、提交之前再看一次：已取消就回滚，不提交
      if (signal.aborted) return await cancelled()
      if (inTx) {
        committing = true
        await run('COMMIT')
        inTx = false
        committing = false
      }
      return finish('done', `导入完成：成功 ${progress.inserted} 行${progress.skipped ? `，跳过 ${progress.skipped} 行` : ''}。`)
    } catch (e) {
      const committed = progress.inserted
      if (inTx && !job.killed && writer) await this.runGuarded(job, writer, 'ROLLBACK').catch(() => undefined)
      // 整体回滚模式：没有成功提交就一行都没写入
      if (mode === 'rollback') progress.inserted = 0
      if (e instanceof PrepareCancelled) {
        return finish('cancelled', prepared ? `已取消，没有写入任何数据。${createdNote()}` : '已取消，还没有开始写入，没有写入任何数据。')
      }
      if (!prepared) return finish('failed', `无法开始导入：${errorMessage(e)}\n没有写入任何数据。`)
      if (e instanceof HardCancel) {
        if (committing) {
          // COMMIT 已经发出：数据库可能已经提交，也可能没有
          unknownRows = committed
          return finish(
            'cancelled',
            `已取消，但提交结果未知：取消时正在提交（${committed} 行），等待数据库超过 ${HARD_CANCEL_MS / 1000} 秒，已断开写连接。请核对目标表「${target.table}」。`
          )
        }
        if (mode === 'rollback') {
          return finish(
            'cancelled',
            `已取消，未写入任何数据：等待数据库超过 ${HARD_CANCEL_MS / 1000} 秒，已断开写连接，未提交的事务由数据库回滚。${createdNote()}`
          )
        }
        unknownRows = inflight.length
        const range = inflight.length ? `（文件第 ${inflight[0].line}${inflight.length > 1 ? `–${inflight[inflight.length - 1].line}` : ''} 行）` : ''
        return finish(
          'cancelled',
          `已取消：等待数据库超过 ${HARD_CANCEL_MS / 1000} 秒，已断开写连接。已确认写入 ${committed} 行${progress.skipped ? `，跳过 ${progress.skipped} 行` : ''}；` +
            (unknownRows ? `取消时正在写入的 ${unknownRows} 行${range}结果未知，请到表里核对。` : '没有正在写入的行。')
        )
      }
      if (e instanceof RowFailure) {
        pushError(e.line, e.message)
        return finish('failed', `第 ${e.line} 行出错，已整体回滚，没有写入任何数据。${createdNote()}`)
      }
      const reason = errorMessage(e)
      if (mode === 'rollback') {
        const note = e instanceof FatalError ? '连接已断开，数据库会回滚未提交的事务，' : '已整体回滚，'
        return finish('failed', `导入失败：${committing ? '提交时出错：' : ''}${reason}\n${note}没有写入任何数据。${createdNote()}`)
      }
      return finish(
        'failed',
        `导入中断：${reason}\n中断前已写入 ${committed} 行（按批提交，已写入的不会回滚）${tableCreated && committed === 0 ? `；${createdNote()}` : '。'}`
      )
    } finally {
      if (writer && !job.killed) await writer.close().catch(() => undefined)
      emitProgress(true)
    }
  }

  /** 把映射落到真实的表字段：已有表要求字段名完全一致；新建的表按名称（忽略大小写和下划线）找 */
  private plan(job: Job, detail: TableDetail, created: boolean): Plan {
    const { req, dialect } = job
    const columns: string[] = []
    const kinds: ColumnKind[] = []
    const sources: number[] = []
    const missing: string[] = []
    for (const m of req.mapping) {
      let col = detail.columns.find((c) => c.name === m.target)
      if (!col && created) {
        const want = normalizeColumnName(m.target)
        col = detail.columns.find((c) => normalizeColumnName(c.name) === want)
      }
      if (!col) {
        missing.push(m.target)
        continue
      }
      if (columns.includes(col.name)) throw new Error(`表字段「${col.name}」被映射了多次`)
      columns.push(col.name)
      kinds.push(columnKind(col.dataType, dialect))
      sources.push(m.source)
    }
    if (missing.length) {
      throw new Error(
        created
          ? `新建的表里找不到这些列：${missing.join('、')}（建表语句里的列名要和文件列名一致）`
          : `表「${req.target.table}」没有这些字段：${missing.join('、')}`
      )
    }
    return { table: qualifiedName(dialect, req.target), columns, kinds, sources }
  }
}

function noTxMessage(type: DbType): string {
  return `${DB_TYPE_LABEL[type]} 没有多语句事务，不支持「整体回滚」，请选择「跳过出错的行」（按批提交）`
}

function nonTxRollbackMessage(table: string, engine: string | null): string {
  return engine
    ? `表「${table}」的存储引擎是 ${engine}，不支持事务，无法「整体回滚」。请选择「跳过出错的行」（会逐行写入，每行单独生效）。`
    : `无法确认表「${table}」是否支持事务（查不到存储引擎），无法「整体回滚」。请选择「跳过出错的行」（会逐行写入，每行单独生效）。`
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}
