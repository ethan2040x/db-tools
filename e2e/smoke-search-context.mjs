// 端到端验证「结果搜索高亮 / Agent 上下文设置 / AI 面板宽度」：node e2e/smoke-search-context.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：查询结果里搜索 → 匹配单元格高亮、<mark> 包住匹配文字、计数 1/N、回车 / ⇧回车 切换当前项并滚动到可见、⌘F 聚焦搜索框、Esc 清除；
// 表数据页的本页搜索；设置 → 上下文：填写补充指令、选择文件、显示文件状态、保存后写入 settings.json；
// AI 助手面板可以拖到 760px 以上，宽度被记住，双击分隔条恢复默认。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-search-ctx-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
const agentsFile = join(tmp, 'AGENTS.md')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })
writeFileSync(agentsFile, '# 约定\n金额单位是分\n')
mkdirSync(userData, { recursive: true })
writeFileSync(join(userData, 'connections.json'), JSON.stringify([{ id: 'c1', name: '示例库', type: 'sqlite', filePath: dbFile }]))

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 SEARCH_CTX_SHOTS=<目录> 时保存截图
const shot = async (name) => {
  if (!process.env.SEARCH_CTX_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.SEARCH_CTX_SHOTS, `${name}.png`) })
}

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
await app.evaluate(({ dialog, BrowserWindow }, p) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1400, 900)
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
}, agentsFile)
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')
const body = '.tab-body:not(.hidden)'
const search = `${body} [data-testid="grid-search-input"]`
const count = `${body} [data-testid="grid-search-count"]`

try {
  step('执行查询，结果出现搜索框')
  await win.click('.tree-row:has(.label:text-is("示例库"))')
  await win.click('.titlebar button:has-text("新建查询")')
  await win.waitForSelector(`${body} .cm-content`)
  await win.click(`${body} .cm-content`)
  await win.keyboard.type('SELECT id, name, email, city FROM users ORDER BY id', { delay: 1 })
  await win.keyboard.press('Escape')
  await win.keyboard.press('Meta+Enter')
  await win.waitForSelector(`${body} .results .grid-row`)
  await win.waitForSelector(search)

  step('搜索「杭州」：24 个匹配，当前项 1/24，匹配文字包在 <mark> 里')
  await win.fill(search, '杭州')
  await win.waitForSelector(`${count}:text-is("1/24")`)
  const hits = await win.$$eval(`${body} .grid-cell.hit`, (els) => els.length)
  check(hits > 0, '应有高亮的单元格')
  const marks = await win.$$eval(`${body} .grid-cell.hit mark`, (els) => els.map((e) => e.textContent))
  check(marks.length > 0 && marks.every((t) => t === '杭州'), `mark 内容不对：${marks}`)
  check((await win.$$(`${body} .grid-cell.hit-current`)).length === 1, '应只有一个当前匹配项')
  await shot('1-search')

  step('回车 / ⇧回车切换，最后一项会滚动到可见区域')
  await win.press(search, 'Enter')
  await win.waitForSelector(`${count}:text-is("2/24")`)
  await win.press(search, 'Shift+Enter')
  await win.press(search, 'Shift+Enter')
  await win.waitForSelector(`${count}:text-is("24/24")`)
  await win.waitForSelector(`${body} .grid-cell.hit-current`, { timeout: 3000 })
  const cur = await win.$eval(`${body} .grid-cell.hit-current`, (el) => {
    const g = el.closest('.grid').getBoundingClientRect()
    const r = el.getBoundingClientRect()
    return { text: el.textContent, visible: r.top >= g.top && r.bottom <= g.bottom + 1 }
  })
  check(cur.text === '杭州' && cur.visible, `当前项应可见：${JSON.stringify(cur)}`)
  await shot('2-last')

  step('不区分大小写、匹配部分文字；无匹配时提示')
  await win.fill(search, 'USER11')
  // user11@、user110~119@ 共 11 个邮箱
  await win.waitForSelector(`${count}:text-is("1/11")`)
  const partial = await win.$eval(`${body} .grid-cell.hit-current`, (el) => el.innerHTML)
  check(/<mark>user11<\/mark>@example\.com/.test(partial), `部分匹配高亮不对：${partial}`)
  await win.fill(search, '不存在的词')
  await win.waitForSelector(`${count}:text-is("无匹配")`)

  step('Esc 清除；表格获得焦点时 ⌘F 聚焦搜索框')
  await win.press(search, 'Escape')
  check((await win.inputValue(search)) === '', 'Esc 应清空搜索词')
  await win.waitForFunction((b) => !document.querySelector(`${b} .grid-cell.hit`), body)
  await win.click(`${body} .grid-row .grid-cell:not(.grid-rownum)`)
  await win.keyboard.press('Meta+f')
  check(await win.$eval(search, (el) => el === document.activeElement), '⌘F 应聚焦搜索框')

  step('表数据页：本页搜索')
  if (!(await win.$('.tree-row:has(.label:text-is("users"))'))) await win.dblclick('.tree-row:has(.label:text-is("示例库"))')
  await win.dblclick('.tree-row:has(.label:text-is("users"))')
  await win.waitForSelector(`${body} .toolbar [data-testid="grid-search-input"]`)
  await win.fill(`${body} .toolbar [data-testid="grid-search-input"]`, '深圳')
  await win.waitForSelector(`${body} [data-testid="grid-search-count"]:text-is("1/24")`)
  await shot('3-table')

  step('设置 → 上下文：填写补充指令、选择文件，保存')
  await win.click('.titlebar .icon-btn[title^="设置"]')
  await win.click('.modal .segmented button:text-is("上下文")')
  await win.fill('[data-testid="agent-instructions"]', '回答尽量简短')
  await win.click('.modal button:has-text("选择文件")')
  await win.waitForSelector('.ctx-file')
  await win.waitForFunction(() => /\d+ B/.test(document.querySelector('.ctx-file .status')?.textContent ?? ''))
  await win.fill('[data-testid="context-file-input"]', join(tmp, 'missing.md'))
  await win.press('[data-testid="context-file-input"]', 'Enter')
  await win.waitForSelector('.ctx-file .status.bad:text-is("文件不存在")')
  await shot('4-context')
  await win.click('.modal-foot button:has-text("保存")')
  await win.waitForSelector('.toast:has-text("设置已保存")')
  const saved = JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8'))
  check(saved.ai.instructions === '回答尽量简短', `补充指令没保存：${saved.ai.instructions}`)
  check(JSON.stringify(saved.ai.contextFiles) === JSON.stringify([agentsFile, join(tmp, 'missing.md')]), `文件列表不对：${saved.ai.contextFiles}`)

  step('AI 助手面板可以拖到 760px 以上，宽度被记住，双击恢复默认')
  if (!(await win.$('.ai-panel'))) await win.click('.titlebar button:has-text("AI 助手")')
  await win.waitForSelector('.ai-panel')
  const panelW = () => win.$eval('.ai-panel', (el) => el.parentElement.getBoundingClientRect().width)
  const splitter = await win.$('.workspace > .splitter-v')
  const sb = await splitter.boundingBox()
  await win.mouse.move(sb.x + 2, sb.y + 200)
  await win.mouse.down()
  await win.mouse.move(sb.x - 600, sb.y + 200, { steps: 8 })
  await win.mouse.up()
  const wide = await panelW()
  check(wide > 760, `面板应能超过 760px，实际 ${wide}`)
  await shot('5-ai-wide')
  // 拖到超过窗口：最多占满工作区
  const sb2 = await splitter.boundingBox()
  await win.mouse.move(sb2.x + 2, sb2.y + 200)
  await win.mouse.down()
  await win.mouse.move(0, sb2.y + 200, { steps: 8 })
  await win.mouse.up()
  const full = await panelW()
  const ws = await win.$eval('.workspace', (el) => el.getBoundingClientRect().width)
  check(full <= ws && full >= ws - 10, `面板应最多占满工作区：${full} / ${ws}`)
  check(Number(await win.evaluate(() => localStorage.getItem('ui.aiPanelWidth'))) === Math.round(full), '宽度应记在 localStorage')
  await shot('6-ai-full')
  await splitter.dblclick()
  await win.waitForFunction(() => Math.round(document.querySelector('.ai-panel').parentElement.getBoundingClientRect().width) === 400)

  check(errors.length === 0, `页面有报错：\n${errors.join('\n')}`)
  console.log('✅ 全部通过')
} finally {
  await app.close()
  rmSync(tmp, { recursive: true, force: true })
}
