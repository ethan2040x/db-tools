// 端到端验证「批量导入连接」：node e2e/smoke-conn-import.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：侧边栏导入按钮 → 保存 YAML 模板 → 选择 YAML：预览（错误项不可勾选、同名提示、提示列表）→
// 同名「覆盖」导入 → 侧边栏出现新连接且能打开 SQLite 并查询 → 文件菜单「导入连接…」→ Navicat .ncx 迁移（密码解密、SSH）→
// 预览里不出现密码明文 → 侧边栏导出按钮导出全部（不含密码，文件仅本人可读写）→ 文件菜单「导出连接…」只导出一个并包含密码 →
// 导出的文件能重新导入（同名改名导入）。
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-connimport-'))
const userData = join(tmp, 'userData')
const dbFile = join(tmp, 'sample.sqlite')
const yamlFile = join(tmp, 'connections.yaml')
const ncxFile = join(tmp, 'navicat.ncx')
const templateFile = join(tmp, 'template.yaml')
const exportAll = join(tmp, 'export-all.yaml')
const exportOne = join(tmp, 'export-one.yaml')
execFileSync(process.execPath, [join(root, 'scripts/make-sample-sqlite.mjs'), dbFile], { stdio: 'ignore' })

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 CONN_IMPORT_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.CONN_IMPORT_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.CONN_IMPORT_SHOTS, `${name}.png`) })
}

// 已有一个同名连接「示例库」（指向不存在的文件），导入时选择覆盖
mkdirSync(userData, { recursive: true })
writeFileSync(join(userData, 'connections.json'), JSON.stringify([{ id: 'old-1', name: '示例库', type: 'sqlite', filePath: '/nonexistent.sqlite' }]))

writeFileSync(
  yamlFile,
  `defaults:
  env: test
connections:
  - name: 示例库
    type: sqlite
    file: ${dbFile}
  - name: 订单库
    type: mysql
    host: 10.0.0.12
    user: app
    password: "yaml-secret-pw"
    database: orders
    ssh:
      host: jump.example.com
      user: deploy
      auth: password
      password: "yaml-ssh-pw"
  - name: 坏的
    type: oracle
    host: x
`
)

const navEnc = (s) => {
  const c = createCipheriv('aes-128-cbc', Buffer.from('libcckeylibcckey'), Buffer.from('libcciv libcciv '))
  return Buffer.concat([c.update(s, 'utf8'), c.final()]).toString('hex').toUpperCase()
}
writeFileSync(
  ncxFile,
  `<?xml version="1.0" encoding="UTF-8"?>
<Connections Ver="1.5">
  <Connection ConnectionName="Navicat-PG" ConnType="POSTGRESQL" Host="pg.internal" Port="5432" Database="report" UserName="reader" Password="${navEnc('nav-secret-pw')}" SavePassword="true" SSH="true" SSH_Host="bastion" SSH_Port="22" SSH_UserName="ops" SSH_AuthenMethod="PASSWORD" SSH_Password="${navEnc('nav-ssh-pw')}"/>
  <Connection ConnectionName="Navicat-Mongo" ConnType="MONGODB" Host="m" Port="27017"/>
</Connections>`
)

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 文件对话框无法点击：按预设返回路径
await app.evaluate(({ dialog, BrowserWindow }, paths) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1400, 900)
  globalThis.__openPath = paths.yaml
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.__openPath] })
  globalThis.__savePath = paths.template
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: globalThis.__savePath })
}, { yaml: yamlFile, template: templateFile })
const win = await app.firstWindow()
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const modal = '.modal.conn-import-modal'

step('侧边栏导入按钮打开对话框，保存 YAML 模板')
await win.click('.sidebar-header .conn-import-btn')
await win.waitForSelector(modal)
await shot('1-choose')
await win.click(`${modal} button:has-text("保存模板")`)
await win.waitForSelector('.toast:has-text("模板已保存")')
check(existsSync(templateFile) && readFileSync(templateFile, 'utf8').includes('connections:'), '模板文件没有写出')

step('选择 YAML 文件：预览 3 项，错误项不可勾选，同名项有提示')
await win.click(`${modal} .conn-import-choose`)
await win.waitForSelector(`${modal} .conn-import-table tbody tr`)
const rows = await win.$$eval(`${modal} .conn-import-table tbody tr`, (trs) =>
  trs.map((tr) => ({ text: tr.textContent, disabled: tr.querySelector('input').disabled, checked: tr.querySelector('input').checked }))
)
check(rows.length === 3, `应预览 3 项，实际 ${rows.length}`)
check(rows[0].text.includes('已有同名') && rows[0].checked, `第 1 项应提示已有同名并默认勾选：${rows[0].text}`)
check(rows[1].text.includes('jump.example.com') && rows[1].text.includes('已包含') && rows[1].checked, `第 2 项预览不对：${rows[1].text}`)
check(rows[2].disabled && rows[2].text.includes('无法导入'), `第 3 项应不可导入：${rows[2].text}`)
const issues = await win.textContent(`${modal} .conn-import-issues`)
check(issues.includes('不支持的类型「oracle」'), `问题列表应说明错误：${issues}`)
const modalText = await win.textContent(modal)
check(!modalText.includes('yaml-secret-pw') && !modalText.includes('yaml-ssh-pw'), '预览里不应出现密码明文')

step('同名选择「覆盖」，导入 2 个连接')
await win.selectOption(`${modal} .conn-import-conflict`, 'overwrite')
await shot('2-yaml-preview')
check((await win.textContent(`${modal} .conn-import-apply`)).includes('导入 2 个连接'), '导入按钮应显示 2 个')
await win.click(`${modal} .conn-import-apply`)
await win.waitForSelector(modal, { state: 'detached' })
await win.waitForSelector('.toast:has-text("新增 1 个，覆盖 1 个")')
await win.waitForSelector('.tree-row:has(.label:text-is("订单库"))')
const saved = JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8'))
check(saved.length === 2, `应共有 2 个连接，实际 ${saved.length}`)
const sample = saved.find((c) => c.name === '示例库')
check(sample.id === 'old-1' && sample.filePath === dbFile && sample.env === 'test', `示例库应被覆盖：${JSON.stringify(sample)}`)
const order = saved.find((c) => c.name === '订单库')
check(order.passwordEnc && order.ssh?.passwordEnc && !JSON.stringify(order).includes('yaml-secret-pw'), '订单库的密码应加密保存')

step('覆盖后的 SQLite 连接能打开并查询')
await win.click('.tree-row:has(.label:text-is("示例库"))')
await win.click('.titlebar button:has-text("新建查询")')
await win.waitForSelector('.tab-body:not(.hidden) .cm-content')
await win.click('.tab-body:not(.hidden) .cm-content')
await win.keyboard.type('SELECT COUNT(*) AS n FROM users', { delay: 1 })
await win.keyboard.press('Escape')
await win.keyboard.press('Meta+Enter')
await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row')

step('文件菜单「导入连接…」→ Navicat .ncx：解密密码、导入 SSH，不支持的类型不可勾选')
await app.evaluate(({ Menu }, p) => {
  globalThis.__openPath = p
  const item = Menu.getApplicationMenu().items.find((m) => m.label === '文件').submenu.items.find((i) => i.label === '导入连接…')
  item.click()
}, ncxFile)
await win.waitForSelector(modal)
await win.click(`${modal} .conn-import-choose`)
await win.waitForSelector(`${modal} .conn-import-table tbody tr`)
const navRows = await win.$$eval(`${modal} .conn-import-table tbody tr`, (trs) => trs.map((tr) => ({ text: tr.textContent, disabled: tr.querySelector('input').disabled })))
check(navRows.length === 2, `应预览 2 项，实际 ${navRows.length}`)
check(navRows[0].text.includes('PostgreSQL') && navRows[0].text.includes('ops@bastion') && navRows[0].text.includes('已包含'), `Navicat-PG 预览不对：${navRows[0].text}`)
check(navRows[1].disabled && (await win.textContent(`${modal} .conn-import-issues`)).includes('暂不支持 MongoDB'), 'MongoDB 应不可导入')
check(!(await win.textContent(modal)).includes('nav-secret-pw'), '预览里不应出现 Navicat 密码明文')
await shot('3-navicat-preview')
await win.click(`${modal} .conn-import-apply`)
await win.waitForSelector(modal, { state: 'detached' })
await win.waitForSelector('.tree-row:has(.label:text-is("Navicat-PG"))')
const pg = JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8')).find((c) => c.name === 'Navicat-PG')
check(pg && pg.type === 'postgres' && pg.passwordEnc && pg.ssh?.enabled && pg.ssh.passwordEnc && pg.ssh.port === 22, `Navicat-PG 保存不对：${JSON.stringify(pg)}`)

step('侧边栏导出按钮：默认全选、不含密码，导出文件仅本人可读写')
const exportModal = '.modal.conn-export-modal'
await app.evaluate((_, p) => (globalThis.__savePath = p), exportAll)
await win.click('.sidebar-header .conn-export-btn')
await win.waitForSelector(exportModal)
const expRows = await win.$$eval(`${exportModal} tbody tr`, (trs) => trs.map((tr) => ({ text: tr.textContent, checked: tr.querySelector('input').checked })))
check(expRows.length === 3 && expRows.every((r) => r.checked), `导出列表应有 3 个且默认全选：${JSON.stringify(expRows)}`)
check(!(await win.isChecked(`${exportModal} .conn-export-passwords`)), '默认不应包含密码')
await shot('4-export')
await win.click(`${exportModal} .conn-export-apply`)
await win.waitForSelector(exportModal, { state: 'detached' })
await win.waitForSelector('.toast:has-text("已导出 3 个连接")')
const allText = readFileSync(exportAll, 'utf8')
check(['示例库', '订单库', 'Navicat-PG', 'jump.example.com'].every((s) => allText.includes(s)), `导出文件缺少连接：\n${allText}`)
check(!/secret|ssh-pw/.test(allText) && !/^\s*password:/m.test(allText), `不含密码的导出文件里出现了密码：\n${allText}`)
check((statSync(exportAll).mode & 0o777) === 0o600, `导出文件权限应为 600，实际 ${(statSync(exportAll).mode & 0o777).toString(8)}`)

step('文件菜单「导出连接…」：只勾选订单库，包含密码')
await app.evaluate(({ Menu }, p) => {
  globalThis.__savePath = p
  Menu.getApplicationMenu().items.find((m) => m.label === '文件').submenu.items.find((i) => i.label === '导出连接…').click()
}, exportOne)
await win.waitForSelector(exportModal)
await win.click(`${exportModal} thead input[type=checkbox]`)
check((await win.textContent(`${exportModal} .conn-export-apply`)).includes('导出 0 个'), '取消全选后应为 0 个')
await win.click(`${exportModal} tbody tr:has(td:text-is("订单库")) input`)
await win.check(`${exportModal} .conn-export-passwords`)
await win.waitForSelector(`${exportModal} .warn-text:has-text("明文")`)
await win.click(`${exportModal} .conn-export-apply`)
await win.waitForSelector('.toast:has-text("已导出 1 个连接")')
const oneText = readFileSync(exportOne, 'utf8')
check(oneText.includes('订单库') && !oneText.includes('示例库') && oneText.includes('yaml-secret-pw') && oneText.includes('yaml-ssh-pw'), `只导出订单库且含密码：\n${oneText}`)

step('导出的文件能重新导入：同名改名后作为新连接导入')
await app.evaluate((_, p) => (globalThis.__openPath = p), exportAll)
await win.click('.sidebar-header .conn-import-btn')
await win.waitForSelector(modal)
await win.click(`${modal} .conn-import-choose`)
await win.waitForSelector(`${modal} .conn-import-table tbody tr`)
const reRows = await win.$$eval(`${modal} .conn-import-table tbody tr`, (trs) => trs.map((tr) => ({ text: tr.textContent, disabled: tr.querySelector('input').disabled })))
check(reRows.length === 3 && reRows.every((r) => !r.disabled && r.text.includes('已有同名')), `重新导入预览不对：${JSON.stringify(reRows)}`)
await win.selectOption(`${modal} .conn-import-conflict`, 'rename')
await win.click(`${modal} .conn-import-apply`)
await win.waitForSelector('.toast:has-text("新增 3 个")')
const after = JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8'))
const copy = after.find((c) => c.name === '示例库 (2)')
check(after.length === 6 && copy?.filePath === dbFile && copy.env === 'test', `改名导入不对：${JSON.stringify(after.map((c) => c.name))}`)
const pgCopy = after.find((c) => c.name === 'Navicat-PG (2)')
check(pgCopy?.ssh?.enabled && pgCopy.ssh.host === 'bastion' && !pgCopy.passwordEnc, `Navicat-PG (2) 应保留 SSH、没有密码：${JSON.stringify(pgCopy)}`)

check(errors.length === 0, `页面有报错：\n${errors.join('\n')}`)
await app.close()
rmSync(tmp, { recursive: true, force: true })
console.log('✔ 批量导入 / 导出连接端到端验证通过')
