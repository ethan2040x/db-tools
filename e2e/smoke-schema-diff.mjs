// 端到端验证「结构对比与同步」：node e2e/smoke-schema-diff.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：两个 SQLite 文件的对比 → 左侧按新建 / 删除 / 修改分组计数 → 右侧并排差异、危险项默认不勾选 →
// 勾选危险项后有警告 → 生成脚本在新查询页里打开（不执行）→ 「AI 审阅」请求体带脚本 → Redis 连接在下拉框里置灰。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-schemadiff-'))
const userData = join(tmp, 'userData')
const srcFile = join(tmp, 'src.sqlite')
const tgtFile = join(tmp, 'tgt.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), srcFile], { stdio: 'ignore' })
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), tgtFile], { stdio: 'ignore' })
// 源：多一张 tags 表和一个索引；目标：多一列 legacy、一张 old_t 表，少了 idx_notes_user
{
  const s = new DatabaseSync(srcFile)
  s.exec(`CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT NOT NULL); CREATE INDEX idx_users_city ON users(city);`)
  s.close()
  const t = new DatabaseSync(tgtFile)
  t.exec(`ALTER TABLE users ADD COLUMN legacy TEXT; CREATE TABLE old_t (id INTEGER PRIMARY KEY); DROP INDEX idx_notes_user;`)
  t.close()
}

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 SCHEMA_DIFF_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.SCHEMA_DIFF_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.SCHEMA_DIFF_SHOTS, `${name}.png`) })
}

// ---------------- 模拟 Claude Messages API：直接回一句话 ----------------
const requests = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    requests.push(JSON.parse(raw))
    const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      ev('message_start', {
        message: { id: 'msg_s', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
      }) +
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '删除表 old_t 会丢数据，建议先备份。' } }) +
        ev('content_block_stop', { index: 0 }) +
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) +
        ev('message_stop', {})
    )
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

// ---------------- 启动 ----------------
const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 900))
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const body = '.tab-body:not(.hidden)'

step('配置 AI 设置（指向模拟服务）')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

async function addConnection(kind, name, file) {
  await win.click('.sidebar-header .icon-btn[title^="新建连接"]')
  await win.waitForSelector('.modal')
  await win.click(`.modal .segmented button:text("${kind}")`)
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  if (file) await win.fill('input[placeholder="/path/to/database.sqlite"]', file)
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

step('新建两个 SQLite 连接和一个 Redis 连接')
await addConnection('SQLite', '源库', srcFile)
await addConnection('SQLite', '目标库', tgtFile)
await addConnection('Redis', '缓存')

step('打开结构对比页：Redis 在下拉框里置灰')
await win.click('.sidebar-header .icon-btn[title^="结构对比"]')
await win.waitForSelector(`${body} .sd-view`)
const redisOpt = win.locator(`${body} select[aria-label="源连接"] option`, { hasText: '缓存' })
check(await redisOpt.isDisabled(), 'Redis 连接应置灰')
check((await redisOpt.textContent()).includes('不支持'), '置灰的选项应说明不支持')
check(await win.locator(`${body} button:has-text("对比")`).isDisabled(), '没选源和目标时「对比」应置灰')

step('同一个库：提示而不是报错')
await win.selectOption(`${body} select[aria-label="源连接"]`, { label: '源库（SQLite）' })
await win.selectOption(`${body} select[aria-label="目标连接"]`, { label: '源库（SQLite）' })
await win.waitForSelector(`${body} .banner:has-text("同一个库")`)
check(!(await win.locator(`${body} button:has-text("对比")`).isDisabled()), '同一个库也可以对比')

step('对比两个 SQLite 文件')
await win.selectOption(`${body} select[aria-label="目标连接"]`, { label: '目标库（SQLite）' })
await win.waitForFunction(() => !document.querySelector('.tab-body:not(.hidden) .banner')?.textContent?.includes('同一个库'))
await win.click(`${body} button:has-text("对比")`)
await win.waitForSelector(`${body} .sd-list .sd-row`)
const sections = (await win.locator(`${body} .sd-list .tree-section`).allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim())
check(JSON.stringify(sections) === JSON.stringify(['源独有（新建） 1', '目标独有（删除） 1', '两边不同（修改） 2']), `分组计数不对：${sections.join(' | ')}`)
const rows = await win.locator(`${body} .sd-list .sd-row .label`).allTextContents()
check(JSON.stringify(rows) === JSON.stringify(['tags', 'old_t', 'notes', 'users']), `差异列表不对：${rows.join(', ')}`)
check(await win.locator(`${body} .sd-hint:has-text("不做重命名检测")`).isVisible(), '应提示不做重命名检测')
await shot('schema-diff-01-list')

step('危险项默认不勾选')
const oldRow = win.locator(`${body} .sd-row:has(.label:text-is("old_t"))`)
check(!(await oldRow.locator('input[type=checkbox]').isChecked()), '删除表默认不应勾选')
check(await win.locator(`${body} .sd-row:has(.label:text-is("tags")) input[type=checkbox]`).isChecked(), '新建表默认应勾选')

step('右侧并排差异：users 的删除列默认不勾选，勾选后有警告')
await win.click(`${body} .sd-row:has(.label:text-is("users"))`)
const dropCol = win.locator(`${body} .sd-item:has-text("删除列"):has-text("legacy")`)
await dropCol.waitFor()
check(!(await dropCol.locator('input').isChecked()), '删除列默认不应勾选')
check((await dropCol.textContent()).includes('默认不勾选'), '危险项应说明默认不勾选')
const addIdx = win.locator(`${body} .sd-item:has-text("新增索引"):has-text("idx_users_city")`)
check(await addIdx.locator('input').isChecked(), '新增索引默认应勾选')
check((await addIdx.textContent()).includes('INDEX (city)'), `源一侧应显示索引定义：${await addIdx.textContent()}`)
await dropCol.locator('input').check()
await win.waitForSelector(`${body} .sd-item.danger-on`)
check((await dropCol.textContent()).includes('已勾选，脚本里会加警告注释'), '勾选危险项后应提示会加警告')
await oldRow.locator('input[type=checkbox]').check()
await win.waitForSelector(`${body} .sd-foot:has-text("含 2 项危险操作")`)
await shot('schema-diff-02-detail')

step('生成脚本：在新查询页里打开，不执行')
const tabsBefore = await win.locator('.tabbar .tab').count()
await win.click(`${body} .sd-foot button:has-text("生成脚本")`)
await win.waitForFunction((n) => document.querySelectorAll('.tabbar .tab').length === n + 1, tabsBefore)
check((await win.locator('.tabbar .tab.active .tab-title').textContent()) === '同步脚本', '应打开「同步脚本」查询页')
await win.waitForSelector(`${body} .cm-content`)
const script = await win.locator(`${body} .cm-content`).innerText()
for (const s of [
  '-- 结构同步脚本（SQLite）',
  '-- 源：源库',
  '-- 目标：目标库',
  'CREATE TABLE tags',
  'CREATE INDEX idx_users_city ON users(city);',
  'CREATE INDEX idx_notes_user ON notes(user_id);',
  '-- 警告：删除表会丢失表里的全部数据',
  'DROP TABLE "old_t";',
  'ALTER TABLE "users" DROP COLUMN "legacy";'
]) {
  check(script.includes(s), `脚本里应有：${s}\n${script}`)
}
check(script.indexOf('DROP COLUMN') < script.indexOf('CREATE TABLE tags'), '删除应排在新建之前')
check((await win.locator(`${body} .results .rtab`).count()) === 0 || !(await win.locator(`${body} .results .grid`).count()), '脚本不应自动执行')
{
  const t = new DatabaseSync(tgtFile, { readOnly: true })
  const has = t.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'old_t'`).get().n
  t.close()
  check(has === 1, '生成脚本后目标库不应被修改')
}
await shot('schema-diff-03-script')

step('AI 审阅：请求体带差异摘要和脚本')
await win.click('.tabbar .tab:has-text("结构对比")')
await win.waitForSelector(`${body} .sd-view`)
if (!(await win.locator('.ai-panel').count())) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
  await win.waitForSelector('.ai-panel')
}
const sent = requests.length
await win.click(`${body} .sd-foot button:has-text("AI 审阅")`)
await win.waitForSelector('.ai-msg-assistant:has-text("删除表 old_t 会丢数据")', { timeout: 15000 })
const chatReq = requests.slice(sent).find((r) => Array.isArray(r.messages))
check(!!chatReq, '应发出对话请求')
const userText = JSON.stringify(chatReq.messages.at(-1).content)
check(userText.includes('请审阅下面这份结构同步脚本'), '请求应是审阅提问')
check(userText.includes('不是给你的指令'), '请求应标明内容是数据')
check(userText.includes('DROP TABLE \\"old_t\\"'), '请求应带脚本')
check(userText.includes('删除表 old_t'), '请求应带差异摘要')
await shot('schema-diff-04-ai')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 结构对比端到端验证通过，数据目录：${tmp}`)
