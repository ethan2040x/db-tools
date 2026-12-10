// Redis 的端到端测试：node e2e/smoke-redis.mjs
// 需要先 npm run build，并启动示例 Redis（docker compose up -d redis，127.0.0.1:16379）。服务不在线时直接退出。
// 只使用 db15，开始前会清空它。
import { _electron as electron } from 'playwright'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { Redis } = createRequire(import.meta.url)('ioredis')
const shots = join(root, 'e2e/screenshots')
mkdirSync(shots, { recursive: true })
const PORT = 16379

const online = await new Promise((resolve) => {
  const s = createConnection({ host: '127.0.0.1', port: PORT }, () => (s.end(), resolve(true)))
  s.on('error', () => resolve(false))
  s.setTimeout(1000, () => (s.destroy(), resolve(false)))
})
if (!online) {
  console.log('Redis 没有启动，跳过')
  process.exit(0)
}

const seed = new Redis({ host: '127.0.0.1', port: PORT, db: 15 })
await seed.flushdb()
const p = seed.pipeline()
for (let i = 1; i <= 12; i++) p.hset(`user:${i}`, { name: `用户${i}`, city: i % 2 ? '北京' : '上海' })
p.set('session:abc', 'token-1', 'EX', 3600)
p.rpush('queue:mail', 'a', 'b', 'c')
p.set('counter', '42')
await p.exec()

// 预置一个连接（没有密码，不涉及钥匙串）
const work = mkdtempSync(join(tmpdir(), 'dbtools-e2e-redis-'))
const userData = join(work, 'userData')
mkdirSync(userData, { recursive: true })
writeFileSync(join(userData, 'connections.json'), JSON.stringify([{ id: 'redis-e2e', name: '示例 Redis', type: 'redis', host: '127.0.0.1', port: PORT, database: '15' }]))

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
await app.evaluate(({ dialog, Menu }) => {
  globalThis.__pick = null
  dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  Menu.prototype.popup = function (opts) {
    const item = this.items.find((i) => i.label === globalThis.__pick)
    if (item) item.click()
    opts?.callback?.()
  }
})
const win = await app.firstWindow()
win.setDefaultTimeout(15000)
const step = (s) => console.log('▶', s)
const shot = (name) => win.screenshot({ path: join(shots, `redis-${name}.png`) })
const pick = (label) => app.evaluate((_, l) => (globalThis.__pick = l), label)
const row = (label) => `.tree-row:has(.label:text-is("${label}"))`

try {
  step('连接并展开 db15，看到键分组')
  await win.dblclick('.tree-row:has-text("示例 Redis")')
  await win.waitForSelector(row('db0'))
  await win.dblclick(row('db15'))
  await win.waitForSelector(`${row('user:*')} .badge:text("12 个键")`)
  await win.waitForSelector(row('(无前缀)'))
  await shot('01-tree')

  step('打开键分组，浏览键和值')
  await win.dblclick(row('user:*'))
  await win.waitForSelector('.tab-body:not(.hidden) .grid-row:has-text("user:1")')
  const body = await win.locator('.tab-body:not(.hidden)').innerText()
  for (const expected of ['key', 'type', 'ttl', 'value', 'hash', '用户1']) if (!body.includes(expected)) throw new Error(`表格里没有 ${expected}`)
  await shot('02-keys')

  step('按键名筛选')
  await win.fill('.tab-body:not(.hidden) input[placeholder^="按键名筛选"]', 'user:1*')
  await win.keyboard.press('Enter')
  await win.waitForFunction(() => {
    const t = document.querySelector('.tab-body:not(.hidden)')?.textContent ?? ''
    return t.includes('user:10') && !t.includes('user:2')
  })

  step('查看分组概况')
  await pick('查看概况')
  await win.click(row('session:*'), { button: 'right' })
  await win.click('.tab-body:not(.hidden) .rtab:has-text("概况")')
  await win.waitForSelector('.tab-body:not(.hidden) .cm-content:has-text("GET session:abc")')
  await shot('03-overview')

  step('查询编辑器执行多条命令')
  await pick('新建查询（SCAN）')
  await win.click(row('queue:*'), { button: 'right' })
  await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row:has-text("queue:mail")')
  await win.click('.tab-body:not(.hidden) .cm-content')
  await win.keyboard.press('Meta+a')
  await win.keyboard.type('# 两条命令\nHGETALL user:1\nset e2e:new "hello world"\nGET e2e:new', { delay: 2 })
  await win.keyboard.press('Escape')
  await win.keyboard.press('Meta+Enter')
  await win.waitForSelector('.tab-body:not(.hidden) .results .grid-row:has-text("用户1")')
  if ((await seed.get('e2e:new')) !== 'hello world') throw new Error('SET 没有生效')
  await shot('04-query')

  step('危险命令需要确认，取消后不执行')
  await app.evaluate(({ dialog }) => {
    globalThis.__asked = []
    dialog.showMessageBox = async (...args) => {
      const opts = args.find((a) => a && typeof a === 'object' && 'message' in a)
      globalThis.__asked.push(opts?.detail ?? '')
      return { response: 1, checkboxChecked: false }
    }
  })
  await win.click('.tab-body:not(.hidden) .cm-content')
  await win.keyboard.press('Meta+a')
  await win.keyboard.type('FLUSHDB', { delay: 2 })
  await win.keyboard.press('Escape')
  await win.keyboard.press('Meta+Enter')
  await win.waitForTimeout(500)
  const asked = await app.evaluate(() => globalThis.__asked)
  if (!asked.some((d) => d.includes('清空当前库的全部数据'))) throw new Error('FLUSHDB 没有触发确认')
  if ((await seed.dbsize()) < 15) throw new Error('取消确认后 FLUSHDB 仍被执行')

  console.log('✅ Redis 端到端测试通过')
} catch (e) {
  await shot('failed').catch(() => {})
  console.error(e)
  process.exitCode = 1
} finally {
  await seed.flushdb()
  seed.disconnect()
  await app.close()
}
