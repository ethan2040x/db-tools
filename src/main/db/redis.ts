import { Redis, type RedisOptions } from 'ioredis'
import type {
  CellValue,
  ConnectionInput,
  DbObject,
  ResultSet,
  RowChange,
  SchemaSnapshot,
  StatementResult,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from '@shared/types'
import {
  REDIS_ALL_KEYS,
  REDIS_NO_PREFIX,
  REDIS_UNSUPPORTED,
  checkReadonlyRedis,
  quoteRedisArg,
  redisDbIndex,
  redisDbName,
  redisKeyGroup,
  splitRedisCommands
} from '@shared/redis'
import type { ReadonlyCheck } from '@shared/sql'
import { type Driver, type Session, errorMessage } from './driver'

// Redis 没有表的概念。这里把键按第一个冒号前的前缀分组（user:*、order:*…），
// 每个分组当作一张“表”：一行是一个键，列为 key / type / ttl / size / value。

const READONLY_TIMEOUT_MS = 30_000
/** 列分组、统计数量时最多扫描的键数，避免在大实例上长时间扫描 */
const MAX_SCAN_KEYS = 20_000
const MAX_GROUPS = 300
/** 集合类型预览的元素个数；元素不超过这个数的键才允许整体改写 */
const PREVIEW_ITEMS = 100
const MAX_STRING_CHARS = 200_000

type Reply = unknown

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v)
}

/** glob 模式（* ? [..]）转正则，用于在客户端过滤键 */
function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1)
      if (end < 0) re += '\\['
      else {
        re += '[' + glob.slice(i + 1, end).replace(/\\/g, '\\\\') + ']'
        i = end
      }
    } else if (c === '\\' && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 's')
}

function pairs(flat: unknown[]): [string, unknown][] {
  const out: [string, unknown][] = []
  for (let i = 0; i + 1 < flat.length; i += 2) out.push([str(flat[i]), flat[i + 1]])
  return out
}

function cellOf(v: Reply): CellValue {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (typeof v === 'bigint') return v.toString()
  if (Buffer.isBuffer(v)) return v.toString('utf8')
  return JSON.stringify(v)
}

/** 返回“字段 值 字段 值…”平铺数组的命令 */
const PAIR_COMMANDS = new Set(['HGETALL', 'CONFIG', 'HRANDFIELD'])

/** 把命令的返回值转成表格 */
export function tabulateReply(args: string[], reply: Reply, limit: number): ResultSet {
  const name = args[0]
  const upper = args.map((a) => a.toUpperCase())
  const one = (column: string, value: Reply): ResultSet => ({ columns: [{ name: column }], rows: [[cellOf(value)]], truncated: false })

  if (typeof reply === 'string' && (name === 'INFO' || (name === 'CLIENT' && upper[1] === 'INFO'))) {
    const rows: CellValue[][] = []
    let section = ''
    for (const line of reply.split(/\r?\n/)) {
      if (line.startsWith('#')) section = line.slice(1).trim()
      else if (line.includes(':')) {
        const i = line.indexOf(':')
        rows.push([section, line.slice(0, i), line.slice(i + 1)])
      }
    }
    return { columns: [{ name: 'section' }, { name: 'name' }, { name: 'value' }], rows: rows.slice(0, limit), truncated: rows.length > limit, raw: reply }
  }
  if (!Array.isArray(reply)) return one('result', reply)

  const raw = JSON.stringify(reply, null, 2)
  const table = (columns: string[], rows: CellValue[][]): ResultSet => ({
    columns: columns.map((c) => ({ name: c })),
    rows: rows.slice(0, limit),
    truncated: rows.length > limit,
    raw
  })

  // SCAN 家族：[游标, [元素…]]
  if (['SCAN', 'SSCAN', 'HSCAN', 'ZSCAN'].includes(name) && reply.length === 2 && Array.isArray(reply[1])) {
    const items = reply[1] as unknown[]
    const cursor = str(reply[0])
    const note = cursor === '0' ? '' : `（下一个游标 ${cursor}）`
    if (name === 'HSCAN' && !upper.includes('NOVALUES')) return table(['field' + note, 'value'], pairs(items).map(([k, v]) => [k, cellOf(v)]))
    if (name === 'ZSCAN') return table(['member' + note, 'score'], pairs(items).map(([k, v]) => [k, cellOf(v)]))
    return table([(name === 'SCAN' ? 'key' : 'member') + note], items.map((k) => [cellOf(k)]))
  }
  if (PAIR_COMMANDS.has(name) && reply.length % 2 === 0 && reply.every((x) => !Array.isArray(x)) && (name !== 'HRANDFIELD' || upper.includes('WITHVALUES'))) {
    return table([name === 'CONFIG' ? 'parameter' : 'field', 'value'], pairs(reply).map(([k, v]) => [k, cellOf(v)]))
  }
  if (upper.includes('WITHSCORES') && reply.length % 2 === 0 && reply.every((x) => !Array.isArray(x))) {
    return table(['member', 'score'], pairs(reply).map(([k, v]) => [k, cellOf(v)]))
  }
  if ((name === 'MGET' || name === 'HMGET') && reply.length === args.length - (name === 'MGET' ? 1 : 2)) {
    const keys = args.slice(name === 'MGET' ? 1 : 2)
    return table([name === 'MGET' ? 'key' : 'field', 'value'], reply.map((v, i) => [keys[i], cellOf(v)]))
  }
  // 流：[[id, [字段, 值, …]], …]
  if ((name === 'XRANGE' || name === 'XREVRANGE') && reply.every((e) => Array.isArray(e) && e.length === 2 && Array.isArray(e[1]))) {
    return table(['id', 'fields'], (reply as [unknown, unknown[]][]).map(([id, f]) => [str(id), JSON.stringify(Object.fromEntries(pairs(f)))]))
  }
  return table(['#', 'value'], reply.map((v, i) => [i + 1, cellOf(v)]))
}

export class RedisDriver implements Driver {
  readonly type = 'redis' as const
  private readonly options: RedisOptions
  private readonly defaultDb: number
  private clients = new Map<number, Redis>()

  constructor(cfg: ConnectionInput) {
    this.defaultDb = redisDbIndex(cfg.database)
    this.options = {
      host: (cfg.host || '127.0.0.1').trim(),
      port: cfg.port || 6379,
      username: cfg.user?.trim() || undefined,
      password: cfg.password || undefined,
      // 与其他连接一致：不校验证书
      tls: cfg.ssl ? { rejectUnauthorized: false } : undefined,
      connectionName: 'ai-db-tools',
      connectTimeout: 10_000,
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      // 断开后不自动重连：下次使用时重新建立，连接错误能立刻反馈给界面
      retryStrategy: () => null,
      enableReadyCheck: false
    }
  }

  /** 新建一个连接到指定库的客户端（调用方负责关闭） */
  async connectClient(db: number): Promise<Redis> {
    const client = new Redis({ ...this.options, db })
    client.on('error', () => {}) // 错误通过命令的 Promise 抛出
    try {
      await client.connect()
    } catch (e) {
      client.disconnect()
      throw e
    }
    return client
  }

  /** 元数据和 AI 查询共用的客户端，每个库一个 */
  private async client(database: string | undefined): Promise<Redis> {
    const db = database ? redisDbIndex(database) : this.defaultDb
    const existing = this.clients.get(db)
    if (existing && existing.status === 'ready') return existing
    existing?.disconnect()
    const client = await this.connectClient(db)
    client.on('end', () => {
      if (this.clients.get(db) === client) this.clients.delete(db)
    })
    this.clients.set(db, client)
    return client
  }

  defaultDatabase(): string {
    return redisDbName(this.defaultDb)
  }

  async serverVersion(): Promise<string> {
    const info = str(await (await this.client(undefined)).call('INFO', 'server'))
    const get = (k: string) => new RegExp(`^${k}:(.*)$`, 'm').exec(info)?.[1]?.trim()
    const valkey = get('valkey_version')
    return valkey ? `Valkey ${valkey}` : `Redis ${get('redis_version') ?? ''}`.trim()
  }

  async listDatabases(): Promise<string[]> {
    const c = await this.client(undefined)
    let count = 16
    try {
      const r = (await c.call('CONFIG', 'GET', 'databases')) as unknown[]
      const n = Number(Array.isArray(r) ? r[1] : NaN)
      if (Number.isInteger(n) && n > 0) count = n
    } catch {
      // 云服务常禁用 CONFIG：根据已有数据的库推断，至少显示 16 个
      const info = str(await c.call('INFO', 'keyspace'))
      for (const m of info.matchAll(/^db(\d+):/gm)) count = Math.max(count, Number(m[1]) + 1)
    }
    return Array.from({ length: Math.min(count, 256) }, (_, i) => redisDbName(i))
  }

  async listSchemas(): Promise<string[]> {
    return []
  }

  /** 扫描键（最多 cap 个）。pattern 为 glob；返回是否因达到上限而没有扫完 */
  private async scan(c: Redis, pattern: string, cap: number, signal?: AbortSignal): Promise<{ keys: string[]; truncated: boolean }> {
    const keys: string[] = []
    let cursor = '0'
    do {
      if (signal?.aborted) throw new Error('已取消')
      const [next, batch] = (await c.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000')) as [string, string[]]
      cursor = str(next)
      for (const k of batch) keys.push(str(k))
      if (keys.length >= cap) return { keys: keys.slice(0, cap), truncated: cursor !== '0' }
    } while (cursor !== '0')
    return { keys: [...new Set(keys)], truncated: false }
  }

  private async groups(database: string): Promise<{ name: string; count: number; type: string; sample: string }[]> {
    const c = await this.client(database)
    const { keys, truncated } = await this.scan(c, '*', MAX_SCAN_KEYS)
    const map = new Map<string, { count: number; sample: string }>()
    for (const k of keys) {
      const g = redisKeyGroup(k)
      const e = map.get(g)
      if (e) e.count++
      else map.set(g, { count: 1, sample: k })
    }
    const list = [...map.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => (a.name === REDIS_NO_PREFIX ? 1 : b.name === REDIS_NO_PREFIX ? -1 : b.count - a.count || a.name.localeCompare(b.name)))
      .slice(0, MAX_GROUPS)
    const types = list.length ? await c.pipeline(list.map((g) => ['type', g.sample])).exec() : []
    const out = list.map((g, i) => ({ ...g, type: str(types?.[i]?.[1]) || 'unknown' }))
    if (keys.length > 0) out.unshift({ name: REDIS_ALL_KEYS, count: truncated ? await this.dbsize(c) : keys.length, type: '', sample: keys[0] })
    return out
  }

  private async dbsize(c: Redis): Promise<number> {
    return Number(await c.call('DBSIZE'))
  }

  async listObjects(database: string): Promise<DbObject[]> {
    return (await this.groups(database)).map((g) => ({
      name: g.name,
      type: 'table' as const,
      comment: g.name === REDIS_ALL_KEYS ? `${g.count.toLocaleString()} 个键 · 全部` : `${g.count.toLocaleString()} 个键 · ${g.type}`
    }))
  }

  /** 一个分组里符合筛选条件的键（排序后），最多 MAX_SCAN_KEYS 个 */
  private async keysOf(c: Redis, table: string, where?: string): Promise<{ keys: string[]; truncated: boolean; pattern: string }> {
    const filter = where?.trim() ?? ''
    const isGlob = /[*?[]/.test(filter)
    // 筛选条件本身是 glob 且落在分组内时，直接交给服务端匹配
    let pattern = table === REDIS_NO_PREFIX ? '*' : table
    if (filter && isGlob && (pattern === '*' || globToRegExp(pattern).test(filter.replace(/[*?]/g, 'x')))) pattern = filter
    const { keys, truncated } = await this.scan(c, pattern, MAX_SCAN_KEYS)
    let out = keys
    if (table === REDIS_NO_PREFIX) out = out.filter((k) => redisKeyGroup(k) === REDIS_NO_PREFIX)
    else if (table !== '*' && pattern !== table) {
      const re = globToRegExp(table)
      out = out.filter((k) => re.test(k))
    }
    if (filter && pattern !== filter) {
      if (isGlob) {
        const re = globToRegExp(filter)
        out = out.filter((k) => re.test(k))
      } else out = out.filter((k) => k.includes(filter))
    }
    return { keys: out.sort(), truncated, pattern }
  }

  /** 读取一批键的类型、过期时间、大小和值预览 */
  private async rowsFor(c: Redis, keys: string[]): Promise<CellValue[][]> {
    if (keys.length === 0) return []
    const meta = await c.pipeline(keys.flatMap((k) => [['type', k], ['ttl', k]])).exec()
    const types = keys.map((_, i) => str(meta?.[i * 2]?.[1]))
    const n = String(PREVIEW_ITEMS)
    const valueCmds = keys.map((k, i): string[][] => {
      switch (types[i]) {
        case 'string':
          return [['strlen', k], ['getrange', k, '0', String(MAX_STRING_CHARS - 1)]]
        case 'hash':
          return [['hlen', k], ['hscan', k, '0', 'COUNT', n]]
        case 'list':
          return [['llen', k], ['lrange', k, '0', String(PREVIEW_ITEMS - 1)]]
        case 'set':
          return [['scard', k], ['sscan', k, '0', 'COUNT', n]]
        case 'zset':
          return [['zcard', k], ['zrange', k, '0', String(PREVIEW_ITEMS - 1), 'WITHSCORES']]
        case 'stream':
          return [['xlen', k], ['xrevrange', k, '+', '-', 'COUNT', '10']]
        default:
          return [['exists', k], ['exists', k]]
      }
    })
    const values = await c.pipeline(valueCmds.flat()).exec()
    return keys.map((k, i) => {
      const size = values?.[i * 2]?.[1]
      const v = values?.[i * 2 + 1]?.[1] as any
      let value: CellValue
      switch (types[i]) {
        case 'string':
          value = str(v)
          break
        case 'hash':
          value = JSON.stringify(Object.fromEntries(pairs(v?.[1] ?? []).slice(0, PREVIEW_ITEMS)))
          break
        case 'list':
          value = JSON.stringify(v ?? [])
          break
        case 'set':
          value = JSON.stringify(((v?.[1] ?? []) as unknown[]).slice(0, PREVIEW_ITEMS).map(str).sort())
          break
        case 'zset':
          value = JSON.stringify(pairs(v ?? []).map(([member, score]) => ({ member, score: Number(score) })))
          break
        case 'stream':
          value = JSON.stringify(((v ?? []) as [unknown, unknown[]][]).map(([id, f]) => ({ id: str(id), ...Object.fromEntries(pairs(f)) })))
          break
        case 'none':
          value = null
          break
        default:
          value = `（${types[i]} 类型暂不支持预览，请在查询编辑器里用对应命令查看）`
      }
      const ttl = Number(meta?.[i * 2 + 1]?.[1])
      return [k, types[i], ttl >= 0 ? ttl : null, types[i] === 'none' ? null : Number(size ?? 0), value]
    })
  }

  async tableData(req: TableDataRequest): Promise<TableDataResponse> {
    const c = await this.client(req.ref.database)
    const { keys, truncated, pattern } = await this.keysOf(c, req.ref.table, req.where)
    if (req.orderBy === 'key' && req.orderDir === 'DESC') keys.reverse()
    const offset = Math.max(0, Math.floor(req.offset))
    const page = keys.slice(offset, offset + Math.max(1, Math.floor(req.limit)))
    const rows = (await this.rowsFor(c, page)).filter((r) => r[1] !== 'none')
    return {
      resultSet: {
        columns: [
          { name: 'key', type: 'string' },
          { name: 'type', type: 'string' },
          { name: 'ttl', type: '秒' },
          { name: 'size', type: 'integer' },
          { name: 'value' }
        ],
        rows,
        truncated: false
      },
      keyColumns: ['key'],
      editNote: `Redis 的修改逐条提交，不支持回滚。可以改 key（重命名）、ttl（留空表示永不过期）和 value；集合类型的 value 是 JSON，元素超过 ${PREVIEW_ITEMS} 个的键只显示前 ${PREVIEW_ITEMS} 个，不能在这里整体改写。${truncated ? `键太多，只扫描了前 ${MAX_SCAN_KEYS.toLocaleString()} 个。` : ''}`,
      sql: `SCAN 0 MATCH ${quoteRedisArg(pattern)} COUNT 1000`
    }
  }

  async tableCount(req: TableDataRequest): Promise<number> {
    const c = await this.client(req.ref.database)
    if (req.ref.table === REDIS_ALL_KEYS && !req.where?.trim()) return this.dbsize(c)
    return (await this.keysOf(c, req.ref.table, req.where)).keys.length
  }

  /** 把表格里填写的值写成指定类型的键（调用方保证键此时不存在或可以覆盖） */
  private writeCommands(key: string, type: string, raw: CellValue): string[][] {
    const text = raw === null || raw === undefined ? '' : String(raw)
    if (type === 'string') return [['set', key, text]]
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`${type} 类型的 value 需要是 JSON：${type === 'hash' ? '{"字段":"值"}' : type === 'zset' ? '[{"member":"a","score":1}]' : '["a","b"]'}`)
    }
    const s = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
    switch (type) {
      case 'hash': {
        if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('hash 的 value 需要是 JSON 对象')
        const flat = Object.entries(json).flatMap(([k, v]) => [k, s(v)])
        if (flat.length === 0) throw new Error('hash 至少要有一个字段')
        return [['hset', key, ...flat]]
      }
      case 'list':
      case 'set': {
        if (!Array.isArray(json) || json.length === 0) throw new Error(`${type} 的 value 需要是非空 JSON 数组`)
        return [[type === 'list' ? 'rpush' : 'sadd', key, ...json.map(s)]]
      }
      case 'zset': {
        if (!Array.isArray(json) || json.length === 0) throw new Error('zset 的 value 需要是非空数组：[{"member":"a","score":1}]')
        const flat = json.flatMap((e: any) => {
          const score = Number(e?.score)
          if (e?.member === undefined || Number.isNaN(score)) throw new Error('zset 的每个元素需要 member 和数字 score')
          return [String(score), s(e.member)]
        })
        return [['zadd', key, ...flat]]
      }
      default:
        throw new Error(`不支持在表格里写入 ${type} 类型，请在查询编辑器里用命令操作`)
    }
  }

  private ttlCommand(key: string, ttl: CellValue): string[] {
    if (ttl === null || ttl === undefined || String(ttl).trim() === '' || Number(ttl) < 0) return ['persist', key]
    const n = Number(ttl)
    if (!Number.isFinite(n)) throw new Error('ttl 需要是秒数，留空表示永不过期')
    return ['expire', key, String(Math.max(1, Math.floor(n)))]
  }

  private async atomic(c: Redis, commands: string[][]): Promise<void> {
    const res = await c.multi(commands).exec()
    const failed = res?.find(([err]) => err)
    if (failed?.[0]) throw failed[0]
  }

  async applyChanges(ref: TableRef, changes: RowChange[]): Promise<number> {
    const c = await this.client(ref.database)
    let done = 0
    for (const [i, ch] of changes.entries()) {
      try {
        if (ch.type === 'delete') {
          await c.call('UNLINK', str(ch.key.key))
        } else if (ch.type === 'insert') {
          const key = str(ch.values.key).trim()
          if (!key) throw new Error('key 不能为空')
          if (await c.exists(key)) throw new Error(`键 ${key} 已存在`)
          const type = str(ch.values.type).trim().toLowerCase() || 'string'
          const cmds = this.writeCommands(key, type, ch.values.value ?? '')
          if (ch.values.ttl !== undefined && ch.values.ttl !== null && String(ch.values.ttl).trim() !== '') cmds.push(this.ttlCommand(key, ch.values.ttl))
          await this.atomic(c, cmds)
        } else {
          let key = str(ch.key.key)
          const { values } = ch
          if ('type' in values || 'size' in values) throw new Error('type 和 size 不能直接修改')
          const cmds: string[][] = []
          if ('value' in values) {
            const type = str(await c.type(key))
            if (type === 'none') throw new Error(`键 ${key} 已不存在`)
            if (type === 'string') cmds.push(['set', key, str(values.value), 'KEEPTTL'])
            else {
              const size = Number(await c.call({ hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD' }[type] ?? 'EXISTS', key))
              if (!['hash', 'list', 'set', 'zset'].includes(type)) throw new Error(`不支持在表格里修改 ${type} 类型的值，请在查询编辑器里用命令操作`)
              if (size > PREVIEW_ITEMS) throw new Error(`这个键有 ${size} 个元素，表格里只显示了前 ${PREVIEW_ITEMS} 个，整体改写会丢数据；请在查询编辑器里用命令修改`)
              const write = this.writeCommands(key, type, values.value)
              const ttl = Number(await c.ttl(key))
              cmds.push(['del', key], ...write)
              if (ttl > 0) cmds.push(['expire', key, String(ttl)])
            }
          }
          if ('ttl' in values) cmds.push(this.ttlCommand(key, values.ttl))
          if ('key' in values) {
            const next = str(values.key).trim()
            if (!next) throw new Error('key 不能为空')
            if (next !== key) {
              if (await c.exists(next)) throw new Error(`键 ${next} 已存在`)
              cmds.push(['rename', key, next])
              key = next
            }
          }
          if (cmds.length) await this.atomic(c, cmds)
        }
        done++
      } catch (e) {
        throw new Error(`第 ${i + 1} 条修改失败：${errorMessage(e)}${done > 0 ? `\n（前 ${done} 条修改已生效，Redis 不支持回滚）` : ''}`)
      }
    }
    return done
  }

  /** 删除一个分组下的全部键（“删除”和“清空”对 Redis 是一回事） */
  async dropOrTruncate(ref: TableRef): Promise<void> {
    const c = await this.client(ref.database)
    if (ref.table === REDIS_ALL_KEYS) {
      await c.call('FLUSHDB')
      return
    }
    const pattern = ref.table === REDIS_NO_PREFIX ? '*' : ref.table
    let cursor = '0'
    do {
      const [next, batch] = (await c.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000')) as [string, string[]]
      cursor = str(next)
      const keys = ref.table === REDIS_NO_PREFIX ? batch.filter((k) => redisKeyGroup(str(k)) === REDIS_NO_PREFIX) : batch
      if (keys.length) await c.call('UNLINK', ...keys)
    } while (cursor !== '0')
  }

  /** 抽样一个分组：类型分布、hash 的字段、示例键 */
  private async sample(c: Redis, table: string, size = 50): Promise<{ total: number; truncated: boolean; types: Map<string, number>; fields: string[]; examples: string[] }> {
    const { keys, truncated } = await this.keysOf(c, table)
    const picked = keys.slice(0, size)
    const types = new Map<string, number>()
    const fields: string[] = []
    if (picked.length) {
      const res = await c.pipeline(picked.map((k) => ['type', k])).exec()
      const hashes: string[] = []
      picked.forEach((k, i) => {
        const t = str(res?.[i]?.[1])
        types.set(t, (types.get(t) ?? 0) + 1)
        if (t === 'hash' && hashes.length < 10) hashes.push(k)
      })
      if (hashes.length) {
        const hk = await c.pipeline(hashes.map((k) => ['hscan', k, '0', 'COUNT', '60'])).exec()
        for (const r of hk ?? []) for (const [f] of pairs(((r?.[1] as any)?.[1] ?? []) as unknown[])) if (!fields.includes(f) && fields.length < 80) fields.push(f)
      }
    }
    return { total: keys.length, truncated, types, fields, examples: picked.slice(0, 5) }
  }

  async describeTable(database: string, _schema: string | undefined, table: string): Promise<TableDetail> {
    const c = await this.client(database)
    const s = await this.sample(c, table)
    const typeText = [...s.types.entries()].map(([t, n]) => `${t} × ${n}`).join('，') || '（没有键）'
    const example = s.examples[0] ?? 'key'
    const mainType = [...s.types.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'string'
    const read: Record<string, string> = {
      string: `GET ${quoteRedisArg(example)}`,
      hash: `HGETALL ${quoteRedisArg(example)}`,
      list: `LRANGE ${quoteRedisArg(example)} 0 99`,
      set: `SMEMBERS ${quoteRedisArg(example)}`,
      zset: `ZRANGE ${quoteRedisArg(example)} 0 99 WITHSCORES`,
      stream: `XREVRANGE ${quoteRedisArg(example)} + - COUNT 10`
    }
    const lines = [
      `# 键分组 ${table}（${redisDbName(redisDbIndex(database))}）`,
      `# 键数量：${s.total.toLocaleString()}${s.truncated ? '+（只扫描了一部分）' : ''}`,
      `# 类型分布（抽样 ${[...s.types.values()].reduce((a, b) => a + b, 0)} 个）：${typeText}`,
      ...(s.fields.length ? [`# hash 字段：${s.fields.join(', ')}`] : []),
      ...(s.examples.length ? [`# 示例键：${s.examples.join(', ')}`] : []),
      '',
      `SCAN 0 MATCH ${quoteRedisArg(table === REDIS_NO_PREFIX ? '*' : table)} COUNT 100`,
      `TYPE ${quoteRedisArg(example)}`,
      `TTL ${quoteRedisArg(example)}`,
      read[mainType] ?? `TYPE ${quoteRedisArg(example)}`
    ]
    return {
      name: table,
      type: 'table',
      columns: [
        { name: 'key', dataType: 'string', nullable: false, defaultValue: null, isPrimaryKey: true, comment: '键名' },
        { name: 'type', dataType: 'string', nullable: false, defaultValue: null, isPrimaryKey: false, comment: `数据类型：${typeText}` },
        { name: 'ttl', dataType: 'integer', nullable: true, defaultValue: null, isPrimaryKey: false, comment: '剩余过期时间（秒），空表示永不过期' },
        { name: 'size', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: false, comment: 'string 为字节数，其他类型为元素个数' },
        { name: 'value', dataType: mainType, nullable: true, defaultValue: null, isPrimaryKey: false, comment: s.fields.length ? `hash 字段：${s.fields.join(', ')}` : '值（集合类型以 JSON 展示）' }
      ],
      indexes: [],
      foreignKeys: [],
      primaryKey: ['key'],
      ddl: lines.join('\n'),
      comment: `${s.total.toLocaleString()} 个键 · ${typeText}`
    }
  }

  async schemaSnapshot(database: string): Promise<SchemaSnapshot> {
    const c = await this.client(database)
    const groups = (await this.groups(database)).filter((g) => g.name !== REDIS_ALL_KEYS).slice(0, 60)
    const tables: SchemaSnapshot['tables'] = []
    const hashGroups = groups.filter((g) => g.type === 'hash')
    const hk = hashGroups.length ? await c.pipeline(hashGroups.map((g) => ['hscan', g.sample, '0', 'COUNT', '60'])).exec() : []
    const fieldsOf = new Map(hashGroups.map((g, i) => [g.name, pairs((((hk?.[i]?.[1] as any)?.[1] ?? []) as unknown[])).map(([f]) => f).slice(0, 60)]))
    for (const g of groups) {
      const fields = fieldsOf.get(g.name)
      tables.push({
        name: g.name,
        type: 'table',
        comment: `${g.count.toLocaleString()} 个键，类型 ${g.type}，示例 ${g.sample}`,
        columns: fields?.length
          ? fields.map((f) => ({ name: f, type: 'field', pk: false, nullable: true }))
          : [{ name: 'value', type: g.type, pk: false, nullable: true }]
      })
    }
    return { database, tables }
  }

  checkReadonly(text: string): ReadonlyCheck {
    return checkReadonlyRedis(text)
  }

  async runReadonly(database: string, text: string, maxRows: number): Promise<ResultSet> {
    const [cmd] = splitRedisCommands(text)
    if (!cmd) throw new Error('命令为空')
    const c = await this.client(database)
    let timer: NodeJS.Timeout | undefined
    try {
      const reply = await Promise.race([
        c.call(cmd.args[0], ...cmd.args.slice(1)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('查询超过 30 秒，已中止')), READONLY_TIMEOUT_MS)
        })
      ])
      return tabulateReply(cmd.args, reply, maxRows)
    } finally {
      clearTimeout(timer)
    }
  }

  async openSession(database?: string): Promise<Session> {
    return new RedisSession(this, database ? redisDbIndex(database) : this.defaultDb)
  }

  async close(): Promise<void> {
    for (const c of this.clients.values()) c.disconnect()
    this.clients.clear()
  }
}

class RedisSession implements Session {
  private client: Redis | undefined
  private cancelled = false

  constructor(
    private readonly driver: RedisDriver,
    private db: number
  ) {}

  get database(): string {
    return redisDbName(this.db)
  }

  private async conn(): Promise<Redis> {
    if (this.client && this.client.status === 'ready') return this.client
    this.client?.disconnect()
    this.client = await this.driver.connectClient(this.db)
    return this.client
  }

  async execute(text: string, rowLimit: number): Promise<StatementResult[]> {
    const results: StatementResult[] = []
    this.cancelled = false
    let commands
    try {
      commands = splitRedisCommands(text)
    } catch (e) {
      return [{ sql: text, kind: 'error', error: errorMessage(e), durationMs: 0 }]
    }
    for (const cmd of commands) {
      const started = performance.now()
      try {
        if (REDIS_UNSUPPORTED.has(cmd.args[0])) throw new Error(`查询编辑器不支持 ${cmd.args[0]}（会长期占用连接或改变连接状态）`)
        const c = await this.conn()
        const reply = await c.call(cmd.args[0], ...cmd.args.slice(1))
        if (cmd.args[0] === 'SELECT') this.db = redisDbIndex(cmd.args[1])
        results.push({ sql: cmd.text, kind: 'rows', resultSet: tabulateReply(cmd.args, reply, rowLimit), durationMs: performance.now() - started })
      } catch (e) {
        results.push({ sql: cmd.text, kind: 'error', error: this.cancelled ? '已取消' : errorMessage(e), durationMs: performance.now() - started })
        break
      }
    }
    return results
  }

  /** Redis 没有取消单条命令的办法：断开这条连接，下次执行时重连 */
  async cancel(): Promise<void> {
    this.cancelled = true
    this.client?.disconnect()
    this.client = undefined
  }

  async useDatabase(db: string): Promise<void> {
    const index = redisDbIndex(db)
    if (index === this.db) return
    this.db = index
    if (this.client && this.client.status === 'ready') await this.client.select(index)
  }

  async close(): Promise<void> {
    this.client?.disconnect()
    this.client = undefined
  }
}
