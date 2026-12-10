// 端到端验证「AI 对话记录保存在本机」以及搜索、重命名、导出 Markdown、清空：node e2e/smoke-history.mjs（需先 npm run build；不依赖 docker 示例库）
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const userData = join(mkdtempSync(join(tmpdir(), 'dbtools-e2e-history-')), 'userData')
const recordsDir = join(userData, 'conversations')
const exportPath = join(dirname(userData), 'export.md')

// ---------------- 模拟 Claude Messages API：每次回一段带序号的文字 ----------------
const requests = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    requests.push(JSON.parse(raw))
    const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      ev('message_start', {
        message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
      }) +
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `第 ${requests.length} 次回答` } }) +
        ev('content_block_stop', { index: 0 }) +
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) +
        ev('message_stop', {})
    )
    res.end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

const errors = []
async function launch() {
  const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
  // 原生确认框无法用 Playwright 点击：一律选第一个按钮（确定 / 删除）
  // 另存为对话框同样无法点击：固定返回临时目录里的导出路径
  await app.evaluate(({ dialog }, path) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, exportPath)
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await win.waitForSelector('.titlebar')
  return { app, win }
}
const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
async function ask(win, text, expected) {
  await win.fill('.ai-input textarea', text)
  await win.keyboard.press('Enter')
  await win.waitForSelector(`.ai-msg-assistant:has-text("${expected}")`)
  await win.waitForSelector('.ai-msg-assistant:last-child .usage')
}
const openAi = async (app, win) => {
  if (await win.locator('.ai-panel').count()) return
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
  await win.waitForSelector('.ai-panel')
}

// ---------------- 第一次启动：聊两段对话 ----------------
let { app, win } = await launch()
step('配置 AI 设置（指向模拟服务）')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
await openAi(app, win)

step('第一段对话：两轮')
await ask(win, '什么是覆盖索引？', '第 1 次回答')
await ask(win, '举个例子', '第 2 次回答')
step('第二段对话：一轮')
await win.click('.ai-header .icon-btn[title="新对话"]')
await ask(win, '如何安全地给大表加字段？', '第 3 次回答')

const files = readdirSync(recordsDir).filter((f) => f.endsWith('.json'))
check(files.length === 2, `应有 2 个记录文件，实际 ${files.length}`)
await app.close()

// ---------------- 第二次启动：记录还在，能接着聊 ----------------
;({ app, win } = await launch())
await openAi(app, win)
step('重启后回到上次的对话')
await win.waitForSelector('.ai-msg-user:has-text("如何安全地给大表加字段？")')
await win.waitForSelector('.ai-msg-assistant:has-text("第 3 次回答")')

step('历史列表里搜索并打开更早的对话')
await win.click('.ai-header .icon-btn[title^="历史对话"]')
check((await win.locator('.ai-history-item').count()) === 2, '历史列表应有 2 项')
await win.fill('.ai-history-search input', '不存在的关键词')
await win.waitForSelector('.ai-history-empty:has-text("没有找到")')
// 只在更早那段对话的第二条提问里出现
await win.fill('.ai-history-search input', '举个')
await win.waitForFunction(() => document.querySelectorAll('.ai-history-item').length === 1)
check((await win.locator('.ai-history-item .snippet mark').innerText()) === '举个', '搜索结果应高亮命中的词')
await win.click('.ai-history-item:has-text("什么是覆盖索引？")')
await win.waitForSelector('.ai-msg-assistant:has-text("第 2 次回答")')
check((await win.locator('.ai-msg-user').count()) === 2, '更早的对话应恢复 2 条提问')

step('接着聊：模型收到重启前的上下文')
await ask(win, '再讲讲最左前缀', '第 4 次回答')
const resumed = requests.at(-1).messages
check(resumed.length === 5, `续聊请求应带 5 条消息，实际 ${resumed.length}`)
check(resumed[0].content.includes('什么是覆盖索引？') && resumed[1].content[0].text === '第 1 次回答', '续聊请求没有带上重启前的历史')

step('重命名当前对话，之后继续聊标题不被覆盖')
await win.click('.ai-header .icon-btn[title^="历史对话"]')
await win.hover('.ai-history-item:has-text("什么是覆盖索引？")')
await win.click('.ai-history-item:has-text("什么是覆盖索引？") .icon-btn[title="重命名"]')
await win.fill('.ai-history-main input', '索引笔记')
await win.keyboard.press('Enter')
await win.waitForSelector('.ai-history-item .title:text-is("索引笔记")')
await win.click('.ai-history-backdrop')
await ask(win, '还有别的吗', '第 5 次回答')
await win.click('.ai-header .icon-btn[title^="历史对话"]')
await win.waitForSelector('.ai-history-item .title:text-is("索引笔记")')
await win.click('.ai-history-backdrop')

step('导出当前对话为 Markdown')
await win.click('.ai-header .icon-btn[title="导出当前对话为 Markdown"]')
await win.waitForFunction(() => document.body.innerText.includes('已导出'))
check(existsSync(exportPath), '导出文件不存在')
const md = readFileSync(exportPath, 'utf8')
for (const want of ['# 索引笔记', '## 提问\n\n什么是覆盖索引？', '## 回答\n\n第 1 次回答', '再讲讲最左前缀', '第 5 次回答']) {
  check(md.includes(want), `导出内容缺少：${JSON.stringify(want)}`)
}

step('删除一段记录')
await win.click('.ai-header .icon-btn[title^="历史对话"]')
await win.hover('.ai-history-item:has-text("如何安全地给大表加字段？")')
await win.click('.ai-history-item:has-text("如何安全地给大表加字段？") .icon-btn[title="删除这段记录"]')
await win.waitForFunction(() => document.querySelectorAll('.ai-history-item').length === 1)
const left = readdirSync(recordsDir).filter((f) => f.endsWith('.json'))
check(left.length === 1, `删除后应剩 1 个记录文件，实际 ${left.length}`)
const kept = JSON.parse(readFileSync(join(recordsDir, left[0]), 'utf8'))
check(kept.messages.length === 8 && kept.title === '索引笔记', '剩下的记录应有 8 条消息且标题为手动修改的标题')
await win.click('.ai-history-backdrop')

step('设置里清空全部对话记录')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.click('.modal .segmented button:text("通用")')
await win.click('.modal button:text("清空全部对话记录")')
await win.waitForFunction(() => document.body.innerText.includes('已清空全部对话记录'))
await win.click('.modal-foot button:text("取消")')
check(readdirSync(recordsDir).length === 0, '清空后记录目录应为空')
await win.waitForSelector('.ai-hero')
check((await win.locator('.ai-msg-user').count()) === 0, '清空后应回到新的空对话')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 对话记录端到端验证通过，记录目录：${recordsDir}`)
