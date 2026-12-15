// 端到端验证「AI 助手停靠位置」：node e2e/smoke-ai-dock.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// 覆盖：标题栏布局按钮的菜单（当前位置打勾）→ 停靠到底部（面板在编辑区下方、拖动分隔条调高度）→ 停靠到左侧（面板在编辑区左边、往右拖变宽）→
// 切换过程中输入框内容不丢 → 菜单栏「视图 → AI 助手位置 → 右侧」→ 重启后记住位置。
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-aidock-'))
const userData = join(tmp, 'userData')

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const errors = []
// 设置 AI_DOCK_SHOTS=<目录> 时保存截图
const shot = async (win, name) => {
  if (!process.env.AI_DOCK_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.AI_DOCK_SHOTS, `${name}.png`) })
}

async function launch() {
  const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
  // 原生菜单无法用 Playwright 点击：替换 popup，记录菜单项并按预设标签“点击”
  await app.evaluate(({ Menu, BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1400, 900)
    globalThis.__menuPick = null
    globalThis.__menuItems = []
    Menu.prototype.popup = function (opts) {
      globalThis.__menuItems = this.items.map((i) => ({ label: i.label, checked: i.checked, type: i.type }))
      const pick = this.items.find((i) => i.label === globalThis.__menuPick)
      if (pick && pick.enabled) pick.click()
      opts?.callback?.()
    }
  })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await win.waitForSelector('.titlebar')
  return { app, win }
}

const rect = (win, sel) => win.$eval(sel, (el) => el.getBoundingClientRect().toJSON())

async function pickDock(app, win, label) {
  await app.evaluate((_e, l) => (globalThis.__menuPick = l), label)
  await win.click('[data-testid="ai-dock-btn"]')
  return app.evaluate(() => globalThis.__menuItems)
}

async function drag(win, sel, dx, dy) {
  const b = await (await win.$(sel)).boundingBox()
  const x = b.x + b.width / 2
  const y = b.y + b.height / 2
  await win.mouse.move(x, y)
  await win.mouse.down()
  await win.mouse.move(x + dx, y + dy, { steps: 6 })
  await win.mouse.up()
}

let { app, win } = await launch()
try {
  step('默认停靠在右侧；菜单里「右侧」打勾')
  await win.waitForSelector('.workspace.dock-right .ai-panel')
  await win.fill('.ai-input-box textarea', '还没发出去的问题')
  const items = await pickDock(app, win, null)
  check(items.length === 3 && items.every((i) => i.type === 'checkbox'), `菜单项不对：${JSON.stringify(items)}`)
  check(items.find((i) => i.checked)?.label === '停靠在右侧', `应勾选右侧：${JSON.stringify(items)}`)

  step('停靠到底部：面板在编辑区下方，拖动分隔条调整高度')
  await pickDock(app, win, '停靠在底部')
  await win.waitForSelector('.workspace.dock-bottom .ai-panel')
  let center = await rect(win, '.workspace > .center')
  let dock = await rect(win, '.workspace > .ai-dock')
  check(dock.top >= center.bottom - 1 && Math.abs(dock.width - center.width) < 2, `底部布局不对：center=${JSON.stringify(center)} dock=${JSON.stringify(dock)}`)
  check(Math.round(dock.height) === 320, `默认高度应为 320，实际 ${dock.height}`)
  check((await win.inputValue('.ai-input-box textarea')) === '还没发出去的问题', '切换位置后输入框内容不应丢失')
  await drag(win, '.workspace > .ai-splitter', 0, -150)
  dock = await rect(win, '.workspace > .ai-dock')
  check(dock.height > 450, `往上拖应变高，实际 ${dock.height}`)
  check(Number(await win.evaluate(() => localStorage.getItem('ui.aiPanelHeight'))) === Math.round(dock.height), '高度应被记住')
  await shot(win, '1-bottom')

  step('停靠到左侧：面板在编辑区左边，往右拖变宽')
  const items2 = await pickDock(app, win, '停靠在左侧')
  check(items2.find((i) => i.checked)?.label === '停靠在底部', '菜单应勾选当前位置（底部）')
  await win.waitForSelector('.workspace.dock-left .ai-panel')
  center = await rect(win, '.workspace > .center')
  dock = await rect(win, '.workspace > .ai-dock')
  check(dock.right <= center.left + 6, `左侧布局不对：center=${JSON.stringify(center)} dock=${JSON.stringify(dock)}`)
  const w0 = dock.width
  await drag(win, '.workspace > .ai-splitter', 200, 0)
  dock = await rect(win, '.workspace > .ai-dock')
  check(dock.width > w0 + 150, `往右拖应变宽：${w0} → ${dock.width}`)
  const wLeft = dock.width
  check((await win.inputValue('.ai-input-box textarea')) === '还没发出去的问题', '切换位置后输入框内容不应丢失')
  await shot(win, '2-left')

  step('菜单栏「视图 → AI 助手位置 → 右侧」；关闭面板后切换位置会重新打开')
  await win.click('.ai-header .icon-btn[title^="关闭"]')
  await win.waitForSelector('.ai-panel', { state: 'detached' })
  await app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu().items.find((i) => i.label === '视图')
    const pos = view.submenu.items.find((i) => i.label === 'AI 助手位置')
    pos.submenu.items.find((i) => i.label === '右侧').click()
  })
  await win.waitForSelector('.workspace.dock-right .ai-panel')
  center = await rect(win, '.workspace > .center')
  dock = await rect(win, '.workspace > .ai-dock')
  check(dock.left >= center.right - 6, '应回到右侧')
  check(Math.abs(dock.width - wLeft) < 2, `左右应共用宽度：${wLeft} / ${dock.width}`)

  step('重启后记住位置')
  await pickDock(app, win, '停靠在底部')
  await win.waitForSelector('.workspace.dock-bottom')
  await app.close()
  ;({ app, win } = await launch())
  await win.waitForSelector('.workspace.dock-bottom .ai-panel')
  dock = await rect(win, '.workspace > .ai-dock')
  check(dock.height > 450, `重启后应记住高度，实际 ${dock.height}`)

  check(errors.length === 0, `页面有报错：\n${errors.join('\n')}`)
  console.log('✅ 全部通过')
} finally {
  await app.close()
  rmSync(tmp, { recursive: true, force: true })
}
