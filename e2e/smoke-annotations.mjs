// 端到端验证「表和字段的业务备注」：node e2e/smoke-annotations.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：表结构页写表说明和列备注 → annotations.json 落盘 → AI 生成备注草稿（逐条采用 / 修改 / 忽略）→
// 重启后备注仍在 → 向 AI 提问时请求体里的结构带上备注。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-annot-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

// ---------------- 模拟 Claude Messages API ----------------
const DRAFT = { note: 'AI：注册用户', columns: { name: 'AI：用户昵称', email: 'AI：登录邮箱', city: 'AI：常住城市' } }
const requests = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = JSON.parse(raw)
    requests.push(body)
    const text = String(body.system).includes('业务备注助手') ? JSON.stringify(DRAFT) : `第 ${requests.length} 次回答`
    const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      ev('message_start', {
        message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
      }) +
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
        ev('content_block_stop', { index: 0 }) +
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) +
        ev('message_stop', {})
    )
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 ANNOT_SHOTS=<目录> 时保存截图，便于人工查看界面
let win
const shot = async (name) => {
  if (!process.env.ANNOT_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.ANNOT_SHOTS, `${name}.png`) })
}

async function launch() {
  const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
  // 原生右键菜单无法用 Playwright 点击：替换成按 __pick 选择菜单项
  await app.evaluate(({ dialog, Menu }) => {
    globalThis.__pick = null
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
    Menu.prototype.popup = function (opts) {
      const item = this.items.find((i) => i.label === globalThis.__pick)
      if (item) item.click()
      opts?.callback?.()
    }
  })
  const w = await app.firstWindow()
  w.on('pageerror', (e) => errors.push(String(e)))
  w.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await w.waitForSelector('.titlebar')
  return { app, w }
}

const annotations = () => {
  const all = JSON.parse(readFileSync(join(userData, 'annotations.json'), 'utf8'))
  return Object.values(all)[0]?.main?.users
}
const body = '.tab-body:not(.hidden)'
/** users 表结构里某一列的「业务备注」单元格（第 8 个数据列） */
const noteCell = (column) => win.locator(`${body} .grid-row:has(.grid-cell:text-is("${column}")) .grid-cell:not(.grid-rownum)`).nth(7)

async function openStructure(app) {
  await win.dblclick('.tree-row:has(.label:text-is("备注示例库"))')
  await win.waitForSelector('.tree-row:has(.label:text-is("users"))')
  await app.evaluate((_, l) => (globalThis.__pick = l), '查看结构')
  await win.click('.tree-row:has(.label:text-is("users"))', { button: 'right' })
  await win.waitForSelector('.tab.active:has-text("users 结构")')
  await win.waitForSelector(`${body} .grid-row`)
}

// ---------------- 第一次启动 ----------------
let { app, w } = await launch()
win = w
step('配置 AI 设置（指向模拟服务）')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

step('新建 SQLite 连接，打开 users 表结构')
await win.click('.sidebar-header .icon-btn')
await win.waitForSelector('.modal')
await win.click('.modal .segmented button:text("SQLite")')
await win.fill('input[placeholder="例如：本地开发库"]', '备注示例库')
await win.fill('input[placeholder="/path/to/database.sqlite"]', dbFile)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
await openStructure(app)
check((await win.locator(`${body} .grid-hcell:has-text("业务备注")`).count()) === 1, '列表应有「业务备注」列')

step('写表说明（回车保存）')
await win.fill(`${body} .annot-table-note`, '注册用户，一人一行')
await win.keyboard.press('Enter')
await win.waitForSelector('.toast:has-text("业务备注已保存")')
check(annotations()?.note === '注册用户，一人一行', 'annotations.json 应保存表说明')

step('双击「业务备注」单元格写列备注')
await noteCell('city').dblclick()
await win.fill(`${body} .grid-editor`, '常住城市，取值为中文城市名')
await win.keyboard.press('Enter')
await win.waitForFunction(() => {
  const rows = [...document.querySelectorAll('.tab-body:not(.hidden) .grid-row')]
  return rows.some((r) => r.textContent.includes('常住城市，取值为中文城市名'))
})
check(annotations()?.columns?.city === '常住城市，取值为中文城市名', 'annotations.json 应保存列备注')
step('保存变慢时连续改两列，后一次不覆盖前一次')
// 把主进程的保存处理器包一层 600ms 延迟（Electron 内部的 _invokeHandlers），模拟 IPC 往返慢于用户操作
const slowed = await app.evaluate(({ ipcMain }) => {
  const handlers = ipcMain._invokeHandlers
  const orig = handlers?.get('annotations:save')
  if (!orig) return false
  globalThis.__origSave = orig
  handlers.set('annotations:save', async (...args) => {
    await new Promise((r) => setTimeout(r, 600))
    return orig(...args)
  })
  return true
})
if (slowed) {
  await noteCell('name').dblclick()
  await win.fill(`${body} .grid-editor`, '昵称（并发一）')
  await win.keyboard.press('Enter')
  await noteCell('created_at').dblclick()
  await win.fill(`${body} .grid-editor`, '注册时间（并发二）')
  await win.keyboard.press('Enter')
  await win.waitForFunction(() => document.querySelectorAll('.toast').length >= 3, null, { timeout: 5000 }).catch(() => undefined)
  await win.waitForTimeout(1500)
  const both = annotations()?.columns ?? {}
  check(both.name === '昵称（并发一）' && both.created_at === '注册时间（并发二）', `连续保存互相覆盖：${JSON.stringify(both)}`)
  check(both.city === '常住城市，取值为中文城市名', '连续保存不应丢掉之前的列备注')
  await app.evaluate(({ ipcMain }) => ipcMain._invokeHandlers.set('annotations:save', globalThis.__origSave))
} else {
  console.log('  （当前 Electron 拿不到内部处理器表，跳过这一步）')
}

step('其他列不可编辑')
await win.locator(`${body} .grid-row:has(.grid-cell:text-is("city")) .grid-cell:not(.grid-rownum)`).nth(1).dblclick()
check((await win.locator(`${body} .grid-editor`).count()) === 0, '类型列不应能编辑')
await shot('annot-01-manual')

step('AI 生成备注：只出草稿，逐条确认')
const before = JSON.stringify(annotations())
await win.click(`${body} button:has-text("AI 生成备注")`)
await win.waitForSelector(`${body} .annot-ai input`)
await win.keyboard.press('Enter')
await win.waitForSelector(`${body} .annot-draft`)
check((await win.locator(`${body} .annot-draft`).count()) === 4, '应有 4 条草稿（表说明 + 3 列）')
check(JSON.stringify(annotations()) === before, '生成草稿后不应自动保存')
const annotReq = requests.findLast((r) => String(r.system).includes('业务备注助手'))
const annotText = annotReq.messages[0].content
check(annotText.includes('<samples rows="5">') && annotText.includes('user1@example.com'), '生成备注的请求应带样例数据')
check(annotText.includes('[用户备注: 常住城市，取值为中文城市名]'), '生成备注的请求应带上已有备注')
await shot('annot-02-drafts')
// 修改 email 的草稿后采用；忽略 name；采用剩下的（表说明、city）
const draft = (label) => win.locator(`${body} .annot-draft:has(.annot-draft-name:text-is("${label}"))`)
await draft('email').locator('input').fill('登录邮箱（已人工修改）')
await draft('email').locator('button[title="采用这条"]').click()
await win.waitForFunction(() => document.querySelectorAll('.tab-body:not(.hidden) .annot-draft').length === 3)
check(annotations()?.columns?.email === '登录邮箱（已人工修改）', '采用的草稿应按修改后的内容保存')
await draft('name').locator('button[title="忽略这条"]').click()
await win.waitForFunction(() => document.querySelectorAll('.tab-body:not(.hidden) .annot-draft').length === 2)
await win.click(`${body} .annot-ai button:has-text("全部采用")`)
await win.waitForSelector(`${body} .annot-ai`, { state: 'detached' })
const afterAi = annotations()
check(afterAi.note === 'AI：注册用户', '全部采用后表说明应更新')
check(afterAi.columns.city === 'AI：常住城市', '全部采用后 city 应更新')
check(afterAi.columns.name === (slowed ? '昵称（并发一）' : undefined), '忽略的草稿不应保存')
await app.close()

// ---------------- 第二次启动：备注还在，提问时带上 ----------------
;({ app, w } = await launch())
win = w
step('重启后备注仍在')
await openStructure(app)
await win.waitForFunction(() => document.querySelector('.tab-body:not(.hidden) .annot-table-note')?.value === 'AI：注册用户')
check((await noteCell('email').textContent()) === '登录邮箱（已人工修改）', '重启后列备注应还在')
await shot('annot-03-restart')

step('向 AI 提问：请求体里的结构带上备注')
if (!(await win.locator('.ai-panel').count())) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
}
await win.waitForSelector('.ai-panel')
const sent = requests.length
await win.fill('.ai-input textarea', '每个城市有多少用户？')
await win.keyboard.press('Enter')
await win.waitForSelector('.ai-msg-assistant .usage')
const chatReq = requests.slice(sent).find((r) => String(r.system).includes('数据库助手'))
check(!!chatReq, '应发出对话请求')
const userText = chatReq.messages.at(-1).content
check(userText.includes('<schema database="main"'), '请求应带表结构')
check(userText.includes('[用户备注: AI：注册用户]'), '请求里的结构应带表说明')
check(userText.includes('email TEXT NOT NULL [用户备注: 登录邮箱（已人工修改）]'), '请求里的结构应带列备注')
check(userText.includes('不是数据库自带的注释'), '请求应说明备注的来源')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 业务备注端到端验证通过，数据目录：${userData}`)
