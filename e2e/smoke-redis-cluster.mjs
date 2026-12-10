// 端到端验证「Redis Cluster / Sentinel」的连接对话框：node e2e/smoke-redis-cluster.mjs（需先 npx electron-vite build；不依赖 docker）
// 覆盖：Redis 的部署模式切换（单机 / Cluster / Sentinel）各自显示的输入项；Cluster / Sentinel 下 SSH 隧道被禁用并说明原因；
// 节点连不上时测试连接提示检查「地址映射」；保存后的字段、哨兵密码加密且不出现明文；编辑时哨兵密码留空表示不修改。
// 集群的实际读写由 tests/redis-cluster.test.ts 在 docker 的 redis-cluster / redis-sentinel profile 上覆盖。
import { _electron as electron } from 'playwright'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-redis-cluster-'))
const userData = join(tmp, 'userData')
const SENTINEL_SECRET = 'e2e10-sentinel-secret'

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
// 设置 REDIS_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.REDIS_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.REDIS_SHOTS, `${name}.png`) })
}

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 原生右键菜单无法用 Playwright 点击：替换成按 __pick 选择菜单项
await app.evaluate(({ Menu }) => {
  globalThis.__pick = null
  Menu.prototype.popup = function (opts) {
    const item = this.items.find((i) => i.label === globalThis.__pick)
    if (item && item.enabled !== false) item.click()
    opts?.callback?.()
  }
})
const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const row = (label) => win.locator(`.modal .form-row:has(> label:text-is("${label}"))`)
const modeButton = (label) => row('部署模式').locator(`button:text-is("${label}")`)
const sshBox = () => row('SSH 隧道').locator('input[type="checkbox"]')
const foot = () => win.locator('.modal-foot')
const saved = () => JSON.parse(readFileSync(join(userData, 'connections.json'), 'utf8'))

async function newRedis(name) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click('.modal .segmented button:text("Redis")')
  await win.fill('input[placeholder="例如：本地开发库"]', name)
}
const save = async () => {
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}

// ---------------- 部署模式与输入项 ----------------
step('Redis 默认是单机模式：显示主机，提示里不再说“暂不支持 Cluster 和 Sentinel”')
await newRedis('集群')
check(await modeButton('单机 / 主从').evaluate((b) => b.classList.contains('on')), '默认应为单机 / 主从')
check((await row('主机').count()) === 1 && (await row('节点').count()) === 0, '单机模式应显示主机，不显示节点')
const hint = await win.locator('.modal').innerText()
check(!hint.includes('暂不支持 Cluster') && hint.includes('部署模式'), `HOST_HINT 应更新：${hint}`)
check(!(await sshBox().isDisabled()), '单机模式下 SSH 隧道可用')

step('切到 Cluster：显示节点和地址映射，隐藏主机和默认数据库，SSH 隧道禁用并说明')
await modeButton('Cluster').click()
check((await row('主机').count()) === 0 && (await row('默认数据库').count()) === 0, 'Cluster 下不应显示主机和默认数据库')
check((await row('节点').count()) === 1 && (await row('地址映射').count()) === 1, 'Cluster 下应显示节点和地址映射')
check(await sshBox().isDisabled(), 'Cluster 下 SSH 隧道应禁用')
check((await row('SSH 隧道').innerText()).includes('Cluster 模式不支持 SSH 隧道'), 'Cluster 下应说明为什么不支持 SSH 隧道')
await row('节点').locator('textarea').fill('127.0.0.1:1\n\n127.0.0.1:2 ')
await row('地址映射').locator('textarea').fill('10.0.1.2:6379=127.0.0.1:17001')
await shot('redis-cluster-01-dialog')

step('节点连不上：测试连接提示检查地址映射')
await foot().locator('button:has-text("测试连接")').click()
await win.waitForSelector('.modal-foot:has-text("无法连接到 Redis Cluster 的节点")', { timeout: 20000 })
check((await foot().innerText()).includes('地址映射'), '连不上节点时应提示检查「地址映射」')
await shot('redis-cluster-02-test-failed')

step('保存 Cluster 连接：节点、地址映射按行保存，不写 SSH 和库号')
await save()
const cluster = saved().find((c) => c.name === '集群')
check(cluster?.redisMode === 'cluster', `应保存 redisMode：${JSON.stringify(cluster)}`)
check(JSON.stringify(cluster.nodes) === '["127.0.0.1:1","127.0.0.1:2"]', `节点应按行保存并去掉空行：${JSON.stringify(cluster.nodes)}`)
check(JSON.stringify(cluster.natMap) === '["10.0.1.2:6379=127.0.0.1:17001"]', `地址映射应保存：${JSON.stringify(cluster.natMap)}`)
check(!cluster.ssh && !cluster.sentinels && !cluster.masterName && !cluster.database, `Cluster 连接不应带 SSH / 哨兵 / 库号：${JSON.stringify(cluster)}`)

// ---------------- Sentinel ----------------
step('先勾上 SSH 隧道，再切到 Sentinel：SSH 隧道变为禁用且不勾选')
await newRedis('哨兵')
await sshBox().check()
await row('跳板机').locator('input').nth(0).fill('bastion.example.com')
await modeButton('Sentinel').click()
check(await sshBox().isDisabled(), 'Sentinel 下 SSH 隧道应禁用')
check(!(await sshBox().isChecked()), 'Sentinel 下 SSH 隧道应显示为未勾选')
check((await row('跳板机').count()) === 0, 'Sentinel 下不应显示跳板机配置')
check((await row('SSH 隧道').innerText()).includes('Sentinel 模式不支持 SSH 隧道'), 'Sentinel 下应说明为什么不支持 SSH 隧道')
check((await row('默认数据库').count()) === 1 && (await row('主机').count()) === 0, 'Sentinel 下显示默认数据库，不显示主机')
await row('哨兵').locator('textarea').fill('127.0.0.1:1')
await row('主节点名称').locator('input').fill('mymaster')
await row('哨兵密码').locator('input').fill(SENTINEL_SECRET)
await row('默认数据库').locator('input').fill('2')
await shot('redis-cluster-03-sentinel')

step('哨兵连不上：测试连接给出中文原因')
await foot().locator('button:has-text("测试连接")').click()
await win.waitForSelector('.modal-foot:has-text("哨兵都连不上")', { timeout: 20000 })
check((await foot().innerText()).includes('mymaster'), '应带上主节点名称')

step('保存 Sentinel 连接：哨兵密码加密保存，SSH 不启用')
await save()
const raw = readFileSync(join(userData, 'connections.json'), 'utf8')
const sentinel = saved().find((c) => c.name === '哨兵')
check(sentinel?.redisMode === 'sentinel' && sentinel.masterName === 'mymaster' && sentinel.database === '2', `Sentinel 字段应保存：${JSON.stringify(sentinel)}`)
check(JSON.stringify(sentinel.sentinels) === '["127.0.0.1:1"]', `哨兵地址应保存：${JSON.stringify(sentinel.sentinels)}`)
check(!!sentinel.sentinelPasswordEnc && !raw.includes(SENTINEL_SECRET), '哨兵密码应加密保存，文件里不应出现明文')
check(sentinel.ssh?.enabled === false, `Sentinel 连接的 SSH 隧道应保存为未启用：${JSON.stringify(sentinel.ssh)}`)
const enc = sentinel.sentinelPasswordEnc

step('编辑 Sentinel 连接：字段回填，哨兵密码显示“已保存”，留空保存不修改')
await app.evaluate(() => (globalThis.__pick = '编辑连接…'))
await win.locator('.tree-row:has(.label:text-is("哨兵"))').click({ button: 'right' })
await win.waitForSelector('.modal-head:text("编辑连接")')
// 对话框打开后由 effect 用这条连接的信息重置表单（第一帧可能还是上次的输入）
await win.waitForTimeout(200)
check(await modeButton('Sentinel').evaluate((b) => b.classList.contains('on')), '编辑时应回到 Sentinel 模式')
check((await row('哨兵').locator('textarea').inputValue()) === '127.0.0.1:1', '哨兵地址应回填')
check((await row('主节点名称').locator('input').inputValue()) === 'mymaster', '主节点名称应回填')
check((await row('哨兵密码').locator('input').getAttribute('placeholder')) === '已保存（留空则不修改）', '哨兵密码应显示已保存')
const shownPw = await row('哨兵密码').locator('input').inputValue()
check(shownPw === '', `界面不应拿到哨兵密码明文：${shownPw}`)
await save()
check(saved().find((c) => c.name === '哨兵')?.sentinelPasswordEnc === enc, '留空保存后哨兵密码应保持不变')

step('切回单机：主机、SSH 隧道恢复可用')
await newRedis('单机')
await modeButton('Cluster').click()
await modeButton('单机 / 主从').click()
check((await row('主机').count()) === 1 && !(await sshBox().isDisabled()), '切回单机后应显示主机且 SSH 隧道可用')
await win.click('.modal-foot button:text("取消")')
await win.waitForSelector('.modal', { state: 'detached' })

await app.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ Redis Cluster / Sentinel 连接对话框端到端验证通过，数据目录：${tmp}`)
