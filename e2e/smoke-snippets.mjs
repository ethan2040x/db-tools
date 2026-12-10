// 端到端验证「SQL 收藏夹」：node e2e/smoke-snippets.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：工具栏「收藏」存下当前 SQL → 收藏页签搜索（名称 / 标签 / SQL，多词）→ 单击插入编辑器 →
// 历史条目「加入收藏」→ 重命名改标签 → 双击在新查询页打开 → 别的连接下标出原连接名 → 重启后仍在 → 删除（先取消再确认）。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-snippets-'))
const userData = join(tmp, 'userData')
const fileA = join(tmp, 'a.sqlite')
const fileB = join(tmp, 'b.sqlite')
for (const f of [fileA, fileB]) execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), f], { stdio: 'ignore' })
const snippetsFile = join(userData, 'snippets.json')
const readSnippets = () => JSON.parse(readFileSync(snippetsFile, 'utf8'))

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 SNIPPETS_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.SNIPPETS_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.SNIPPETS_SHOTS, `${name}.png`) })
}

async function launch() {
  const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
  // 原生确认框无法用 Playwright 点击：记录弹出的内容，按 __confirm 选择按钮（0 = 确定，1 = 取消）
  await app.evaluate(({ dialog }) => {
    globalThis.__confirm = 0
    globalThis.__dialogs = []
    dialog.showMessageBox = async (...args) => {
      const opts = args.find((a) => a && typeof a === 'object' && 'message' in a)
      globalThis.__dialogs.push({ message: opts?.message })
      return { response: globalThis.__confirm, checkboxChecked: false }
    }
  })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await win.waitForSelector('.titlebar')
  return { app, win }
}

let { app, win } = await launch()
const setConfirm = (v) => app.evaluate((_, x) => (globalThis.__confirm = x), v)
const dialogs = () => app.evaluate(() => globalThis.__dialogs)

const body = '.tab-body:not(.hidden)'
const editorText = () => win.locator(`${body} .cm-content`).innerText()
const panel = `${body} .lib-panel`

async function addSqlite(name, file) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click('.modal .segmented button:text("SQLite")')
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  await win.fill('input[placeholder="/path/to/database.sqlite"]', file)
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

async function newQuery(connName) {
  await win.click(`.tree-row:has(.label:text-is("${connName}"))`)
  await win.click('.titlebar button:has-text("新建查询")')
  await win.waitForSelector(`${body} .cm-content`)
}

async function setEditor(sql) {
  await win.click(`${body} .cm-content`)
  await win.keyboard.press('Meta+a')
  await win.keyboard.press('Backspace')
  if (sql) await win.keyboard.type(sql, { delay: 2 })
  await win.keyboard.press('Escape')
}

async function openSnippets() {
  if (!(await win.locator(panel).count())) await win.click(`${body} .toolbar .lib-toggle`)
  await win.click(`${panel} .segmented button:text-is("收藏")`)
}

const items = () => win.locator(`${panel} .snippet-item`)

async function fillDialog(name, tags) {
  await win.waitForSelector('.modal.snippet-dialog')
  await win.fill('.snippet-dialog input[placeholder^="例如"]', name)
  if (tags !== undefined) await win.fill('.snippet-dialog input[placeholder^="可选"]', tags)
  await win.click('.snippet-dialog .modal-foot button:text("保存")')
  await win.waitForSelector('.modal.snippet-dialog', { state: 'detached' })
}

// ---------------- 收藏一条查询 ----------------
step('新建 SQLite 连接，运行一条查询（产生历史）')
await addSqlite('示例库', fileA)
await newQuery('示例库')
const SQL = 'SELECT name FROM users WHERE id = 1'
await setEditor(SQL)
await win.click(`${body} .toolbar button:has-text("运行")`)
await win.waitForSelector(`${body} .results .grid-row`)

const conns = JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8'))
const connA = conns.find((c) => c.name === '示例库').id
step('工具栏「收藏」存下当前 SQL，填名称和标签')
await win.click(`${body} .toolbar button:has-text("收藏")`)
await win.waitForSelector('.snippet-dialog .snippet-preview')
check((await win.locator('.snippet-dialog .snippet-preview').innerText()).includes(SQL), '表单里应预览将要收藏的 SQL')
check(
  (await win.locator('.snippet-dialog input[placeholder^="例如"]').inputValue()) === SQL,
  '名称应默认取 SQL 第一行'
)
await win.fill('.snippet-dialog input[placeholder^="可选"]', '报表, 用户')
await shot('snippets-01-dialog')
await fillDialog('用户名查询', '报表, 用户')
let saved = readSnippets()
check(saved.length === 1, `snippets.json 应有 1 条，实际 ${saved.length}`)
check(saved[0].name === '用户名查询' && saved[0].sql === SQL, 'snippets.json 名称或 SQL 不对')
check(JSON.stringify(saved[0].tags) === '["报表","用户"]', `标签不对：${JSON.stringify(saved[0].tags)}`)
check(saved[0].connectionId === connA && saved[0].database === 'main', `应绑定当前连接和库：${saved[0].connectionId} / ${saved[0].database}`)
check((statSync(snippetsFile).mode & 0o777) === 0o600, 'snippets.json 权限应为 600')

// ---------------- 搜索、插入编辑器 ----------------
step('收藏页签：按名称 / 标签 / SQL 搜索')
await setEditor('')
await openSnippets()
check((await items().count()) === 1, '收藏页签应有 1 条')
const search = `${panel} .lib-search input`
for (const q of ['用户名', '报表', 'WHERE ID', '报表 users']) {
  await win.fill(search, q)
  check((await items().count()) === 1, `搜索「${q}」应命中`)
}
await win.fill(search, '报表 orders')
await win.waitForSelector(`${panel} .lib-empty:has-text("没有匹配")`)
check((await items().count()) === 0, '多个词时每个词都要命中')
await win.fill(search, '用户名')

step('单击插入编辑器')
await items().first().click()
await win.waitForSelector(panel, { state: 'detached' })
check((await editorText()).includes(SQL), `编辑器应插入收藏的 SQL，实际：${await editorText()}`)

// ---------------- 历史条目加入收藏 ----------------
step('历史条目上的「加入收藏」')
await win.click(`${body} .toolbar .lib-toggle`)
await win.click(`${panel} .segmented button:text-is("历史")`)
const hist = win.locator(`${panel} .history-item`).first()
await hist.hover()
await hist.locator('.lib-action[title="加入收藏"]').click()
await fillDialog('来自历史', '')
check(readSnippets().length === 2, '历史加入收藏后应有 2 条')
await openSnippets()
await win.fill(search, '')
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${panel} .snippet-item`)

step('重命名、改标签')
const target = win.locator(`${panel} .snippet-item:has(.snippet-title:text-is("用户名查询"))`)
await target.hover()
await target.locator('.lib-action[title^="重命名"]').click()
await fillDialog('用户名查询（改）', '常用')
await win.waitForSelector(`${panel} .snippet-title:text-is("用户名查询（改）")`)
saved = readSnippets()
const renamed = saved.find((s) => s.name === '用户名查询（改）')
check(renamed && JSON.stringify(renamed.tags) === '["常用"]' && renamed.sql === SQL, '重命名或改标签没有保存')
check(saved.length === 2, '重命名不应新增条目')

step('双击在新查询页打开')
const tabsBefore = await win.locator('.tab').count()
await win.locator(`${panel} .snippet-item:has(.snippet-title:text-is("用户名查询（改）"))`).dblclick()
await win.waitForFunction((n) => document.querySelectorAll('.tab').length === n + 1, tabsBefore)
await win.waitForSelector('.tab.active:has-text("用户名查询（改）")')
await win.waitForFunction(
  (sql) => document.querySelector('.tab-body:not(.hidden) .cm-content')?.textContent?.includes(sql),
  SQL
)

step('另一个连接下仍然可见，并标出原连接名')
await addSqlite('另一个库', fileB)
await newQuery('另一个库')
await openSnippets()
await win.waitForSelector(`${panel} .snippet-item:has(.snippet-title:text-is("用户名查询（改）")) .snippet-conn:has-text("来自 示例库")`)
await win.locator(`${panel} .snippet-item`).first().hover()
await shot('snippets-02-panel')
await win.keyboard.press('Escape')
await win.waitForSelector(panel, { state: 'detached' })

// ---------------- 重启后仍在，删除 ----------------
step('重启后收藏仍在')
await app.close()
;({ app, win } = await launch())
await newQuery('示例库')
await openSnippets()
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${panel} .snippet-item`)

step('删除要确认：取消时不删，确认后删除')
const del = async () => {
  const row = win.locator(`${panel} .snippet-item:has(.snippet-title:text-is("来自历史"))`)
  await row.hover()
  await row.locator('.lib-action[title="删除"]').click()
}
await setConfirm(1)
await del()
await win.waitForTimeout(400)
check((await dialogs()).some((d) => d.message.includes('来自历史')), '删除前应弹出确认框')
check(readSnippets().length === 2, '取消后不应删除')
await setConfirm(0)
await del()
await win.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, `${panel} .snippet-item`)
saved = readSnippets()
check(saved.length === 1 && saved[0].name === '用户名查询（改）', '确认后应只剩 1 条')

await app.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ SQL 收藏夹端到端验证通过，数据目录：${tmp}`)
