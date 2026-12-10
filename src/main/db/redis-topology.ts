import { Cluster, Command, Redis, type ClusterOptions, type RedisOptions } from 'ioredis'
import type { ConnectionInput, RedisMode } from '@shared/types'
import { redisModeOf } from '@shared/types'
import {
  checkReadonlyRedis,
  explainRedisError,
  nextClusterScanCursor,
  parseClusterScanCursor,
  parseRedisAddressList,
  parseRedisNatMap,
  quoteRedisArg,
  redisDbName,
  type RedisAddress
} from '@shared/redis'
import { errorMessage } from './driver'

// RedisDriver 对“一个 Redis 客户端”的依赖收敛在这里：三种部署模式的差异只体现在
// 建立客户端、遍历用的主节点、批量命令、无键命令的路由和错误翻译上，驱动的其余逻辑共用。

export type RedisClient = Redis | Cluster
export type BatchResult = [Error | null, unknown][]

const CONNECT_TIMEOUT_MS = 10_000
/** 建连整体超时（含 Cluster 取槽位表和确认各主节点可用）：比单个 socket 的连接超时稍长，单机时仍先报原始的连接错误 */
const CONNECT_TOTAL_MS = CONNECT_TIMEOUT_MS + 2_000
/** 确认 Cluster 主节点可用时，每个节点 PING 的超时 */
const PING_TIMEOUT_MS = 5_000
const SLOT_COUNT = 16384

/** Cluster 下查询编辑器里逐行执行会落到不同节点、无法使用的事务命令 */
const CLUSTER_TX = new Set(['MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH'])

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v)
}

/** 等待 promise，超时或取消时拒绝（不负责清理 promise 背后的资源） */
function race<T>(p: Promise<T>, ms: number, timeoutMessage: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const onAbort = () => finish(() => reject(new Error('已取消')))
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), ms)
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    signal?.addEventListener('abort', onAbort)
    p.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e))
    )
  })
}

/** 连续的槽位编号写成区间：0-5460,6000 */
function slotRanges(slots: number[]): string {
  const out: string[] = []
  for (let i = 0; i < slots.length; ) {
    let j = i
    while (j + 1 < slots.length && slots[j + 1] === slots[j] + 1) j++
    out.push(i === j ? String(slots[i]) : `${slots[i]}-${slots[j]}`)
    if (out.length >= 4 && j + 1 < slots.length) {
      out.push('…')
      break
    }
    i = j + 1
  }
  return out.join(',')
}

/**
 * ioredis 刷新槽位表时用 duplicate() 另开一条连接，这条连接不在连接池里，Cluster.disconnect() 关不到它，
 * 节点不回应时要等 slotsRefreshTimeout 才关。这里记下这些连接，集群断开时一起关掉（取消建连后不留连接）。
 * 依赖 ioredis 的内部方法 getInfoFromNode：不存在时什么也不做，只是退回到等超时关闭。
 */
function trackRefreshers(cluster: Cluster): () => void {
  const open = new Set<Redis>()
  const target = cluster as unknown as { getInfoFromNode?: (redis: Redis | undefined, cb: unknown) => unknown }
  const original = target.getInfoFromNode
  if (typeof original === 'function') {
    target.getInfoFromNode = function (redis, cb) {
      if (!redis) return original.call(cluster, redis, cb)
      const duplicate = redis.duplicate
      redis.duplicate = function (...args: Parameters<Redis['duplicate']>) {
        const d = duplicate.apply(redis, args)
        open.add(d)
        d.once('end', () => open.delete(d))
        return d
      }
      try {
        return original.call(cluster, redis, cb)
      } finally {
        redis.duplicate = duplicate
      }
    }
  }
  const closeAll = () => {
    for (const d of open) d.disconnect()
    open.clear()
  }
  cluster.once('end', closeAll)
  return closeAll
}

function nodeName(r: Redis): string {
  const o = r.options
  return o.host?.includes(':') ? `[${o.host}]:${o.port}` : `${o.host}:${o.port}`
}

/** Cluster 各节点的连接参数：地址来自槽位表，重连由集群客户端负责 */
function nodeOptions(base: RedisOptions): ClusterOptions['redisOptions'] {
  const { host: _h, port: _p, retryStrategy: _r, db: _d, ...rest } = base
  return rest
}

export class RedisTopology {
  readonly mode: RedisMode
  private readonly base: RedisOptions
  private readonly nodes: RedisAddress[] = []
  private readonly sentinels: RedisAddress[] = []
  private readonly masterName: string
  private readonly sentinelPassword: string | undefined
  private readonly natMap: Record<string, RedisAddress> | undefined

  constructor(cfg: ConnectionInput) {
    this.mode = redisModeOf(cfg)
    this.masterName = cfg.masterName?.trim() ?? ''
    this.sentinelPassword = cfg.sentinelPassword || undefined
    this.base = {
      host: (cfg.host || '127.0.0.1').trim(),
      port: cfg.port || 6379,
      username: cfg.user?.trim() || undefined,
      password: cfg.password || undefined,
      // 与其他连接一致：不校验证书
      tls: cfg.ssl ? { rejectUnauthorized: false } : undefined,
      connectionName: 'ai-db-tools',
      connectTimeout: CONNECT_TIMEOUT_MS,
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      // 断开后不自动重连：下次使用时重新建立，连接错误能立刻反馈给界面
      retryStrategy: () => null,
      enableReadyCheck: false
    }
    if (this.mode === 'standalone') return
    // 配置错误在创建驱动时就报出来（测试连接、连接时都能看到）
    this.natMap = parseRedisNatMap(cfg.natMap)
    if (this.mode === 'cluster') this.nodes = parseRedisAddressList(cfg.nodes, 'Cluster 节点')
    else {
      this.sentinels = parseRedisAddressList(cfg.sentinels, '哨兵', 26379)
      if (!this.masterName) throw new Error('请填写 Sentinel 的主节点名称（sentinel monitor 时用的名字，如 mymaster）')
    }
  }

  get isCluster(): boolean {
    return this.mode === 'cluster'
  }

  /** 把原始错误翻译成中文提示（Cluster / Sentinel 才翻译） */
  explain(e: unknown): Error {
    const msg = errorMessage(e)
    const out = explainRedisError(msg, { mode: this.mode, masterName: this.masterName, hasNatMap: !!this.natMap })
    return out === msg && e instanceof Error ? e : new Error(out)
  }

  /** Cluster 只有 db0：其他库号直接报错 */
  assertDb(db: number): void {
    if (this.isCluster && db !== 0) throw new Error(`Redis Cluster 只有 db0，不能使用 ${redisDbName(db)}`)
  }

  /**
   * 新建一个客户端（调用方负责关闭）：单机直连；Sentinel 先问哨兵主节点地址；Cluster 连种子节点、取槽位表，
   * 再确认槽位表里的每个主节点都能 PING 通。整个过程有总超时，signal 取消时放弃并关闭这个客户端。
   */
  async connect(db: number, signal?: AbortSignal): Promise<RedisClient> {
    this.assertDb(db)
    let lastDetail = ''
    let client: RedisClient
    let closeRefreshers = () => {}
    if (this.mode === 'cluster') {
      const options: ClusterOptions = {
        redisOptions: nodeOptions(this.base),
        natMap: this.natMap,
        lazyConnect: true,
        // 同一轮里发往同一节点的命令自动合并成一个 pipeline（批量读取类型、TTL 时用）
        enableAutoPipelining: true,
        // 就绪检查会随机挑一个节点发命令，挑中不可达的节点时永远不返回；可用性改由建连后逐个主节点 PING 确认
        enableReadyCheck: false,
        scaleReads: 'master',
        slotsRefreshTimeout: CONNECT_TIMEOUT_MS,
        clusterRetryStrategy: () => null
      }
      const cluster = new Cluster(this.nodes, options)
      closeRefreshers = trackRefreshers(cluster)
      cluster.on('node error', (err: unknown, key: string) => {
        lastDetail = `${key}：${errorMessage(err)}`
      })
      client = cluster
    } else if (this.mode === 'sentinel') {
      const redis = new Redis({
        ...this.base,
        host: undefined,
        port: undefined,
        db,
        sentinels: this.sentinels,
        name: this.masterName,
        sentinelPassword: this.sentinelPassword,
        natMap: this.natMap,
        // 哨兵宣布主从切换时断开旧连接，下次使用时重新问哨兵
        failoverDetector: true,
        sentinelRetryStrategy: () => null,
        enableTLSForSentinelMode: !!this.base.tls
      })
      redis.on('sentinelError', (err: unknown) => {
        lastDetail = errorMessage(err)
      })
      client = redis
    } else {
      client = new Redis({ ...this.base, db })
    }
    // 错误通过命令的 Promise 抛出；连接阶段的底层错误（如 ECONNREFUSED 地址:端口）记下来附在报错里
    client.on('error', (err: unknown) => {
      if (client.status !== 'ready') lastDetail ||= errorMessage(err)
    })
    try {
      const ready = (async () => {
        await client.connect()
        if (client instanceof Cluster) await this.masters(client)
      })()
      ready.catch(() => undefined) // 超时或取消后它的结果不再有人等待
      await race(ready, CONNECT_TOTAL_MS, `Redis 建连超过 ${CONNECT_TOTAL_MS / 1000} 秒仍未完成（connect ETIMEDOUT）`, signal)
    } catch (e) {
      client.disconnect()
      closeRefreshers()
      if (signal?.aborted) throw new Error('已取消')
      // 单机模式保持原始错误对象（SSH 隧道据错误码判断是否为连接类错误）
      if (this.mode === 'standalone') throw e
      const msg = errorMessage(e)
      throw this.explain(lastDetail && !msg.includes(lastDetail) ? `${msg}（${lastDetail}）` : msg)
    }
    return client
  }

  /**
   * 遍历类、全集群操作用的节点。其他模式就是客户端本身。
   * Cluster 以槽位表为准：16384 个槽都要有主节点，且每个主节点都能 PING 通；有节点不可达时直接报错，
   * 不返回部分结果，也不做部分清空（ioredis 会把连不上的节点从连接池里移掉，只看连接池会漏掉它）。
   * 返回按地址排序的主节点，顺序稳定。
   */
  async masters(c: RedisClient): Promise<Redis[]> {
    if (!(c instanceof Cluster)) return [c]
    let owners = this.slotOwners(c)
    const pool = () => new Map(c.nodes('all').map((r) => [`${r.options.host}:${r.options.port}`, r]))
    let nodes = pool()
    if ([...owners.keys()].some((k) => !nodes.has(k))) {
      // 连接断开的节点会被移出连接池：刷新一次槽位表，让连接池按槽位表重建节点
      await race(new Promise<void>((resolve, reject) => c.refreshSlotsCache((err) => (err ? reject(err) : resolve()))), CONNECT_TIMEOUT_MS, '刷新 Redis Cluster 槽位表超时（connect ETIMEDOUT）')
      owners = this.slotOwners(c)
      nodes = pool()
    }
    const bad: string[] = []
    const list: Redis[] = []
    await Promise.all(
      [...owners].map(async ([key, slots]) => {
        const where = `${key}（槽位 ${slotRanges(slots)}）`
        const node = nodes.get(key)
        if (!node) return void bad.push(`${where}：连接已断开`)
        try {
          await race(node.call('PING'), PING_TIMEOUT_MS, `PING 超过 ${PING_TIMEOUT_MS / 1000} 秒没有响应（connect ETIMEDOUT）`)
          list.push(node)
        } catch (e) {
          bad.push(`${where}：${errorMessage(e)}`)
        }
      })
    )
    if (bad.length) throw new Error(`Redis Cluster 有主节点不可达，已停止操作（不返回部分结果）：${bad.sort().join('；')}`)
    return list.sort((a, b) => nodeName(a).localeCompare(nodeName(b), 'en', { numeric: true }))
  }

  /** 槽位表：主节点地址（映射后）→ 它负责的槽位；有槽位没有主节点时报错 */
  private slotOwners(c: Cluster): Map<string, number[]> {
    const owners = new Map<string, number[]>()
    const missing: number[] = []
    for (let i = 0; i < SLOT_COUNT; i++) {
      const master = c.slots[i]?.[0]
      if (!master) missing.push(i)
      else (owners.get(master) ?? owners.set(master, []).get(master)!).push(i)
    }
    if (missing.length) throw new Error(`Redis Cluster 的槽位 ${slotRanges(missing)} 没有主节点（集群状态不完整），已停止操作`)
    return owners
  }

  nodeName(r: Redis): string {
    return nodeName(r)
  }

  /**
   * 批量执行互不相关的单键命令，返回值与 pipeline().exec() 相同。
   * Cluster 的 pipeline 要求所有键在同一组槽位上，这里改为并发发送，由自动 pipeline 按节点合并。
   */
  async batch(c: RedisClient, commands: string[][]): Promise<BatchResult> {
    if (commands.length === 0) return []
    if (!(c instanceof Cluster)) return ((await c.pipeline(commands).exec()) ?? []) as BatchResult
    return Promise.all(
      commands.map(([name, ...args]) =>
        c.call(name, ...args).then(
          (r): [null, unknown] => [null, r],
          (e: Error): [Error, null] => [e, null]
        )
      )
    )
  }

  /** 事务：Cluster 下由 ioredis 按槽位发送，键不在同一个槽时服务端报 CROSSSLOT（由 explain 翻译） */
  async atomic(c: RedisClient, commands: string[][]): Promise<void> {
    const res = await c.multi(commands).exec()
    const failed = res?.find(([err]) => err)
    if (failed?.[0]) throw failed[0]
  }

  /** 各主节点上键数之和 */
  async dbsize(c: RedisClient): Promise<number> {
    let total = 0
    for (const node of await this.masters(c)) total += Number(await node.call('DBSIZE'))
    return total
  }

  /**
   * 扫描键（总共最多 cap 个）：Cluster 下按节点依次扫完再换下一个节点，各节点的键互不重叠，合并后不漏不重。
   * 返回是否因达到上限而没有扫完。
   */
  async scan(c: RedisClient, pattern: string, cap: number, signal?: AbortSignal): Promise<{ keys: string[]; truncated: boolean }> {
    const seen = new Set<string>()
    const masters = await this.masters(c)
    for (const [i, node] of masters.entries()) {
      let cursor = '0'
      do {
        if (signal?.aborted) throw new Error('已取消')
        const [next, batch] = (await node.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000')) as [string, string[]]
        cursor = str(next)
        for (const k of batch) seen.add(str(k))
        if (seen.size >= cap) {
          const more = cursor !== '0' || i < masters.length - 1
          return { keys: [...seen].slice(0, cap), truncated: more }
        }
      } while (cursor !== '0')
    }
    return { keys: [...seen], truncated: false }
  }

  /** 按模式删除键：逐个主节点扫描删除（Cluster 下一条 UNLINK 只能删同一个槽的键，所以逐个删） */
  async unlinkMatching(c: RedisClient, pattern: string, keep: (key: string) => boolean): Promise<void> {
    for (const node of await this.masters(c)) {
      let cursor = '0'
      do {
        const [next, batch] = (await node.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000')) as [string, string[]]
        cursor = str(next)
        const keys = batch.map(str).filter(keep)
        if (keys.length === 0) continue
        if (this.isCluster) {
          const res = await node.pipeline(keys.map((k) => ['unlink', k])).exec()
          const failed = res?.find(([err]) => err)
          if (failed?.[0]) throw failed[0]
        } else await node.call('UNLINK', ...keys)
      } while (cursor !== '0')
    }
  }

  /** 清空当前库：Cluster 下对每个主节点执行 */
  async flushdb(c: RedisClient): Promise<void> {
    for (const node of await this.masters(c)) await node.call('FLUSHDB')
  }

  /**
   * 执行用户在查询编辑器里写的一条命令（或 AI 的只读命令）。
   * Cluster 下：带键的命令由 ioredis 按槽位路由；SCAN 用合并游标依次扫各主节点；
   * 没有键的命令（INFO、DBSIZE、CLUSTER INFO…）发到第一个主节点，返回值注明节点（写命令注明“只作用于节点 X”）；
   * FLUSHDB / FLUSHALL 只会清掉一个节点，直接拒绝。label 是要注在结果上的说明。
   */
  async send(c: RedisClient, args: string[]): Promise<{ reply: unknown; label?: string }> {
    const [name, ...rest] = args
    if (!(c instanceof Cluster)) return { reply: await c.call(name, ...rest) }
    if (name === 'SELECT') {
      if (str(rest[0]).trim() !== '0') throw new Error(`Redis Cluster 只有 db0，不能 SELECT ${rest[0] ?? ''}`.trim())
      return { reply: 'OK' }
    }
    if (CLUSTER_TX.has(name)) {
      throw new Error(`Cluster 模式下查询编辑器不支持逐行执行 ${name}（各行命令可能落在不同节点）。需要原子执行多条命令时请用 EVAL，并保证涉及的键在同一个槽（用哈希标签，如 {order}:1）。`)
    }
    if (name === 'FLUSHDB' || name === 'FLUSHALL') {
      throw new Error(`Cluster 模式下查询编辑器不执行 ${name}：它只会清空其中一个主节点。要清空整个集群，请在对象树上右键 db0 下的「*」分组选「清空」（逐个主节点执行）。`)
    }
    const keys = new Command(name.toLowerCase(), rest).getKeys()
    if (keys.length > 0 && name !== 'SCAN') return { reply: await c.call(name, ...rest) }
    const masters = await this.masters(c)
    if (name === 'SCAN') {
      const pos = parseClusterScanCursor(rest[0])
      if (!pos || pos.node >= masters.length) {
        throw new Error(`Cluster 模式下 SCAN 的游标格式为「节点序号-游标」，从 0 开始（共 ${masters.length} 个主节点），当前是 ${rest[0] ?? '（空）'}`)
      }
      const node = masters[pos.node]
      const [next, keys] = (await node.call('SCAN', pos.cursor, ...rest.slice(1))) as [unknown, unknown[]]
      return { reply: [nextClusterScanCursor(pos.node, str(next), masters.length), keys], label: `节点 ${nodeName(node)}，第 ${pos.node + 1}/${masters.length} 个主节点` }
    }
    const node = masters[0]
    const write = !checkReadonlyRedis(args.map(quoteRedisArg).join(' ')).ok
    try {
      return { reply: await node.call(name, ...rest), label: write ? `只作用于节点 ${nodeName(node)}` : `节点 ${nodeName(node)}` }
    } catch (e) {
      // ioredis 不认识的命令（如模块命令）取不到键：被重定向时改由集群客户端按 MOVED 路由
      if (/^(MOVED|ASK) /.test(errorMessage(e))) return { reply: await c.call(name, ...rest) }
      throw e
    }
  }

  /** 版本号之后附带的部署说明 */
  async describe(c: RedisClient): Promise<string> {
    if (c instanceof Cluster) return `Cluster，${(await this.masters(c)).length} 个主节点`
    if (this.mode === 'sentinel') {
      const s = (c as Redis).stream as { remoteAddress?: string; remotePort?: number } | undefined
      const at = s?.remoteAddress ? ` → ${s.remoteAddress}:${s.remotePort}` : ''
      return `Sentinel：${this.masterName}${at}`
    }
    return ''
  }
}
