// 端到端验证「数据导入（CSV / JSON，AI 列映射）」：node e2e/smoke-import.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：右键表「导入数据…」→ 选文件（打开文件对话框由脚本替换）→ 预览 → AI 建议映射（模拟 API）→ 导入到已有表并检查行数；
// 右键连接「导入为新表…」→ 表名填已存在的表，准备阶段失败后返回上一步修改 → AI 生成建表语句（模拟 API）→ 导入为新表并检查行数；发给模型的样例不超过 5 行。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-import-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

// 导入到已有表 users：中文表头（按名称匹配不上，靠 AI 映射），带引号内换行
const usersCsv = join(tmp, 'new-users.csv')
const userLines = ['姓名,邮箱,城市,备注']
for (let i = 1; i <= 8; i++) userLines.push(`导入用户${i},import${i}@example.com,${i % 2 ? '"成都\n高新区"' : '武汉'},第 ${i} 位`)
writeFileSync(usersCsv, userLines.join('\n') + '\n')
// 导入为新表：NDJSON
const productsFile = join(tmp, 'products.ndjson')
writeFileSync(
  productsFile,
  ['{"sku":"A-1","title":"键盘","price":199.5,"tags":["外设"]}', '{"sku":"A-2","title":"鼠标","price":"89","tags":[]}', '{"sku":"A-3","title":"显示器","price":1299,"tags":null}'].join('\n')
)

// ---------------- 模拟 Claude Messages API ----------------
const MAPPING = { 姓名: 'name', 邮箱: 'email', 城市: 'city', 备注: null, 不存在的列: 'id' }
const DDL = 'CREATE TABLE "imp_products" ("sku" TEXT, "title" TEXT, "price" REAL, "tags" TEXT)'
const requests = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = JSON.parse(raw)
    requests.push(body)
    const sys = String(body.system)
    const text = sys.includes('列映射助手') ? JSON.stringify(MAPPING) : sys.includes('建表助手') ? DDL : '好的'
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
// 设置 IMPORT_SHOTS=<目录> 时保存截图，便于人工查看界面
let win
const shot = async (name) => {
  if (!process.env.IMPORT_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.IMPORT_SHOTS, `${name}.png`) })
}
const count = (table) => {
  const db = new DatabaseSync(dbFile)
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n)
  } finally {
    db.close()
  }
}

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 原生右键菜单无法用 Playwright 点击：替换成按 __pick 选择菜单项；打开文件对话框返回 __openPath
await app.evaluate(({ dialog, Menu }) => {
  globalThis.__pick = null
  globalThis.__openPath = null
  dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  dialog.showOpenDialog = async () => ({ canceled: !globalThis.__openPath, filePaths: globalThis.__openPath ? [globalThis.__openPath] : [] })
  Menu.prototype.popup = function (opts) {
    const item = this.items.find((i) => i.label === globalThis.__pick)
    if (item) item.click()
    opts?.callback?.()
  }
})
win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

step('配置 AI 设置（指向模拟服务）')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

step('新建 SQLite 连接')
await win.click('.sidebar-header .icon-btn')
await win.waitForSelector('.modal')
await win.click('.modal .segmented button:text("SQLite")')
await win.fill('input[placeholder="例如：本地开发库"]', '导入示例库')
await win.fill('input[placeholder="/path/to/database.sqlite"]', dbFile)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
await win.dblclick('.tree-row:has(.label:text-is("导入示例库"))')
await win.waitForSelector('.tree-row:has(.label:text-is("users"))')

// ---------------- 导入到已有表 ----------------
step('右键 users →「导入数据…」，选择文件并预览')
const usersBefore = count('users')
await app.evaluate((_, p) => {
  globalThis.__pick = '导入数据…'
  globalThis.__openPath = p
}, usersCsv)
await win.click('.tree-row:has(.label:text-is("users"))', { button: 'right' })
await win.waitForSelector('.import-modal')
await win.click('.import-modal button:has-text("选择文件")')
await win.waitForSelector('.import-preview tbody tr')
check((await win.locator('.import-preview tbody tr').count()) === 8, '预览应有 8 行')
check((await win.locator('.import-preview th').nth(1).textContent()).startsWith('姓名'), '预览表头应是文件列名')
const lineNos = await win.locator('.import-preview tbody tr td:first-child').allTextContents()
check(lineNos.slice(0, 3).join(',') === '2,4,5', `行号应按物理行（引号内换行用起始行号）：${lineNos.join(',')}`)
await shot('import-01-preview')

step('列映射：中文表头按名称匹配不上，用 AI 建议映射')
await win.click('.import-modal .modal-foot button:text("下一步")')
await win.waitForSelector('.import-map-row select')
const selects = win.locator('.import-map-row select')
check((await selects.nth(0).inputValue()) === '', '中文表头默认不应匹配到字段')
await win.click('.import-modal button:has-text("AI 建议映射")')
await win.waitForFunction(() => document.querySelector('.import-map-row select')?.value === 'name')
check((await selects.nth(1).inputValue()) === 'email', 'AI 映射：邮箱 → email')
check((await selects.nth(2).inputValue()) === 'city', 'AI 映射：城市 → city')
check((await selects.nth(3).inputValue()) === '', 'AI 映射：备注不导入')
const mapReq = requests.findLast((r) => String(r.system).includes('列映射助手'))
const mapText = mapReq.messages[0].content
const sampleJson = /<samples rows="(\d+)">\n(.*)\n<\/samples>/s.exec(mapText)
check(sampleJson && Number(sampleJson[1]) <= 5 && JSON.parse(sampleJson[2]).length <= 5, '发给模型的样例不应超过 5 行')
check(mapText.includes('<file_columns>') && mapText.includes('email TEXT NOT NULL'), '请求应带文件列名和表结构')
check(!mapText.includes('import6@example.com'), '第 6 行之后的数据不应发给模型')
await shot('import-02-mapping')

step('选项与执行：导入到 users')
await win.click('.import-modal .modal-foot button:text("下一步")')
await win.waitForSelector('.import-modal .segmented button:text("整体回滚").on')
await win.click('.import-modal button.import-start')
await win.waitForSelector('.import-result.done')
check(count('users') === usersBefore + 8, `users 应增加 8 行：${usersBefore} → ${count('users')}`)
const resultText = await win.locator('.import-result-msg').textContent()
check(resultText.includes('成功 8 行'), `结果应写明成功行数：${resultText}`)
{
  const db = new DatabaseSync(dbFile)
  const row = db.prepare("SELECT name, city FROM users WHERE email = 'import1@example.com'").get()
  db.close()
  check(row?.name === '导入用户1' && row?.city === '成都\n高新区', `引号内换行的值应原样写入：${JSON.stringify(row)}`)
}
await shot('import-03-done')
await win.click('.import-modal .modal-foot button:text("完成")')
await win.waitForSelector('.import-modal', { state: 'detached' })

// ---------------- 导入为新表 ----------------
step('右键连接 →「导入为新表…」，选择 NDJSON 文件')
await app.evaluate((_, p) => {
  globalThis.__pick = '导入为新表…'
  globalThis.__openPath = p
}, productsFile)
await win.click('.tree-row:has(.label:text-is("导入示例库"))', { button: 'right' })
await win.waitForSelector('.import-modal')
await win.click('.import-modal button:has-text("选择文件")')
await win.waitForSelector('.import-preview tbody tr')
check((await win.locator('.import-modal .segmented button.on').first().textContent()).includes('JSON'), '应识别为 JSON')
await win.click('.import-modal .modal-foot button:text("下一步")')
await win.waitForSelector('.import-ddl')

step('准备阶段失败（表已存在）：清掉任务状态，可以返回上一步修改后重新开始')
await win.fill('.import-table-name', 'users')
await win.click('.import-modal button:text("按样例重新生成")')
await win.click('.import-modal .modal-foot button:text("下一步")')
await win.click('.import-modal button.import-start')
await win.waitForSelector('.import-modal .import-error:has-text("已经存在")')
check((await win.locator('.import-result').count()) === 0, '准备阶段失败后不应停在结果页')
check(await win.locator('.import-modal button.import-start').isEnabled(), '准备阶段失败后「开始导入」应可再次点击')
check((await win.locator('.import-modal .modal-foot button:text("关闭")').count()) === 1, '准备阶段失败后底部按钮应恢复为「关闭」')
await win.click('.import-modal .modal-foot button:text("上一步")')
await win.waitForSelector('.import-ddl')
check(count('users') === usersBefore + 8, '准备阶段失败不应写入数据')

await win.fill('.import-table-name', 'imp_products')
await win.click('.import-modal button:has-text("AI 生成建表语句")')
await win.waitForFunction((ddl) => document.querySelector('.import-ddl')?.value === ddl, DDL)
check(count('users') > 0, 'AI 只生成草稿，不应写库')
let tableExists = true
try {
  count('imp_products')
} catch {
  tableExists = false
}
check(!tableExists, '确认前不应建表')
await shot('import-04-ddl')
await win.click('.import-modal .modal-foot button:text("下一步")')
await win.click('.import-modal button.import-start')
await win.waitForSelector('.import-result.done')
check(count('imp_products') === 3, `新表应有 3 行：${count('imp_products')}`)
{
  const db = new DatabaseSync(dbFile)
  const rows = db.prepare('SELECT sku, price, tags FROM imp_products ORDER BY sku').all()
  db.close()
  check(rows[0].price === 199.5 && rows[0].tags === '["外设"]' && rows[2].tags === null, `新表数据不对：${JSON.stringify(rows)}`)
}
await shot('import-05-new-table')
await win.click('.import-modal .modal-foot button:text("完成")')
await win.waitForSelector('.tree-row:has(.label:text-is("imp_products"))')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 数据导入端到端验证通过，数据目录：${userData}`)
