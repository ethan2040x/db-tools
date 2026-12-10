// 给 docker compose 启动的 Elasticsearch / Doris 写入示例数据：npm run sample:seed
// 可用环境变量覆盖地址：ES_URL（默认 http://127.0.0.1:19200）、ES_AUTH（默认 elastic:dbtools）、DORIS_PORT（默认 19030）
import mysql from 'mysql2/promise'

const ES_URL = process.env.ES_URL ?? 'http://127.0.0.1:19200'
const ES_AUTH = 'Basic ' + Buffer.from(process.env.ES_AUTH ?? 'elastic:dbtools').toString('base64')
const DORIS_PORT = Number(process.env.DORIS_PORT ?? 19030)

const cities = ['北京', '上海', '广州', '深圳', '杭州', '成都']
const statuses = ['pending', 'paid', 'shipped', 'completed', 'cancelled']
const kinds = ['手机', '耳机', '键盘', '显示器', '背包']

async function es(method, path, body, ndjson = false) {
  const res = await fetch(ES_URL + path, {
    method,
    headers: { authorization: ES_AUTH, 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : ndjson ? body : JSON.stringify(body)
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok && res.status !== 404) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json).slice(0, 300)}`)
  return json
}

async function seedEs() {
  await es('GET', '/')
  for (const idx of ['orders', 'products']) await es('DELETE', `/${idx}`)
  await es('PUT', '/products', {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: {
      _meta: { description: '商品' },
      properties: {
        name: { type: 'text', fields: { keyword: { type: 'keyword' } } },
        category: { type: 'keyword' },
        price: { type: 'double' },
        stock: { type: 'integer' },
        on_sale: { type: 'boolean' },
        attrs: { properties: { color: { type: 'keyword' }, weight_kg: { type: 'float' } } }
      }
    }
  })
  await es('PUT', '/orders', {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: {
      _meta: { description: '订单' },
      properties: {
        order_no: { type: 'keyword' },
        status: { type: 'keyword' },
        amount: { type: 'double' },
        created_at: { type: 'date' },
        user: { properties: { name: { type: 'text', fields: { keyword: { type: 'keyword' } } }, city: { type: 'keyword' } } },
        items: { type: 'nested', properties: { product_id: { type: 'keyword' }, qty: { type: 'integer' } } },
        remark: { type: 'text' }
      }
    },
    aliases: { orders_all: {} }
  })
  const lines = []
  for (let i = 1; i <= 50; i++) {
    lines.push(JSON.stringify({ index: { _index: 'products', _id: `p${i}` } }))
    lines.push(
      JSON.stringify({
        name: `${kinds[i % 5]} ${i}号`,
        category: ['数码', '数码', '外设', '外设', '箱包'][i % 5],
        price: 49 + ((i * 37) % 3000),
        stock: (i * 13) % 500,
        on_sale: i % 4 !== 0,
        attrs: { color: ['黑', '白', '蓝'][i % 3], weight_kg: Math.round((0.1 + (i % 7) * 0.3) * 10) / 10 }
      })
    )
  }
  for (let i = 1; i <= 300; i++) {
    lines.push(JSON.stringify({ index: { _index: 'orders', _id: String(i) } }))
    const created = new Date(Date.UTC(2026, 10, 1) + i * 4 * 3600 * 1000).toISOString()
    lines.push(
      JSON.stringify({
        order_no: `SO2026${String(i).padStart(5, '0')}`,
        status: statuses[i % 5],
        amount: Math.round((99 + ((i * 173) % 5000)) * 100) / 100,
        created_at: created,
        user: { name: `用户${1 + ((i * 7) % 200)}`, city: cities[i % 6] },
        items: [{ product_id: `p${1 + ((i * 3) % 50)}`, qty: 1 + (i % 3) }],
        remark: i % 10 === 0 ? '客户要求周末送货' : undefined
      })
    )
  }
  const res = await es('POST', '/_bulk?refresh=true', lines.join('\n') + '\n', true)
  if (res.errors) throw new Error('ES bulk 写入有错误')
  console.log('✓ Elasticsearch：products 50 条、orders 300 条、别名 orders_all')
}

async function seedDoris() {
  const conn = await mysql.createConnection({ host: '127.0.0.1', port: DORIS_PORT, user: 'root', multipleStatements: false })
  try {
    await seedDorisWith((sql) => conn.query(sql))
  } finally {
    await conn.end().catch(() => conn.destroy())
  }
  console.log('✓ Doris：shop.orders 1000 行、events 2000 行、daily_sales、视图 v_city_sales')
}

async function seedDorisWith(run) {
  await run('CREATE DATABASE IF NOT EXISTS shop')
  await run('USE shop')
  for (const t of ['v_city_sales', 'orders', 'events', 'daily_sales']) await run(`DROP ${t.startsWith('v_') ? 'VIEW' : 'TABLE'} IF EXISTS ${t}`)
  await run(`CREATE TABLE orders (
      order_id BIGINT NOT NULL COMMENT "订单号",
      user_id INT NOT NULL COMMENT "用户 ID",
      city VARCHAR(20) COMMENT "城市",
      status VARCHAR(16) COMMENT "订单状态",
      amount DECIMAL(12, 2) COMMENT "订单金额（元）",
      created_at DATETIME COMMENT "下单时间"
    ) UNIQUE KEY(order_id)
    COMMENT "订单表（Unique Key 模型）"
    DISTRIBUTED BY HASH(order_id) BUCKETS 1
    PROPERTIES ("replication_num" = "1")`)
  await run(`CREATE TABLE events (
      event_time DATETIME NOT NULL COMMENT "事件时间",
      user_id INT NOT NULL,
      event VARCHAR(32) COMMENT "事件类型",
      page VARCHAR(64) COMMENT "页面"
    ) DUPLICATE KEY(event_time, user_id)
    COMMENT "行为日志（Duplicate Key 模型）"
    DISTRIBUTED BY HASH(user_id) BUCKETS 1
    PROPERTIES ("replication_num" = "1")`)
  await run(`CREATE TABLE daily_sales (
      day DATE NOT NULL,
      city VARCHAR(20) NOT NULL,
      orders BIGINT SUM DEFAULT "0" COMMENT "订单数",
      amount DECIMAL(16, 2) SUM DEFAULT "0" COMMENT "销售额"
    ) AGGREGATE KEY(day, city)
    COMMENT "日销售汇总（Aggregate Key 模型）"
    DISTRIBUTED BY HASH(city) BUCKETS 1
    PROPERTIES ("replication_num" = "1")`)
  await run(`INSERT INTO orders
    SELECT number + 1, (number * 7) % 200 + 1,
           element_at(['北京','上海','广州','深圳','杭州','成都'], number % 6 + 1),
           element_at(['pending','paid','shipped','completed','cancelled'], number % 5 + 1),
           CAST(99 + (number * 173) % 5000 AS DECIMAL(12,2)),
           DATE_ADD('2026-11-01 00:00:00', INTERVAL number * 4 HOUR)
    FROM numbers("number" = "1000")`)
  await run(`INSERT INTO events
    SELECT DATE_ADD('2026-12-01 00:00:00', INTERVAL number * 7 MINUTE), number % 300 + 1,
           element_at(['view','click','add_cart','pay'], number % 4 + 1),
           element_at(['/home','/product','/cart','/checkout'], number % 4 + 1)
    FROM numbers("number" = "2000")`)
  await run(`INSERT INTO daily_sales SELECT DATE(created_at), city, 1, amount FROM orders WHERE status <> 'cancelled'`)
  await run(`CREATE VIEW v_city_sales AS SELECT city, COUNT(*) AS orders, SUM(amount) AS amount FROM orders GROUP BY city`)
}

const only = process.argv[2]
for (const [name, fn] of [
  ['es', seedEs],
  ['doris', seedDoris]
]) {
  if (only && only !== name) continue
  try {
    await fn()
  } catch (e) {
    console.log(`✗ ${name} 未写入：${e.message}`)
  }
}
