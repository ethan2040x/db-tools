// 端到端验证「全局查找（⌘F）」：node e2e/smoke-find.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：非编辑区按 ⌘F 打开查找栏 → 命中全部高亮、当前项单独高亮、计数 → ↩ / ⇧↩ / ⌘G 切换 → 跨语法高亮片段匹配 →
// 隐藏的标签页和输入框里的文字不算 → 内容变化时自动更新 → 焦点在 SQL 编辑器 / 结果表格时 ⌘F 仍交给它们 → Esc 关闭并清除高亮。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-find-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })
mkdirSync(userData, { recursive: true })
writeFileSync(join(userData, 'connections.json'), JSON.stringify([{ id: 'c1', name: '示例库', type: 'sqlite', filePath: dbFile }]))

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
const shot = async (name) => {
  if (!process.env.FIND_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.FIND_SHOTS, `${name}.png`) })
}

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 900))
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')
const body = '.tab-body:not(.hidden)'
const bar = '[data-testid="find-bar"]'
const input = '[data-testid="find-input"]'
const count = '[data-testid="find-count"]'

/** 当前高亮：全部命中数（不含当前项）、当前项文字 */
const hl = () =>
  win.evaluate(() => ({
    hits: CSS.highlights.get('find-hit')?.size ?? 0,
    current: [...(CSS.highlights.get('find-current') ?? [])].map((r) => r.toString())
  }))
const countText = () => win.textContent(count)

try {
  step('欢迎页按 ⌘F 打开查找栏，命中全部高亮、当前项单独高亮')
  await win.click('.welcome')
  await win.keyboard.press('Meta+f')
  await win.waitForSelector(bar)
  await win.waitForFunction((i) => document.querySelector(i) === document.activeElement, input, { timeout: 2000 })
  await win.keyboard.type('sql')
  await win.waitForFunction((c) => /^1\/\d+$/.test(document.querySelector(c)?.textContent ?? ''), count)
  const total = Number((await countText()).split('/')[1])
  let h = await hl()
  check(total >= 3 && h.hits === total - 1 && h.current.length === 1 && h.current[0].toLowerCase() === 'sql', `高亮不对：${total} ${JSON.stringify(h)}`)
  await shot('1-welcome')

  step('↩ / ⇧↩ / ⌘G 切换当前项')
  await win.press(input, 'Enter')
  await win.waitForSelector(`${count}:text-is("2/${total}")`)
  await win.press(input, 'Shift+Enter')
  await win.press(input, 'Shift+Enter')
  await win.waitForSelector(`${count}:text-is("${total}/${total}")`)
  await win.keyboard.press('Meta+g')
  await win.waitForSelector(`${count}:text-is("1/${total}")`)

  step('无匹配时提示；Esc 关闭并清除高亮，再按 ⌘F 保留上次的关键字')
  await win.fill(input, '绝对不存在的关键字')
  await win.waitForSelector(`${count}:text-is("无匹配")`)
  await win.press(input, 'Escape')
  await win.waitForSelector(bar, { state: 'detached' })
  h = await hl()
  check(h.hits === 0 && h.current.length === 0, '关闭后应清除高亮')
  await win.click('.welcome')
  await win.keyboard.press('Meta+f')
  check((await win.inputValue(input)) === '绝对不存在的关键字', '再次打开应保留上次的关键字')
  await win.press(input, 'Escape')

  step('打开查询页执行查询；编辑器里 ⌘F 交给 CodeMirror，表格里 ⌘F 交给结果搜索')
  await win.click('.tree-row:has(.label:text-is("示例库"))')
  await win.click('.titlebar button:has-text("新建查询")')
  await win.waitForSelector(`${body} .cm-content`)
  await win.click(`${body} .cm-content`)
  await win.keyboard.type('SELECT id, name, city FROM users ORDER BY id LIMIT 30', { delay: 1 })
  await win.keyboard.press('Escape')
  await win.keyboard.press('Meta+Enter')
  await win.waitForSelector(`${body} .results .grid-row`)
  await win.click(`${body} .cm-content`)
  await win.keyboard.press('Meta+f')
  await win.waitForSelector(`${body} .cm-search`)
  check(!(await win.$(bar)), '编辑器里 ⌘F 不应打开全局查找栏')
  await win.keyboard.press('Escape')
  await win.click(`${body} .grid-row .grid-cell:not(.grid-rownum)`)
  await win.keyboard.press('Meta+f')
  check(await win.$eval(`${body} [data-testid="grid-search-input"]`, (el) => el === document.activeElement), '表格里 ⌘F 应聚焦结果搜索框')
  check(!(await win.$(bar)), '表格里 ⌘F 不应打开全局查找栏')

  step('工具栏等其他位置 ⌘F：跨语法高亮片段匹配编辑器里的 SQL，并匹配表格里的文字')
  await win.click(`${body} .statusbar`)
  await win.keyboard.press('Meta+f')
  await win.waitForSelector(bar)
  await win.fill(input, 'name, city from')
  await win.waitForSelector(`${count}:text-is("1/1")`)
  h = await hl()
  check(h.current[0] === 'name, city FROM', `跨片段匹配不对：${JSON.stringify(h)}`)
  await win.fill(input, '杭州')
  // 等防抖后的查找完成（计数不再是上一个关键字的「1/1」）
  await win.waitForFunction((c) => /^1\/\d+$/.test(document.querySelector(c)?.textContent ?? '') && document.querySelector(c).textContent !== '1/1', count)
  const hz = Number((await countText()).split('/')[1])
  check(hz >= 3, `表格里应匹配到杭州：${hz}`)
  await shot('2-query')

  step('输入框里的文字、隐藏标签页里的文字不算；内容变化时自动更新')
  await win.fill(`${body} [data-testid="grid-search-input"]`, '杭州')
  await win.fill(input, '杭州')
  await win.waitForTimeout(400)
  check(Number((await countText()).split('/')[1]) === hz, '搜索框里的文字不应计入')
  await win.click('.titlebar button:has-text("新建查询")')
  await win.waitForSelector(`${body} .cm-content`)
  await win.waitForSelector(`${count}:text-is("无匹配")`)
  await win.click(`${body} .cm-content`)
  await win.keyboard.type('-- 杭州 和 杭州', { delay: 1 })
  await win.waitForSelector(`${count}:text-is("1/2")`)
  await shot('3-live')
  await win.click(input)
  await win.press(input, 'Escape')
  await win.waitForSelector(bar, { state: 'detached' })

  check(errors.length === 0, `页面有报错：\n${errors.join('\n')}`)
  console.log('✅ 全部通过')
} finally {
  await app.close()
  rmSync(tmp, { recursive: true, force: true })
}
