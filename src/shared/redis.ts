// Redis 命令：编辑器里一行一条命令（redis-cli 语法），# 或 -- 或 // 开头的行是注释
import type { DangerWarning, ReadonlyCheck } from './sql'

export interface RedisCommand {
  /** 命令名（大写）和参数，已去掉引号并处理转义 */
  args: string[]
  text: string
  start: number
  end: number
}

/** 把一行命令切成参数：支持 "..."（含 \n \t \xHH 等转义）和 '...'（只有 \' 转义） */
export function parseRedisArgs(line: string): string[] {
  const args: string[] = []
  let i = 0
  const n = line.length
  while (i < n) {
    while (i < n && /\s/.test(line[i])) i++
    if (i >= n) break
    let cur = ''
    const q = line[i]
    if (q === '"' || q === "'") {
      i++
      let closed = false
      while (i < n) {
        const c = line[i]
        if (c === '\\' && i + 1 < n) {
          const e = line[i + 1]
          if (q === "'") {
            if (e === "'") {
              cur += "'"
              i += 2
              continue
            }
            cur += c
            i++
            continue
          }
          if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 2, i + 4))) {
            cur += String.fromCharCode(parseInt(line.slice(i + 2, i + 4), 16))
            i += 4
            continue
          }
          const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' }
          cur += map[e] ?? e
          i += 2
          continue
        }
        if (c === q) {
          closed = true
          i++
          break
        }
        cur += c
        i++
      }
      if (!closed) throw new Error('引号没有闭合')
      args.push(cur)
    } else {
      while (i < n && !/\s/.test(line[i])) cur += line[i++]
      args.push(cur)
    }
  }
  return args
}

const COMMENT_RE = /^(#|--|\/\/)/

export function splitRedisCommands(text: string): RedisCommand[] {
  const out: RedisCommand[] = []
  let pos = 0
  for (const line of text.split('\n')) {
    const start = pos + (line.length - line.trimStart().length)
    const trimmed = line.trim().replace(/;$/, '').trimEnd()
    const end = start + trimmed.length
    pos += line.length + 1
    if (!trimmed || COMMENT_RE.test(trimmed)) continue
    const args = parseRedisArgs(trimmed)
    if (args.length === 0) continue
    args[0] = args[0].toUpperCase()
    out.push({ args, text: trimmed, start, end })
  }
  return out
}

/** 光标所在行的命令；光标在空行或注释上时取前一条 */
export function redisCommandAt(text: string, offset: number): RedisCommand | undefined {
  const cmds = splitRedisCommands(text)
  let best: RedisCommand | undefined
  for (const c of cmds) {
    if (offset >= c.start && offset <= c.end + 1) return c
    if (c.start <= offset) best = c
  }
  return best ?? cmds[0]
}

/** 不带子命令限制的只读命令 */
const READONLY = new Set([
  // 通用
  'GET', 'MGET', 'STRLEN', 'GETRANGE', 'SUBSTR', 'EXISTS', 'TYPE', 'TTL', 'PTTL', 'EXPIRETIME', 'PEXPIRETIME', 'DBSIZE', 'SCAN', 'RANDOMKEY', 'INFO', 'PING', 'ECHO', 'TIME', 'LCS',
  // hash
  'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSTRLEN', 'HSCAN', 'HRANDFIELD', 'HTTL', 'HPTTL',
  // list
  'LRANGE', 'LLEN', 'LINDEX', 'LPOS',
  // set
  'SMEMBERS', 'SCARD', 'SISMEMBER', 'SMISMEMBER', 'SRANDMEMBER', 'SSCAN', 'SINTER', 'SUNION', 'SDIFF', 'SINTERCARD',
  // zset
  'ZRANGE', 'ZREVRANGE', 'ZRANGEBYSCORE', 'ZREVRANGEBYSCORE', 'ZRANGEBYLEX', 'ZREVRANGEBYLEX', 'ZCARD', 'ZCOUNT', 'ZLEXCOUNT', 'ZSCORE', 'ZMSCORE', 'ZRANK', 'ZREVRANK', 'ZSCAN', 'ZRANDMEMBER', 'ZINTER', 'ZUNION', 'ZDIFF', 'ZINTERCARD',
  // stream
  'XRANGE', 'XREVRANGE', 'XLEN', 'XPENDING',
  // bitmap / hyperloglog / geo
  'GETBIT', 'BITCOUNT', 'BITPOS', 'PFCOUNT', 'GEOPOS', 'GEODIST', 'GEOHASH', 'GEOSEARCH', 'GEORADIUS_RO', 'GEORADIUSBYMEMBER_RO',
  // 模块：RedisJSON 的读取命令
  'JSON.GET', 'JSON.MGET', 'JSON.TYPE', 'JSON.STRLEN', 'JSON.ARRLEN', 'JSON.OBJLEN', 'JSON.OBJKEYS'
])

/** 只有指定子命令才是只读的命令 */
const READONLY_SUB: Record<string, Set<string>> = {
  OBJECT: new Set(['ENCODING', 'IDLETIME', 'FREQ', 'REFCOUNT']),
  MEMORY: new Set(['USAGE']),
  XINFO: new Set(['STREAM', 'GROUPS', 'CONSUMERS']),
  SLOWLOG: new Set(['GET', 'LEN']),
  CLIENT: new Set(['ID', 'GETNAME', 'INFO']),
  // 查看集群状态（单机上服务端会报 cluster support disabled，规则在三种模式下一致）
  CLUSTER: new Set(['INFO', 'NODES', 'SLOTS', 'SHARDS', 'MYID', 'KEYSLOT', 'COUNTKEYSINSLOT'])
}

/** AI 自动执行前的只读检查：只放行白名单里的读取命令 */
export function checkReadonlyRedis(text: string): ReadonlyCheck {
  let cmds: RedisCommand[]
  try {
    cmds = splitRedisCommands(text)
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) }
  }
  if (cmds.length === 0) return { ok: false, reason: '命令为空' }
  if (cmds.length > 1) return { ok: false, reason: '一次只能执行一条命令' }
  const [name, sub] = cmds[0].args
  if (name === 'KEYS') return { ok: false, reason: 'KEYS 会阻塞服务器，请改用 SCAN 0 MATCH 模式 COUNT 数量' }
  if (READONLY.has(name)) {
    // 这几条在带 STORE 参数时会写入
    if (['GEOSEARCH', 'GEORADIUS_RO', 'GEORADIUSBYMEMBER_RO'].includes(name) && cmds[0].args.some((a) => /^STORE(DIST)?$/i.test(a))) {
      return { ok: false, reason: `${name} 带 STORE 参数会写入数据` }
    }
    return { ok: true }
  }
  const subs = READONLY_SUB[name]
  if (subs) {
    return subs.has((sub ?? '').toUpperCase())
      ? { ok: true }
      : { ok: false, reason: `只允许 ${name} ${[...subs].join(' / ')}，当前是 ${name} ${sub ?? ''}`.trim() }
  }
  return { ok: false, reason: `${name} 不在只读命令白名单里；AI 只能执行 GET、HGETALL、LRANGE、SMEMBERS、ZRANGE、SCAN、TYPE、TTL、INFO 等读取命令` }
}

const DANGEROUS: Record<string, string> = {
  FLUSHALL: '清空所有库的全部数据（FLUSHALL）',
  FLUSHDB: '清空当前库的全部数据（FLUSHDB）',
  KEYS: 'KEYS 会遍历全部键，数据量大时会阻塞服务器，建议改用 SCAN',
  SHUTDOWN: '关闭 Redis 服务（SHUTDOWN）',
  SWAPDB: '交换两个库的全部数据（SWAPDB）',
  REPLICAOF: '修改主从复制关系',
  SLAVEOF: '修改主从复制关系',
  DEBUG: '调试命令，可能导致服务崩溃或阻塞（DEBUG）',
  FAILOVER: '触发主从切换（FAILOVER）',
  RESTORE: '用序列化数据覆盖键（RESTORE）',
  MIGRATE: '把键迁移到其他实例（MIGRATE）'
}

const DANGEROUS_SUB: Record<string, Record<string, string>> = {
  CONFIG: { SET: '修改服务器配置（CONFIG SET）', REWRITE: '重写配置文件（CONFIG REWRITE）', RESETSTAT: '重置统计信息（CONFIG RESETSTAT）' },
  SCRIPT: { FLUSH: '清除所有已缓存的脚本（SCRIPT FLUSH）', KILL: '终止正在运行的脚本（SCRIPT KILL）' },
  FUNCTION: { FLUSH: '删除所有函数库（FUNCTION FLUSH）', DELETE: '删除函数库（FUNCTION DELETE）' },
  ACL: { SETUSER: '修改用户权限（ACL SETUSER）', DELUSER: '删除用户（ACL DELUSER）' },
  CLIENT: { KILL: '断开其他客户端的连接（CLIENT KILL）', PAUSE: '暂停所有客户端（CLIENT PAUSE）' },
  CLUSTER: { RESET: '重置集群节点（CLUSTER RESET）', FAILOVER: '触发集群故障转移', FORGET: '从集群移除节点', FLUSHSLOTS: '清除节点的槽位信息' }
}

/** Cluster 下没有键、只会发到一个主节点的危险命令（RESTORE / MIGRATE 带键，按键路由，不在此列） */
const KEYLESS_DANGEROUS = new Set(['FLUSHALL', 'FLUSHDB', 'SHUTDOWN', 'SWAPDB', 'REPLICAOF', 'SLAVEOF', 'DEBUG', 'FAILOVER', 'CONFIG', 'SCRIPT', 'FUNCTION', 'ACL', 'CLIENT', 'CLUSTER'])

/**
 * 用户手动执行前需要二次确认的命令。
 * cluster 为 true 时：FLUSHDB / FLUSHALL 说明会被拒绝；其他没有键的危险命令注明只作用于一个主节点。
 */
export function findDangerousRedis(text: string, opts: { cluster?: boolean } = {}): DangerWarning[] {
  const warnings: DangerWarning[] = []
  let cmds: RedisCommand[]
  try {
    cmds = splitRedisCommands(text)
  } catch {
    return warnings
  }
  for (const c of cmds) {
    const [name, sub] = c.args
    const short = c.text.length > 160 ? c.text.slice(0, 160) + '…' : c.text
    let reason = DANGEROUS[name] ?? DANGEROUS_SUB[name]?.[(sub ?? '').toUpperCase()]
    if (reason && opts.cluster && KEYLESS_DANGEROUS.has(name)) {
      reason =
        name === 'FLUSHDB' || name === 'FLUSHALL'
          ? `${reason}：Cluster 模式下查询编辑器不执行这条命令（只会清空一个主节点），请用对象树的「清空」`
          : `${reason}：Cluster 模式下只作用于其中一个主节点（第一个主节点），不是整个集群`
    }
    if (reason) warnings.push({ sql: short, reason })
    else if ((name === 'DEL' || name === 'UNLINK') && c.args.length > 6) warnings.push({ sql: short, reason: `一次删除 ${c.args.length - 1} 个键` })
  }
  return warnings
}

/** 会长期占用连接、在查询编辑器里无法使用的命令 */
export const REDIS_UNSUPPORTED = new Set(['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC', 'QUIT', 'RESET', 'HELLO', 'AUTH'])

/** 执行后键空间可能发生增删，需要刷新侧边栏 */
export function redisChangesKeyspace(text: string): boolean {
  try {
    return splitRedisCommands(text).some((c) => /^(FLUSHALL|FLUSHDB|DEL|UNLINK|RENAME|RENAMENX|SWAPDB|RESTORE|COPY|MOVE)$/.test(c.args[0]))
  } catch {
    return false
  }
}

/** 格式化：去掉行首尾空白，命令名大写，保留注释和空行 */
export function formatRedis(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim()
      if (!t || COMMENT_RE.test(t)) return t
      const m = /^(\S+)([\s\S]*)$/.exec(t)!
      return m[1].toUpperCase() + m[2]
    })
    .join('\n')
}

/** 库名与编号互转：界面上用 db0、db1… */
export function redisDbName(index: number): string {
  return `db${index}`
}

export function redisDbIndex(name: string | undefined): number {
  const m = /(\d+)/.exec(name ?? '')
  return m ? Number(m[1]) : 0
}

/** 没有 “:” 分隔符的键归到这个分组 */
export const REDIS_NO_PREFIX = '(无前缀)'
export const REDIS_ALL_KEYS = '*'

/** 键所属的分组：第一个冒号之前的部分 + ":*" */
export function redisKeyGroup(key: string): string {
  const i = key.indexOf(':')
  return i > 0 ? `${key.slice(0, i)}:*` : REDIS_NO_PREFIX
}

/** 把参数还原成可以粘贴到 redis-cli 的写法 */
export function quoteRedisArg(arg: string): string {
  if (arg !== '' && /^[^\s"'\\]+$/.test(arg)) return arg
  return '"' + arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + '"'
}

// ---------------- Cluster / Sentinel ----------------

export interface RedisAddress {
  host: string
  port: number
}

/** 解析 `host:port`（IPv6 写成 `[::1]:6379`）；没写端口时用 defaultPort。格式不对时抛错 */
export function parseRedisAddress(text: string, defaultPort = 6379): RedisAddress {
  const t = text.trim()
  let host: string
  let port: string | undefined
  const v6 = /^\[([^\]]+)\](?::(\d*))?$/.exec(t)
  if (v6) {
    host = v6[1]
    port = v6[2]
  } else {
    const i = t.lastIndexOf(':')
    // 不带方括号的 IPv6（冒号不止一个）整体当作主机
    if (i >= 0 && t.indexOf(':') === i) {
      host = t.slice(0, i)
      port = t.slice(i + 1)
    } else host = t
  }
  host = host.trim()
  if (!host || /\s/.test(host)) throw new Error(`地址「${text}」格式不对，应为 主机:端口`)
  if (port === undefined || port === '') return { host, port: defaultPort }
  const n = Number(port)
  if (!/^\d+$/.test(port) || n < 1 || n > 65535) throw new Error(`地址「${text}」的端口不对，应为 1–65535 的数字`)
  return { host, port: n }
}

/** 解析一组地址（每项一行，空行忽略）；label 用于报错，如“Cluster 节点” */
export function parseRedisAddressList(lines: string[] | undefined, label: string, defaultPort = 6379): RedisAddress[] {
  const out: RedisAddress[] = []
  const seen = new Set<string>()
  for (const line of lines ?? []) {
    if (!line.trim()) continue
    try {
      const a = parseRedisAddress(line, defaultPort)
      // 重复的地址去重
      if (seen.has(redisNodeKey(a))) continue
      seen.add(redisNodeKey(a))
      out.push(a)
    } catch (e) {
      throw new Error(`${label}：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (out.length === 0) throw new Error(`请至少填写一个${label}（主机:端口）`)
  return out
}

/** ioredis natMap 的键：服务端返回的 `host:port`（IPv6 不带方括号） */
export function redisNodeKey(a: RedisAddress): string {
  return `${a.host}:${a.port}`
}

/**
 * 解析地址映射：每项 `服务端返回的地址:端口=可达地址:端口`，# 开头的行是注释。
 * 返回 ioredis natMap 需要的对象；没有映射时返回 undefined（直接用服务端返回的地址）。
 */
export function parseRedisNatMap(lines: string[] | undefined): Record<string, RedisAddress> | undefined {
  const map: Record<string, RedisAddress> = {}
  const lineOf = new Map<string, number>()
  let n = 0
  for (const [i, raw] of (lines ?? []).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) throw new Error(`地址映射第 ${i + 1} 行格式不对，应为 内网地址:端口=可达地址:端口`)
    try {
      const from = parseRedisAddress(line.slice(0, eq), NaN)
      const to = parseRedisAddress(line.slice(eq + 1), NaN)
      if (Number.isNaN(from.port) || Number.isNaN(to.port)) throw new Error('两边都要写端口')
      const key = redisNodeKey(from)
      const first = lineOf.get(key)
      if (first !== undefined) throw new Error(`与第 ${first} 行的源地址重复（${key}）`)
      lineOf.set(key, i + 1)
      map[key] = to
      n++
    } catch (e) {
      throw new Error(`地址映射第 ${i + 1} 行：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return n ? map : undefined
}

/**
 * Cluster 下 SCAN 的游标：`节点序号-游标`，从 0 开始依次扫完每个主节点，跨节点不漏不重。
 * 用户写的 0 表示从第一个节点开始。格式不对时返回 undefined。
 */
export function parseClusterScanCursor(cursor: string | undefined): { node: number; cursor: string } | undefined {
  const c = (cursor ?? '').trim()
  if (c === '0') return { node: 0, cursor: '0' }
  const m = /^(\d+)-(\d+)$/.exec(c)
  return m ? { node: Number(m[1]), cursor: m[2] } : undefined
}

/** 某个节点扫完一页后的下一个合并游标；全部节点都扫完时为 '0' */
export function nextClusterScanCursor(node: number, nodeCursor: string, nodeCount: number): string {
  if (nodeCursor !== '0') return `${node}-${nodeCursor}`
  return node + 1 < nodeCount ? `${node + 1}-0` : '0'
}

const CROSS_SLOT_RE = /CROSSSLOT|belong to the same slot|same slots allocation group/i
const CONNECT_RE =
  /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|connect ETIMEDOUT|Connection is closed|None of startup nodes is available|Failed to refresh slots cache|Too many Cluster redirections|All sentinels are unreachable|Node is disconnected|主节点不可达/i

export interface RedisErrorContext {
  mode: 'standalone' | 'cluster' | 'sentinel'
  masterName?: string
  /** 是否已经填写了地址映射 */
  hasNatMap?: boolean
}

/** 把 Cluster / Sentinel 下常见的原始错误翻译成能看懂的中文提示；其他错误原样返回 */
export function explainRedisError(message: string, ctx: RedisErrorContext): string {
  if (ctx.mode === 'standalone' || message.includes('原始错误：')) return message
  if (CROSS_SLOT_RE.test(message)) {
    return `这些键不在同一个哈希槽：Redis Cluster 不支持跨槽的多键命令、事务和 Lua 脚本（包括 RENAME 到不同槽的键名）。可以给相关的键加相同的哈希标签（如 {order}:1 和 {order}:2），或改成逐个键执行。\n原始错误：${message}`
  }
  if (ctx.mode === 'cluster' && /SELECT is not allowed|ERR SELECT/i.test(message)) {
    return `Redis Cluster 只有 db0，不能切换到其他库。\n原始错误：${message}`
  }
  if (/^READONLY\b/.test(message) && ctx.mode === 'sentinel') {
    return `当前连接的节点已变为只读从节点（发生了主从切换）。已断开旧连接，请重新执行，下次会通过哨兵连接到新的主节点（当前库会自动恢复）。\n原始错误：${message}`
  }
  if (!CONNECT_RE.test(message)) return message
  const natHint = ctx.hasNatMap
    ? '请检查连接设置里的「地址映射」是否覆盖了服务端返回的全部节点地址。'
    : '如果服务端返回的是内网地址（云上或容器中常见），请在连接设置的「地址映射」里把它们映射到本机可达的地址。'
  if (ctx.mode === 'sentinel') {
    if (/All sentinels are unreachable/i.test(message)) {
      return `无法从哨兵取得主节点地址：哨兵都连不上，或哨兵里没有名为「${ctx.masterName ?? ''}」的主节点。请检查哨兵地址、主节点名称和哨兵密码。\n原始错误：${message}`
    }
    return `无法连接到哨兵返回的主节点，或连接已断开（可能发生了主从切换，下次使用时会通过哨兵重新连接）。${natHint}\n原始错误：${message}`
  }
  return `无法连接到 Redis Cluster 的节点。${natHint}\n原始错误：${message}`
}
