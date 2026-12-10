// Doris / SelectDB / Elasticsearch 的端到端测试：node e2e/smoke-extra.mjs
// 需要先 npm run build，并启动对应的示例库（docker compose up -d doris elasticsearch && npm run sample:seed）。
// 哪个服务在线就测哪部分，都不在线时直接退出。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const shots = join(root, 'e2e/screenshots')
mkdirSync(shots, { recursive: true })
const ES = 'http://127.0.0.1:19200'
const ES_AUTH = 'Basic ' + Buffer.from('elastic:dbtools').toString('base64')

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port }, () => (s.end(), resolve(true)))
    s.on('error', () => resolve(false))
    s.setTimeout(1000, () => (s.destroy(), resolve(false)))
  })
const hasEs = await portOpen(19200)
const hasDoris = await portOpen(19030)
if (!hasEs && !hasDoris) {
  console.log('Doris 与 Elasticsearch 都没有启动，跳过')
  process.exit(0)
}
console.log(`测试范围：${[hasEs && 'Elasticsearch', hasDoris && 'Doris'].filter(Boolean).join('、')}`)

const esGet = async (path) => (await fetch(ES + path, { headers: { authorization: ES_AUTH } })).json()
const esPost = async (path, body) =>
  (await fetch(ES + path, { method: 'POST', headers: { authorization: ES_AUTH, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()

// ---------------- 模拟 Claude Messages API ----------------
const requests = []
function sse(blocks, stop) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const out = [ev('message_start', { message: { id: 'msg_x', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1 } } })]
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }))
      for (const piece of b.text.match(/[\s\S]{1,12}/g)) out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }))
    } else {
      out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }))
    }
    out.push(ev('content_block_stop', { index }))
  })
  out.push(ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 80 } }))
  out.push(ev('message_stop', {}))
  return out
}

function respond(body) {
  const first = typeof body.messages[0].content === 'string' ? body.messages[0].content : ''
  const last = body.messages.at(-1)
  const lastText = typeof last.content === 'string' ? last.content : ''
  const isEs = (lastText || first).includes('查询语言: Query DSL')
  if (String(JSON.stringify(body.system)).includes('SQL 生成器')) {
    return [
      [{ type: 'text', text: isEs ? 'GET /orders/_search\n{\n  "size": 0,\n  "aggs": {\n    "by_city": { "terms": { "field": "user.city" } }\n  }\n}' : 'SELECT city, COUNT(*) AS n\nFROM orders\nGROUP BY city\nORDER BY n DESC;' }],
      'end_turn'
    ]
  }
  if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
    return [
      [
        {
          type: 'text',
          text: isEs
            ? '每个城市各有 50 单。所用的请求：\n\n```es\nGET /orders/_search\n{\n  "size": 0,\n  "aggs": { "by_city": { "terms": { "field": "user.city" } } }\n}\n```'
            : '各城市销售额如下，所用 SQL：\n\n```sql\nSELECT city, SUM(amount) AS amount FROM orders GROUP BY city ORDER BY amount DESC;\n```'
        }
      ],
      'end_turn'
    ]
  }
  return [
    [
      { type: 'text', text: '我先查一下。' },
      {
        type: 'tool_use',
        id: 'toolu_x' + requests.length,
        name: 'run_readonly_query',
        input: isEs
          ? { sql: 'GET /orders/_search\n{"size":0,"aggs":{"by_city":{"terms":{"field":"user.city"}}}}', purpose: '按城市统计订单数' }
          : { sql: 'SELECT city, SUM(amount) AS amount FROM orders GROUP BY city ORDER BY amount DESC', purpose: '按城市统计销售额' }
      }
    ],
    'tool_use'
  ]
}

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', async () => {
    const body = JSON.parse(raw)
    requests.push(body)
    const [blocks, stop] = respond(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const chunk of sse(blocks, stop)) {
      res.write(chunk)
      await new Promise((r) => setTimeout(r, 10))
    }
    res.end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

// ---------------- 启动应用 ----------------
const work = mkdtempSync(join(tmpdir(), 'dbtools-e2e-extra-'))
const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: join(work, 'userData') } })
await app.evaluate(({ dialog, Menu, BrowserWindow }) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1440, 900)
  globalThis.__pick = null
  globalThis.__confirm = 0
  globalThis.__dialogs = []
  dialog.showMessageBox = async (...args) => {
    const opts = args.find((a) => a && typeof a === 'object' && 'message' in a)
    globalThis.__dialogs.push(opts?.message)
    return { response: globalThis.__confirm, checkboxChecked: false }
  }
  Menu.prototype.popup = function (opts) {
    const item = this.items.find((i) => i.label === globalThis.__pick)
    if (item) item.click()
    opts?.callback?.()
  }
})
const pick = (label) => app.evaluate((_, l) => (globalThis.__pick = l), label)
const setConfirm = (v) => app.evaluate((_, x) => (globalThis.__confirm = x), v)
const win = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
const shot = async (name) => {
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(shots, `${name}.png`) })
  console.log('📸', name)
}
const step = (s) => console.log('▶', s)
const active = '.tab-body:not(.hidden)'
await win.waitForSelector('.welcome')

async function addConnection({ name, type, port, user, password, database }) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click(`.segmented button:text-is("${type}")`)
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  await win.locator('.form-row:has(label:text-matches("主机|地址")) input').nth(1).fill(String(port))
  await win.locator('.form-row:has(label:text("用户名")) input').fill(user)
  if (password) await win.locator('.form-row:has(label:text("密码")) input').fill(password)
  if (database) await win.locator('.form-row:has(label:text("默认数据库")) input').fill(database)
  await win.click('button:text("测试连接")')
  await win.waitForSelector('.modal-foot :text("连接成功")', { timeout: 20000 })
  await shot(`x-${type}-dialog`)
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

// 配置 AI 指向模拟服务
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

async function inlineAi(instruction) {
  await win.click(`${active} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.press('Backspace')
  await win.keyboard.press('Meta+k')
  await win.fill('.inline-ai input', instruction)
  await win.keyboard.press('Enter')
  await win.waitForSelector('.inline-ai button:has-text("接受")')
  await win.keyboard.press('Meta+Enter')
  await win.waitForSelector(`${active} .results .grid-row`)
}

// ================= Elasticsearch =================
if (hasEs) {
  step('Elasticsearch：新建连接（Basic 认证）')
  await addConnection({ name: '示例 ES', type: 'Elasticsearch', port: 19200, user: 'elastic', password: 'dbtools' })
  await win.dblclick('.tree-row:has-text("示例 ES")')
  await win.waitForSelector('.tree-row:has(.label:text-is("orders")) .badge:text("300 文档")')
  await win.click('.tree-row:has(.label:text-is("别名 / 数据流"))')
  await win.waitForSelector('.tree-row:has(.label:text-is("orders_all"))')

  step('打开索引：表格浏览、Lucene 筛选')
  await win.dblclick('.tree-row:has(.label:text-is("orders"))')
  await win.waitForSelector(`${active} .grid-row`)
  await win.waitForSelector(`${active} .statusbar :text("共 300 行")`)
  await win.fill(`${active} input[placeholder^="Lucene"]`, 'status:paid')
  await win.keyboard.press('Enter')
  await win.waitForSelector(`${active} .statusbar :text("共 60 行")`)
  await shot('x-es-table')

  step('编辑文档字段并提交')
  const headers = await win.locator(`${active} .grid-header .hname`).allInnerTexts()
  const amountIdx = headers.indexOf('amount')
  const firstRow = win.locator(`${active} .grid-row`).first()
  const id = await firstRow.locator('.grid-cell').nth(1).innerText()
  const before = (await esGet(`/orders/_doc/${id}`))._source.amount
  await firstRow.locator('.grid-cell').nth(amountIdx + 1).dblclick()
  await win.fill('.grid-editor', '1234.5')
  await win.keyboard.press('Enter')
  await win.waitForSelector(`${active} .banner:has-text("不支持事务")`)
  await win.click(`${active} button:has-text("提交")`)
  await win.waitForSelector('.toast:has-text("已提交")')
  const after = (await esGet(`/orders/_doc/${id}`))._source.amount
  if (after !== 1234.5) throw new Error(`ES 文档没有更新为数字 1234.5：${JSON.stringify(after)}`)
  await esPost(`/orders/_update/${id}?refresh=true`, { doc: { amount: before } })

  step('查看映射')
  await pick('查看映射')
  await win.click('.tree-row:has(.label:text-is("orders"))', { button: 'right' })
  await win.waitForSelector(`${active} .rtab:has-text("字段")`)
  await win.click(`${active} .rtab:has-text("Mapping")`)
  await win.waitForSelector(`${active} .cm-content:has-text("PUT /orders")`)
  await shot('x-es-mapping')

  step('控制台请求 + ES SQL，表格/JSON 切换')
  await pick('新建查询（_search）')
  await win.click('.tree-row:has(.label:text-is("products"))', { button: 'right' })
  await win.waitForSelector(`${active} .results .grid-row`)
  await win.click(`${active} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.press('Backspace')
  await win.keyboard.insertText(
    'SELECT category, COUNT(*) AS n, AVG(price) AS avg_price FROM products GROUP BY category;\n\nGET /orders/_search\n{\n  "size": 0,\n  "aggs": { "by_status": { "terms": { "field": "status" }, "aggs": { "total": { "sum": { "field": "amount" } } } } }\n}'
  )
  await win.keyboard.press('Meta+Enter')
  await win.waitForSelector(`${active} .rtab:has-text("结果 2")`)
  await win.click(`${active} .rtab:has-text("结果 2")`)
  await win.waitForSelector(`${active} .grid-hcell:has-text("by_status")`)
  await shot('x-es-query')
  await win.click(`${active} .segmented button:has-text("JSON")`)
  await win.waitForSelector(`${active} .results .cm-content:has-text("aggregations")`)
  await shot('x-es-json')
  await win.click(`${active} .segmented button:has-text("表格")`)

  step('危险请求需要确认（取消）')
  await setConfirm(1)
  await win.click(`${active} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.insertText('DELETE /products')
  await win.keyboard.press('Meta+Enter')
  await win.waitForTimeout(500)
  const dialogs = await app.evaluate(() => globalThis.__dialogs)
  if (!dialogs.some((d) => d.includes('风险'))) throw new Error('DELETE 请求没有弹出确认')
  if ((await esGet('/products/_count')).count !== 50) throw new Error('取消后 products 被删除了')
  await setConfirm(0)

  step('⌘K 生成 ES 查询')
  await inlineAi('按城市统计订单数')
  await win.waitForSelector(`${active} .cm-content:has-text("by_city")`)
  const inlineReq = requests.findLast((r) => String(JSON.stringify(r.system)).includes('SQL 生成器'))
  if (!inlineReq.messages[0].content.includes('Elasticsearch') || !inlineReq.messages[0].content.includes('orders(')) throw new Error('ES 内联生成缺少上下文')
  await shot('x-es-inline')

  step('AI 对话：只读工具执行 ES 聚合')
  await win.click('.ai-header .icon-btn[title="新对话"]').catch(() => undefined)
  await win.fill('.ai-input textarea', '每个城市有多少订单？')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.ai-panel .tool-card .tool-grid .grid-row', { timeout: 15000 })
  await win.waitForSelector('.ai-panel .tool-card .tool-raw')
  await win.waitForSelector('.ai-panel .codeblock .lang:text("es")')
  const tr = requests.at(-1).messages.at(-1).content[0]
  if (tr.type !== 'tool_result' || !tr.content.includes('raw_response')) throw new Error('ES 工具结果没有带上原始响应')
  await win.click('.ai-panel .codeblock button:has-text("插入编辑器")')
  await shot('x-es-ai')
}

// ================= Doris =================
if (hasDoris) {
  step('Doris：新建连接')
  await addConnection({ name: '示例 Doris', type: 'Doris', port: 19030, user: 'root', database: 'shop' })
  await win.dblclick('.tree-row:has-text("示例 Doris")')
  await win.waitForSelector('.tree-row:has(.label:text-is("daily_sales"))')

  step('浏览 Unique Key 表：只读提示')
  await win.dblclick('.tree-row:has(.label:text-is("daily_sales"))')
  await win.waitForSelector(`${active} .grid-row`)
  await win.waitForSelector(`${active} .banner:has-text("不支持多语句事务")`)
  if (!(await win.locator(`${active} .icon-btn[title="新增行"]`).isDisabled())) throw new Error('Doris 表不应允许新增行')
  await shot('x-doris-table')

  step('Doris 表结构与 DDL')
  await pick('查看结构')
  await win.click('.tree-row:has(.label:text-is("events"))', { button: 'right' })
  await win.click(`${active} .rtab:has-text("DDL")`)
  await win.waitForSelector(`${active} .cm-content:has-text("DUPLICATE KEY")`)
  await shot('x-doris-ddl')

  step('Doris 查询与 ⌘K')
  await win.click('.tree-row:has(.label:text-is("shop"))')
  await win.click('.titlebar button:has-text("新建查询")')
  await win.waitForSelector(`${active} .cm-content`)
  await inlineAi('按城市统计订单数')
  await win.waitForSelector(`${active} .cm-content:has-text("GROUP BY city")`)
  const req = requests.findLast((r) => String(JSON.stringify(r.system)).includes('SQL 生成器'))
  if (!req.messages[0].content.includes('Apache Doris')) throw new Error('Doris 内联生成缺少方言提示')
  await shot('x-doris-query')

  step('AI 对话：Doris 只读查询')
  await win.click('.ai-header .icon-btn[title="新对话"]').catch(() => undefined)
  await win.fill('.ai-input textarea', '哪个城市销售额最高？')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.ai-panel .tool-card .tool-grid .grid-row', { timeout: 20000 })
  await win.waitForSelector('.ai-panel .codeblock:has-text("SUM(amount)")')
  await shot('x-doris-ai')
}

await app.close()
server.close()
if (errors.length) {
  console.log('页面错误：\n' + errors.join('\n'))
  process.exit(1)
}
console.log(`✅ 端到端测试通过（${[hasEs && 'Elasticsearch', hasDoris && 'Doris'].filter(Boolean).join('、')}），共 ${requests.length} 次 AI 请求`)
