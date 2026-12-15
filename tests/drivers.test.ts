import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import type { ConnectionInput, DbType } from '@shared/types'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.end()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
    sock.setTimeout(1000, () => (sock.destroy(), resolve(false)))
  })
}

const dir = mkdtempSync(join(tmpdir(), 'dbtools-test-'))
const sqliteFile = join(dir, 'sample.sqlite')
execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), sqliteFile])

const CONFIGS: Partial<Record<DbType, ConnectionInput>> = {
  mysql: { name: 'mysql', type: 'mysql', host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop' },
  postgres: { name: 'pg', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' },
  sqlite: { name: 'sqlite', type: 'sqlite', filePath: sqliteFile },
  doris: { name: 'doris', type: 'doris', host: '127.0.0.1', port: 19030, user: 'root', database: 'shop' },
  elasticsearch: { name: 'es', type: 'elasticsearch', host: '127.0.0.1', port: 19200, user: 'elastic', password: 'dbtools', authMode: 'basic' }
}

const available: Record<DbType, boolean> = { mysql: false, postgres: false, sqlite: true, doris: false, selectdb: false, elasticsearch: false, redis: false }
const store = new AppStore(join(dir, 'cfg'), identity)
const manager = new ConnectionManager(store)
const ids: Record<string, string> = {}

beforeAll(async () => {
  available.mysql = await portOpen(13306)
  available.postgres = await portOpen(15432)
  available.doris = await portOpen(19030)
  available.elasticsearch = await portOpen(19200)
  for (const [type, cfg] of Object.entries(CONFIGS)) ids[type] = store.saveConnection(cfg).id
})

afterAll(async () => {
  await manager.closeAll()
})

describe.each(['mysql', 'postgres', 'sqlite'] as DbType[])('%s 驱动', (type) => {
  const db = type === 'sqlite' ? 'main' : 'shop'
  const schema = type === 'postgres' ? 'public' : undefined
  const skip = () => !available[type]

  it('连接并列出库与表', async () => {
    if (skip()) return
    const id = ids[type]
    expect(await manager.connect(id)).toMatch(type === 'mysql' ? /MySQL 8/ : type === 'postgres' ? /PostgreSQL 17/ : /SQLite 3/)
    expect(await manager.listDatabases(id)).toContain(db)
    const objects = await manager.listObjects(id, db, schema)
    expect(objects.find((o) => o.name === 'users')?.type).toBe('table')
    if (type === 'mysql') expect(objects.find((o) => o.name === 'v_user_order_stats')?.type).toBe('view')
    if (type === 'postgres') expect(await manager.listSchemas(id, db)).toEqual(['public', 'reporting'])
  })

  it('读取表结构与结构快照', async () => {
    if (skip()) return
    const id = ids[type]
    const detail = await manager.describeTable({ connectionId: id, database: db, schema, table: 'users' })
    expect(detail.primaryKey).toEqual(['id'])
    expect(detail.columns.find((c) => c.name === 'id')?.autoIncrement).toBe(true)
    expect(detail.ddl).toMatch(/CREATE TABLE/i)
    if (type !== 'sqlite') {
      expect(detail.indexes.some((i) => i.unique && i.columns.includes('email'))).toBe(true)
      const orders = await manager.describeTable({ connectionId: id, database: db, schema, table: 'orders' })
      expect(orders.foreignKeys[0]?.columns).toEqual(['user_id'])
    }
    const snap = await manager.schemaSnapshot(id, db)
    expect(snap.tables.find((t) => t.name === 'users')?.columns.find((c) => c.name === 'id')?.pk).toBe(true)
  })

  it('会话执行多条语句，结果分别返回', async () => {
    if (skip()) return
    const id = ids[type]
    const res = await manager.execute(
      { connectionId: id, database: db, sessionId: `s-${type}`, sql: 'SELECT COUNT(*) AS n FROM users; SELECT name, city FROM users ORDER BY id LIMIT 3; SELECT * FROM not_exists; SELECT 1' },
      5000
    )
    expect(res.results.map((r) => r.kind)).toEqual(['rows', 'rows', 'error'])
    expect(Number(res.results[0].resultSet!.rows[0][0])).toBeGreaterThan(0)
    expect(res.results[1].resultSet!.columns.map((c) => c.name)).toEqual(['name', 'city'])
    expect(res.results[2].error).toBeTruthy()
  })

  it('结果行数上限会截断并标记', async () => {
    if (skip()) return
    const res = await manager.execute({ connectionId: ids[type], database: db, sessionId: `s-${type}`, sql: 'SELECT * FROM users' }, 10)
    expect(res.results[0].resultSet!.rows).toHaveLength(10)
    expect(res.results[0].resultSet!.truncated).toBe(true)
  })

  it('表数据浏览：分页、排序、筛选、计数', async () => {
    if (skip()) return
    const ref = { connectionId: ids[type], database: db, schema, table: 'users' }
    const req = { ref, limit: 5, offset: 5, orderBy: 'id', orderDir: 'DESC' as const, where: "city = '上海'" }
    const data = await manager.tableData(req)
    expect(data.keyColumns).toEqual(['id'])
    expect(data.resultSet.rows.length).toBe(5)
    const ids2 = data.resultSet.rows.map((r) => Number(r[0]))
    expect([...ids2].sort((a, b) => b - a)).toEqual(ids2)
    expect(await manager.tableCount(req)).toBeGreaterThan(10)
  })

  it('增删改在一个事务里提交，影响行数不符时整体回滚', async () => {
    if (skip()) return
    const id = ids[type]
    const sid = `w-${type}`
    await manager.execute({ connectionId: id, database: db, sessionId: sid, sql: 'DROP TABLE IF EXISTS t_edit' }, 10)
    const create =
      type === 'mysql'
        ? 'CREATE TABLE t_edit (id INT PRIMARY KEY, name VARCHAR(20), qty INT DEFAULT 7)'
        : 'CREATE TABLE t_edit (id INT PRIMARY KEY, name VARCHAR(20), qty INT DEFAULT 7)'
    const r = await manager.execute({ connectionId: id, database: db, sessionId: sid, sql: `${create}; INSERT INTO t_edit (id, name) VALUES (1, 'a'), (2, 'b')` }, 10)
    expect(r.results.every((x) => x.kind !== 'error')).toBe(true)
    const ref = { connectionId: id, database: db, schema, table: 't_edit' }
    const n = await manager.applyChanges({
      ref,
      changes: [
        { type: 'update', key: { id: 1 }, values: { name: "a'改" } },
        { type: 'delete', key: { id: 2 } },
        { type: 'insert', values: { id: '3', name: null } }
      ]
    })
    expect(n).toBe(3)
    const data = await manager.tableData({ ref, limit: 10, offset: 0, orderBy: 'id' })
    expect(data.resultSet.rows.map((row) => [Number(row[0]), row[1], Number(row[2])])).toEqual([
      [1, "a'改", 7],
      [3, null, 7]
    ])
    // 第二条更新定位不到行 → 整体回滚，第一条也不生效
    await expect(
      manager.applyChanges({
        ref,
        changes: [
          { type: 'update', key: { id: 1 }, values: { name: 'x' } },
          { type: 'update', key: { id: 99 }, values: { name: 'y' } }
        ]
      })
    ).rejects.toThrow(/预期影响 1 行/)
    const after = await manager.tableData({ ref, limit: 10, offset: 0, orderBy: 'id' })
    expect(after.resultSet.rows[0][1]).toBe("a'改")
    await manager.execute({ connectionId: id, database: db, sessionId: sid, sql: 'DROP TABLE t_edit' }, 10)
  })

  it('AI 只读查询：可以读，写入会被只读事务拒绝', async () => {
    if (skip()) return
    const driver = manager.driver(ids[type])
    const rs = await driver.runReadonly(db, 'SELECT id, name FROM users ORDER BY id', 3)
    expect(rs.rows).toHaveLength(3)
    expect(rs.truncated).toBe(true)
    await expect(driver.runReadonly(db, "UPDATE users SET name = 'hacked' WHERE id = 1", 3)).rejects.toThrow()
    const check = await driver.runReadonly(db, 'SELECT name FROM users WHERE id = 1', 1)
    expect(check.rows[0][0]).not.toBe('hacked')
  })
})

describe('各数据库特有行为', () => {
  it('PostgreSQL 只读查询拒绝一个字符串里的多条语句', async () => {
    if (!available.postgres) return
    const driver = manager.driver(ids.postgres)
    await expect(driver.runReadonly('shop', 'SELECT 1; COMMIT; DROP TABLE users', 10)).rejects.toThrow(/multiple commands|多/)
    const rs = await driver.runReadonly('shop', 'SELECT count(*) FROM users', 10)
    expect(Number(rs.rows[0][0])).toBe(200)
  })

  it('PostgreSQL 日期与 JSON 原样展示', async () => {
    if (!available.postgres) return
    const res = await manager.execute(
      { connectionId: ids.postgres, database: 'shop', sessionId: 'pg-types', sql: "SELECT created_at, tags, 12345678901234567::bigint AS big FROM products p JOIN orders o ON o.id = p.id WHERE p.id = 3" },
      10
    )
    const row = res.results[0].resultSet!.rows[0]
    expect(row[0]).toMatch(/^2026-06-01 \d\d:00:00\+08$/)
    expect(JSON.parse(String(row[1]))).toHaveProperty('color')
    expect(row[2]).toBe('12345678901234567')
    expect(res.results[0].resultSet!.columns.map((c) => c.type)).toEqual(['timestamptz', 'jsonb', 'int8'])
  })

  it('PostgreSQL 会话切换数据库', async () => {
    if (!available.postgres) return
    const res = await manager.execute({ connectionId: ids.postgres, database: 'postgres', sessionId: 'pg-switch', sql: 'SELECT current_database()' }, 10)
    expect(res.results[0].resultSet!.rows[0][0]).toBe('postgres')
    const res2 = await manager.execute({ connectionId: ids.postgres, database: 'shop', sessionId: 'pg-switch', sql: 'SELECT current_database()' }, 10)
    expect(res2.results[0].resultSet!.rows[0][0]).toBe('shop')
  })

  it('MySQL：USE 切换库后会话记住新库，DECIMAL/日期按字符串返回', async () => {
    if (!available.mysql) return
    const res = await manager.execute(
      { connectionId: ids.mysql, database: 'shop', sessionId: 'my-use', sql: 'USE analytics; SELECT day, pv FROM daily_visits ORDER BY day LIMIT 1' },
      10
    )
    expect(res.database).toBe('analytics')
    expect(res.results[1].resultSet!.rows[0]).toEqual(['2026-12-01', 12034])
    const price = await manager.execute({ connectionId: ids.mysql, database: 'shop', sessionId: 'my-dec', sql: 'SELECT price FROM products WHERE id = 1' }, 10)
    expect(typeof price.results[0].resultSet!.rows[0][0]).toBe('string')
  })

  it('MySQL：服务端开启 session_track_state_change 时 USE 不报 PROTOCOL_PACKET_OVERRUN', async () => {
    if (!available.mysql) return
    // 阿里云 RDS 等默认开启该跟踪；mysql2 3.26.x 把 OK 包里的状态变化值 '1' 当长度读，USE 会报 Malformed packet
    const sessionId = 'my-track'
    await manager.execute({ connectionId: ids.mysql, database: 'shop', sessionId, sql: 'SET SESSION session_track_state_change = ON' }, 10)
    const res = await manager.execute({ connectionId: ids.mysql, database: 'shop', sessionId, sql: "USE analytics; SHOW VARIABLES LIKE 'version'" }, 10)
    expect(res.results.map((r) => r.kind)).toEqual(['ok', 'rows'])
    expect(res.database).toBe('analytics')
    await manager.closeSession(sessionId)
  })

  it('MySQL：只读事务下 DDL 由关键字白名单拦截（驱动层不负责）', async () => {
    const { checkReadonlySql } = await import('@shared/sql')
    expect(checkReadonlySql('DROP TABLE users', 'mysql').ok).toBe(false)
  })

  it('MySQL：无主键表只读，视图只读', async () => {
    if (!available.mysql) return
    const logs = await manager.tableData({ ref: { connectionId: ids.mysql, database: 'shop', table: 'app_logs' }, limit: 10, offset: 0 })
    expect(logs.keyColumns).toEqual([])
    const view = await manager.tableData({ ref: { connectionId: ids.mysql, database: 'shop', table: 'v_user_order_stats' }, limit: 10, offset: 0 })
    expect(view.keyColumns).toEqual([])
  })

  it('SQLite：无主键表用 rowid 编辑，BLOB 以十六进制展示', async () => {
    const ref = { connectionId: ids.sqlite, database: 'main', table: 'notes' }
    const data = await manager.tableData({ ref, limit: 50, offset: 0 })
    expect(data.keyColumns).toEqual(['__rowid__'])
    expect(data.hiddenColumns).toEqual(['__rowid__'])
    const avatarIdx = data.resultSet.columns.findIndex((c) => c.name === 'avatar')
    expect(data.resultSet.rows[2][avatarIdx]).toBe('0xdeadbeef03')
    const rowid = data.resultSet.rows[0][0]
    await manager.applyChanges({ ref, changes: [{ type: 'update', key: { __rowid__: rowid }, values: { body: '已修改' } }] })
    const again = await manager.tableData({ ref, limit: 1, offset: 0 })
    expect(again.resultSet.rows[0][data.resultSet.columns.findIndex((c) => c.name === 'body')]).toBe('已修改')
  })

  it('SQLite：只读连接拒绝写入', async () => {
    const driver = manager.driver(ids.sqlite)
    await expect(driver.runReadonly('main', "DELETE FROM users", 10)).rejects.toThrow(/readonly|read-only|只读/i)
  })
})

describe('Doris 驱动（MySQL 协议）', () => {
  const id = () => ids.doris
  const skip = () => !available.doris

  it('连接、列出库表和视图', async () => {
    if (skip()) return
    expect(await manager.connect(id())).toMatch(/^Doris 4\.\d+/)
    expect(await manager.listDatabases(id())).toContain('shop')
    const objects = await manager.listObjects(id(), 'shop')
    expect(objects.find((o) => o.name === 'orders')).toMatchObject({ type: 'table', comment: '订单表（Unique Key 模型）' })
    expect(objects.find((o) => o.name === 'v_city_sales')?.type).toBe('view')
  })

  it('表结构：Unique Key 列作为主键，Duplicate Key 表没有主键', async () => {
    if (skip()) return
    const orders = await manager.describeTable({ connectionId: id(), database: 'shop', table: 'orders' })
    expect(orders.primaryKey).toEqual(['order_id'])
    expect(orders.columns.find((c) => c.name === 'order_id')?.isPrimaryKey).toBe(true)
    expect(orders.columns.find((c) => c.name === 'amount')?.comment).toBe('订单金额（元）')
    expect(orders.ddl).toMatch(/UNIQUE KEY\(`order_id`\)/)
    expect(orders.foreignKeys).toEqual([])
    const events = await manager.describeTable({ connectionId: id(), database: 'shop', table: 'events' })
    expect(events.primaryKey).toEqual([])
    expect(events.ddl).toMatch(/DUPLICATE KEY/)
    const view = await manager.describeTable({ connectionId: id(), database: 'shop', table: 'v_city_sales' })
    expect(view.type).toBe('view')
    expect(view.ddl).toMatch(/v_city_sales/)
  })

  it('表数据可浏览但只读，提交修改会被拒绝', async () => {
    if (skip()) return
    const ref = { connectionId: id(), database: 'shop', table: 'orders' }
    const req = { ref, limit: 10, offset: 10, orderBy: 'order_id', orderDir: 'ASC' as const, where: "status = 'paid'" }
    const data = await manager.tableData(req)
    expect(data.keyColumns).toEqual([])
    expect(data.readonlyReason).toMatch(/不支持多语句事务/)
    expect(data.resultSet.rows).toHaveLength(10)
    expect(await manager.tableCount(req)).toBe(200)
    await expect(manager.applyChanges({ ref, changes: [{ type: 'delete', key: { order_id: 1 } }] })).rejects.toThrow(/不支持多语句事务/)
  })

  it('连接类型误选为 MySQL 时自动识别为 Doris', async () => {
    if (skip()) return
    const asMysql = store.saveConnection({ ...CONFIGS.doris!, name: 'doris-as-mysql', type: 'mysql' }).id
    // 不先 connect：AI / MCP 的只读查询可能是这个连接上的第一次调用
    const driver = manager.driver(asMysql)
    const rs = await driver.runReadonly('shop', 'SELECT COUNT(*) AS n FROM orders', 10)
    expect(Number(rs.rows[0][0])).toBe(1000)
    expect(await manager.connect(asMysql)).toMatch(/^Doris 4\.\d+/)
    const ref = { connectionId: asMysql, database: 'shop', table: 'orders' }
    const orders = await manager.describeTable(ref)
    expect(orders.primaryKey).toEqual(['order_id'])
    expect(orders.foreignKeys).toEqual([])
    await expect(manager.applyChanges({ ref, changes: [{ type: 'delete', key: { order_id: 1 } }] })).rejects.toThrow(/不支持多语句事务/)
  })

  it('会话执行多条语句，USE 切换库', async () => {
    if (skip()) return
    const res = await manager.execute(
      { connectionId: id(), database: 'shop', sessionId: 'doris-s', sql: 'USE shop; SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status; SELECT * FROM daily_sales ORDER BY day LIMIT 3' },
      100
    )
    expect(res.results.map((r) => r.kind)).toEqual(['ok', 'rows', 'rows'])
    expect(res.results[1].resultSet!.rows.map((r) => [r[0], Number(r[1])])).toEqual([
      ['cancelled', 200],
      ['completed', 200],
      ['paid', 200],
      ['pending', 200],
      ['shipped', 200]
    ])
    expect(res.database).toBe('shop')
  })

  it('AI 只读查询：SELECT 可执行，写语句被白名单拦截', async () => {
    if (skip()) return
    const driver = manager.driver(id())
    const rs = await driver.runReadonly('shop', 'SELECT city, SUM(amount) AS amount FROM orders GROUP BY city ORDER BY city', 3)
    expect(rs.rows).toHaveLength(3)
    expect(rs.truncated).toBe(true)
    expect(driver.checkReadonly('INSERT INTO orders VALUES (1)').ok).toBe(false)
    expect(driver.checkReadonly("SELECT * FROM orders INTO OUTFILE 's3://x'").ok).toBe(false)
    expect(driver.checkReadonly('SHOW CREATE TABLE orders').ok).toBe(true)
  })

  it('结构快照包含表、视图和列注释', async () => {
    if (skip()) return
    const snap = await manager.schemaSnapshot(id(), 'shop', true)
    expect(snap.tables.map((t) => t.name).sort()).toEqual(['daily_sales', 'events', 'orders', 'v_city_sales'])
    expect(snap.tables.find((t) => t.name === 'orders')?.columns.find((c) => c.name === 'city')?.comment).toBe('城市')
  })
})

describe('Elasticsearch 驱动', () => {
  const id = () => ids.elasticsearch
  const skip = () => !available.elasticsearch
  const ref = (table: string) => ({ connectionId: id(), database: '_cluster', table })

  it('连接（Basic 认证），列出索引与别名', async () => {
    if (skip()) return
    expect(await manager.connect(id())).toMatch(/^Elasticsearch 9\./)
    expect(await manager.listDatabases(id())).toEqual(['_cluster'])
    const objects = await manager.listObjects(id(), '_cluster')
    expect(objects.find((o) => o.name === 'orders')).toMatchObject({ type: 'table' })
    // nested 子文档不计入文档数
    expect(objects.find((o) => o.name === 'orders')?.comment).toMatch(/^300 文档/)
    expect(objects.find((o) => o.name === 'orders_all')).toMatchObject({ type: 'view', comment: '别名 → orders' })
    expect(objects.some((o) => o.name.startsWith('.'))).toBe(false)
  })

  it('密码错误时给出 401', async () => {
    if (skip()) return
    const { createDriver } = await import('../src/main/db/manager')
    const bad = createDriver({ name: 'x', type: 'elasticsearch', host: '127.0.0.1', port: 19200, user: 'elastic', password: 'wrong' })
    await expect(bad.serverVersion()).rejects.toThrow(/401/)
    await bad.close()
  })

  it('mapping 转成字段列表', async () => {
    if (skip()) return
    const d = await manager.describeTable(ref('orders'))
    expect(d.primaryKey).toEqual(['_id'])
    const cols = Object.fromEntries(d.columns.map((c) => [c.name, c.dataType]))
    expect(cols['_id']).toBe('keyword')
    expect(cols['user.name']).toBe('text（含 keyword 子字段）')
    expect(cols['user.city']).toBe('keyword')
    expect(cols['items']).toBe('nested')
    expect(cols['created_at']).toBe('date')
    expect(d.ddl.startsWith('PUT /orders\n')).toBe(true)
    expect(JSON.parse(d.ddl.slice('PUT /orders\n'.length)).aliases).toHaveProperty('orders_all')
    const alias = await manager.describeTable(ref('orders_all'))
    expect(alias.type).toBe('view')
  })

  it('表数据：Lucene 筛选、排序（text 字段自动用 keyword）、分页、计数', async () => {
    if (skip()) return
    const req = { ref: ref('orders'), limit: 5, offset: 5, orderBy: 'amount', orderDir: 'DESC' as const, where: 'status:paid AND user.city:上海' }
    const data = await manager.tableData(req)
    expect(data.keyColumns).toEqual(['_index', '_id'])
    expect(data.hiddenColumns).toEqual(['_index'])
    const cols = data.resultSet.columns.map((c) => c.name)
    const amounts = data.resultSet.rows.map((r) => Number(r[cols.indexOf('amount')]))
    expect([...amounts].sort((a, b) => b - a)).toEqual(amounts)
    expect(data.resultSet.rows.every((r) => r[cols.indexOf('status')] === 'paid' && r[cols.indexOf('user.city')] === '上海')).toBe(true)
    expect(await manager.tableCount(req)).toBe(10)
    const byName = await manager.tableData({ ref: ref('orders'), limit: 3, offset: 0, orderBy: 'user.name', orderDir: 'ASC' })
    expect(byName.resultSet.rows).toHaveLength(3)
    // 别名下可能来自多个索引，_index 列保持可见
    const viaAlias = await manager.tableData({ ref: ref('orders_all'), limit: 2, offset: 0 })
    expect(viaAlias.hiddenColumns).toBeUndefined()
  })

  it('文档增删改：按字段类型转换取值，逐条提交', async () => {
    if (skip()) return
    const sid = 'es-edit'
    const setup = await manager.execute(
      {
        connectionId: id(),
        sessionId: sid,
        sql: 'DELETE /t_edit?ignore_unavailable=true\n\nPUT /t_edit\n{"mappings":{"properties":{"name":{"type":"keyword"},"qty":{"type":"integer"},"on":{"type":"boolean"},"meta":{"properties":{"color":{"type":"keyword"}}}}}}\n\nPUT /t_edit/_doc/1?refresh=true\n{"name":"a","qty":1}\n\nPUT /t_edit/_doc/2?refresh=true\n{"name":"b","qty":2}'
      },
      100
    )
    expect(setup.results.slice(1).every((r) => r.kind === 'rows')).toBe(true)
    const n = await manager.applyChanges({
      ref: ref('t_edit'),
      changes: [
        { type: 'update', key: { _index: 't_edit', _id: '1' }, values: { qty: '42', on: 'true', 'meta.color': '红' } },
        { type: 'delete', key: { _index: 't_edit', _id: '2' } },
        { type: 'insert', values: { _id: 'x9', name: 'c', qty: '7' } }
      ]
    })
    expect(n).toBe(3)
    const doc1 = await manager.execute({ connectionId: id(), sessionId: sid, sql: 'GET /t_edit/_doc/1' }, 100)
    expect(JSON.parse(doc1.results[0].resultSet!.raw!)._source).toEqual({ name: 'a', qty: 42, on: true, meta: { color: '红' } })
    const count = await manager.tableCount({ ref: ref('t_edit'), limit: 10, offset: 0 })
    expect(count).toBe(2)
    await expect(
      manager.applyChanges({ ref: ref('t_edit'), changes: [{ type: 'update', key: { _index: 't_edit', _id: 'nope' }, values: { qty: '1' } }] })
    ).rejects.toThrow(/第 1 条修改失败/)
    await manager.dropOrTruncate(ref('t_edit'), 'truncate', 'table')
    expect(await manager.tableCount({ ref: ref('t_edit'), limit: 10, offset: 0 })).toBe(0)
    await manager.dropOrTruncate(ref('t_edit'), 'drop', 'table')
  })

  it('查询会话：控制台请求、ES SQL、聚合、_cat、错误', async () => {
    if (skip()) return
    const res = await manager.execute(
      {
        connectionId: id(),
        sessionId: 'es-q',
        sql: `SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status;

GET /orders/_search
{
  "size": 0,
  "aggs": { "by_city": { "terms": { "field": "user.city", "size": 10 }, "aggs": { "total": { "sum": { "field": "amount" } } } } }
}

GET /_cat/indices/orders,products

GET /not_exists_index/_search`
      },
      100
    )
    expect(res.results.map((r) => r.kind)).toEqual(['rows', 'rows', 'rows', 'error'])
    expect(res.results[0].resultSet!.rows).toHaveLength(5)
    expect(res.results[1].resultSet!.columns.map((c) => c.name)).toEqual(['by_city', 'doc_count', 'total'])
    expect(res.results[1].resultSet!.rows).toHaveLength(6)
    expect(res.results[2].resultSet!.columns.map((c) => c.name)).toContain('index')
    expect(res.results[3].error).toMatch(/404.*index_not_found/s)
  })

  it('AI 只读查询：允许 _search / ES SQL，拒绝写请求', async () => {
    if (skip()) return
    const driver = manager.driver(id())
    const rs = await driver.runReadonly('_cluster', 'GET /orders/_search\n{"query":{"term":{"status":"paid"}},"size":3}', 50)
    expect(rs.rows).toHaveLength(3)
    expect(rs.raw).toContain('"hits"')
    const sqlRs = await driver.runReadonly('_cluster', 'SELECT COUNT(*) AS n FROM products', 50)
    expect(sqlRs.rows).toEqual([[50]])
    expect(driver.checkReadonly('DELETE /orders').ok).toBe(false)
    expect(driver.checkReadonly('POST /orders/_doc\n{"a":1}').ok).toBe(false)
  })
})
