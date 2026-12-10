import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Redis } from 'ioredis'
import { checkReadonlyRedis, findDangerousRedis, formatRedis, parseRedisArgs, redisCommandAt, redisKeyGroup, splitRedisCommands } from '@shared/redis'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { tabulateReply } from '../src/main/db/redis'
import { runDbTool } from '../src/main/ai/tools'

describe('Redis 命令解析', () => {
  it('按行切分，支持引号、转义和注释', () => {
    const cmds = splitRedisCommands('# 注释\nset "user name" "a\\nb"\n\n  hget user:1 \'it\\\'s\' ;\n-- 另一种注释\nGET k')
    expect(cmds.map((c) => c.args)).toEqual([
      ['SET', 'user name', 'a\nb'],
      ['HGET', 'user:1', "it's"],
      ['GET', 'k']
    ])
    expect(cmds[1].text).toBe("hget user:1 'it\\'s'")
    expect(parseRedisArgs('SET k "\\x41\\t"')).toEqual(['SET', 'k', 'A\t'])
    expect(() => parseRedisArgs('SET k "abc')).toThrow('引号没有闭合')
  })

  it('定位光标所在的命令', () => {
    const text = 'GET a\n\nGET b\nGET c'
    expect(redisCommandAt(text, 2)?.text).toBe('GET a')
    expect(redisCommandAt(text, 6)?.text).toBe('GET a')
    expect(redisCommandAt(text, text.length)?.text).toBe('GET c')
  })

  it('只读白名单', () => {
    for (const ok of ['GET a', 'hgetall user:1', 'SCAN 0 MATCH user:* COUNT 100', 'ZRANGE z 0 -1 WITHSCORES', 'INFO memory', 'OBJECT ENCODING k', 'MEMORY USAGE k', 'XINFO STREAM s', 'TTL k']) {
      expect(checkReadonlyRedis(ok), ok).toEqual({ ok: true })
    }
    for (const bad of ['SET a 1', 'DEL a', 'FLUSHALL', 'CONFIG GET *', 'CONFIG SET maxmemory 1', 'EVAL "return 1" 0', 'DEBUG SLEEP 1', 'KEYS *', 'SELECT 1', 'GETDEL a', 'GETEX a EX 1', 'MEMORY PURGE', 'OBJECT HELP', 'CLIENT KILL 1', 'SORT l', 'GEOSEARCH g FROMMEMBER a BYRADIUS 1 km STOREDIST d', 'MULTI', 'SUBSCRIBE c']) {
      expect(checkReadonlyRedis(bad).ok, bad).toBe(false)
    }
    expect(checkReadonlyRedis('KEYS *')).toMatchObject({ reason: expect.stringContaining('SCAN') })
    expect(checkReadonlyRedis('GET a\nGET b')).toMatchObject({ ok: false, reason: '一次只能执行一条命令' })
    expect(checkReadonlyRedis('  \n# x')).toMatchObject({ ok: false })
  })

  it('危险命令提示、格式化与分组', () => {
    expect(findDangerousRedis('GET a\nflushdb\nCONFIG SET x 1\nDEL a\nDEL a b c d e f g').map((w) => w.reason)).toEqual([
      '清空当前库的全部数据（FLUSHDB）',
      '修改服务器配置（CONFIG SET）',
      '一次删除 7 个键'
    ])
    expect(formatRedis('  get  a \n# c\n\nhset k f "v x"')).toBe('GET  a\n# c\n\nHSET k f "v x"')
    expect(redisKeyGroup('user:1:profile')).toBe('user:*')
    expect(redisKeyGroup('counter')).toBe('(无前缀)')
    expect(redisKeyGroup(':x')).toBe('(无前缀)')
  })

  it('返回值转表格', () => {
    expect(tabulateReply(['GET', 'a'], 'v', 10)).toMatchObject({ columns: [{ name: 'result' }], rows: [['v']] })
    expect(tabulateReply(['GET', 'a'], null, 10).rows).toEqual([[null]])
    expect(tabulateReply(['HGETALL', 'h'], ['a', '1', 'b', '2'], 10)).toMatchObject({ columns: [{ name: 'field' }, { name: 'value' }], rows: [['a', '1'], ['b', '2']] })
    expect(tabulateReply(['ZRANGE', 'z', '0', '-1', 'withscores'], ['m', '1.5'], 10).rows).toEqual([['m', '1.5']])
    expect(tabulateReply(['SCAN', '0'], ['17', ['k1', 'k2']], 10)).toMatchObject({ columns: [{ name: 'key（下一个游标 17）' }], rows: [['k1'], ['k2']] })
    expect(tabulateReply(['MGET', 'a', 'b'], ['1', null], 10).rows).toEqual([['a', '1'], ['b', null]])
    expect(tabulateReply(['LRANGE', 'l', '0', '-1'], ['x', 'y', 'z'], 2)).toMatchObject({ rows: [[1, 'x'], [2, 'y']], truncated: true })
    expect(tabulateReply(['INFO'], '# Server\r\nredis_version:8.0.0\r\n', 10).rows).toEqual([['Server', 'redis_version', '8.0.0']])
  })
})

// ---------------- 集成测试：docker compose up -d redis（127.0.0.1:16379），服务不在时跳过 ----------------

const PORT = 16379
const DB = 'db15'
let online = false
let seed: Redis
const dir = mkdtempSync(join(tmpdir(), 'dbtools-redis-'))
const store = new AppStore(join(dir, 'cfg'), { encrypt: (s) => s, decrypt: (s) => s })
const manager = new ConnectionManager(store)
let id = ''

beforeAll(async () => {
  online = await new Promise<boolean>((resolve) => {
    const s = connect(PORT, '127.0.0.1')
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
    s.setTimeout(1000, () => (s.destroy(), resolve(false)))
  })
  if (!online) return
  id = store.saveConnection({ name: 'redis', type: 'redis', host: '127.0.0.1', port: PORT, database: '15' }).id
  seed = new Redis({ host: '127.0.0.1', port: PORT, db: 15 })
  await seed.flushdb()
  const p = seed.pipeline()
  for (let i = 1; i <= 30; i++) p.hset(`user:${i}`, { name: `用户${i}`, city: i % 2 ? '北京' : '上海', age: String(20 + i) })
  p.set('session:abc', 'token-1', 'EX', 3600)
  p.set('session:def', 'token-2')
  p.rpush('queue:mail', 'a', 'b', 'c')
  p.sadd('tags:hot', 'x', 'y')
  p.zadd('rank:score', 1, 'tom', 2.5, 'amy')
  p.xadd('events:log', '*', 'type', 'login', 'uid', '1')
  p.set('counter', '42')
  p.rpush('big:list', ...Array.from({ length: 150 }, (_, i) => `item${i}`))
  await p.exec()
})

afterAll(async () => {
  if (online) await seed.flushdb()
  seed?.disconnect()
  await manager.closeAll()
})

describe('Redis 驱动', () => {
  const ref = (table: string) => ({ connectionId: id, database: DB, table })

  it('连接、列出库和键分组', async () => {
    if (!online) return
    expect(await manager.connect(id)).toMatch(/^(Redis|Valkey) \d/)
    expect(manager.defaultDatabase(id)).toBe(DB)
    const dbs = await manager.listDatabases(id)
    expect(dbs.slice(0, 2)).toEqual(['db0', 'db1'])
    expect(dbs).toContain(DB)
    const objects = await manager.listObjects(id, DB)
    expect(objects[0]).toMatchObject({ name: '*', comment: '38 个键 · 全部' })
    expect(objects[1]).toMatchObject({ name: 'user:*', type: 'table', comment: '30 个键 · hash' })
    expect(objects.at(-1)).toMatchObject({ name: '(无前缀)', comment: '1 个键 · string' })
    expect(objects.find((o) => o.name === 'session:*')?.comment).toBe('2 个键 · string')
  })

  it('浏览键：分页、筛选、各类型的值预览', async () => {
    if (!online) return
    const page = await manager.tableData({ ref: ref('user:*'), limit: 10, offset: 0 })
    expect(page.resultSet.columns.map((c) => c.name)).toEqual(['key', 'type', 'ttl', 'size', 'value'])
    expect(page.keyColumns).toEqual(['key'])
    expect(page.resultSet.rows).toHaveLength(10)
    expect(page.resultSet.rows[0].slice(0, 4)).toEqual(['user:1', 'hash', null, 3])
    expect(JSON.parse(String(page.resultSet.rows[0][4]))).toEqual({ name: '用户1', city: '北京', age: '21' })
    expect(await manager.tableCount({ ref: ref('user:*'), limit: 10, offset: 0 })).toBe(30)
    expect(await manager.tableCount({ ref: ref('*'), limit: 10, offset: 0 })).toBe(38)

    const filtered = await manager.tableData({ ref: ref('user:*'), limit: 50, offset: 0, where: 'user:1*' })
    expect(filtered.resultSet.rows.map((r) => r[0])).toEqual(['user:1', 'user:10', 'user:11', 'user:12', 'user:13', 'user:14', 'user:15', 'user:16', 'user:17', 'user:18', 'user:19'])
    expect((await manager.tableData({ ref: ref('user:*'), limit: 50, offset: 0, where: ':30' })).resultSet.rows.map((r) => r[0])).toEqual(['user:30'])
    expect((await manager.tableData({ ref: ref('user:*'), limit: 1, offset: 0, orderBy: 'key', orderDir: 'DESC' })).resultSet.rows[0][0]).toBe('user:9')

    const all = await manager.tableData({ ref: ref('*'), limit: 100, offset: 0 })
    const byKey = Object.fromEntries(all.resultSet.rows.map((r) => [r[0], r]))
    expect(byKey['session:abc'][1]).toBe('string')
    expect(Number(byKey['session:abc'][2])).toBeGreaterThan(3500)
    expect(byKey['session:abc'][4]).toBe('token-1')
    expect(byKey['queue:mail'].slice(1)).toEqual(['list', null, 3, '["a","b","c"]'])
    expect(byKey['tags:hot'][4]).toBe('["x","y"]')
    expect(byKey['rank:score'][4]).toBe('[{"member":"tom","score":1},{"member":"amy","score":2.5}]')
    expect(JSON.parse(String(byKey['events:log'][4]))[0]).toMatchObject({ type: 'login', uid: '1' })
    expect(byKey['big:list'][3]).toBe(150)
    expect(JSON.parse(String(byKey['big:list'][4]))).toHaveLength(100)
    expect((await manager.tableData({ ref: ref('(无前缀)'), limit: 10, offset: 0 })).resultSet.rows).toEqual([['counter', 'string', null, 2, '42']])
  })

  it('结构说明和给 AI 的结构快照', async () => {
    if (!online) return
    const d = await manager.describeTable(ref('user:*'))
    expect(d.primaryKey).toEqual(['key'])
    expect(d.ddl).toContain('键数量：30')
    expect(d.ddl).toContain('HGETALL user:1')
    expect(d.ddl).toMatch(/hash 字段：.*name/)
    const snap = await manager.schemaSnapshot(id, DB, true)
    const users = snap.tables.find((t) => t.name === 'user:*')!
    expect(users.columns.map((c) => c.name).sort()).toEqual(['age', 'city', 'name'])
    expect(snap.tables.find((t) => t.name === 'queue:*')?.columns).toEqual([{ name: 'value', type: 'list', pk: false, nullable: true }])
    expect(snap.tables.some((t) => t.name === '*')).toBe(false)
  })

  it('在表格里新增、修改、重命名、删除键', async () => {
    if (!online) return
    expect(
      await manager.applyChanges({
        ref: ref('*'),
        changes: [
          { type: 'insert', values: { key: 'tmp:s', value: 'hello', ttl: 100 } },
          { type: 'insert', values: { key: 'tmp:h', type: 'hash', value: '{"a":"1","b":2}' } },
          { type: 'insert', values: { key: 'tmp:z', type: 'zset', value: '[{"member":"m","score":3}]' } }
        ]
      })
    ).toBe(3)
    expect(await seed.get('tmp:s')).toBe('hello')
    expect(await seed.ttl('tmp:s')).toBeGreaterThan(90)
    expect(await seed.hgetall('tmp:h')).toEqual({ a: '1', b: '2' })
    expect(await seed.zscore('tmp:z', 'm')).toBe('3')

    await manager.applyChanges({
      ref: ref('tmp:*'),
      changes: [
        { type: 'update', key: { key: 'tmp:s' }, values: { value: 'world' } },
        { type: 'update', key: { key: 'tmp:h' }, values: { value: '{"a":"9"}', ttl: 500 } },
        { type: 'update', key: { key: 'tmp:z' }, values: { key: 'tmp:z2', ttl: null } }
      ]
    })
    expect(await seed.get('tmp:s')).toBe('world')
    expect(await seed.ttl('tmp:s')).toBeGreaterThan(90) // 改值保留过期时间
    expect(await seed.hgetall('tmp:h')).toEqual({ a: '9' })
    expect(await seed.ttl('tmp:h')).toBeGreaterThan(400)
    expect(await seed.exists('tmp:z', 'tmp:z2')).toBe(1)

    await expect(manager.applyChanges({ ref: ref('*'), changes: [{ type: 'insert', values: { key: 'tmp:s', value: 'x' } }] })).rejects.toThrow('已存在')
    await expect(manager.applyChanges({ ref: ref('*'), changes: [{ type: 'update', key: { key: 'big:list' }, values: { value: '["only"]' } }] })).rejects.toThrow('150 个元素')
    expect(await seed.llen('big:list')).toBe(150)
    await expect(manager.applyChanges({ ref: ref('*'), changes: [{ type: 'insert', values: { key: 'tmp:bad', type: 'hash', value: 'not json' } }] })).rejects.toThrow('JSON')

    await manager.applyChanges({ ref: ref('tmp:*'), changes: [{ type: 'delete', key: { key: 'tmp:s' } }] })
    expect(await seed.exists('tmp:s')).toBe(0)
    await manager.dropOrTruncate(ref('tmp:*'), 'truncate', 'table')
    expect(await seed.exists('tmp:h', 'tmp:z2')).toBe(0)
    expect(await seed.exists('user:1')).toBe(1)
  })

  it('查询编辑器：多条命令、SELECT 切库、出错即停', async () => {
    if (!online) return
    const run = (sql: string) => manager.execute({ connectionId: id, sessionId: 's1', database: DB, sql }, 100)
    const res = await run('# 看看\nHGET user:1 name\nLRANGE queue:mail 0 -1\nTYPE user:1')
    expect(res.results.map((r) => r.kind)).toEqual(['rows', 'rows', 'rows'])
    expect(res.results[0].resultSet?.rows).toEqual([['用户1']])
    expect(res.results[1].resultSet?.rows).toEqual([[1, 'a'], [2, 'b'], [3, 'c']])
    expect(res.database).toBe(DB)

    const failed = await run('GET user:1\nGET counter')
    expect(failed.results).toHaveLength(1)
    expect(failed.results[0]).toMatchObject({ kind: 'error', error: expect.stringContaining('WRONGTYPE') })
    expect((await run('SUBSCRIBE c')).results[0]).toMatchObject({ kind: 'error', error: expect.stringContaining('不支持 SUBSCRIBE') })

    const switched = await run('SELECT 14\nDBSIZE')
    expect(switched.database).toBe('db14')
    expect((await run('SELECT 15\nGET counter')).results[1].resultSet?.rows).toEqual([['42']])
    await manager.closeSession('s1')
  })

  it('AI 工具：只读命令可执行，写命令被拒绝', async () => {
    if (!online) return
    const target = { connectionId: id, database: DB }
    const ok = await runDbTool(manager, 'run_readonly_query', { sql: 'HGETALL user:2', purpose: '看一个用户' }, target)
    expect(ok.ok).toBe(true)
    expect(JSON.parse(ok.text).rows).toContainEqual(['city', '上海'])
    const denied = await runDbTool(manager, 'run_readonly_query', { sql: 'DEL user:2' }, target)
    expect(denied).toMatchObject({ ok: false, text: expect.stringContaining('已拒绝执行') })
    expect(await seed.exists('user:2')).toBe(1)
    expect((await runDbTool(manager, 'list_tables', {}, target)).text).toContain('user:*(')
    expect((await runDbTool(manager, 'describe_table', { table: 'session:*' }, target)).text).toContain('GET session:abc')
  })
})
