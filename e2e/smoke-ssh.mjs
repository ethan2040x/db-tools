// 端到端验证「SSH 隧道」：node e2e/smoke-ssh.mjs（需先 npx electron-vite build；不依赖 docker 示例库和外部 SSH 服务）
// 脚本里用 ssh2 自带的 Server 起一个本地跳板机，再起一个模拟的 Elasticsearch（只有跳板机能解析 es.internal 这个主机名）。
// 覆盖：新建经隧道的 ES 连接 → 测试连接成功 → 保存后密文不出现明文 → 侧边栏连接并列出索引；
// 跳板机换了主机密钥 → 测试被拒并显示「信任新指纹」→ 确认后重新测试成功；SQLite 类型不显示 SSH 分组。
import { _electron as electron } from 'playwright'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import ssh2 from 'ssh2'

const { Server: SshServer, utils } = ssh2
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-ssh-'))
const userData = join(tmp, 'userData')

const SSH_USER = 'tester'
const SSH_PASSWORD = 'e2e-ssh-secret'
const INTERNAL_HOSTS = { 'es.internal': '127.0.0.1' }

const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
// 设置 SSH_SHOTS=<目录> 时保存截图，便于人工查看界面
const shot = async (name) => {
  if (!process.env.SSH_SHOTS) return
  await win.waitForTimeout(250)
  await win.screenshot({ path: join(process.env.SSH_SHOTS, `${name}.png`) })
}

// ---------------- 本地跳板机与模拟 ES ----------------

const forwards = []
function startSsh(port = 0) {
  const clients = new Set()
  const server = new SshServer({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.username === SSH_USER && ctx.method === 'password' && ctx.password === SSH_PASSWORD) return ctx.accept()
      ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        forwards.push(`${info.destIP}:${info.destPort}`)
        const sock = netConnect(info.destPort, INTERNAL_HOSTS[info.destIP] ?? info.destIP)
        sock.once('error', () => reject())
        sock.once('connect', () => {
          const ch = accept()
          ch.on('error', () => sock.destroy())
          sock.on('error', () => ch.close())
          ch.pipe(sock).pipe(ch)
        })
      })
    })
  })
  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        close: () =>
          new Promise((r) => {
            for (const c of clients) c.end()
            server.close(() => r())
          })
      })
    )
  )
}

const es = createHttpServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  const url = req.url ?? '/'
  if (url.startsWith('/_cat/indices')) return res.end(JSON.stringify([{ index: 'orders', 'docs.count': '3', 'store.size': '1kb', status: 'open' }]))
  if (url.startsWith('/_cat/aliases')) return res.end('[]')
  if (url.startsWith('/_data_stream')) return res.end(JSON.stringify({ data_streams: [] }))
  if (url.startsWith('/_msearch')) return res.end(JSON.stringify({ responses: [] }))
  res.end(JSON.stringify({ version: { number: '8.15.0' } }))
})
await new Promise((r) => es.listen(0, '127.0.0.1', r))
const esPort = es.address().port
let ssh = await startSsh()

// ---------------- 启动应用 ----------------

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData } })
// 原生确认框无法用 Playwright 点击：记录弹出的内容并直接选「确定」
await app.evaluate(({ dialog }) => {
  globalThis.__dialogs = []
  dialog.showMessageBox = async (...args) => {
    const opts = args.find((a) => a && typeof a === 'object' && 'message' in a)
    globalThis.__dialogs.push({ message: opts?.message, detail: opts?.detail })
    return { response: 0, checkboxChecked: false }
  }
})
const dialogs = () => app.evaluate(() => globalThis.__dialogs)

const win = await app.firstWindow()
const errors = []
win.on('pageerror', (e) => errors.push(String(e)))
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
await win.waitForSelector('.titlebar')

const row = (label) => win.locator(`.modal .form-row:has(> label:text-is("${label}"))`)
const sshRow = () => row('SSH 隧道')

async function fillEsViaSsh(name) {
  await win.click('.sidebar-header .icon-btn')
  await win.waitForSelector('.modal')
  await win.click('.modal .segmented button:text("Elasticsearch")')
  await win.fill('input[placeholder="例如：本地开发库"]', name)
  await row('地址').locator('input').nth(0).fill('es.internal')
  await row('地址').locator('input').nth(1).fill(String(esPort))
  check((await row('跳板机').count()) === 0, '未启用 SSH 时不应显示跳板机配置')
  await sshRow().locator('input[type="checkbox"]').check()
  await row('跳板机').locator('input').nth(0).fill('127.0.0.1')
  await row('跳板机').locator('input').nth(1).fill(String(ssh.port))
  await row('SSH 用户名').locator('input').fill(SSH_USER)
  check(await row('SSH 认证').locator('button.on:text-is("密码")').isVisible(), 'SSH 认证方式默认应为密码')
  await row('SSH 密码').locator('input').fill(SSH_PASSWORD)
}

const testConnection = () => win.click('.modal-foot button:has-text("测试连接")')

// ---------------- 新建经隧道的连接 ----------------
step('新建经 SSH 隧道的 Elasticsearch 连接，测试连接成功')
await fillEsViaSsh('内网 ES')
await shot('ssh-01-dialog')
await testConnection()
await win.waitForSelector('.modal-foot:has-text("连接成功：Elasticsearch 8.15.0")', { timeout: 20000 })
check(forwards.includes(`es.internal:${esPort}`), `应经跳板机转发到 es.internal:${esPort}，实际 ${forwards.join(', ')}`)

step('保存：SSH 密码加密保存，不出现明文')
await win.click('.modal-foot button:text("保存")')
await win.waitForSelector('.modal', { state: 'detached' })
const raw = readFileSync(join(userData, 'connections.json'), 'utf8')
const saved = JSON.parse(raw)
check(saved[0].ssh?.enabled === true && saved[0].ssh.authMode === 'password' && saved[0].ssh.port === ssh.port, `ssh 配置应随连接保存：${raw}`)
check(!!saved[0].ssh.passwordEnc && !raw.includes(SSH_PASSWORD), 'SSH 密码应加密保存，文件里不应出现明文')
check(JSON.parse(readFileSync(join(userData, 'known_hosts.json'), 'utf8'))[`127.0.0.1:${ssh.port}`]?.fingerprint?.startsWith('SHA256:'), '首次连接应记下跳板机指纹')

step('侧边栏连接：经隧道列出索引')
const connRow = win.locator('.tree-row:has(.label:text-is("内网 ES"))')
await connRow.dblclick()
await win.waitForSelector('.tree-row:has(.label:text-is("orders"))', { timeout: 20000 })
await shot('ssh-02-connected')

// ---------------- 主机指纹变化 ----------------
step('跳板机换了主机密钥：测试被拒，确认后信任新指纹')
const port = ssh.port
await ssh.close()
ssh = await startSsh(port)
await fillEsViaSsh('内网 ES 2')
await testConnection()
await win.waitForSelector('.modal-foot:has-text("SSH 主机指纹与上次记录的不一致")', { timeout: 20000 })
await shot('ssh-03-hostkey-changed')
await win.click('.modal-foot button:has-text("信任新指纹")')
await win.waitForSelector('.modal-foot:has-text("已信任新指纹")')
const shown = await dialogs()
check(shown.length === 1 && shown[0].message.includes('信任跳板机的新指纹') && /SHA256:/.test(shown[0].detail), `应先弹确认框并显示新指纹：${JSON.stringify(shown)}`)
await testConnection()
await win.waitForSelector('.modal-foot:has-text("连接成功：Elasticsearch 8.15.0")', { timeout: 20000 })

step('SQLite 类型不显示 SSH 分组')
await win.click('.modal .segmented button:text("SQLite")')
check((await sshRow().count()) === 0 && (await row('跳板机').count()) === 0, 'SQLite 不应显示 SSH 隧道配置')
await win.click('.modal .segmented button:text("MySQL")')
check((await sshRow().count()) === 1, '切回 MySQL 应显示 SSH 隧道配置')
await win.click('.modal-foot button:text("取消")')
await win.waitForSelector('.modal', { state: 'detached' })

await app.close()
await ssh.close()
es.close()
const realErrors = errors.filter((e) => !/Autofill|DevTools/.test(e))
if (realErrors.length) {
  console.log('页面错误：\n' + realErrors.join('\n'))
  process.exit(1)
}
console.log(`✅ SSH 隧道端到端验证通过，数据目录：${tmp}`)
