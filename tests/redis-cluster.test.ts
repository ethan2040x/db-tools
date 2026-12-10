import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cluster, Redis } from 'ioredis'
import {
  checkReadonlyRedis,
  explainRedisError,
  findDangerousRedis,
  nextClusterScanCursor,
  parseClusterScanCursor,
  parseRedisAddress,
  parseRedisAddressList,
  parseRedisNatMap
} from '@shared/redis'
import { redisModeOf, sshUnsupportedReason } from '@shared/types'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { RedisDriver } from '../src/main/db/redis'
import { runDbTool } from '../src/main/ai/tools'

// 不依赖容器的纯逻辑在前；集成用例需要 docker-compose.yml 里的 redis-cluster / redis-sentinel 两个 profile，
// 对应端口不通时自动跳过（启动命令见 docker-compose.yml 顶部注释）。集成用例自己造的键都用 e2e10: 前缀，结束后清掉。

const codec = { encrypt: (s: string) => 'enc:' + Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s.slice(4), 'base64').toString() }

describe('Redis Cluster / Sentinel：地址与映射解析', () => {
  it('解析 host:port', () => {
    expect(parseRedisAddress('10.0.0.1:7000')).toEqual({ host: '10.0.0.1', port: 7000 })
    expect(parseRedisAddress(' redis.internal ')).toEqual({ host: 'redis.internal', port: 6379 })
    expect(parseRedisAddress('s1', 26379)).toEqual({ host: 's1', port: 26379 })
    expect(parseRedisAddress('[::1]:7001')).toEqual({ host: '::1', port: 7001 })
    expect(parseRedisAddress('fe80::1')).toEqual({ host: 'fe80::1', port: 6379 })
    expect(() => parseRedisAddress('h:abc')).toThrow('端口不对')
    expect(() => parseRedisAddress('h:70000')).toThrow('端口不对')
    expect(() => parseRedisAddress(':7000')).toThrow('格式不对')
  })

  it('解析地址列表：忽略空行，报错带上标签', () => {
    expect(parseRedisAddressList(['a:1', '', ' b:2 '], 'Cluster 节点')).toEqual([
      { host: 'a', port: 1 },
      { host: 'b', port: 2 }
    ])
    expect(() => parseRedisAddressList([], 'Cluster 节点')).toThrow('请至少填写一个Cluster 节点')
    expect(() => parseRedisAddressList(['a:x'], '哨兵')).toThrow(/^哨兵：/)
  })

  it('解析地址映射', () => {
    expect(parseRedisNatMap(undefined)).toBeUndefined()
    expect(parseRedisNatMap(['', '# 注释'])).toBeUndefined()
    expect(parseRedisNatMap(['10.0.1.2:6379=127.0.0.1:17001', ' 10.0.1.3:6379 = redis.example.com:7002 ', '[fd00::1]:6379=127.0.0.1:1'])).toEqual({
      '10.0.1.2:6379': { host: '127.0.0.1', port: 17001 },
      '10.0.1.3:6379': { host: 'redis.example.com', port: 7002 },
      'fd00::1:6379': { host: '127.0.0.1', port: 1 }
    })
    expect(() => parseRedisNatMap(['10.0.1.2:6379'])).toThrow('第 1 行格式不对')
    expect(() => parseRedisNatMap(['ok:1=ok:2', '10.0.1.2=127.0.0.1:1'])).toThrow('第 2 行：两边都要写端口')
    // 同一个源地址写了两行：报错而不是后一行悄悄覆盖前一行
    expect(() => parseRedisNatMap(['10.0.1.2:6379=127.0.0.1:1', '# x', '10.0.1.2:6379=127.0.0.1:2'])).toThrow('地址映射第 3 行：与第 1 行的源地址重复（10.0.1.2:6379）')
    // 节点、哨兵列表里的重复项去重
    expect(parseRedisAddressList(['a:1', 'a:1', ' a:1 ', 'b'], '哨兵', 26379)).toEqual([
      { host: 'a', port: 1 },
      { host: 'b', port: 26379 }
    ])
  })

  it('Cluster 下的危险命令确认：FLUSHDB / FLUSHALL 说明会被拒绝，其他无键命令注明只作用于一个主节点', () => {
    const reasons = (t: string, cluster: boolean) => findDangerousRedis(t, { cluster }).map((w) => w.reason)
    expect(reasons('FLUSHDB', false)).toEqual(['清空当前库的全部数据（FLUSHDB）'])
    expect(reasons('FLUSHDB', true)[0]).toContain('Cluster 模式下查询编辑器不执行这条命令')
    expect(reasons('FLUSHALL', true)[0]).toContain('请用对象树的「清空」')
    expect(reasons('SCRIPT FLUSH', true)[0]).toContain('只作用于其中一个主节点')
    expect(reasons('CONFIG SET maxmemory 1', true)[0]).toContain('只作用于其中一个主节点')
    // 带键的危险命令按键路由，不加说明
    expect(reasons('RESTORE k 0 x', true)).toEqual(['用序列化数据覆盖键（RESTORE）'])
  })

  it('Cluster 下 SCAN 的合并游标', () => {
    expect(parseClusterScanCursor('0')).toEqual({ node: 0, cursor: '0' })
    expect(parseClusterScanCursor('2-1536')).toEqual({ node: 2, cursor: '1536' })
    expect(parseClusterScanCursor('1536')).toBeUndefined()
    expect(parseClusterScanCursor(undefined)).toBeUndefined()
    // 节点内还没扫完：留在这个节点；扫完：换下一个节点；最后一个节点扫完：0
    expect(nextClusterScanCursor(0, '17', 3)).toBe('0-17')
    expect(nextClusterScanCursor(0, '0', 3)).toBe('1-0')
    expect(nextClusterScanCursor(2, '0', 3)).toBe('0')
    expect(nextClusterScanCursor(0, '0', 1)).toBe('0')
  })

  it('错误翻译：跨槽、连接失败、哨兵', () => {
    const cluster = { mode: 'cluster' as const }
    expect(explainRedisError("CROSSSLOT Keys in request don't hash to the same slot", cluster)).toMatch(/^这些键不在同一个哈希槽.*\n原始错误：CROSSSLOT/s)
    expect(explainRedisError('All keys in the pipeline should belong to the same slots allocation group', cluster)).toContain('哈希标签')
    expect(explainRedisError('None of startup nodes is available', cluster)).toContain('「地址映射」里把它们映射')
    expect(explainRedisError('Redis Cluster 有主节点不可达，已停止操作', cluster)).toContain('地址映射')
    expect(explainRedisError('Redis 建连超过 12 秒仍未完成（connect ETIMEDOUT）', { mode: 'sentinel' })).toContain('地址映射')
    expect(explainRedisError('connect ECONNREFUSED 10.0.0.1:6379', { mode: 'cluster', hasNatMap: true })).toContain('是否覆盖了服务端返回的全部节点地址')
    expect(explainRedisError('All sentinels are unreachable and retry is disabled.', { mode: 'sentinel', masterName: 'mymaster' })).toContain('没有名为「mymaster」的主节点')
    expect(explainRedisError('connect ECONNREFUSED 127.0.0.1:16999', { mode: 'sentinel' })).toContain('地址映射')
    expect(explainRedisError("READONLY You can't write against a read only replica.", { mode: 'sentinel' })).toContain('主从切换')
    // 单机和普通错误原样返回；已翻译过的不重复翻译
    expect(explainRedisError("CROSSSLOT x", { mode: 'standalone' })).toBe('CROSSSLOT x')
    expect(explainRedisError('WRONGTYPE Operation against a key', cluster)).toBe('WRONGTYPE Operation against a key')
    const once = explainRedisError('None of startup nodes is available', cluster)
    expect(explainRedisError(once, cluster)).toBe(once)
  })

  it('部署模式与 SSH 隧道的组合', () => {
    expect(redisModeOf({ type: 'redis' })).toBe('standalone')
    expect(redisModeOf({ type: 'redis', redisMode: 'cluster' })).toBe('cluster')
    expect(redisModeOf({ type: 'mysql', redisMode: 'cluster' })).toBe('standalone')
    expect(sshUnsupportedReason({ type: 'redis', redisMode: 'cluster', ssh: { enabled: true } })).toContain('Cluster 模式不支持 SSH 隧道')
    expect(sshUnsupportedReason({ type: 'redis', redisMode: 'sentinel', ssh: { enabled: true } })).toContain('Sentinel 模式不支持 SSH 隧道')
    expect(sshUnsupportedReason({ type: 'redis', redisMode: 'cluster', ssh: { enabled: false } })).toBeUndefined()
    expect(sshUnsupportedReason({ type: 'redis', ssh: { enabled: true } })).toBeUndefined()
  })

  it('只读白名单：CLUSTER 的查看类子命令在三种模式下一致放行', () => {
    for (const ok of ['CLUSTER INFO', 'cluster nodes', 'CLUSTER SHARDS', 'CLUSTER KEYSLOT k']) expect(checkReadonlyRedis(ok), ok).toEqual({ ok: true })
    for (const bad of ['CLUSTER RESET', 'CLUSTER FAILOVER', 'CLUSTER ADDSLOTS 1', 'READWRITE']) expect(checkReadonlyRedis(bad).ok, bad).toBe(false)
  })

  it('驱动创建时检查配置', () => {
    expect(() => new RedisDriver({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: [] })).toThrow('请至少填写一个Cluster 节点')
    expect(() => new RedisDriver({ name: 's', type: 'redis', redisMode: 'sentinel', sentinels: ['127.0.0.1:26379'] })).toThrow('主节点名称')
    expect(() => new RedisDriver({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: ['a:1'], natMap: ['oops'] })).toThrow('地址映射第 1 行')
    const d = new RedisDriver({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: ['127.0.0.1:1'], database: '5' })
    expect(d.defaultDatabase()).toBe('db0')
    // 单机模式不检查这些字段
    expect(new RedisDriver({ name: 'r', type: 'redis', nodes: ['bad'], natMap: ['bad'] }).defaultDatabase()).toBe('db0')
  })
})

describe('Redis Cluster / Sentinel：连接配置的保存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbtools-redis-cfg-'))
  const store = new AppStore(dir, codec)

  it('哨兵密码加密保存，界面只拿到 hasSentinelPassword；留空表示不修改', () => {
    const info = store.saveConnection({
      name: 'sen',
      type: 'redis',
      redisMode: 'sentinel',
      sentinels: [' 10.0.0.1:26379 ', '', '10.0.0.2:26379'],
      masterName: ' mymaster ',
      sentinelPassword: 'sentinel-secret',
      natMap: ['10.0.0.9:6379=127.0.0.1:6379', '  '],
      nodes: ['should-drop:1']
    })
    expect(info).toMatchObject({ redisMode: 'sentinel', sentinels: ['10.0.0.1:26379', '10.0.0.2:26379'], masterName: 'mymaster', natMap: ['10.0.0.9:6379=127.0.0.1:6379'], hasSentinelPassword: true })
    expect(info).not.toHaveProperty('sentinelPassword')
    expect(info).not.toHaveProperty('nodes')
    const raw = readFileSync(join(dir, 'connections.json'), 'utf8')
    expect(raw).not.toContain('sentinel-secret')
    expect(JSON.parse(raw)[0].sentinelPasswordEnc).toBe(codec.encrypt('sentinel-secret'))
    expect(store.getConnectionConfig(info.id).sentinelPassword).toBe('sentinel-secret')

    // 编辑时不传哨兵密码：保留；界面带回来的 hasSentinelPassword 不进存储
    store.saveConnection({ ...info, hasSentinelPassword: true, sentinelPassword: undefined } as never)
    expect(store.getConnectionConfig(info.id).sentinelPassword).toBe('sentinel-secret')
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).not.toContain('hasSentinelPassword')
    // 空串表示清除
    store.saveConnection({ id: info.id, name: 'sen', type: 'redis', redisMode: 'sentinel', sentinels: ['a:1'], masterName: 'm', sentinelPassword: '' })
    expect(store.getConnection(info.id)?.hasSentinelPassword).toBeUndefined()

    // 换成 Cluster：哨兵相关字段和密文都清掉
    store.saveConnection({ id: info.id, name: 'sen', type: 'redis', redisMode: 'sentinel', sentinels: ['a:1'], masterName: 'm', sentinelPassword: 'x' })
    const cl = store.saveConnection({ id: info.id, name: 'cl', type: 'redis', redisMode: 'cluster', nodes: ['10.0.0.1:7000'], sentinels: ['a:1'], masterName: 'm' })
    expect(cl).toMatchObject({ redisMode: 'cluster', nodes: ['10.0.0.1:7000'] })
    expect(cl).not.toHaveProperty('hasSentinelPassword')
    const stored = JSON.parse(readFileSync(join(dir, 'connections.json'), 'utf8'))[0]
    for (const k of ['sentinels', 'masterName', 'sentinelPasswordEnc']) expect(stored).not.toHaveProperty(k)
  })

  it('旧连接没有这些字段：仍是单机，保存后不多出字段；非 Redis 连接不带这些字段', () => {
    const old = store.saveConnection({ name: 'old', type: 'redis', host: '127.0.0.1', port: 6379 })
    expect(redisModeOf(old)).toBe('standalone')
    const stored = JSON.parse(readFileSync(join(dir, 'connections.json'), 'utf8')).find((c: { id: string }) => c.id === old.id)
    for (const k of ['redisMode', 'nodes', 'sentinels', 'masterName', 'natMap', 'sentinelPasswordEnc']) expect(stored).not.toHaveProperty(k)
    const my = store.saveConnection({ name: 'my', type: 'mysql', redisMode: 'cluster', nodes: ['a:1'], sentinelPassword: 'p' })
    expect(my).not.toHaveProperty('redisMode')
    expect(my).not.toHaveProperty('nodes')
    expect(my).not.toHaveProperty('hasSentinelPassword')
  })

  it('Cluster / Sentinel + SSH 隧道：主进程在 test() 和 ready() 里拒绝，不会去连跳板机', async () => {
    // 跳板机地址是 127.0.0.1:1：如果真去开隧道，报错会是“SSH 连不上跳板机”
    const manager = new ConnectionManager(store)
    const ssh = { enabled: true, host: '127.0.0.1', port: 1, user: 'u', authMode: 'password' as const, password: 'p' }
    await expect(manager.test({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: ['127.0.0.1:1'], ssh })).rejects.toThrow('Cluster 模式不支持 SSH 隧道')
    const id = store.saveConnection({ name: 's', type: 'redis', redisMode: 'sentinel', sentinels: ['127.0.0.1:1'], masterName: 'm', ssh }).id
    await expect(manager.ready(id)).rejects.toThrow('Sentinel 模式不支持 SSH 隧道')
    await expect(manager.connect(id)).rejects.toThrow('Sentinel 模式不支持 SSH 隧道')
    expect(() => manager.driver(id)).toThrow('Sentinel 模式不支持 SSH 隧道')
    await manager.closeAll()
  })

  it('节点连不上时提示检查地址映射', async () => {
    const manager = new ConnectionManager(store)
    await expect(manager.test({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: ['127.0.0.1:1'] })).rejects.toThrow(/无法连接到 Redis Cluster 的节点.*地址映射/s)
    await expect(manager.test({ name: 's', type: 'redis', redisMode: 'sentinel', sentinels: ['127.0.0.1:1'], masterName: 'mymaster' })).rejects.toThrow(/哨兵都连不上.*mymaster/s)
    await manager.closeAll()
  })

  describe('建连不挂住：节点接受 TCP 连接但从不回应', () => {
    // 只接受连接、什么都不回的“黑洞”，模拟防火墙吞包或地址映射指错的节点
    let hole: Server
    let port = 0
    const sockets = new Set<Socket>()
    beforeAll(async () => {
      hole = createServer((s) => {
        sockets.add(s)
        s.on('close', () => sockets.delete(s))
        s.on('error', () => undefined)
        s.resume() // 读走数据（否则收不到对端关闭），但从不回应
      })
      await new Promise<void>((r) => hole.listen(0, '127.0.0.1', r))
      port = (hole.address() as { port: number }).port
    })
    afterAll(async () => {
      for (const s of sockets) s.destroy()
      await new Promise((r) => hole.close(r))
    })

    it('测试连接在总超时内报错，并关掉客户端', async () => {
      const manager = new ConnectionManager(store)
      const started = Date.now()
      await expect(manager.test({ name: 'c', type: 'redis', redisMode: 'cluster', nodes: [`127.0.0.1:${port}`] })).rejects.toThrow(/无法连接到 Redis Cluster 的节点.*地址映射/s)
      expect(Date.now() - started).toBeLessThan(13_000)
      await new Promise((r) => setTimeout(r, 200))
      expect(sockets.size).toBe(0)
      await manager.closeAll()
    }, 20_000)

    it('查询会话建连中取消：立即返回“已取消”并关掉客户端', async () => {
      const manager = new ConnectionManager(store)
      const cid = store.saveConnection({ name: 'hole', type: 'redis', redisMode: 'cluster', nodes: [`127.0.0.1:${port}`] }).id
      const started = Date.now()
      const pending = manager.execute({ connectionId: cid, sessionId: 'hole', database: 'db0', sql: 'DBSIZE' }, 10)
      await new Promise((r) => setTimeout(r, 300))
      expect(sockets.size).toBeGreaterThan(0)
      await manager.cancel('hole')
      const res = await pending
      expect(res.results[0]).toMatchObject({ kind: 'error', error: '已取消' })
      expect(Date.now() - started).toBeLessThan(2_000)
      await new Promise((r) => setTimeout(r, 200))
      expect(sockets.size).toBe(0)
      await manager.closeAll()
    })
  })
})

// ---------------- 集成测试 ----------------

const probe = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect(port, '127.0.0.1')
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
    s.setTimeout(1000, () => (s.destroy(), resolve(false)))
  })

const CLUSTER_NODES = ['127.0.0.1:17001', '127.0.0.1:17002', '127.0.0.1:17003']
const SENTINEL = '127.0.0.1:17021'
const PREFIX = 'e2e10:'

/** 删除所有主节点上 e2e10: 开头的键 */
async function cleanup(nodes: Redis[]): Promise<void> {
  for (const node of nodes) {
    let cursor = '0'
    do {
      const [next, keys] = await node.scan(cursor, 'MATCH', `${PREFIX}*`, 'COUNT', 1000)
      cursor = next
      for (const k of keys) await node.unlink(k)
    } while (cursor !== '0')
  }
}

describe('Redis Cluster（docker profile redis-cluster）', () => {
  let online = false
  let seed: Cluster
  const dir = mkdtempSync(join(tmpdir(), 'dbtools-redis-cluster-'))
  const store = new AppStore(dir, codec)
  const manager = new ConnectionManager(store)
  let id = ''
  let roId = ''
  const USERS = 60
  const masters = () => seed.nodes('master')

  beforeAll(async () => {
    online = (await probe(17001)) && (await probe(17002)) && (await probe(17003))
    if (!online) return
    seed = new Cluster(CLUSTER_NODES.map((n) => ({ host: '127.0.0.1', port: Number(n.split(':')[1]) })))
    await seed.cluster('INFO')
    await cleanup(masters())
    for (let i = 1; i <= USERS; i++) await seed.hset(`${PREFIX}user:${i}`, { name: `用户${i}`, city: i % 2 ? '北京' : '上海' })
    await seed.set(`${PREFIX}{t}:a`, '1')
    await seed.set(`${PREFIX}{t}:b`, '2')
    id = store.saveConnection({ name: 'cluster', type: 'redis', redisMode: 'cluster', nodes: [CLUSTER_NODES[1]], database: '3' }).id
    roId = store.saveConnection({ name: 'cluster 只读', type: 'redis', redisMode: 'cluster', nodes: CLUSTER_NODES, readonly: true, env: 'prod' }).id
  }, 30_000)

  afterAll(async () => {
    if (online) await cleanup(masters())
    seed?.disconnect()
    await manager.closeAll()
  })

  const ref = (table: string) => ({ connectionId: id, database: 'db0', table })
  const TOTAL = USERS + 2

  it('连接与版本：只有 db0', async () => {
    if (!online) return
    expect(await manager.connect(id)).toMatch(/^(Redis|Valkey) \d.*（Cluster，3 个主节点）$/)
    expect(await manager.listDatabases(id)).toEqual(['db0'])
    // 配置里写了 database 3 也只用 db0
    expect(manager.defaultDatabase(id)).toBe('db0')
    await expect(manager.listObjects(id, 'db1')).rejects.toThrow('Redis Cluster 只有 db0')
  })

  it('跨节点 SCAN 合并：键分布在 3 个主节点上，分组、计数、分页都不漏不重', async () => {
    if (!online) return
    // 每个节点各自只有一部分键，说明确实需要合并
    const perNode = await Promise.all(masters().map(async (n) => (await n.scan('0', 'MATCH', `${PREFIX}*`, 'COUNT', 10000))[1].length))
    expect(perNode.filter((n) => n > 0)).toHaveLength(3)
    expect(perNode.every((n) => n < TOTAL)).toBe(true)

    const objects = await manager.listObjects(id, 'db0')
    expect(objects.find((o) => o.name === 'e2e10:*')).toMatchObject({ comment: `${TOTAL} 个键 · hash` })
    expect(await manager.tableCount({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).toBe(TOTAL)

    const page = await manager.tableData({ ref: ref('e2e10:*'), limit: 1000, offset: 0 })
    const keys = page.resultSet.rows.map((r) => String(r[0]))
    expect(new Set(keys).size).toBe(TOTAL)
    expect(keys).toEqual([...keys].sort())
    const user1 = page.resultSet.rows.find((r) => r[0] === `${PREFIX}user:1`)!
    expect(user1.slice(1, 4)).toEqual(['hash', null, 2])
    expect(JSON.parse(String(user1[4]))).toEqual({ name: '用户1', city: '北京' })
    // 分页拼起来与一次取完一致
    const parts: string[] = []
    for (let off = 0; off < TOTAL; off += 25) parts.push(...(await manager.tableData({ ref: ref('e2e10:*'), limit: 25, offset: off })).resultSet.rows.map((r) => String(r[0])))
    expect(parts).toEqual(keys)
    // 筛选
    const filtered = await manager.tableData({ ref: ref('e2e10:*'), limit: 100, offset: 0, where: 'e2e10:user:1?' })
    expect(filtered.resultSet.rows.map((r) => r[0])).toEqual(Array.from({ length: 10 }, (_, i) => `${PREFIX}user:1${i}`).sort())
  })

  it('统计汇总：键数量是各主节点之和', async () => {
    if (!online) return
    const sizes = await Promise.all(masters().map((n) => n.dbsize()))
    const sum = sizes.reduce((a, b) => a + b, 0)
    expect(await manager.tableCount({ ref: ref('*'), limit: 10, offset: 0 })).toBe(sum)
    const all = (await manager.listObjects(id, 'db0'))[0]
    expect(all.name).toBe('*')
    expect(all.comment).toBe(`${sum.toLocaleString()} 个键 · 全部`)
    const d = await manager.describeTable(ref('e2e10:*'))
    expect(d.ddl).toContain(`键数量：${TOTAL}`)
    expect(d.ddl).toMatch(/hash 字段：.*name/)
    const snap = await manager.schemaSnapshot(id, 'db0', true)
    expect(snap.tables.find((t) => t.name === 'e2e10:*')?.columns.map((c) => c.name).sort()).toEqual(['city', 'name'])
  })

  it('表格里读写 hash 键；同槽重命名可以，跨槽重命名给出中文提示', async () => {
    if (!online) return
    const changes = (c: never[]) => manager.applyChanges({ ref: ref('e2e10:*'), changes: c })
    expect(await changes([{ type: 'insert', values: { key: `${PREFIX}h`, type: 'hash', value: '{"a":"1","b":2}', ttl: 500 } }] as never[])).toBe(1)
    expect(await seed.hgetall(`${PREFIX}h`)).toEqual({ a: '1', b: '2' })
    await changes([{ type: 'update', key: { key: `${PREFIX}h` }, values: { value: '{"a":"9"}' } }] as never[])
    expect(await seed.hgetall(`${PREFIX}h`)).toEqual({ a: '9' })
    expect(await seed.ttl(`${PREFIX}h`)).toBeGreaterThan(400)
    const row = (await manager.tableData({ ref: ref('e2e10:*'), limit: 10, offset: 0, where: 'e2e10:h' })).resultSet.rows[0]
    expect(row.slice(0, 2)).toEqual([`${PREFIX}h`, 'hash'])
    expect(JSON.parse(String(row[4]))).toEqual({ a: '9' })

    await changes([{ type: 'update', key: { key: `${PREFIX}{t}:a` }, values: { key: `${PREFIX}{t}:c` } }] as never[])
    expect(await seed.get(`${PREFIX}{t}:c`)).toBe('1')
    await expect(changes([{ type: 'update', key: { key: `${PREFIX}h` }, values: { key: `${PREFIX}h-renamed` } }] as never[])).rejects.toThrow(/第 1 条修改失败：这些键不在同一个哈希槽/)
    expect(await seed.exists(`${PREFIX}h`)).toBe(1)
    await changes([{ type: 'delete', key: { key: `${PREFIX}h` } }] as never[])
    expect(await seed.exists(`${PREFIX}h`)).toBe(0)
  })

  it('查询编辑器：按键路由、无键命令注明节点、合并游标的 SCAN、跨槽与切库报错', async () => {
    if (!online) return
    const run = (sql: string) => manager.execute({ connectionId: id, sessionId: 'c1', database: 'db0', sql }, 1000)
    const res = await run(`HGET ${PREFIX}user:7 name\nHGET ${PREFIX}user:8 city\nDBSIZE\nCLUSTER INFO`)
    expect(res.results.map((r) => r.kind)).toEqual(['rows', 'rows', 'rows', 'rows'])
    expect(res.results[0].resultSet?.rows).toEqual([['用户7']])
    expect(res.results[1].resultSet?.rows).toEqual([['上海']])
    expect(res.results[2].resultSet?.columns[0].name).toMatch(/^result（节点 127\.0\.0\.1:1700\d）$/)
    expect(res.results[3].resultSet?.rows).toContainEqual(['', 'cluster_state', 'ok'])
    expect(res.results[3].resultSet?.columns[0].name).toContain('（节点 127.0.0.1:')

    // SCAN：从 0 开始按合并游标翻页，直到回到 0，覆盖全部节点
    const seen: string[] = []
    let cursor = '0'
    let pages = 0
    do {
      const r = (await run(`SCAN ${cursor} MATCH ${PREFIX}* COUNT 1000`)).results[0]
      expect(r.kind).toBe('rows')
      seen.push(...r.resultSet!.rows.map((x) => String(x[0])))
      cursor = /下一个游标 (\S+)）/.exec(r.resultSet!.columns[0].name)?.[1] ?? '0'
      pages++
    } while (cursor !== '0' && pages < 50)
    expect(pages).toBeGreaterThanOrEqual(3)
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen.length).toBe(TOTAL)
    expect((await run('SCAN 12345')).results[0].error).toContain('节点序号-游标')

    expect((await run(`MGET ${PREFIX}{t}:b ${PREFIX}{t}:c`)).results[0].resultSet?.rows).toEqual([[`${PREFIX}{t}:b`, '2'], [`${PREFIX}{t}:c`, '1']])
    expect((await run(`MGET ${PREFIX}user:1 ${PREFIX}user:2`)).results[0].error).toMatch(/^这些键不在同一个哈希槽.*原始错误：/s)
    expect((await run('SELECT 0')).results[0].kind).toBe('rows')
    const sel = await run('SELECT 1')
    expect(sel.results[0].error).toContain('Redis Cluster 只有 db0')
    expect(sel.database).toBe('db0')
    expect((await run('MULTI')).results[0].error).toContain('不支持逐行执行 MULTI')
    await expect(manager.execute({ connectionId: id, sessionId: 'c1', database: 'db2', sql: 'DBSIZE' }, 10)).rejects.toThrow('Redis Cluster 只有 db0')
    await manager.closeSession('c1')
  })

  it('AI 只读查询：规则与单机一致，无键命令注明节点', async () => {
    if (!online) return
    const target = { connectionId: id, database: 'db0' }
    const ok = await runDbTool(manager, 'run_readonly_query', { sql: `HGETALL ${PREFIX}user:2`, purpose: '看一个用户' }, target)
    expect(ok.ok).toBe(true)
    expect(JSON.parse(ok.text).rows).toContainEqual(['city', '上海'])
    const info = await runDbTool(manager, 'run_readonly_query', { sql: 'CLUSTER INFO', purpose: '集群状态' }, target)
    expect(info.ok).toBe(true)
    expect(info.text).toContain('节点 127.0.0.1:')
    const denied = await runDbTool(manager, 'run_readonly_query', { sql: `DEL ${PREFIX}user:2` }, target)
    expect(denied).toMatchObject({ ok: false, text: expect.stringContaining('已拒绝执行') })
    expect(await seed.exists(`${PREFIX}user:2`)).toBe(1)
    expect((await runDbTool(manager, 'list_tables', {}, target)).text).toContain('e2e10:*(')
  })

  it('只读连接在 Cluster 上同样生效', async () => {
    if (!online) return
    const ro = (table: string) => ({ connectionId: roId, database: 'db0', table })
    await expect(manager.execute({ connectionId: roId, sessionId: 'c2', database: 'db0', sql: `DEL ${PREFIX}user:3` }, 10)).rejects.toThrow('只读连接')
    await expect(manager.applyChanges({ ref: ro('e2e10:*'), changes: [{ type: 'delete', key: { key: `${PREFIX}user:3` } }] })).rejects.toThrow('只读连接')
    await expect(manager.dropOrTruncate(ro('*'), 'truncate', 'table')).rejects.toThrow('只读连接')
    const page = await manager.tableData({ ref: ro('e2e10:*'), limit: 5, offset: 0 })
    expect(page.keyColumns).toEqual([])
    expect(page.resultSet.rows).toHaveLength(5)
    expect((await manager.execute({ connectionId: roId, sessionId: 'c2', database: 'db0', sql: `GET ${PREFIX}{t}:b` }, 10)).results[0].resultSet?.rows).toEqual([['2']])
    expect(await seed.exists(`${PREFIX}user:3`)).toBe(1)
    await manager.closeSession('c2')
  })

  it('清空分组：逐个主节点删除', async () => {
    if (!online) return
    await seed.set(`${PREFIX}tmp:1`, 'x')
    await seed.set(`${PREFIX}tmp:2`, 'y')
    await seed.set(`${PREFIX}tmp:3`, 'z')
    await manager.dropOrTruncate({ connectionId: id, database: 'db0', table: 'e2e10:tmp:*' }, 'truncate', 'table')
    expect(await seed.exists(`${PREFIX}tmp:1`)).toBe(0)
    expect(await seed.exists(`${PREFIX}tmp:2`)).toBe(0)
    expect(await seed.exists(`${PREFIX}tmp:3`)).toBe(0)
    expect(await seed.exists(`${PREFIX}user:1`)).toBe(1)
  })

  it('查询编辑器：拒绝 FLUSHDB / FLUSHALL，其他无键写命令注明只作用于哪个节点', async () => {
    if (!online) return
    const run = (sql: string) => manager.execute({ connectionId: id, sessionId: 'c3', database: 'db0', sql }, 10)
    for (const cmd of ['FLUSHDB', 'FLUSHALL']) expect((await run(cmd)).results[0].error).toContain(`Cluster 模式下查询编辑器不执行 ${cmd}`)
    expect(await seed.exists(`${PREFIX}user:1`)).toBe(1)
    expect((await run('SCRIPT FLUSH')).results[0].resultSet?.columns[0].name).toMatch(/^result（只作用于节点 127\.0\.0\.1:1700\d）$/)
    expect((await run('DBSIZE')).results[0].resultSet?.columns[0].name).toMatch(/^result（节点 127\.0\.0\.1:1700\d）$/)
    await manager.closeSession('c3')
  })

  /** 各节点上本应用（连接名 ai-db-tools）的连接数 */
  const appClients = async () => {
    let n = 0
    for (const node of masters()) n += String(await node.client('LIST')).split('\n').filter((l) => / name=ai-db-tools /.test(l)).length
    return n
  }

  it('一个节点映射到不可达地址：重复 10 次都在超时内报错、不挂住，也不留下连接', async () => {
    if (!online) return
    const before = await appClients()
    const cfg = { name: 'bad', type: 'redis' as const, redisMode: 'cluster' as const, nodes: [CLUSTER_NODES[0]], natMap: ['127.0.0.1:17002=127.0.0.1:1'] }
    for (let i = 0; i < 10; i++) {
      const started = Date.now()
      await expect(manager.test(cfg)).rejects.toThrow(/主节点不可达.*127\.0\.0\.1:1（槽位 [\d-]+）.*ECONNREFUSED/s)
      expect(Date.now() - started).toBeLessThan(13_000)
    }
    // AI 的只读查询同样在超时内报错
    const badId = store.saveConnection(cfg).id
    const ai = await runDbTool(manager, 'run_readonly_query', { sql: 'DBSIZE', purpose: '看键数' }, { connectionId: badId, database: 'db0' })
    expect(ai.ok).toBe(false)
    expect(ai.text).toContain('地址映射')
    await manager.disconnect(badId)
    await new Promise((r) => setTimeout(r, 300))
    expect(await appClients()).toBeLessThanOrEqual(before)
  }, 140_000)

  it('使用中一个主节点变得不可达：计数、分组、清空都报错，不返回部分结果、不做部分清空', async () => {
    if (!online) return
    await seed.set(`${PREFIX}tmp:x`, '1')
    // 地址映射先放一条无关的，驱动里的映射对象之后再补上“17002 → 不可达地址”，模拟节点在使用中失联
    const driver = new RedisDriver({ name: 'live', type: 'redis', redisMode: 'cluster', nodes: [CLUSTER_NODES[0]], natMap: ['10.255.255.1:6379=127.0.0.1:1'] })
    try {
      expect(await driver.tableCount({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).toBeGreaterThanOrEqual(TOTAL)
      const client = (driver as unknown as { clients: Map<number, Cluster> }).clients.get(0)!
      const natMap = (driver.topo as unknown as { natMap: Record<string, { host: string; port: number }> }).natMap
      natMap['127.0.0.1:17002'] = { host: '127.0.0.1', port: 1 }
      const node = client.nodes('all').find((n) => n.options.port === 17002)!
      node.disconnect()
      await new Promise((r) => setTimeout(r, 200))
      const bad = /主节点不可达.*127\.0\.0\.1:1（槽位/s
      await expect(driver.listObjects('db0')).rejects.toThrow(bad)
      await expect(driver.tableCount({ ref: ref('*'), limit: 10, offset: 0 })).rejects.toThrow(bad)
      await expect(driver.tableData({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).rejects.toThrow(bad)
      await expect(driver.dropOrTruncate({ connectionId: id, database: 'db0', table: 'e2e10:tmp:*' })).rejects.toThrow(bad)
      await expect(driver.dropOrTruncate({ connectionId: id, database: 'db0', table: '*' })).rejects.toThrow(bad)
      // 什么都没删
      expect(await seed.exists(`${PREFIX}tmp:x`)).toBe(1)
      expect(await seed.exists(`${PREFIX}user:1`)).toBe(1)
      expect(await seed.dbsize()).toBeGreaterThanOrEqual(0)
    } finally {
      await driver.close()
      await seed.unlink(`${PREFIX}tmp:x`)
    }
  }, 60_000)
})

describe('Redis Sentinel（docker profile redis-sentinel）', () => {
  let online = false
  let sentinel: Redis
  const dir = mkdtempSync(join(tmpdir(), 'dbtools-redis-sentinel-'))
  const store = new AppStore(dir, codec)
  const manager = new ConnectionManager(store)
  let id = ''
  const DB = 'db3'

  const masterAddr = async () => {
    const [host, port] = (await sentinel.call('SENTINEL', 'get-master-addr-by-name', 'mymaster')) as [string, string]
    return `${host}:${port}`
  }
  const direct = async (fn: (r: Redis) => Promise<unknown>) => {
    const [host, port] = (await masterAddr()).split(':')
    const r = new Redis({ host, port: Number(port), db: 3, lazyConnect: true })
    try {
      await r.connect()
      return await fn(r)
    } finally {
      r.disconnect()
    }
  }

  beforeAll(async () => {
    online = await probe(17021)
    if (!online) return
    sentinel = new Redis({ host: '127.0.0.1', port: 17021 })
    await direct(async (r) => {
      await cleanup([r])
      await r.hset(`${PREFIX}user:1`, { name: '张三', city: '杭州' })
      await r.set(`${PREFIX}counter`, '7')
    })
    id = store.saveConnection({ name: 'sentinel', type: 'redis', redisMode: 'sentinel', sentinels: [SENTINEL], masterName: 'mymaster', database: '3' }).id
  }, 30_000)

  afterAll(async () => {
    if (online) await direct((r) => cleanup([r])).catch(() => undefined)
    sentinel?.disconnect()
    await manager.closeAll()
  })

  const ref = (table: string) => ({ connectionId: id, database: DB, table })

  it('连接与版本：通过哨兵找到主节点', async () => {
    if (!online) return
    const v = await manager.connect(id)
    expect(v).toMatch(/^(Redis|Valkey) \d.*（Sentinel：mymaster → 127\.0\.0\.1:1701\d）$/)
    expect(v).toContain(await masterAddr())
    expect(manager.defaultDatabase(id)).toBe(DB)
    expect((await manager.listDatabases(id)).length).toBeGreaterThanOrEqual(16)
  })

  it('读写一个 hash 键，键分组和计数与单机一致', async () => {
    if (!online) return
    expect(await manager.tableCount({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).toBe(2)
    await manager.applyChanges({ ref: ref('e2e10:*'), changes: [{ type: 'insert', values: { key: `${PREFIX}h`, type: 'hash', value: '{"a":"1"}' } }] })
    await manager.applyChanges({ ref: ref('e2e10:*'), changes: [{ type: 'update', key: { key: `${PREFIX}h` }, values: { value: '{"a":"2","b":"3"}', key: `${PREFIX}h2` } }] })
    expect(await direct((r) => r.hgetall(`${PREFIX}h2`))).toEqual({ a: '2', b: '3' })
    const rows = (await manager.tableData({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).resultSet.rows
    expect(rows.map((r) => r[0])).toEqual([`${PREFIX}counter`, `${PREFIX}h2`, `${PREFIX}user:1`])
    expect(JSON.parse(String(rows[2][4]))).toEqual({ name: '张三', city: '杭州' })
  })

  it('只读检查与 AI 只读查询', async () => {
    if (!online) return
    const target = { connectionId: id, database: DB }
    const ok = await runDbTool(manager, 'run_readonly_query', { sql: `HGETALL ${PREFIX}user:1`, purpose: '看用户' }, target)
    expect(JSON.parse(ok.text).rows).toContainEqual(['city', '杭州'])
    const denied = await runDbTool(manager, 'run_readonly_query', { sql: `SET ${PREFIX}counter 8` }, target)
    expect(denied).toMatchObject({ ok: false, text: expect.stringContaining('已拒绝执行') })
    expect(await direct((r) => r.get(`${PREFIX}counter`))).toBe('7')
    const roId = store.saveConnection({ name: 'sentinel 只读', type: 'redis', redisMode: 'sentinel', sentinels: [SENTINEL], masterName: 'mymaster', database: '3', readonly: true }).id
    await expect(manager.execute({ connectionId: roId, sessionId: 's-ro', database: DB, sql: `DEL ${PREFIX}counter` }, 10)).rejects.toThrow('只读连接')
    expect((await manager.tableData({ ref: { ...ref('e2e10:*'), connectionId: roId }, limit: 10, offset: 0 })).keyColumns).toEqual([])
    await manager.disconnect(roId)
  })

  it('地址映射：哨兵返回的是假地址时，不填映射报错提示，填了映射就能连上', async () => {
    if (!online) return
    // natdemo 在哨兵里登记的地址是 127.0.0.1:16999（宿主机上没有服务），用映射指到真正的主节点
    const base = { name: 'nat', type: 'redis' as const, redisMode: 'sentinel' as const, sentinels: [SENTINEL], masterName: 'natdemo' }
    await expect(manager.test(base)).rejects.toThrow(/无法连接到哨兵返回的主节点.*地址映射.*16999/s)
    const v = await manager.test({ ...base, natMap: [`127.0.0.1:16999=${await masterAddr()}`] })
    expect(v).toContain(`Sentinel：natdemo → ${await masterAddr()}`)
    const natId = store.saveConnection({ ...base, natMap: [`127.0.0.1:16999=${await masterAddr()}`], database: '3' }).id
    const res = await manager.execute({ connectionId: natId, sessionId: 'nat', database: DB, sql: `HGET ${PREFIX}user:1 name` }, 10)
    expect(res.results[0].resultSet?.rows).toEqual([['张三']])
    await manager.disconnect(natId)
  })

  it('主从切换：自动连到新主节点，查询会话的 SELECT 状态恢复', async () => {
    if (!online) return
    const run = (sql: string, database?: string) => manager.execute({ connectionId: id, sessionId: 'fo', database, sql }, 100)
    // 会话里切到 db5 写一个键
    const sel = await run(`SELECT 5\nSET ${PREFIX}fo 1`, DB)
    expect(sel.database).toBe('db5')
    const before = await masterAddr()
    // 等从节点追上，再让哨兵切换
    await direct((r) => r.call('WAIT', '1', '2000'))
    await sentinel.call('SENTINEL', 'FAILOVER', 'mymaster')
    const deadline = Date.now() + 40_000
    while ((await masterAddr()) === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300))
    const after = await masterAddr()
    expect(after).not.toBe(before)

    // 切换后的第一次执行可能因旧连接断开而失败（带中文提示），之后应连上新主且仍在 db5
    let got: string | undefined
    const errors: string[] = []
    while (Date.now() < deadline) {
      const r = await run(`GET ${PREFIX}fo\nSET ${PREFIX}fo 2`)
      if (r.results.every((x) => x.kind === 'rows')) {
        got = String(r.results[0].resultSet?.rows[0][0])
        expect(r.database).toBe('db5')
        break
      }
      errors.push(r.results.find((x) => x.kind === 'error')!.error!)
      await new Promise((res) => setTimeout(res, 500))
    }
    expect(got).toBe('1')
    for (const e of errors) expect(e).toMatch(/主从切换|哨兵|原始错误/)
    // 元数据的客户端也换到了新主
    expect(await manager.tableCount({ ref: ref('e2e10:*'), limit: 10, offset: 0 })).toBeGreaterThanOrEqual(3)
    expect(await manager.connect(id)).toContain(after)
    await manager.closeSession('fo')
    // 清掉 db5 里的键
    await direct(async (r) => {
      await r.select(5)
      await r.unlink(`${PREFIX}fo`)
    })
  }, 60_000)
})
