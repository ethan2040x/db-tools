// 端到端验证「运行选中 SQL」：node e2e/smoke-run-selection.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：无选区 ⌘↩ 运行全部 → 选中一条后按钮变为「运行选中」、点按钮只运行选中内容且选区保留 →
// 有选区时 ⇧⌘↩ 也只运行选中内容 → 右键菜单：选区内右键保留选区并可「运行全部」，
// 选区外右键把光标移到点击处、「运行当前语句」运行点击处那条。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-runsel-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 原生右键菜单无法用 Playwright 点击：替换 popup，记录菜单项并按预设标签“点击”
await app.evaluate(({ Menu, BrowserWindow }) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1400, 900)
  globalThis.__menuPick = null
  globalThis.__menuItems = []
  Menu.prototype.popup = function (opts) {
    globalThis.__menuItems = this.items.map((i) => ({ label: i.label, enabled: i.enabled, type: i.type }))
    const pick = this.items.find((i) => i.label === globalThis.__menuPick)
    if (pick && pick.enabled) pick.click()
    opts?.callback?.()
  }
})
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const body = '.tab-body:not(.hidden)'
const runBtn = `${body} .toolbar button.btn.primary`

/** 等执行结束后，回到「信息」页签读取每条执行过的语句 */
async function executed() {
  await win.waitForSelector(`${body} .results .msg-item, ${body} .results .grid-row`)
  await win.waitForFunction((b) => !document.querySelector(`${b} .results .spin`), body)
  await win.click(`${body} .results-tabs .rtab:text-is("信息")`)
  return win.$$eval(`${body} .msg-item .sql`, (els) => els.map((e) => e.textContent.trim()))
}

/** 选中第 n 行（从 1 开始）整行 */
async function selectLine(n) {
  await win.click(`${body} .cm-content`)
  await win.keyboard.press('Meta+ArrowUp')
  for (let i = 1; i < n; i++) await win.keyboard.press('ArrowDown')
  await win.keyboard.press('Meta+ArrowLeft')
  await win.keyboard.press('Shift+Meta+ArrowRight')
}

/** 在第 n 行（从 1 开始）文字上右键，选择 label 对应的菜单项，返回菜单项列表 */
async function contextMenu(n, label) {
  await app.evaluate((_e, l) => (globalThis.__menuPick = l), label)
  const line = (await win.$$(`${body} .cm-line`))[n - 1]
  const box = await line.boundingBox()
  await win.mouse.click(box.x + 20, box.y + box.height / 2, { button: 'right' })
  return app.evaluate(() => globalThis.__menuItems)
}

const SQL = ['SELECT 1 AS a;', 'SELECT 2 AS b;', 'SELECT 3 AS c;']

step('新建 SQLite 连接与查询页，输入三条语句')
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
await win.click(`${body} .cm-content`)
await win.keyboard.type(SQL.join('\n'), { delay: 1 })
await win.keyboard.press('Escape') // 关闭补全

step('无选区：按钮文案为「运行」，⌘↩ 运行全部三条')
check((await win.textContent(runBtn)).trim() === '运行', `无选区时按钮应为「运行」，实际：${await win.textContent(runBtn)}`)
await win.keyboard.press('Meta+Enter')
let ran = await executed()
check(ran.length === 3, `应执行 3 条，实际：${JSON.stringify(ran)}`)

step('选中第 2 行：按钮变为「运行选中」，点击只执行选中的那条，选区保留')
await selectLine(2)
await win.waitForFunction((s) => document.querySelector(s)?.textContent.trim() === '运行选中', runBtn)
await win.click(runBtn)
ran = await executed()
check(ran.length === 1 && ran[0] === 'SELECT 2 AS b', `应只执行第 2 条，实际：${JSON.stringify(ran)}`)
check((await win.textContent(runBtn)).trim() === '运行选中', '点击运行后选区应保留')

step('有选区时 ⇧⌘↩ 也只执行选中内容')
await selectLine(3)
await win.keyboard.press('Shift+Meta+Enter')
ran = await executed()
check(ran.length === 1 && ran[0] === 'SELECT 3 AS c', `⇧⌘↩ 应执行选中的第 3 条，实际：${JSON.stringify(ran)}`)

step('选区内右键：菜单有「运行选中内容」，选「运行全部」执行三条，选区保留')
await selectLine(1)
let items = await contextMenu(1, '运行全部')
const labels = items.filter((i) => i.type !== 'separator').map((i) => i.label)
check(labels.includes('运行选中内容'), `选区内右键应有「运行选中内容」，实际：${JSON.stringify(labels)}`)
check(labels.includes('拷贝') && labels.includes('粘贴'), `右键菜单应包含拷贝 / 粘贴，实际：${JSON.stringify(labels)}`)
ran = await executed()
check(ran.length === 3, `「运行全部」应执行 3 条，实际：${JSON.stringify(ran)}`)
check((await win.textContent(runBtn)).trim() === '运行选中', '选区内右键后选区应保留')

step('选区内右键选「运行选中内容」')
await contextMenu(1, '运行选中内容')
ran = await executed()
check(ran.length === 1 && ran[0] === 'SELECT 1 AS a', `应只执行第 1 条，实际：${JSON.stringify(ran)}`)

step('选区外右键：选区取消、光标移到点击处，「运行当前语句」执行点击处那条')
items = await contextMenu(3, '运行当前语句')
check(!items.some((i) => i.label === '运行选中内容'), '选区外右键不应出现「运行选中内容」')
ran = await executed()
check(ran.length === 1 && ran[0] === 'SELECT 3 AS c', `应执行第 3 条，实际：${JSON.stringify(ran)}`)
check((await win.textContent(runBtn)).trim() === '运行', '选区外右键后选区应取消')

check(errors.length === 0, `页面有报错：\n${errors.join('\n')}`)
await app.close()
rmSync(tmp, { recursive: true, force: true })
console.log('✔ 运行选中 SQL 端到端验证通过')
