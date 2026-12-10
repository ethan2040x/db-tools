// 端到端验证「执行计划可视化 + AI 诊断」：node e2e/smoke-explain.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：SQLite 示例库的连接 + 排序查询看执行计划 → 树渲染、问题节点有警示 → 点节点看原始属性 → 切原始输出 →
// 只看选中的那条语句、多条语句报错 → 「AI 诊断」请求体带计划内容 → 换到 Redis 连接后旧计划页签清掉、按钮置灰。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-explain-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 EXPLAIN_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.EXPLAIN_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.EXPLAIN_SHOTS, `${name}.png`) })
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
        message: { id: 'msg_e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
      }) +
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '瓶颈在 notes 的全表扫描，建议给排序列加索引。' } }) +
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
const planView = `${body} .results .plan-view`
const explainBtn = `${body} .toolbar button:has-text("执行计划")`

async function setSql(sql) {
  await win.click(`${body} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.press('Backspace')
  await win.keyboard.type(sql, { delay: 1 })
  await win.keyboard.press('Escape')
}

step('配置 AI 设置（指向模拟服务）')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })

step('新建 SQLite 连接和查询页')
await win.click('.sidebar-header .icon-btn')
await win.waitForSelector('.modal')
await win.click('.modal .segmented button:text("SQLite")')
await win.fill('input[placeholder="例如：本地开发库"]', '示例库')
await win.fill('input[placeholder="/path/to/database.sqlite"]', dbFile)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
await win.click('.tree-row:has(.label:text-is("示例库"))')
await win.click('.titlebar button:has-text("新建查询")')
await win.waitForSelector(`${body} .cm-content`)

step('看执行计划：树能渲染，问题节点有警示')
const SQL = 'SELECT u.name, n.body FROM users u JOIN notes n ON n.user_id = u.id ORDER BY u.city'
await setSql(SQL)
await win.click(explainBtn)
await win.waitForSelector(`${planView} .plan-tree .plan-node`)
check((await win.locator(`${body} .results-tabs .rtab.active`).textContent()) === '执行计划', '应自动切到「执行计划」页签')
const ops = await win.locator(`${planView} .plan-op`).allTextContents()
check(ops[0] === 'QUERY PLAN' && ops.includes('SCAN') && ops.includes('SEARCH'), `树节点不对：${ops.join(', ')}`)
check(ops.some((o) => o.startsWith('USE TEMP B-TREE')), '应有临时 B 树排序节点')
check((await win.locator(`${planView} .plan-children .plan-node`).count()) >= 3, '子节点应缩进在连线下')
check((await win.locator(`${planView} .plan-node.has-issue`).count()) >= 2, '全表扫描和临时 B 树排序应有警示标记')
check((await win.locator(`${planView} .plan-summary`).textContent()).includes('个问题'), '顶部应显示问题数')
await shot('explain-01-tree')

step('点击节点看原始属性')
await win.click(`${planView} .plan-node:has(.plan-op:text-is("SEARCH"))`)
await win.waitForSelector(`${planView} .plan-detail .plan-attrs`)
const detail = await win.locator(`${planView} .plan-detail`).textContent()
check(detail.includes('detail') && detail.includes('SEARCH u USING INTEGER PRIMARY KEY'), `原始属性不对：${detail}`)

step('切到原始输出，再切回树')
await win.click(`${planView} .plan-bar button:has-text("原始输出")`)
const raw = await win.locator(`${planView} .plan-raw`).textContent()
check(raw.startsWith('QUERY PLAN') && raw.includes('|--SCAN n'), `原始输出不对：${raw}`)
await win.click(`${planView} .plan-bar button:has-text("树")`)
await win.waitForSelector(`${planView} .plan-tree`)
check((await win.locator(`${planView} button:has-text("ANALYZE")`).count()) === 0, 'SQLite 不提供 ANALYZE')

step('多条语句：没有选区时看光标所在语句，选中两条时报错')
await setSql(`SELECT * FROM notes WHERE user_id = 3;\n${SQL};`)
await win.keyboard.press('Meta+ArrowUp') // 光标回到第一条
await win.click(explainBtn)
await win.waitForFunction(() => {
  const ops = [...document.querySelectorAll('.tab-body:not(.hidden) .plan-op')].map((e) => e.textContent)
  return ops.length === 2 && ops[1] === 'SEARCH'
})
check((await win.locator(`${planView} .plan-index`).textContent()) === '索引 idx_notes_user', '应只看第一条语句的计划')
await win.click(`${body} .cm-content`)
await win.keyboard.press('Meta+a')
await win.click(explainBtn)
await win.waitForSelector(`${body} .results .error-text:has-text("先选中其中一条")`)

step('AI 诊断：请求体带 SQL、计划摘要和问题')
await setSql(SQL)
await win.click(explainBtn)
await win.waitForSelector(`${planView} .plan-tree .plan-node`)
if (!(await win.locator('.ai-panel').count())) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
  await win.waitForSelector('.ai-panel')
}
const sent = requests.length
await win.click(`${planView} button:has-text("AI 诊断")`)
await win.waitForSelector('.ai-msg-assistant:has-text("瓶颈在 notes 的全表扫描")', { timeout: 15000 })
const chatReq = requests.slice(sent).find((r) => Array.isArray(r.messages))
check(!!chatReq, '应发出对话请求')
const userText = JSON.stringify(chatReq.messages.at(-1).content)
check(userText.includes('请诊断下面这条 SQL 的执行计划'), '请求应是诊断提问')
check(userText.includes(SQL), '请求应带 SQL')
check(userText.includes('SEARCH | 表=u | 索引=INTEGER PRIMARY KEY'), '请求应带计划摘要')
check(userText.includes('全表扫描 n'), '请求应带问题标记')
check(userText.includes('describe_table'), '请求应提示用 describe_table 查索引')
check(chatReq.tools?.some((t) => t.name === 'describe_table'), '对话应提供 describe_table 工具')
await shot('explain-02-ai')

step('不支持的连接类型：按钮置灰并说明')
await win.click('.sidebar-header .icon-btn')
await win.waitForSelector('.modal')
await win.click('.modal .segmented button:text("Redis")')
await win.fill('input[placeholder="例如：本地开发库"]', '缓存')
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
await win.selectOption(`${body} .toolbar select[title="连接"]`, { label: '缓存（Redis）' })
// 换了连接，旧的执行计划不再对应当前上下文，页签应被清掉
await win.waitForFunction(() => ![...document.querySelectorAll('.tab-body:not(.hidden) .results-tabs .rtab')].some((e) => e.textContent === '执行计划'))
const btn = win.locator(explainBtn)
check(await btn.isDisabled(), 'Redis 连接上「执行计划」应置灰')
check(((await btn.getAttribute('title')) ?? '').includes('暂不支持执行计划'), '置灰时应说明原因')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 执行计划端到端验证通过，数据目录：${tmp}`)
