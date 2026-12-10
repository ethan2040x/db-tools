// 端到端冒烟测试：node e2e/smoke.mjs（需先 npm run build，并启动 docker compose 示例库）
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const shots = join(root, 'e2e/screenshots')
mkdirSync(shots, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'dbtools-e2e-'))
const sqliteFile = join(work, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), sqliteFile])

// ---------------- 模拟 Claude Messages API ----------------
const requests = []
function sse(blocks, stop) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const out = [
    ev('message_start', {
      message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2100, output_tokens: 1, cache_read_input_tokens: 1800 } }
    })
  ]
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }))
      for (const piece of b.text.match(/[\s\S]{1,8}/g)) out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }))
    } else if (b.type === 'thinking') {
      out.push(ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: b.thinking } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'sig' } }))
    } else {
      out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }))
    }
    out.push(ev('content_block_stop', { index }))
  })
  out.push(ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 180 } }))
  out.push(ev('message_stop', {}))
  return out
}

function respond(body) {
  const last = body.messages.at(-1)
  const lastText = typeof last.content === 'string' ? last.content : ''
  if (body.system.includes('SQL 生成器')) {
    return [[{ type: 'text', text: 'SELECT city, COUNT(*) AS user_count\nFROM users\nGROUP BY city\nORDER BY user_count DESC;' }], 'end_turn']
  }
  if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
    return [
      [
        {
          type: 'text',
          text:
            '查询结果显示，**completed** 和 **paid** 状态的订单各有 200 单。\n\n| 状态 | 订单数 |\n|---|---|\n| completed | 200 |\n| paid | 200 |\n\n下面是所用的 SQL，可以插入编辑器继续修改：\n\n```sql\nSELECT status, COUNT(*) AS n, SUM(total_amount) AS amount\nFROM orders\nGROUP BY status\nORDER BY n DESC;\n```'
        }
      ],
      'end_turn'
    ]
  }
  if (lastText.includes('这条 SQL 执行报错了')) {
    return [
      [{ type: 'text', text: '表名拼错了：库里没有 `orderz`，应该是 `orders`。\n\n```sql\nSELECT * FROM orders LIMIT 100;\n```' }],
      'end_turn'
    ]
  }
  return [
    [
      { type: 'thinking', thinking: '用户想知道各状态订单数量，需要对 orders 表按 status 分组计数。' },
      { type: 'text', text: '我先在库里统计一下各状态的订单数。' },
      { type: 'tool_use', id: 'toolu_e2e', name: 'run_readonly_query', input: { sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY n DESC', purpose: '统计各状态订单数' } }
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
      await new Promise((r) => setTimeout(r, 15))
    }
    res.end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

// ---------------- 启动应用 ----------------
const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: join(work, 'userData') } })
// 原生菜单和对话框无法用 Playwright 点击：在主进程里替换成可编程的版本
await app.evaluate(({ dialog, Menu }) => {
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
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
const shot = async (name) => {
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(shots, `${name}.png`) })
  console.log('📸', name)
}
const step = (s) => console.log('▶', s)

await win.waitForSelector('.welcome')
await shot('01-welcome')

// ---------- 新建连接 ----------
async function addConnection({ name, type, port, user, password, database, filePath }) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click(`.segmented button:text("${type}")`)
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  if (filePath) {
    await win.fill('input[placeholder="/path/to/database.sqlite"]', filePath)
  } else {
    await win.locator('.form-row:has(label:text("主机")) input').nth(1).fill(String(port))
    await win.locator('.form-row:has(label:text("用户名")) input').fill(user)
    await win.locator('.form-row:has(label:text("密码")) input').fill(password)
    await win.locator('.form-row:has(label:text("默认数据库")) input').fill(database)
  }
  await win.click('button:text("测试连接")')
  await win.waitForSelector('.modal-foot :text("连接成功")', { timeout: 15000 })
  if (name === '示例 MySQL') await shot('02-connection-dialog')
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

step('新建 MySQL / PostgreSQL / SQLite 连接')
await addConnection({ name: '示例 MySQL', type: 'MySQL', port: 13306, user: 'root', password: 'dbtools', database: 'shop' })
await addConnection({ name: '示例 PostgreSQL', type: 'PostgreSQL', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' })
await addConnection({ name: '示例 SQLite', type: 'SQLite', filePath: sqliteFile })

// ---------- 浏览表数据 ----------
step('展开 MySQL 连接并打开 orders 表')
await win.dblclick('.tree-row:has-text("示例 MySQL")')
await win.waitForSelector('.tree-row:has-text("order_items")')
await win.dblclick('.tree-row:has(.label:text-is("orders"))')
await win.waitForSelector('.tab-body:not(.hidden) .grid-row')
await win.waitForSelector('.statusbar :text("共 1,000 行")')
await shot('03-table-data')

step('编辑 users 表的单元格并提交')
await win.dblclick('.tree-row:has(.label:text-is("users"))')
await win.waitForSelector('.tab-body:not(.hidden) .grid-row')
const nameCell = win.locator('.tab-body:not(.hidden) .grid-row').first().locator('.grid-cell').nth(2)
const oldName = await nameCell.innerText()
await nameCell.dblclick()
await win.fill('.grid-editor', 'E2E 改名')
await win.keyboard.press('Enter')
await win.waitForSelector('.tab-body:not(.hidden) .grid-cell.modified')
await shot('04-table-edit-pending')
await win.click('.tab-body:not(.hidden) button:has-text("提交")')
await win.waitForSelector('.toast:has-text("已提交")')
const dbName = execFileSync('mysql', ['-h127.0.0.1', '-P13306', '-uroot', '-pdbtools', '-N', '-e', 'select name from shop.users where id=1'], { stdio: ['ignore', 'pipe', 'ignore'] })
  .toString()
  .trim()
if (dbName !== 'E2E 改名') throw new Error(`提交后数据库中的值不对: ${dbName}`)
execFileSync('mysql', ['-h127.0.0.1', '-P13306', '-uroot', '-pdbtools', '-e', `update shop.users set name='${oldName}' where id=1`], { stdio: 'ignore' })

step('WHERE 筛选')
await win.fill('.tab-body:not(.hidden) input[placeholder^="WHERE"]', "city = '上海' AND level >= 4")
await win.keyboard.press('Enter')
await win.waitForSelector('.tab-body:not(.hidden) .statusbar :text("WHERE city")')

// ---------- 表结构（右键菜单） ----------
step('右键 → 查看结构')
await pick('查看结构')
await win.click('.tree-row:has(.label:text-is("orders"))', { button: 'right' })
await win.waitForSelector('.tab.active:has-text("orders 结构")')
await win.waitForSelector('.tab-body:not(.hidden) .grid-row')
await shot('05-structure')
await win.click('.tab-body:not(.hidden) .rtab:has-text("DDL")')
await win.waitForSelector('.tab-body:not(.hidden) .cm-content:has-text("CREATE TABLE")')
await shot('06-ddl')

// ---------- SQL 编辑器 ----------
step('新建查询并运行')
await win.click('.titlebar button:has-text("新建查询")')
await win.waitForSelector('.tab-body:not(.hidden) .cm-content')
await win.click('.tab-body:not(.hidden) .cm-content')
await win.keyboard.type('SELECT status, COUNT(*) AS n, SUM(total_amount) AS amount FROM orders GROUP BY status ORDER BY n DESC', { delay: 2 })
await win.keyboard.press('Escape')
await win.keyboard.press('Meta+Enter')
await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row')
await shot('07-query-result')

step('执行出错 → AI 修复')
await win.click('.titlebar button:has-text("AI 助手")') // 先关掉 AI 面板，确认按钮能重新打开它
await win.click('.tab-body:not(.hidden) .cm-content')
await win.keyboard.press('Meta+a')
await win.keyboard.type('SELECT * FROM orderz', { delay: 2 })
await win.keyboard.press('Escape')
await win.keyboard.press('Meta+Enter')
await win.waitForSelector('.tab-body:not(.hidden) .msg-item .error-text')
await shot('08-query-error')

// 配置 AI（指向模拟服务）
step('配置 AI 设置')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await shot('09-settings')
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

await win.click('.tab-body:not(.hidden) button:has-text("AI 修复")')
await win.waitForSelector('.ai-panel .codeblock:has-text("FROM orders")')
const fixReq = requests.at(-1)
const fixText = fixReq.messages.at(-1).content
if (!fixText.includes("doesn't exist") && !fixText.includes('orderz')) throw new Error('AI 修复请求没有带上报错信息')
await shot('10-ai-fix')

step('AI 对话：执行只读查询工具')
await win.click('.ai-header .icon-btn[title="新对话"]')
await win.fill('.ai-input textarea', '每种订单状态各有多少单？')
await win.keyboard.press('Enter')
await win.waitForSelector('.ai-panel .tool-card .tool-grid .grid-row', { timeout: 15000 })
await win.waitForSelector('.ai-panel .codeblock:has-text("SUM(total_amount)")')
await win.waitForSelector('.ai-panel .usage')
const toolResultMsg = requests.at(-1).messages.at(-1).content[0]
if (toolResultMsg.type !== 'tool_result' || !toolResultMsg.content.includes('completed')) throw new Error('工具结果没有回传给模型')
await shot('11-ai-chat-tool')

step('代码块 → 插入编辑器')
await win.click('.ai-panel .codeblock:has-text("SUM(total_amount)") button:has-text("插入编辑器")')
await win.waitForSelector('.tab-body:not(.hidden) .cm-content:has-text("SUM(total_amount)")')

step('⌘K 内联生成 SQL')
await win.click('.tab-body:not(.hidden) .cm-content')
await win.keyboard.press('Meta+a')
await win.keyboard.press('Backspace')
await win.keyboard.press('Meta+k')
await win.waitForSelector('.inline-ai input')
await win.fill('.inline-ai input', '统计每个城市的用户数，按人数倒序')
await win.keyboard.press('Enter')
await win.waitForSelector('.inline-ai button:has-text("接受")')
await shot('12-inline-ai')
await win.keyboard.press('Meta+Enter') // 接受并运行
await win.waitForSelector('.tab-body:not(.hidden) .cm-content:has-text("GROUP BY city")')
await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row')
await shot('13-inline-ai-accepted')
const inlineReq = requests.findLast((r) => r.system.includes('SQL 生成器'))
if (!inlineReq.messages[0].content.includes('users(')) throw new Error('内联生成没有带上表结构')

step('危险语句需要确认（选择取消）')
await setConfirm(1)
await win.click('.tab-body:not(.hidden) .cm-content')
await win.keyboard.press('Meta+a')
await win.keyboard.type('DELETE FROM app_logs', { delay: 2 })
await win.keyboard.press('Meta+Enter')
await win.waitForTimeout(500)
const dialogs = await app.evaluate(() => globalThis.__dialogs)
if (!dialogs.some((d) => d.includes('风险'))) throw new Error('危险语句没有弹出确认')
const logs = execFileSync('mysql', ['-h127.0.0.1', '-P13306', '-uroot', '-pdbtools', '-N', '-e', 'select count(*) from shop.app_logs'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
if (logs !== '3') throw new Error('取消后语句仍被执行了')
await setConfirm(0)

// ---------- PostgreSQL 与 SQLite ----------
step('PostgreSQL：schema 树与 JSONB')
await win.dblclick('.tree-row:has-text("示例 PostgreSQL")')
await win.waitForSelector('.tree-row:has(.label:text-is("reporting"))')
const pgProducts = win.locator('.tree-row:has(.label:text-is("products"))').last()
await pgProducts.dblclick()
await win.waitForSelector('.tab.active:has-text("products")')
await win.waitForSelector('.tab-body:not(.hidden) .grid-cell:has-text("color")')
await shot('14-postgres')

step('SQLite：无主键表通过 rowid 可编辑')
await win.dblclick('.tree-row:has-text("示例 SQLite")')
await win.dblclick('.tree-row:has(.label:text-is("notes"))')
await win.waitForSelector('.tab-body:not(.hidden) .grid-cell:has-text("0xdeadbeef")')
const banner = await win.locator('.tab-body:not(.hidden) .banner').count()
if (banner !== 0) throw new Error('SQLite rowid 表不应显示只读提示')

step('深色模式')
await win.emulateMedia({ colorScheme: 'dark' }) // Playwright 默认把页面固定为浅色，这里显式切换
await win.click('.tab:has-text("查询")')
await shot('15-dark')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 端到端测试通过，共 ${requests.length} 次 AI 请求`)
