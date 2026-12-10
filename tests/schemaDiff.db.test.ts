// 结构对比的集成用例：制造差异 → 生成脚本（含勾选危险项）→ 在目标上执行 → 再次对比为无差异。
// 需要 docker 示例库（MySQL 13306 / PostgreSQL 15432）；不可用时自动跳过。临时库 / schema 以 sd_ 开头，结束后删除。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { execFileSync } from 'node:child_process'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { SchemaLoader } from '../src/main/db/schemaLoad'
import { allItems, diffSchemas, type SchemaSide } from '@shared/schema-diff'
import { generateSyncScript } from '@shared/schema-sync'
import { sqlDialect, type SchemaLoadResult } from '@shared/types'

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

const dir = mkdtempSync(join(tmpdir(), 'dbtools-sd-'))
const store = new AppStore(join(dir, 'cfg'), identity)
const manager = new ConnectionManager(store)
const progress: number[] = []
const loader = new SchemaLoader({ manager, emit: (e) => progress.push(e.done) })
const suffix = `${process.pid}_${Date.now() % 100000}`
const avail = { mysql: false, postgres: false }
let mysqlId = ''
let pgId = ''
let jobSeq = 0

beforeAll(async () => {
  avail.mysql = await portOpen(13306)
  avail.postgres = await portOpen(15432)
  mysqlId = store.saveConnection({ name: 'mysql', type: 'mysql', host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop' }).id
  pgId = store.saveConnection({ name: 'pg', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' }).id
})

afterAll(async () => {
  await manager.closeAll()
})

/** 用查询会话执行（与查询页同一条路径）；任何一条出错就抛出 */
async function run(connectionId: string, database: string, sql: string): Promise<void> {
  const res = await manager.execute({ connectionId, database, sessionId: `sd-${connectionId}`, sql }, 100)
  const err = res.results.find((r) => r.kind === 'error')
  if (err) throw new Error(`${err.error}\n${err.sql}`)
}

async function load(connectionId: string, database: string, schema?: string): Promise<SchemaLoadResult> {
  return loader.load({ jobId: `j${++jobSeq}`, connectionId, database, schema })
}

function side(r: SchemaLoadResult): SchemaSide {
  return {
    dialect: sqlDialect(r.dbType)!,
    database: r.database,
    schema: r.schema,
    tables: r.tables,
    views: r.views,
    types: r.types,
    failed: r.failures.map((f) => f.table)
  }
}

/** 对比 → 全选（含危险项）→ 生成脚本 → 在目标执行 → 再对比为零差异；返回第一次对比的差异种类 */
async function syncRoundTrip(connectionId: string, src: { db: string; schema?: string }, tgt: { db: string; schema?: string }) {
  const s = side(await load(connectionId, src.db, src.schema))
  const t = side(await load(connectionId, tgt.db, tgt.schema))
  const diff = diffSchemas(s, t)
  const items = allItems(diff)
  const selected = new Set(items.map((i) => i.id))
  const script = generateSyncScript(diff, s, t, selected, { sourceLabel: 'src', targetLabel: 'tgt' })
  await run(connectionId, tgt.db, script)
  const after = diffSchemas(s, side(await load(connectionId, tgt.db, tgt.schema)))
  return { diff, items, script, after }
}

// ---------------- MySQL ----------------

const MYSQL_COMMON = `
CREATE TABLE same_t (
  id int NOT NULL AUTO_INCREMENT,
  code varchar(20) NOT NULL DEFAULT 'x''y',
  amount decimal(12,2) NOT NULL DEFAULT '0.00',
  flag tinyint(1) NOT NULL DEFAULT '1',
  status enum('a','B','c') NOT NULL DEFAULT 'a' COMMENT '状态',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  total int GENERATED ALWAYS AS ((amount * 100)) VIRTUAL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_code (code),
  KEY idx_multi (status, created_at DESC),
  KEY idx_prefix (code(5))
) COMMENT='同一张表';
CREATE TABLE same_child (
  id int NOT NULL,
  parent_id int NOT NULL,
  PRIMARY KEY (id),
  KEY idx_parent (parent_id),
  CONSTRAINT fk_same_child FOREIGN KEY (parent_id) REFERENCES same_t (id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE VIEW same_v AS SELECT id FROM same_t;
`

describe('MySQL 结构对比（docker）', () => {
  const src = `sd_src_${suffix}`
  const tgt = `sd_tgt_${suffix}`
  const copy = `sd_copy_${suffix}`
  const skip = () => !avail.mysql

  beforeAll(async () => {
    if (skip()) return
    for (const db of [src, tgt, copy]) await run(mysqlId, 'shop', `DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
    await run(mysqlId, src, MYSQL_COMMON)
    await run(mysqlId, tgt, MYSQL_COMMON)
    await run(
      mysqlId,
      src,
      `
CREATE TABLE users (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  name varchar(100) NOT NULL COMMENT '用户名',
  email varchar(120) NOT NULL,
  age int DEFAULT '18',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  note text COMMENT '它''s \\\\ 备注',
  PRIMARY KEY (id),
  UNIQUE KEY uk_email (email),
  KEY idx_name_age (name, age)
) COMMENT='用户表';
CREATE TABLE orders (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  user_id bigint unsigned NOT NULL,
  amount decimal(12,2) NOT NULL DEFAULT '0.00',
  status varchar(20) NOT NULL DEFAULT 'new',
  PRIMARY KEY (id),
  KEY idx_user (user_id),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE TABLE pk_t (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b));
CREATE TABLE fk_t (id int NOT NULL PRIMARY KEY, user_id bigint unsigned NOT NULL, KEY idx_fk_user (user_id));
CREATE TABLE tags (id int NOT NULL, label varchar(50) NOT NULL, PRIMARY KEY (id, label));
CREATE TABLE items (
  order_id bigint unsigned NOT NULL,
  sku varchar(30) NOT NULL,
  qty int NOT NULL,
  PRIMARY KEY (order_id, sku),
  CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders (id)
);
CREATE VIEW v_new AS SELECT 1 AS x;
`
    )
    await run(
      mysqlId,
      tgt,
      `
CREATE TABLE users (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  name varchar(50) DEFAULT NULL,
  email varchar(120) NOT NULL,
  age int DEFAULT '20',
  legacy int DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_name_age (age, name),
  KEY idx_legacy (legacy)
) COMMENT='旧注释';
CREATE TABLE orders (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  user_id bigint unsigned NOT NULL,
  amount decimal(10,2) NOT NULL DEFAULT '0.00',
  status varchar(50) NOT NULL DEFAULT 'new',
  PRIMARY KEY (id),
  KEY idx_user (user_id),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id)
);
CREATE TABLE pk_t (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a));
CREATE TABLE fk_t (
  id int NOT NULL PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  KEY idx_fk_user (user_id),
  CONSTRAINT fk_t_user FOREIGN KEY (user_id) REFERENCES users (id)
);
CREATE TABLE old_table (id int PRIMARY KEY);
CREATE VIEW v_old AS SELECT 1 AS x;
`
    )
  }, 60_000)

  afterAll(async () => {
    if (skip()) return
    for (const db of [src, tgt, copy]) await run(mysqlId, 'shop', `DROP DATABASE IF EXISTS \`${db}\``).catch(() => undefined)
  })

  it('两边同样建表语句的表零差异（防假差异）', async () => {
    if (skip()) return
    const s = side(await load(mysqlId, src))
    const t = side(await load(mysqlId, tgt))
    const diff = diffSchemas(s, t)
    expect(diff.tables.find((x) => x.name.startsWith('same_'))).toBeUndefined()
    // 读取进度有上报
    expect(progress.length).toBeGreaterThan(0)
  })

  it('制造差异 → 生成脚本（含危险项）→ 在目标执行 → 再次对比无差异', async () => {
    if (skip()) return
    const { items, script, after } = await syncRoundTrip(mysqlId, { db: src }, { db: tgt })
    const kinds = new Set(items.map((i) => `${i.table}:${i.kind}:${i.name ?? ''}`))
    for (const k of [
      'tags:create-table:',
      'items:create-table:',
      'old_table:drop-table:',
      'v_new:create-view:',
      'v_old:drop-view:',
      'users:add-column:created_at',
      'users:add-column:note',
      'users:drop-column:legacy',
      'users:modify-column:name',
      'users:modify-column:age',
      'users:add-index:uk_email',
      'users:modify-index:idx_name_age',
      'users:drop-index:idx_legacy',
      'users:table-comment:',
      'orders:modify-column:amount',
      'orders:modify-column:status',
      'orders:modify-fk:fk_orders_user',
      'pk_t:primary-key:',
      'fk_t:drop-fk:fk_t_user'
    ]) {
      expect(kinds, k).toContain(k)
    }
    const byKey = new Map(items.map((i) => [`${i.table}:${i.kind}:${i.name ?? ''}`, i]))
    expect(byKey.get('orders:modify-column:amount')!.danger).toBeUndefined() // decimal(10,2) → (12,2) 只是放宽
    expect(byKey.get('orders:modify-column:status')!.danger).toMatch(/截断/) // varchar(50) → (20) 缩小
    expect(byKey.get('users:modify-column:name')!.danger).toMatch(/NULL/) // 可空改非空
    expect(script).toMatch(/MODIFY COLUMN `name` varchar\(100\) .*NOT NULL COMMENT '用户名'/)
    expect(script).not.toMatch(/AUTO_INCREMENT=\d/)
    expect(script.indexOf('ADD CONSTRAINT `fk_items_order`')).toBeGreaterThan(script.indexOf('CREATE TABLE `items`'))
    // 视图只给人工提示，不自动创建；其余全部同步后零差异
    expect(after.tables.map((t) => `${t.name}:${t.items.map((i) => i.kind).join(',')}`)).toEqual(['v_new:create-view'])
  }, 60_000)

  it('shop 示例库同步到空库后再对比为零差异', async () => {
    if (skip()) return
    const { after } = await syncRoundTrip(mysqlId, { db: 'shop' }, { db: copy })
    expect(after.tables.filter((t) => t.objectType === 'table')).toEqual([])
    // 同一个库对比自己也是零差异
    const shop = side(await load(mysqlId, 'shop'))
    expect(diffSchemas(shop, shop).tables).toEqual([])
  }, 60_000)
})

// ---------------- PostgreSQL ----------------

const pgCommon = (schema: string) => `
CREATE TABLE "${schema}".same_t (
  id serial PRIMARY KEY,
  big bigserial,
  ident integer GENERATED BY DEFAULT AS IDENTITY,
  code varchar(20) NOT NULL DEFAULT 'x''y',
  label text DEFAULT 'abc',
  amount numeric(12,2) NOT NULL DEFAULT 0,
  price numeric DEFAULT '1.50',
  ok boolean DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now(),
  changed timestamptz DEFAULT CURRENT_TIMESTAMP,
  tags int4[] DEFAULT '{}',
  doubled integer GENERATED ALWAYS AS (id * 2) STORED,
  CONSTRAINT same_t_code_key UNIQUE (code),
  CONSTRAINT same_t_amount_check CHECK (amount >= 0)
);
CREATE INDEX same_t_multi ON "${schema}".same_t (code, created_at DESC);
CREATE INDEX same_t_partial ON "${schema}".same_t (amount) WHERE ok;
CREATE INDEX same_t_expr ON "${schema}".same_t (lower(code));
COMMENT ON TABLE "${schema}".same_t IS '同一张表';
COMMENT ON COLUMN "${schema}".same_t.code IS '编码';
CREATE TABLE "${schema}".same_child (
  id int PRIMARY KEY,
  parent_id int NOT NULL REFERENCES "${schema}".same_t (id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE VIEW "${schema}".same_v AS SELECT id FROM "${schema}".same_t;
`

describe('PostgreSQL 结构对比（docker）', () => {
  const src = `sd_src_${suffix}`
  const tgt = `sd_tgt_${suffix}`
  const copy = `sd_copy_${suffix}`
  const skip = () => !avail.postgres

  beforeAll(async () => {
    if (skip()) return
    for (const s of [src, tgt, copy]) await run(pgId, 'shop', `DROP SCHEMA IF EXISTS "${s}" CASCADE; CREATE SCHEMA "${s}"`)
    await run(pgId, 'shop', pgCommon(src))
    await run(pgId, 'shop', pgCommon(tgt))
    await run(
      pgId,
      'shop',
      `
CREATE TABLE "${src}".users (
  id bigserial PRIMARY KEY,
  name varchar(100) NOT NULL,
  email varchar(120) NOT NULL,
  age integer DEFAULT 18,
  created_at timestamp NOT NULL DEFAULT now(),
  note text,
  CONSTRAINT users_email_key UNIQUE (email)
);
COMMENT ON TABLE "${src}".users IS '用户表';
COMMENT ON COLUMN "${src}".users.name IS '用户名';
COMMENT ON COLUMN "${src}".users.note IS '它''s \\ 备注';
CREATE INDEX idx_name_age ON "${src}".users (name, age);
CREATE TABLE "${src}".orders (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL,
  amount numeric(12,2) NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'new',
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES "${src}".users (id) ON DELETE CASCADE
);
CREATE TABLE "${src}".pk_t (a int NOT NULL, b int NOT NULL, CONSTRAINT pk_t_pkey PRIMARY KEY (a, b));
CREATE TABLE "${src}".fk_t (id int PRIMARY KEY, user_id bigint NOT NULL);
CREATE TABLE "${src}".tags (id int NOT NULL, label varchar(50) NOT NULL, PRIMARY KEY (id, label));
CREATE TABLE "${src}".items (
  order_id bigint NOT NULL REFERENCES "${src}".orders (id),
  sku varchar(30) NOT NULL,
  qty int NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, sku)
);
CREATE VIEW "${src}".v_new AS SELECT 1 AS x;
`
    )
    await run(
      pgId,
      'shop',
      `
CREATE TABLE "${tgt}".users (
  id bigserial PRIMARY KEY,
  name varchar(50),
  email varchar(120) NOT NULL,
  age smallint DEFAULT 20,
  legacy integer
);
COMMENT ON TABLE "${tgt}".users IS '旧注释';
CREATE INDEX idx_name_age ON "${tgt}".users (age, name);
CREATE INDEX idx_legacy ON "${tgt}".users (legacy);
CREATE TABLE "${tgt}".orders (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL,
  amount numeric(10,2) NOT NULL DEFAULT 0,
  status varchar(50) NOT NULL DEFAULT 'new',
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES "${tgt}".users (id)
);
CREATE TABLE "${tgt}".pk_t (a int NOT NULL, b int NOT NULL, CONSTRAINT pk_t_pkey PRIMARY KEY (a));
CREATE TABLE "${tgt}".fk_t (id int PRIMARY KEY, user_id bigint NOT NULL CONSTRAINT fk_t_user REFERENCES "${tgt}".users (id));
CREATE TABLE "${tgt}".old_table (id int PRIMARY KEY);
CREATE VIEW "${tgt}".v_old AS SELECT 1 AS x;
`
    )
  }, 60_000)

  afterAll(async () => {
    if (skip()) return
    for (const s of [src, tgt, copy]) await run(pgId, 'shop', `DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => undefined)
  })

  it('两个 schema 里同样建表语句的表零差异（防假差异）', async () => {
    if (skip()) return
    const diff = diffSchemas(side(await load(pgId, 'shop', src)), side(await load(pgId, 'shop', tgt)))
    expect(diff.tables.find((x) => x.name.startsWith('same_'))).toBeUndefined()
  })

  it('制造差异 → 生成脚本（含危险项）→ 在目标执行 → 再次对比无差异', async () => {
    if (skip()) return
    const { items, script, after } = await syncRoundTrip(pgId, { db: 'shop', schema: src }, { db: 'shop', schema: tgt })
    const kinds = new Set(items.map((i) => `${i.table}:${i.kind}:${i.name ?? ''}`))
    for (const k of [
      'tags:create-table:',
      'items:create-table:',
      'old_table:drop-table:',
      'v_new:create-view:',
      'v_old:drop-view:',
      'users:add-column:created_at',
      'users:add-column:note',
      'users:drop-column:legacy',
      'users:modify-column:name',
      'users:modify-column:age',
      'users:add-index:users_email_key',
      'users:modify-index:idx_name_age',
      'users:drop-index:idx_legacy',
      'users:table-comment:',
      'orders:modify-column:amount',
      'orders:modify-column:status',
      'orders:modify-fk:fk_orders_user',
      'pk_t:primary-key:',
      'fk_t:drop-fk:fk_t_user'
    ]) {
      expect(kinds, k).toContain(k)
    }
    expect(script).toContain(`ALTER TABLE "${tgt}"."users" ALTER COLUMN "name" TYPE character varying(100);`)
    expect(script).toContain(`ALTER TABLE "${tgt}"."users" ALTER COLUMN "name" SET NOT NULL;`)
    expect(script).toMatch(/-- 提示：.*"age" TYPE integer USING/)
    expect(script).not.toContain(`"${src}"`)
    expect(after.tables.map((t) => `${t.name}:${t.items.map((i) => i.kind).join(',')}`)).toEqual(['v_new:create-view'])
  }, 60_000)

  it('public schema 同步到空 schema 后再对比为零差异', async () => {
    if (skip()) return
    const { after } = await syncRoundTrip(pgId, { db: 'shop', schema: 'public' }, { db: 'shop', schema: copy })
    expect(after.tables.filter((t) => t.objectType === 'table')).toEqual([])
  }, 60_000)
})

// ---------------- SQLite（不依赖 docker） ----------------

describe('SQLite 结构对比', () => {
  it('示例库同步到空文件后再对比为零差异；同一个文件对比自己为零差异', async () => {
    const a = join(dir, 'a.sqlite')
    const b = join(dir, 'b.sqlite')
    execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), a])
    const ida = store.saveConnection({ name: 'a', type: 'sqlite', filePath: a }).id
    const idb = store.saveConnection({ name: 'b', type: 'sqlite', filePath: b }).id
    const sa = side(await load(ida, 'main'))
    expect(diffSchemas(sa, sa).tables).toEqual([])
    const sb = side(await load(idb, 'main'))
    const diff = diffSchemas(sa, sb)
    const script = generateSyncScript(diff, sa, sb, new Set(allItems(diff).map((i) => i.id)), { sourceLabel: 'a', targetLabel: 'b' })
    await run(idb, 'main', script)
    const after = diffSchemas(sa, side(await load(idb, 'main')))
    expect(after.tables.map((t) => t.key)).toEqual(['view:v_city_users'])
  })

  it('读取可以取消，读取失败的表单独列出', async () => {
    const a = join(dir, 'c.sqlite')
    execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), a])
    const id = store.saveConnection({ name: 'c', type: 'sqlite', filePath: a }).id
    const slow = new SchemaLoader({
      manager: Object.assign(Object.create(manager), {
        describeTable: async (ref: { table: string }) => {
          if (ref.table === 'notes') throw new Error('模拟读取失败')
          return manager.describeTable({ connectionId: id, database: 'main', table: ref.table })
        }
      }),
      emit: () => undefined
    })
    const r = await slow.load({ jobId: 'x1', connectionId: id, database: 'main' })
    expect(r.failures).toEqual([{ table: 'notes', error: '模拟读取失败' }])
    expect(r.tables.map((t) => t.name)).toEqual(['users'])
    const p = slow.load({ jobId: 'x2', connectionId: id, database: 'main' })
    slow.cancel('x2')
    expect((await p).cancelled).toBe(true)
  })
})

// ---------------- 评审修复轮 ----------------

describe('PostgreSQL：注释注入、只读检查、自定义类型的 schema（docker）', () => {
  const h1s = `sd_h1s_${suffix}`
  const h1t = `sd_h1t_${suffix}`
  const ma = `sd_ma_${suffix}`
  const mb = `sd_mb_${suffix}`
  const mc = `sd_mc_${suffix}`
  const md = `sd_md_${suffix}`
  const all = [h1s, h1t, ma, mb, mc, md]
  const skip = () => !avail.postgres
  const moodTable = (sch: string) => `
CREATE TYPE "${sch}".mood AS ENUM ('sad', 'ok', 'happy');
CREATE TABLE "${sch}".feel (
  id serial PRIMARY KEY,
  m "${sch}".mood NOT NULL DEFAULT 'happy',
  ms "${sch}".mood[] DEFAULT '{}'
);
CREATE INDEX feel_part ON "${sch}".feel (m) WHERE m <> 'sad';
`

  beforeAll(async () => {
    if (skip()) return
    for (const sch of all) await run(pgId, 'shop', `DROP SCHEMA IF EXISTS "${sch}" CASCADE; CREATE SCHEMA "${sch}"`)
    await run(
      pgId,
      'shop',
      `CREATE TABLE "${h1s}".t (id int PRIMARY KEY, seq serial);
       COMMENT ON COLUMN "${h1s}".t.seq IS E'y\\rDROP TABLE "${h1t}".victim; --';
       CREATE TABLE "${h1t}".t (id int PRIMARY KEY, seq int);
       CREATE TABLE "${h1t}".victim (id int);`
    )
    await run(pgId, 'shop', moodTable(ma))
    await run(pgId, 'shop', moodTable(mb))
    await run(pgId, 'shop', `CREATE TYPE "${mc}".mood AS ENUM ('sad', 'ok', 'happy');`)
  }, 60_000)

  afterAll(async () => {
    if (skip()) return
    for (const sch of all) await run(pgId, 'shop', `DROP SCHEMA IF EXISTS "${sch}" CASCADE`).catch(() => undefined)
  })

  it('注释里的 \\r 不能让脚本执行被注释掉的内容', async () => {
    if (skip()) return
    const s = side(await load(pgId, 'shop', h1s))
    const t = side(await load(pgId, 'shop', h1t))
    const diff = diffSchemas(s, t)
    // victim 只在目标里有：「删除表」这一项不勾选，脚本里剩下的 DROP TABLE 只可能来自注释
    const picked = new Set(allItems(diff).filter((i) => i.kind !== 'drop-table').map((i) => i.id))
    const script = generateSyncScript(diff, s, t, picked, { sourceLabel: 'a', targetLabel: 'b' })
    expect(script).toContain('DROP TABLE')
    await run(pgId, 'shop', script)
    const objs = await manager.listObjects(pgId, 'shop', h1t)
    expect(objs.map((o) => o.name)).toContain('victim')
    expect(script).toMatch(/^-- DROP TABLE .*victim/m) // 注入的内容被拆成单独的注释行
  })

  it('只读路径拒绝 SELECT 1 --\\r, pg_sleep(0)', async () => {
    if (skip()) return
    const ro = store.saveConnection({ name: 'pg-ro', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop', readonly: true }).id
    await expect(manager.execute({ connectionId: ro, database: 'shop', sessionId: 'sd-ro', sql: 'SELECT 1 --\r, pg_sleep(0)' }, 10)).rejects.toThrow(/pg_sleep/)
    const driver = await manager.ready(ro)
    expect(driver.checkReadonly('SELECT 1 --\r, pg_sleep(0)').ok).toBe(false)
  })

  it('两个非 public schema 里同名枚举、部分索引的表零差异', async () => {
    if (skip()) return
    const diff = diffSchemas(side(await load(pgId, 'shop', ma)), side(await load(pgId, 'shop', mb)))
    expect(diff.tables).toEqual([])
  })

  it('同步到另一个 schema 后零差异，且目标不依赖源 schema；目标缺类型时只写人工确认', async () => {
    if (skip()) return
    const { after, script } = await syncRoundTrip(pgId, { db: 'shop', schema: ma }, { db: 'shop', schema: mc })
    expect(after.tables).toEqual([])
    expect(script).not.toContain(ma)
    const before = side(await load(pgId, 'shop', mc))
    await run(pgId, 'shop', `DROP SCHEMA "${ma}" CASCADE`)
    const afterDrop = side(await load(pgId, 'shop', mc))
    expect(afterDrop.tables.map((t) => t.name)).toEqual(['feel'])
    expect(diffSchemas(before, afterDrop).tables).toEqual([])
    // 目标没有同名类型：不生成引用源 schema 的语句
    const s = side(await load(pgId, 'shop', mb))
    const t = side(await load(pgId, 'shop', md))
    const diff = diffSchemas(s, t)
    const noType = generateSyncScript(diff, s, t, new Set(allItems(diff).map((i) => i.id)), { sourceLabel: 'a', targetLabel: 'b' })
    expect(noType).not.toMatch(/^CREATE TABLE/m)
    expect(noType).toContain(`目标 schema「${md}」里没有类型 mood`)
    expect(noType.split('\n').filter((l) => !l.startsWith('--')).join('\n')).not.toContain(mb)
  }, 60_000)
})

describe('MySQL：表达式转义、列属性（docker）', () => {
  const src = `sd_xs_${suffix}`
  const tgt = `sd_xt_${suffix}`
  const skip = () => !avail.mysql
  const exprBase = `
  id int NOT NULL PRIMARY KEY,
  c varchar(20)`
  const attrs = (comment: string, spatial = true) => `
CREATE TABLE attrs (
  id int NOT NULL AUTO_INCREMENT COMMENT '${comment}',
  u int unsigned zerofill NOT NULL DEFAULT '0' COMMENT '${comment}',
  s varchar(20) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'x' COMMENT '${comment}',
  ts timestamp(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT '${comment}',
  inv int DEFAULT NULL INVISIBLE COMMENT '${comment}',
  p point NOT NULL SRID 4326 COMMENT '${comment}',
  gs int GENERATED ALWAYS AS ((u + 1)) STORED COMMENT '${comment}',
  gv int GENERATED ALWAYS AS ((u + 2)) VIRTUAL COMMENT '${comment}',
  PRIMARY KEY (id)${spatial ? ',\n  SPATIAL KEY sp (p)' : ''}
);`

  beforeAll(async () => {
    if (skip()) return
    for (const db of [src, tgt]) await run(mysqlId, 'shop', `DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\` DEFAULT CHARACTER SET utf8mb4`)
    await run(
      mysqlId,
      src,
      `CREATE TABLE ex (${exprBase},
  g varchar(30) GENERATED ALWAYS AS (concat(c,'x')) VIRTUAL,
  j json DEFAULT ('[]'),
  d varchar(20) DEFAULT (concat('a''b','c')),
  INDEX fx ((cast(json_extract(c,'$.k') as char(10))))
);
CREATE TABLE ex_new (${exprBase}, g varchar(30) GENERATED ALWAYS AS (concat(c,'x')) VIRTUAL, INDEX fx ((cast(json_extract(c,'$.k') as char(10)))));
${attrs('new')}`
    )
    await run(
      mysqlId,
      tgt,
      `CREATE TABLE ex (${exprBase},
  g varchar(30) GENERATED ALWAYS AS (concat(c,'y')) VIRTUAL,
  d varchar(20) DEFAULT 'z'
);
${attrs('old', false)}`
    )
  }, 60_000)

  afterAll(async () => {
    if (skip()) return
    for (const db of [src, tgt]) await run(mysqlId, 'shop', `DROP DATABASE IF EXISTS \`${db}\``).catch(() => undefined)
  })

  it('生成列、json 表达式默认值、含引号的表达式默认值、函数索引往返后零差异', async () => {
    if (skip()) return
    const s = side(await load(mysqlId, src))
    const ex = s.tables.find((t) => t.name === 'ex')!
    expect(ex.columns.find((c) => c.name === 'g')!.generated!.expression).toMatch(/concat\(`c`,_utf8mb4'x'\)/)
    expect(ex.columns.find((c) => c.name === 'd')!.defaultValue).toBe("concat(_utf8mb4'a\\'b',_utf8mb4'c')")
    const { items, after, script } = await syncRoundTrip(mysqlId, { db: src }, { db: tgt })
    expect(items.map((i) => `${i.table}:${i.kind}:${i.name ?? ''}`)).toEqual(
      expect.arrayContaining(['ex:modify-column:g', 'ex:modify-column:d', 'ex:add-column:j', 'ex:add-index:fx', 'ex_new:create-table:', 'attrs:modify-column:inv', 'attrs:add-index:sp'])
    )
    expect(script).toContain('ADD SPATIAL INDEX `sp` (`p`);')
    expect(script).toContain("ADD INDEX `fx` ((cast(json_extract(`c`,_utf8mb4'$.k') as char(10)")
    expect(after.tables).toEqual([])
  }, 60_000)

  it('各种属性的列只改注释：往返后零差异，SHOW CREATE TABLE 里其余属性不变', async () => {
    if (skip()) return
    // 上一条用例已经把 attrs 同步过一遍；这里核对目标的建表语句与源完全一致
    const s = (await load(mysqlId, src)).tables.find((t) => t.name === 'attrs')!
    const t = (await load(mysqlId, tgt)).tables.find((t) => t.name === 'attrs')!
    const strip = (ddl: string) => ddl.replace(/ AUTO_INCREMENT=\d+/, '')
    expect(strip(t.ddl)).toBe(strip(s.ddl))
    expect(t.ddl).toContain('/*!80023 INVISIBLE */')
    expect(t.ddl).toContain('/*!80003 SRID 4326 */')
    expect(t.ddl).toContain('int(10) unsigned zerofill')
    expect(t.ddl).toContain('CHARACTER SET latin1 COLLATE latin1_bin')
    expect(t.ddl).toContain('ON UPDATE CURRENT_TIMESTAMP(3)')
  })
})
