// 端到端验证「查询结果一键出图」：node e2e/smoke-charts.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：SQLite 示例库按城市聚合 → 切到图表看到柱子 → 悬停提示 → 改类型（折线 / 饼图）、序列和 X 轴 →
// 导出 PNG（2 倍像素、浅色 / 深色主题背景不透明）→ 复制到剪贴板 → 时间列默认折线 → 无数值列时说明原因 →
// AI 面板工具结果卡片切到图表。
import { _electron as electron } from 'playwright'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-charts-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
const pngPath = join(tmp, 'chart.png')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 CHARTS_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.CHARTS_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.CHARTS_SHOTS, `${name}.png`) })
}

// ---------------- 模拟 Claude Messages API：先调一次只读查询，再回一句话 ----------------
const AI_SQL = 'SELECT city, COUNT(*) AS n FROM users GROUP BY city ORDER BY city'
function sse(blocks, stop) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const out = [ev('message_start', { message: { id: 'msg_c', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })]
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } }))
    } else {
      out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }))
    }
    out.push(ev('content_block_stop', { index }))
  })
  out.push(ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }))
  out.push(ev('message_stop', {}))
  return out.join('')
}
const requests = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = JSON.parse(raw)
    requests.push(body)
    const last = body.messages.at(-1)
    const afterTool = Array.isArray(last.content) && last.content[0]?.type === 'tool_result'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      afterTool
        ? sse([{ type: 'text', text: '各城市用户数已查出，可以切到「图表」查看。' }], 'end_turn')
        : sse([{ type: 'tool_use', id: 'toolu_c1', name: 'run_readonly_query', input: { sql: AI_SQL, purpose: '按城市统计用户数' } }], 'tool_use')
    )
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const mockURL = `http://127.0.0.1:${server.address().port}`

// ---------------- 启动 ----------------
const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 另存为对话框无法点击：固定返回临时目录里的路径
await app.evaluate(({ dialog, BrowserWindow }, path) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1400, 900)
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
}, pngPath)
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const body = '.tab-body:not(.hidden)'
const chart = `${body} .results .chart-view`

async function runSql(sql) {
  await win.click(`${body} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.press('Backspace')
  await win.keyboard.type(sql, { delay: 1 })
  await win.keyboard.press('Escape')
  await win.click(`${body} .toolbar button:has-text("运行")`)
}

/** 读 PNG：返回宽高和左上角像素（BGRA） */
const readPng = (path) =>
  app.evaluate(({ nativeImage }, p) => {
    const img = nativeImage.createFromPath(p)
    const size = img.getSize(1)
    const bmp = img.toBitmap({ scaleFactor: 1 })
    return { size, pixel: Array.from(bmp.subarray(0, 4)) }
  }, path)

step('新建 SQLite 连接，运行按城市聚合的查询')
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
await runSql('SELECT city, COUNT(*) AS n, SUM(id) AS id_sum FROM users GROUP BY city ORDER BY city')
await win.waitForSelector(`${body} .results .grid-row`)

step('切到图表：默认柱状图，5 个城市 × 2 个序列')
await win.click(`${body} .result-view button:has-text("图表")`)
await win.waitForSelector(`${chart} .chart-bar`)
check((await win.locator(`${chart} .chart-bar`).count()) === 10, `应有 10 根柱子，实际 ${await win.locator(`${chart} .chart-bar`).count()}`)
check((await win.locator(`${chart} .segmented button.on`).innerText()).includes('柱状图'), '非时间 X 轴应默认柱状图')
const legend = await win.locator(`${chart} .chart-legend`).textContent()
check(legend.includes('n') && legend.includes('id_sum'), `图例应有序列名：${legend}`)
check((await win.locator(`${chart} .chart-xlabel`).allTextContents()).join(',') === '上海,北京,广州,杭州,深圳', 'X 轴应按结果原有顺序列出城市')
check(await win.locator(`${chart} .segmented button:has-text("饼图")`).isDisabled(), '两个数值列时饼图不可选')

step('悬停提示显示类别、序列名和数值')
const hit = win.locator(`${chart} .chart-hit rect`).nth(1)
await hit.hover()
await win.waitForSelector(`${chart} .chart-tooltip`)
const tip = await win.locator(`${chart} .chart-tooltip`).innerText()
await shot('charts-01-bar-tooltip')
check(tip.includes('city：北京') && tip.includes('n') && tip.includes('24') && tip.includes('id_sum'), `提示内容不对：${tip}`)

step('切换为折线图')
await win.click(`${chart} .segmented button:has-text("折线图")`)
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${chart} .chart-line`)
check((await win.locator(`${chart} .chart-bar`).count()) === 0, '折线图不应还有柱子')

await shot('charts-02-line')
step('只留一个序列后可选饼图')
await win.click(`${chart} .chart-chip:has-text("id_sum")`)
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, `${chart} .chart-line`)
await win.click(`${chart} .segmented button:has-text("饼图")`)
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 5, `${chart} .chart-slice`)

await shot('charts-03-pie')
step('X 轴改成行号')
await win.click(`${chart} .segmented button:has-text("柱状图")`)
await win.selectOption(`${chart} .chart-field select`, { label: '行号' })
await win.waitForFunction((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent).join(',') === '1,2,3,4,5', `${chart} .chart-xlabel`)

step('导出 PNG：2 倍像素密度，背景为浅色主题背景色')
const svgSize = await win.locator(`${chart} .chart-svg`).evaluate((el) => ({ w: el.clientWidth, h: el.clientHeight }))
await win.click(`${chart} .icon-btn[title="导出 PNG"]`)
await win.waitForFunction(() => document.body.innerText.includes('已导出图表'))
check(existsSync(pngPath), '没有生成 PNG 文件')
const bytes = readFileSync(pngPath)
check(bytes.length > 1000 && bytes.subarray(1, 4).toString() === 'PNG', `PNG 文件不对（${bytes.length} 字节）`)
let png = await readPng(pngPath)
check(png.size.width === svgSize.w * 2 && png.size.height === svgSize.h * 2, `PNG 尺寸应是 2 倍：${JSON.stringify(png.size)} / ${JSON.stringify(svgSize)}`)
check(png.pixel[3] === 255 && png.pixel[0] > 240 && png.pixel[1] > 240 && png.pixel[2] > 240, `浅色主题背景应为白色且不透明：${png.pixel}`)

step('深色主题下导出，背景为深色')
rmSync(pngPath)
// Playwright 会接管页面的 prefers-color-scheme，这里直接模拟深色
await win.emulateMedia({ colorScheme: 'dark' })
await win.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#1e1e20')
await win.click(`${chart} .icon-btn[title="导出 PNG"]`)
for (let i = 0; i < 50 && !existsSync(pngPath); i++) await win.waitForTimeout(100)
check(existsSync(pngPath), '深色主题下没有生成 PNG 文件')
await win.waitForTimeout(200)
png = await readPng(pngPath)
await shot('charts-04-dark')
check(png.pixel[3] === 255 && png.pixel[0] < 60 && png.pixel[1] < 60 && png.pixel[2] < 60, `深色主题背景应为深色且不透明：${png.pixel}`)
await win.emulateMedia({ colorScheme: 'light' })

step('复制图表到剪贴板')
await app.evaluate(({ clipboard }) => clipboard.writeText('占位'))
await win.click(`${chart} .icon-btn[title="复制图表到剪贴板"]`)
await win.waitForFunction(() => document.body.innerText.includes('已复制图表'))
check(await app.evaluate(({ clipboard }) => clipboard.has('image/png')), '剪贴板里应有 PNG 图片')

step('时间列：默认折线图')
await runSql("SELECT date(created_at) AS day, COUNT(*) AS n FROM users GROUP BY day ORDER BY day")
await win.waitForSelector(`${chart} .chart-line`)
check((await win.locator(`${chart} .segmented button.on`).innerText()).includes('折线图'), '时间 X 轴应默认折线图')

step('靠近底部悬停时提示框不被裁掉')
const area = win.locator(`${chart} .chart-area`)
const areaBox = await area.boundingBox()
await win.mouse.move(areaBox.x + areaBox.width / 2, areaBox.y + areaBox.height - 30)
await win.waitForSelector(`${chart} .chart-tooltip`)
const tipBox = await win.locator(`${chart} .chart-tooltip`).boundingBox()
check(tipBox.y + tipBox.height <= areaBox.y + areaBox.height + 0.5, `提示框超出图表区：${JSON.stringify({ tipBox, areaBox })}`)
await win.mouse.move(0, 0)

step('类别名含控制字符时仍能导出 PNG')
rmSync(pngPath, { force: true })
await runSql("SELECT char(1) || '甲' || char(31) AS k, 3 AS n UNION ALL SELECT '乙', 5")
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${chart} .chart-bar`)
await win.click(`${chart} .icon-btn[title="导出 PNG"]`)
for (let i = 0; i < 50 && !existsSync(pngPath); i++) await win.waitForTimeout(100)
check(existsSync(pngPath) && readFileSync(pngPath).length > 1000, '含控制字符的图表应能导出 PNG')

step('没有数值列时说明原因，不画空图')
await runSql('SELECT name, email FROM users LIMIT 3')
await win.waitForSelector(`${chart} .chart-empty:has-text("没有数值列")`)
check((await win.locator(`${chart} svg`).count()) === 0, '无法出图时不应有 SVG')
await win.click(`${body} .result-view button:has-text("表格")`)
await win.waitForSelector(`${body} .results .grid-row`)

step('AI 面板：工具结果卡片切到图表')
await win.click('.titlebar .icon-btn[title^="设置"]')
await win.fill('input[placeholder="sk-ant-…"]', 'sk-ant-e2e-test')
await win.fill('input[placeholder^="留空使用官方"]', mockURL)
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
if (!(await win.locator('.ai-panel').count())) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
  await win.waitForSelector('.ai-panel')
}
await win.fill('.ai-input textarea', '每个城市有多少用户？')
await win.keyboard.press('Enter')
await win.waitForSelector('.ai-panel .tool-card .tool-grid .grid-row', { timeout: 15000 })
await win.waitForSelector('.ai-msg-assistant:has-text("切到「图表」查看")')
check(String(JSON.stringify(requests[0].system)).includes('切换到「图表」'), '系统提示应说明可以切换到图表')
await win.click('.ai-panel .tool-card .tool-viewbar button:has-text("图表")')
await win.waitForFunction(() => document.querySelectorAll('.ai-panel .tool-card .tool-chart .chart-bar').length === 5)
await shot('charts-05-ai-panel')
check((await win.locator('.ai-panel .tool-card .tool-grid').count()) === 0, '切到图表后不应再显示表格')
await win.click('.ai-panel .tool-card .tool-viewbar button:has-text("表格")')
await win.waitForSelector('.ai-panel .tool-card .tool-grid .grid-row')

await app.close()
server.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 查询结果出图端到端验证通过，数据目录：${tmp}`)
