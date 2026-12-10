// 生产连接保护：环境标记 / 颜色 / 只读连接（E02-01）
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { connectionColor, ENV_DEFAULT_COLOR } from '@shared/types'
import { findWriteStatements, splitForReadonlyCheck } from '@shared/readonly'
import { checkReadonlySql, findDangerousStatements, splitStatements } from '@shared/sql'
import type { SqlDialect } from '@shared/types'
import type { Session } from '../src/main/db/driver'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }

const dir = mkdtempSync(join(tmpdir(), 'dbtools-safety-'))
const sqliteFile = join(dir, 'sample.sqlite')
execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), sqliteFile])

const store = new AppStore(join(dir, 'cfg'), identity)
const manager = new ConnectionManager(store)
const roId = store.saveConnection({ name: '生产库', type: 'sqlite', filePath: sqliteFile, env: 'prod', readonly: true }).id
const rwId = store.saveConnection({ name: '读写库', type: 'sqlite', filePath: sqliteFile, env: 'dev' }).id

afterAll(async () => {
  await manager.closeAll()
})

const count = async (table: string): Promise<number> => {
  const res = await manager.execute({ connectionId: rwId, sessionId: 'count', sql: `SELECT COUNT(*) AS n FROM ${table}` }, 10)
  return Number(res.results[0].resultSet!.rows[0][0])
}

describe('连接的新字段与旧数据', () => {
  it('新字段随连接保存并返回给界面', () => {
    const info = store.listConnections().find((c) => c.id === roId)!
    expect(info).toMatchObject({ env: 'prod', readonly: true })
    expect(store.getConnection(rwId)).toMatchObject({ env: 'dev' })
    expect(store.getConnection(rwId)?.readonly).toBeUndefined()
  })

  it('旧格式的 connections.json 不经迁移即可读取，新字段视为未设置', () => {
    const oldDir = join(dir, 'old-cfg')
    mkdirSync(oldDir)
    const old = [
      { id: 'old-1', name: '老连接', type: 'mysql', host: '127.0.0.1', port: 3306, user: 'root', database: 'shop', passwordEnc: 'secret' },
      { id: 'old-2', name: '老 SQLite', type: 'sqlite', filePath: sqliteFile }
    ]
    writeFileSync(join(oldDir, 'connections.json'), JSON.stringify(old))
    const oldStore = new AppStore(oldDir, identity)
    const list = oldStore.listConnections()
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ id: 'old-1', name: '老连接', hasPassword: true })
    for (const c of list) {
      expect(c.env).toBeUndefined()
      expect(c.color).toBeUndefined()
      expect(c.readonly).toBeUndefined()
    }
    expect(oldStore.getConnectionConfig('old-1').password).toBe('secret')
    // 读取不会改写文件
    expect(JSON.parse(readFileSync(join(oldDir, 'connections.json'), 'utf8'))).toEqual(old)
  })

  it('颜色：用户选的优先，其次按环境默认，生产为红色', () => {
    expect(connectionColor({ env: 'prod' })).toBe(ENV_DEFAULT_COLOR.prod)
    expect(ENV_DEFAULT_COLOR.prod).toBe('#e5484d')
    expect(connectionColor({ env: 'prod', color: '#0a84ff' })).toBe('#0a84ff')
    expect(connectionColor({})).toBeUndefined()
    expect(connectionColor(undefined)).toBeUndefined()
  })
})

describe('只读连接在主进程拦截', () => {
  it('只读查询正常执行（含多条只读语句）', async () => {
    const res = await manager.execute({ connectionId: roId, sessionId: 's1', sql: 'SELECT COUNT(*) FROM users; SELECT name FROM users WHERE id = 1' }, 100)
    expect(res.results.map((r) => r.kind)).toEqual(['rows', 'rows'])
    expect(res.results[0].resultSet!.rows[0][0]).toBe(120)
  })

  it('写语句被拒，数据未变', async () => {
    const before = await count('users')
    await expect(manager.execute({ connectionId: roId, sessionId: 's1', sql: 'DELETE FROM users' }, 100)).rejects.toThrow(/只读连接.*一条都没有执行/s)
    await expect(manager.execute({ connectionId: roId, sessionId: 's1', sql: "UPDATE users SET name = 'x' WHERE id = 1" }, 100)).rejects.toThrow(/只读连接/)
    await expect(manager.execute({ connectionId: roId, sessionId: 's1', sql: 'DROP TABLE notes' }, 100)).rejects.toThrow(/只读连接/)
    expect(await count('users')).toBe(before)
    expect(await count('notes')).toBe(30)
  })

  it('多条语句里混有一条写语句时整体不执行', async () => {
    const before = await count('notes')
    const sql = "SELECT 1;\nINSERT INTO notes (user_id, body) VALUES (1, '不该写入');\nSELECT 2"
    await expect(manager.execute({ connectionId: roId, sessionId: 's2', sql }, 100)).rejects.toThrow(/INSERT/)
    expect(await count('notes')).toBe(before)
    // 写语句在前、只读语句在后，同样整体拒绝
    await expect(manager.execute({ connectionId: roId, sessionId: 's2', sql: 'DELETE FROM notes; SELECT 1' }, 100)).rejects.toThrow(/只读连接/)
    expect(await count('notes')).toBe(before)
  })

  it('applyChanges / dropOrTruncate 直接拒绝', async () => {
    const ref = { connectionId: roId, database: 'main', table: 'users' }
    await expect(manager.applyChanges({ ref, changes: [{ type: 'delete', key: { id: 1 } }] })).rejects.toThrow(/只读连接/)
    await expect(manager.dropOrTruncate(ref, 'truncate', 'table')).rejects.toThrow(/只读连接/)
    await expect(manager.dropOrTruncate(ref, 'drop', 'table')).rejects.toThrow(/只读连接/)
    expect(await count('users')).toBe(120)
  })

  it('表数据页：只读连接不可编辑并给出原因', async () => {
    const data = await manager.tableData({ ref: { connectionId: roId, database: 'main', table: 'users' }, limit: 5, offset: 0 })
    expect(data.resultSet.rows).toHaveLength(5)
    expect(data.keyColumns).toEqual([])
    expect(data.readonlyReason).toMatch(/只读连接/)
    // rowid 辅助列仍然隐藏
    const notes = await manager.tableData({ ref: { connectionId: roId, database: 'main', table: 'notes' }, limit: 5, offset: 0 })
    expect(notes.keyColumns).toEqual([])
    expect(notes.hiddenColumns).toEqual(['__rowid__'])
    // 非只读连接不受影响
    const rw = await manager.tableData({ ref: { connectionId: rwId, database: 'main', table: 'users' }, limit: 5, offset: 0 })
    expect(rw.keyColumns).toEqual(['id'])
  })

  it('带引号的标识符名字像关键字时照常执行，带引号的函数调用仍被拒', async () => {
    const res = await manager.execute({ connectionId: roId, sessionId: 's4', sql: 'SELECT name AS "for update", city AS `into outfile` FROM users WHERE id = 1' }, 10)
    expect(res.results[0].resultSet!.columns.map((c) => c.name)).toEqual(['for update', 'into outfile'])
    await expect(manager.execute({ connectionId: roId, sessionId: 's4', sql: 'SELECT "load_extension" (\'x\')' }, 10)).rejects.toThrow(/load_extension/)
  })

  it('取消只读后立即可以写入（每次从已保存配置读取）', async () => {
    const id = store.saveConnection({ name: '临时', type: 'sqlite', filePath: sqliteFile, readonly: true }).id
    const sql = "UPDATE notes SET body = '已改' WHERE user_id = 2"
    await expect(manager.execute({ connectionId: id, sessionId: 's3', sql }, 10)).rejects.toThrow(/只读连接/)
    store.saveConnection({ id, name: '临时', type: 'sqlite', filePath: sqliteFile, readonly: false })
    const res = await manager.execute({ connectionId: id, sessionId: 's3', sql }, 10)
    expect(res.results[0]).toMatchObject({ kind: 'ok', affectedRows: 1 })
  })
})

describe('逐条只读检查（SQL / ES / Redis）', () => {
  it('SQL：按语句切分后逐条判断', () => {
    expect(splitForReadonlyCheck('mysql', 'SELECT 1; UPDATE t SET a = 1; SHOW TABLES')).toHaveLength(3)
    const writes = findWriteStatements('mysql', 'SELECT 1; UPDATE t SET a = 1; SHOW TABLES')
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toMatch(/^UPDATE/)
    expect(findWriteStatements('postgres', 'SELECT 1;\nEXPLAIN SELECT 2')).toEqual([])
  })

  it('Elasticsearch：查询请求放行，写请求挑出', () => {
    const text = 'GET /orders/_search\n{\n  "query": { "match_all": {} }\n}\n\nDELETE /orders/_doc/1\n\nPOST /orders/_count'
    expect(splitForReadonlyCheck('elasticsearch', text)).toHaveLength(3)
    const writes = findWriteStatements('elasticsearch', text)
    expect(writes).toHaveLength(1)
    expect(writes[0].sql).toMatch(/^DELETE/)
  })

  it('Redis：读取命令放行，写命令挑出', () => {
    const writes = findWriteStatements('redis', 'GET a\nSET a 1\nHGETALL h\nFLUSHDB')
    expect(writes.map((w) => w.sql)).toEqual(['SET a 1', 'FLUSHDB'])
    expect(findWriteStatements('redis', 'GET a\nTTL a')).toEqual([])
  })
})

// ---------------- 修复轮：只读检查的绕过写法 + 数据库级只读会话 ----------------

const DIALECTS: SqlDialect[] = ['sqlite', 'mysql', 'postgres']

describe('checkReadonlySql：EXPLAIN 的目标语句与 WITH 的主语句', () => {
  it('拒绝三类绕过写法（三种方言）', () => {
    const bad = [
      'WITH x AS (SELECT 1) DELETE FROM notes',
      "WITH x AS (SELECT 1) UPDATE notes SET body = 'x'",
      'WITH x AS (SELECT 1) INSERT INTO notes (body) SELECT 1 FROM x',
      'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
      "with u as (update t set a = 1 returning *) select * from u",
      'WITH i AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM i',
      'EXPLAIN ANALYZE DELETE FROM t',
      "EXPLAIN ANALYZE UPDATE t SET a = 'x'",
      'EXPLAIN INSERT INTO t VALUES (1)',
      'explain analyze with x as (select 1) delete from t',
      '/* 注释 */ EXPLAIN -- 注释\n ANALYZE DELETE FROM t'
    ]
    for (const d of DIALECTS) for (const sql of bad) expect(checkReadonlySql(sql, d).ok, `${d}: ${sql}`).toBe(false)
    // 方言特有写法
    expect(checkReadonlySql('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM t', 'postgres').ok).toBe(false)
    expect(checkReadonlySql('WITH s AS (SELECT 1 AS id) MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', 'postgres').ok).toBe(false)
    expect(checkReadonlySql('EXPLAIN FORMAT=JSON DELETE FROM t', 'mysql').ok).toBe(false)
    expect(checkReadonlySql('DESC DELETE FROM t', 'mysql').ok).toBe(false)
    expect(checkReadonlySql('EXPLAIN QUERY PLAN DELETE FROM t', 'sqlite').ok).toBe(false)
    expect(checkReadonlySql('EXPLAIN ANALYZE DELETE FROM t', 'postgres').reason).toMatch(/写操作|EXPLAIN/)
  })

  it('不误拒：列名、字符串、注释里的 delete / update，以及 EXPLAIN SELECT', () => {
    const good: Array<[SqlDialect[], string]> = [
      [DIALECTS, "WITH t AS (SELECT id, deleted_at, updated_by FROM x WHERE note = 'delete me; update x') SELECT * FROM t"],
      [DIALECTS, 'WITH t AS (SELECT 1 /* delete from x */) SELECT * FROM t -- update y'],
      [DIALECTS, 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 5) SELECT * FROM t'],
      [DIALECTS, 'WITH a AS (SELECT 1 AS v), b AS (SELECT v FROM a) SELECT * FROM b'],
      [DIALECTS, 'WITH t AS (SELECT 1) (SELECT * FROM t)'],
      [DIALECTS, 'EXPLAIN ANALYZE SELECT * FROM t'],
      [DIALECTS, 'EXPLAIN SELECT * FROM t WHERE status = \'update\''],
      [DIALECTS, 'EXPLAIN WITH t AS (SELECT 1) SELECT * FROM t'],
      [DIALECTS, 'SELECT t.update, t.delete FROM t'],
      [['postgres', 'sqlite'], 'WITH t AS (SELECT "delete", "update" FROM x) SELECT * FROM t'],
      [['mysql', 'sqlite'], 'WITH t AS (SELECT `delete`, `update` FROM x) SELECT * FROM t'],
      [['sqlite'], 'WITH t AS (SELECT [delete] FROM x) SELECT * FROM t'],
      [['sqlite'], 'EXPLAIN QUERY PLAN SELECT * FROM t'],
      [['postgres'], 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1'],
      [['postgres'], 'WITH t AS (SELECT $$delete from x$$ AS s) SELECT * FROM t'],
      [['postgres'], 'SELECT 1 AS delete'],
      [
        ['postgres'],
        'WITH RECURSIVE t(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM t WHERE id < 3) SEARCH DEPTH FIRST BY id SET ord SELECT * FROM t'
      ],
      [['mysql'], 'EXPLAIN FORMAT=JSON SELECT 1'],
      [['mysql'], 'EXPLAIN users'],
      [['mysql'], "SELECT INSERT('abc', 1, 1, 'x'), REPLACE(name, 'a', 'b') FROM users"],
      [['mysql'], 'SELECT merge FROM t']
    ]
    for (const [ds, sql] of good) for (const d of ds) expect(checkReadonlySql(sql, d), `${d}: ${sql}`).toEqual({ ok: true })
  })
})

const BYPASS_SQLITE = [
  'WITH x AS (SELECT 1) DELETE FROM notes',
  "WITH x AS (SELECT 1) UPDATE notes SET body = '被改了'",
  'EXPLAIN QUERY PLAN DELETE FROM notes'
]

describe('只读连接：绕过写法在 SQLite 上实际执行也被拒', () => {
  it('语句检查拦下，数据未变', async () => {
    const before = await count('notes')
    for (const sql of BYPASS_SQLITE) {
      await expect(manager.execute({ connectionId: roId, sessionId: 'bypass', sql }, 10), sql).rejects.toThrow(/只读连接/)
    }
    expect(await count('notes')).toBe(before)
    const rows = await manager.execute({ connectionId: rwId, sessionId: 'count', sql: "SELECT COUNT(*) FROM notes WHERE body = '被改了'" }, 10)
    expect(rows.results[0].resultSet!.rows[0][0]).toBe(0)
  })

  it('第二层保护独立有效：绕过语句检查直接在只读会话上写，SQLite 本身拒绝', async () => {
    const before = await count('notes')
    // 1) 驱动直接打开的只读会话
    const session = await manager.driver(roId).openSession(undefined, { readonly: true })
    try {
      for (const sql of ['DELETE FROM notes', 'WITH x AS (SELECT 1) DELETE FROM notes', "INSERT INTO notes (body) VALUES ('x')"]) {
        const [r] = await session.execute(sql, 10)
        expect(r.kind, sql).toBe('error')
        expect(r.error, sql).toMatch(/readonly|read-only|query_only/i)
      }
    } finally {
      await session.close()
    }
    // 2) ConnectionManager 为只读连接打开的会话（跳过 execute 里的语句检查）
    await manager.execute({ connectionId: roId, sessionId: 'layer2', sql: 'SELECT 1' }, 10)
    const managed = (manager as unknown as { sessions: Map<string, { session: Session; readonly: boolean }> }).sessions.get('layer2')!
    expect(managed.readonly).toBe(true)
    const [r] = await managed.session.execute('DELETE FROM notes', 10)
    expect(r.kind).toBe('error')
    expect(await count('notes')).toBe(before)
    // 非只读连接的会话不受影响
    const rwSession = (manager as unknown as { sessions: Map<string, { readonly: boolean }> }).sessions.get('count')!
    expect(rwSession.readonly).toBe(false)
  })

  it('只读设置变化时旧会话作废重建', async () => {
    const id = store.saveConnection({ name: '切换', type: 'sqlite', filePath: sqliteFile, readonly: true }).id
    await manager.execute({ connectionId: id, sessionId: 'toggle', sql: 'SELECT 1' }, 10)
    const sessions = (manager as unknown as { sessions: Map<string, { session: Session; readonly: boolean }> }).sessions
    const first = sessions.get('toggle')!.session
    store.saveConnection({ id, name: '切换', type: 'sqlite', filePath: sqliteFile, readonly: false })
    const res = await manager.execute({ connectionId: id, sessionId: 'toggle', sql: "UPDATE notes SET body = body WHERE user_id = 3" }, 10)
    expect(res.results[0].kind).toBe('ok')
    expect(sessions.get('toggle')!.session === first).toBe(false)
    expect(sessions.get('toggle')!.readonly).toBe(false)
  })
})

// ---------------- MySQL / PostgreSQL（docker 示例库在线时才跑） ----------------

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

const SERVER_CASES = {
  mysql: {
    port: 13306,
    cfg: { name: '只读 MySQL', type: 'mysql' as const, host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop', readonly: true },
    bypass: ['WITH x AS (SELECT 1) DELETE FROM users WHERE 1 = 0', 'EXPLAIN ANALYZE DELETE FROM users WHERE 1 = 0'],
    error: /read only|READ ONLY/i
  },
  postgres: {
    port: 15432,
    cfg: { name: '只读 PG', type: 'postgres' as const, host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop', readonly: true },
    bypass: ['WITH d AS (DELETE FROM users WHERE 1 = 0 RETURNING *) SELECT * FROM d', 'EXPLAIN ANALYZE DELETE FROM users WHERE 1 = 0'],
    error: /read-only transaction/i
  }
}

describe.each(Object.keys(SERVER_CASES) as Array<keyof typeof SERVER_CASES>)('只读连接：%s', (type) => {
  const c = SERVER_CASES[type]
  let up = false
  let id = ''
  beforeAll(async () => {
    up = await portOpen(c.port)
    if (up) id = store.saveConnection(c.cfg).id
  })

  it('绕过写法被语句检查拦下，只读查询正常', async () => {
    if (!up) return
    for (const sql of c.bypass) {
      await expect(manager.execute({ connectionId: id, database: 'shop', sessionId: `${type}-ro`, sql }, 10), sql).rejects.toThrow(/只读连接/)
    }
    const res = await manager.execute({ connectionId: id, database: 'shop', sessionId: `${type}-ro`, sql: 'SELECT COUNT(*) AS n FROM users' }, 10)
    expect(res.results[0].kind).toBe('rows')
  })

  it('PostgreSQL 的 Unicode 标识符：数据库确实会把它解析成函数名，语句检查必须拦下', async () => {
    if (!up || type !== 'postgres') return
    // 直接走驱动（绕过语句检查）证明这是真实存在的写法：U&"\0070g_sleep" 就是 pg_sleep，参数 0 不留任何状态
    const raw = await manager.driver(id).runReadonly('shop', 'SELECT U&"\\0070g_sleep"(0) IS NULL AS slept', 1)
    expect(raw.rows).toHaveLength(1)
    await expect(
      manager.execute({ connectionId: id, database: 'shop', sessionId: 'pg-uescape', sql: `SELECT U&"pg_sleep!0028" UESCAPE '!' , U&"\\0070g_sleep"(0)` }, 10)
    ).rejects.toThrow(/Unicode 标识符/)
    expect(manager.driver(id).checkReadonly('SELECT U&"\\0070g_sleep"(0)').ok).toBe(false)
    // Unicode 字符串字面量照常执行
    const ok = await manager.execute({ connectionId: id, database: 'shop', sessionId: 'pg-uescape', sql: "SELECT U&'d!0061t!+000061' UESCAPE '!' AS s" }, 10)
    expect(ok.results[0].resultSet!.rows[0][0]).toBe('data')
  })

  it('MySQL：-- 后面紧跟 U+2028 不是注释，数据库确实会执行后面的内容，语句检查必须拦下', async () => {
    if (!up || type !== 'mysql') return
    const sql = 'SELECT 1 --\u2028, sleep(0) AS s FROM (SELECT 1 AS `\u2028`) t'
    // 直接走驱动（绕过语句检查）证明 MySQL 把 sleep 当函数执行了：结果里有 s 列
    const raw = await manager.driver(id).runReadonly('shop', sql, 1)
    expect(raw.columns.map((c) => c.name)).toContain('s')
    await expect(manager.execute({ connectionId: id, database: 'shop', sessionId: 'my-u2028', sql }, 10)).rejects.toThrow(/sleep/)
  })

  it('第二层保护：直接在只读会话上写，数据库本身拒绝', async () => {
    if (!up) return
    const session = await manager.driver(id).openSession('shop', { readonly: true })
    try {
      // 不改变内容的 UPDATE：即使保护失效也不会改坏示例数据
      const [r] = await session.execute('UPDATE users SET name = name WHERE id = 1', 10)
      expect(r.kind).toBe('error')
      expect(r.error).toMatch(c.error)
      if (type === 'postgres') {
        // PostgreSQL 切换库会换一条新连接，新连接同样要是只读的（CREATE TEMP 即使失效也无害）
        await session.useDatabase('postgres')
        const [t] = await session.execute('CREATE TEMP TABLE ro_probe (id int)', 10)
        expect(t.kind).toBe('error')
        expect(t.error).toMatch(c.error)
      }
    } finally {
      await session.close()
    }
  })
})

// ---------------- 第二轮修复：切分器一致性、可执行注释、表数据筛选、逐条只读事务 ----------------

const PG_HIGH_1 = 'SELECT 1 AS a$x$; COMMIT; BEGIN READ WRITE; CREATE TEMP TABLE rv2 (id int); COMMIT; SELECT 1 AS b$x$'
const PG_HIGH_2 = "SELECT E'\\'' ; COMMIT; BEGIN READ WRITE; CREATE TEMP TABLE rv3 (id int); COMMIT; SELECT ''''"
const PG_HIGH_3 = "WITH x AS (SELECT E'\\''), d AS (DELETE FROM t RETURNING 1) SELECT * FROM d -- '"

describe('切分器：标识符里的 $x$、E 字符串、嵌套注释、MySQL 的 -- 与可执行注释', () => {
  it('评审给出的三条 PostgreSQL 语句被拒，且切分与 PostgreSQL 一致', () => {
    expect(splitStatements(PG_HIGH_1, 'postgres')).toHaveLength(6)
    expect(splitStatements(PG_HIGH_2, 'postgres')).toHaveLength(6)
    for (const sql of [PG_HIGH_1, PG_HIGH_2, PG_HIGH_3]) expect(checkReadonlySql(sql, 'postgres').ok, sql).toBe(false)
    // PostgreSQL 的块注释可以嵌套：注释结束得比旧规则晚，后面的 DELETE 必须被看到
    expect(checkReadonlySql("SELECT 1 /* /* */ 'x */ ; DELETE FROM t; --'", 'postgres').ok).toBe(false)
  })

  it('兜底：语句中间出现分号就拒绝', () => {
    // DELIMITER 改了分隔符后，分号留在同一条语句里
    const r = checkReadonlySql('DELIMITER //\nSELECT 1; DELETE FROM t//', 'mysql')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/分号/)
  })

  it('MySQL：可执行注释一律拒绝，-- 后面不跟空白时不是注释', () => {
    for (const sql of ["SELECT /*!50000 GET_LOCK('rv', 0) */ AS l", "SELECT 1 /*! INTO OUTFILE '/tmp/x' */", "SELECT 1 /*M! INTO OUTFILE '/tmp/x' */", "SELECT 1 /*m! INTO OUTFILE '/tmp/x' */"]) {
      const r = checkReadonlySql(sql, 'mysql')
      expect(r.ok, sql).toBe(false)
      expect(r.reason, sql).toMatch(/可执行注释/)
    }
    expect(checkReadonlySql("SELECT 1 --1 INTO OUTFILE '/tmp/x'", 'mysql').ok).toBe(false)
    expect(splitStatements('SELECT 2--1; SELECT 3', 'mysql')).toHaveLength(2)
  })

  it('LOW：set_config、带引号的函数名、各种位置的 SELECT … INTO', () => {
    for (const sql of [
      "SELECT set_config('default_transaction_read_only', 'off', false)",
      "SELECT pg_catalog.set_config('default_transaction_read_only', 'off', false)",
      'SELECT "set_config"(\'default_transaction_read_only\', \'off\', false)',
      'SELECT "pg_sleep"(10)',
      'WITH a AS (SELECT 1) SELECT * INTO new_t FROM a',
      'EXPLAIN ANALYZE SELECT * INTO new_t FROM t',
      'SELECT * INTO TEMP new_t FROM t'
    ]) {
      expect(checkReadonlySql(sql, 'postgres').ok, sql).toBe(false)
    }
    expect(checkReadonlySql('SELECT `sleep`(1)', 'mysql').ok).toBe(false)
  })

  it('不误拒', () => {
    const good: Array<[SqlDialect, string]> = [
      ['postgres', 'SELECT 1 AS a$x$'],
      ['postgres', 'SELECT $$a; b$$ AS s, $tag$c; d$tag$ AS t'],
      ['postgres', "SELECT E'it\\'s; fine' AS s"],
      ['postgres', "SELECT 'C:\\path' AS p"],
      ['postgres', 'SELECT 1 AS "x;y"'],
      ['postgres', 'SELECT 1 /* a /* b; */ c; */ AS n'],
      ['postgres', "SELECT 'insert into x' AS s, \"into\" FROM t"],
      ['postgres', "SELECT current_setting('default_transaction_read_only')"],
      ['postgres', 'SELECT 1;'],
      ['mysql', 'SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM users'],
      ['mysql', 'SELECT 1 -- 注释\n'],
      ['mysql', 'SELECT 2--1'],
      ['mysql', "SELECT 'a;b', \"c;d\" FROM t;"],
      ['mysql', "SELECT 'it\\'s' AS s"],
      ['sqlite', 'SELECT [a;b] FROM t'],
      ['sqlite', 'SELECT 1 --1']
    ]
    for (const [d, sql] of good) expect(checkReadonlySql(sql, d), `${d}: ${sql}`).toEqual({ ok: true })
  })
})

describe('只读连接：表数据筛选条件', () => {
  it('筛选条件里夹带写语句被拒（SQLite）', async () => {
    const ref = { connectionId: roId, database: 'main', table: 'notes' }
    const where = '1=1; DELETE FROM notes'
    await expect(manager.tableData({ ref, limit: 5, offset: 0, where })).rejects.toThrow(/只读连接.*筛选条件/s)
    await expect(manager.tableCount({ ref, limit: 5, offset: 0, where })).rejects.toThrow(/只读连接/)
    await expect(manager.tableData({ ref, limit: 5, offset: 0, where: "user_id IN (SELECT 1) AND load_extension('x') IS NULL" })).rejects.toThrow(/只读连接/)
    // 正常筛选不受影响
    const ok = await manager.tableData({ ref, limit: 5, offset: 0, where: "body LIKE '%delete%' OR user_id = 1" })
    expect(ok.resultSet.rows.length).toBeGreaterThanOrEqual(0)
    expect(await manager.tableCount({ ref, limit: 5, offset: 0, where: 'user_id <= 3' })).toBeGreaterThan(0)
  })
})

describe('第二层保护：只读会话逐条只读（SQLite）', () => {
  it('前一条把 query_only 关掉，下一条仍是只读', async () => {
    const before = await count('notes')
    const session = await manager.driver(roId).openSession(undefined, { readonly: true })
    try {
      const res = await session.execute("PRAGMA query_only = OFF; DELETE FROM notes", 10)
      expect(res.at(-1)!.kind).toBe('error')
    } finally {
      await session.close()
    }
    expect(await count('notes')).toBe(before)
  })
})

describe.each(Object.keys(SERVER_CASES) as Array<keyof typeof SERVER_CASES>)('第二轮修复：%s', (type) => {
  const c = SERVER_CASES[type]
  let up = false
  let id = ''
  beforeAll(async () => {
    up = await portOpen(c.port)
    if (up) id = store.saveConnection({ ...c.cfg, name: `${c.cfg.name} 2` }).id
  })

  it('夹带 COMMIT / 读写事务的语句：语句检查拦下；绕过语句检查直接在只读会话上执行，也建不出临时表', async () => {
    if (!up) return
    const probe =
      type === 'postgres'
        ? [PG_HIGH_1, PG_HIGH_2]
        : ['SELECT 1; COMMIT; START TRANSACTION READ WRITE; CREATE TEMPORARY TABLE rv2 (id int); COMMIT; SELECT 2', 'SELECT 1; SET SESSION TRANSACTION READ WRITE; CREATE TABLE rv_probe_t (id int)']
    for (const sql of probe) {
      await expect(manager.execute({ connectionId: id, database: 'shop', sessionId: `${type}-r2`, sql }, 10), sql).rejects.toThrow(/只读连接/)
    }
    const session = await manager.driver(id).openSession('shop', { readonly: true })
    try {
      for (const sql of probe) await session.execute(sql, 10)
      const check =
        type === 'postgres'
          ? "SELECT to_regclass('pg_temp.rv2') IS NULL AND to_regclass('pg_temp.rv3') IS NULL AS gone"
          : "SELECT COUNT(*) = 0 AS gone FROM information_schema.tables WHERE table_schema = 'shop' AND table_name = 'rv_probe_t'"
      const [r] = await session.execute(check, 10)
      expect(r.kind).toBe('rows')
      expect(Boolean(r.resultSet!.rows[0][0])).toBe(true)
      if (type === 'mysql') {
        // 临时表只在本会话可见：能查到就说明建成了
        const [t] = await session.execute('SELECT COUNT(*) FROM rv2', 10)
        expect(t.kind).toBe('error')
      }
    } finally {
      await session.close()
      if (type === 'mysql') {
        // 保护失效时探测表会真的建出来：用可写连接清理，不在示例库里留下痕迹
        const cleanId = store.saveConnection({ ...c.cfg, name: '清理', readonly: false }).id
        await manager.execute({ connectionId: cleanId, database: 'shop', sessionId: 'mysql-clean', sql: 'DROP TABLE IF EXISTS rv_probe_t' }, 10)
      }
    }
  })

  it('表数据筛选：只读连接上带写语句被拒；非只读连接上第二条语句也执行不了', async () => {
    if (!up) return
    const ref = { connectionId: id, database: 'shop', schema: type === 'postgres' ? 'public' : undefined, table: 'users' }
    const where = "1=1; SET application_name = 'rv_where_probe'; SELECT 1 WHERE true"
    await expect(manager.tableCount({ ref, limit: 5, offset: 0, where })).rejects.toThrow(/只读连接/)
    await expect(manager.tableData({ ref, limit: 5, offset: 0, where })).rejects.toThrow(/只读连接/)
    const rwId2 = store.saveConnection({ ...c.cfg, name: `${c.cfg.name} 可写`, readonly: false }).id
    const rwRef = { ...ref, connectionId: rwId2 }
    await expect(manager.tableCount({ ref: rwRef, limit: 5, offset: 0, where })).rejects.toThrow()
    await expect(manager.tableData({ ref: rwRef, limit: 5, offset: 0, where })).rejects.toThrow()
    if (type === 'postgres') {
      const res = await manager.execute(
        { connectionId: rwId2, database: 'shop', sessionId: 'pg-probe', sql: "SELECT COUNT(*) FROM pg_stat_activity WHERE application_name = 'rv_where_probe'" },
        10
      )
      expect(Number(res.results[0].resultSet!.rows[0][0])).toBe(0)
    }
    expect(await manager.tableCount({ ref: rwRef, limit: 5, offset: 0, where: 'id <= 3' })).toBe(3)
  })
})

// ---------------- 收尾修复：以 BOM 开头的写语句在 SQLite 上真的会执行 ----------------

const SQLITE_BOM_WRITES = [
  'SELECT 1;\n\ufeffDELETE FROM t',
  '/* c */\ufeffDELETE FROM t',
  '-- c\n\ufeffDELETE FROM t',
  '\ufeff\ufeffDELETE FROM t',
  ' \ufeffDELETE FROM t',
  '\ufeffDROP TABLE t'
]

describe('SQLite 把 BOM 当空白', () => {
  it('以 BOM 开头的 DELETE / DROP 在 SQLite 上实际执行，所以危险提示是必要的', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    for (const sql of SQLITE_BOM_WRITES) {
      const db = new DatabaseSync(':memory:')
      try {
        db.exec('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1), (2);')
        db.exec(sql)
        const left = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 't'").get() as { n: number }
        if (/DROP/.test(sql)) expect(Number(left.n), JSON.stringify(sql)).toBe(0)
        else expect(Number((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n), JSON.stringify(sql)).toBe(0)
        expect(findDangerousStatements(sql, 'sqlite'), JSON.stringify(sql)).toHaveLength(1)
      } finally {
        db.close()
      }
    }
  })
})
