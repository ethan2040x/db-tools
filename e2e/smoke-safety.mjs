// 端到端验证「生产连接保护」：node e2e/smoke-safety.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：新建生产 + 只读 SQLite 连接 → 侧边栏徽标与色条、标签页色条、工具栏「生产 · 只读」→ DELETE 被拒且数据未变 → 表数据页不可编辑；
// 另建一个非只读的生产连接，验证写语句执行前弹出带「生产环境」和连接名的确认框。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-safety-'))
const userData = join(tmp, 'userData')
const roFile = join(tmp, 'prod-ro.sqlite')
const rwFile = join(tmp, 'prod-rw.sqlite')
for (const f of [roFile, rwFile]) execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), f], { stdio: 'ignore' })

const countRows = (file, table) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  } finally {
    db.close()
  }
}

const step = (s) => console.log('▶', s)
// 设置 SAFETY_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.SAFETY_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.SAFETY_SHOTS, `${name}.png`) })
}
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 原生确认框无法用 Playwright 点击：记录弹出的内容，按 __confirm 选择按钮（0 = 确定，1 = 取消）
await app.evaluate(({ dialog }) => {
  globalThis.__confirm = 0
  globalThis.__dialogs = []
  dialog.showMessageBox = async (...args) => {
    const opts = args.find((a) => a && typeof a === 'object' && 'message' in a)
    globalThis.__dialogs.push({ message: opts?.message, detail: opts?.detail })
    return { response: globalThis.__confirm, checkboxChecked: false }
  }
})
const dialogs = () => app.evaluate(() => globalThis.__dialogs)
const clearDialogs = () => app.evaluate(() => (globalThis.__dialogs = []))
const setConfirm = (v) => app.evaluate((_, x) => (globalThis.__confirm = x), v)

const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

async function addSqlite(name, file, { readonly }) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click('.modal .segmented button:text("SQLite")')
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  await win.fill('input[placeholder="/path/to/database.sqlite"]', file)
  const ro = win.locator('.form-row:has(> label:text-is("只读")) input[type="checkbox"]')
  check(!(await ro.isChecked()), '新建连接时「只读」默认不应勾选')
  await win.click('.modal .segmented button:text-is("生产")')
  check(await ro.isChecked(), '环境选「生产」后应自动勾上「只读」')
  if (!readonly) await ro.uncheck()
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

async function runSql(sql) {
  await win.click('.tab-body:not(.hidden) .cm-content')
  await win.keyboard.press('Meta+a')
  await win.keyboard.type(sql, { delay: 2 })
  await win.keyboard.press('Escape')
  await win.click('.tab-body:not(.hidden) .toolbar button:has-text("运行")')
}

// ---------------- 只读的生产连接 ----------------
step('新建「生产 + 只读」的 SQLite 连接')
await addSqlite('生产只读库', roFile, { readonly: true })
const roRow = win.locator('.tree-row:has(.label:text-is("生产只读库"))')
await roRow.locator('.env-badge:text-is("生产")').waitFor()
check((await roRow.locator('.env-readonly').count()) === 1, '侧边栏连接行应显示只读锁')
const rowShadow = await roRow.evaluate((el) => getComputedStyle(el).boxShadow)
check(rowShadow.includes('rgb(229, 72, 77)'), `侧边栏连接行应有红色色条，实际 ${rowShadow}`)
const saved = JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8'))
check(saved[0].env === 'prod' && saved[0].readonly === true, 'connections.json 应保存 env 与 readonly')

step('打开 users 表：标签页色条、「生产 · 只读」徽标、不可编辑')
await roRow.dblclick()
await win.dblclick('.tree-row:has(.label:text-is("users"))')
await win.waitForSelector('.tab-body:not(.hidden) .grid-row')
const tabColor = await win.locator('.tab.active .tab-color').evaluate((el) => getComputedStyle(el).backgroundColor)
check(tabColor === 'rgb(229, 72, 77)', `标签页顶部应有红色色条，实际 ${tabColor}`)
await win.waitForSelector('.tab-body:not(.hidden) .toolbar .prod-badge:has-text("生产 · 只读")')
await win.waitForSelector('.tab-body:not(.hidden) .banner:has-text("只读连接")')
check(await win.locator('.tab-body:not(.hidden) .toolbar .icon-btn[title="新增行"]').isDisabled(), '只读连接的「新增行」应禁用')
check(await win.locator('.tab-body:not(.hidden) .toolbar .icon-btn[title="删除选中行"]').isDisabled(), '只读连接的「删除选中行」应禁用')
await shot('safety-01-table-readonly')

step('查询页执行 DELETE 被拒，数据未变')
const before = countRows(roFile, 'users')
await win.click('.titlebar button:has-text("新建查询")')
await win.waitForSelector('.tab-body:not(.hidden) .cm-content')
await win.waitForSelector('.tab-body:not(.hidden) .toolbar .prod-badge:has-text("生产 · 只读")')
await clearDialogs()
await runSql('DELETE FROM users')
await win.waitForSelector('.tab-body:not(.hidden) .msg-item .error-text:has-text("只读连接")')
check(countRows(roFile, 'users') === before, 'DELETE 不应改变数据')
check((await dialogs()).length === 0, '只读连接上不应弹出确认框（由主进程直接拒绝）')
await shot('safety-02-delete-rejected')

step('混有写语句的多条语句整体不执行；只读查询正常')
await runSql("SELECT 1; UPDATE users SET name = 'x' WHERE id = 1")
await win.waitForSelector('.tab-body:not(.hidden) .msg-item:has(.sql:has-text("UPDATE")) .error-text:has-text("一条都没有执行")')
check(countRows(roFile, 'users') === before, '多语句中的写语句不应执行')
await runSql('SELECT COUNT(*) AS n FROM users')
await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row')

// ---------------- 非只读的生产连接 ----------------
step('非只读的生产连接：写语句执行前确认，文案带「生产环境」和连接名')
await addSqlite('生产读写库', rwFile, { readonly: false })
const rwRow = win.locator('.tree-row:has(.label:text-is("生产读写库"))')
await rwRow.locator('.env-badge:text-is("生产")').waitFor()
check((await rwRow.locator('.env-readonly').count()) === 0, '非只读连接不应显示只读锁')
await rwRow.click()
await win.click('.titlebar button:has-text("新建查询")')
await win.waitForSelector('.tab-body:not(.hidden) .toolbar .prod-badge:text-is("生产")')
await shot('safety-03-prod-rw')
const rwBefore = countRows(rwFile, 'notes')

await setConfirm(1) // 取消
await clearDialogs()
await runSql('DELETE FROM notes WHERE user_id = 1')
await win.waitForTimeout(500)
let shown = await dialogs()
check(shown.length === 1, `应弹出 1 次确认框，实际 ${shown.length}`)
check(/生产环境/.test(shown[0].message) && shown[0].message.includes('生产读写库'), `确认框文案应包含「生产环境」和连接名：${shown[0].message}`)
check(countRows(rwFile, 'notes') === rwBefore, '取消后不应执行')

await setConfirm(0) // 确定
await clearDialogs()
await runSql('DELETE FROM notes WHERE user_id = 1')
await win.waitForSelector('.tab-body:not(.hidden) .msg-item .ok')
check((await dialogs()).length === 1, '确认后执行')
check(countRows(rwFile, 'notes') === rwBefore - 1, '确认后应删除 1 行')

step('非只读生产连接上的只读查询不弹确认框')
await clearDialogs()
await runSql('SELECT COUNT(*) FROM notes')
await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row')
check((await dialogs()).length === 0, '只读查询不应弹确认框')

await app.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ 生产连接保护端到端验证通过，数据目录：${tmp}`)
