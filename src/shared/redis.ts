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
  CLIENT: new Set(['ID', 'GETNAME', 'INFO'])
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

/** 用户手动执行前需要二次确认的命令 */
export function findDangerousRedis(text: string): DangerWarning[] {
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
    const reason = DANGEROUS[name] ?? DANGEROUS_SUB[name]?.[(sub ?? '').toUpperCase()]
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
