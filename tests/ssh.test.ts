// SSH 隧道（E02-02）：在测试里用 ssh2 自带的 Server 起本地 SSH 服务，不依赖外部 SSH 服务
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { connect as netConnect, createConnection, createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { Server as SshServer, utils, type Connection } from 'ssh2'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { FORWARD_ERROR_WINDOW_MS, SshTunnel, SshTunnelError, hostKeyFingerprint, isConnectionError, rewriteForTunnel, tunnelTarget } from '../src/main/db/tunnel'
import { ElasticsearchDriver } from '../src/main/db/elasticsearch'
import type { ConnectionInput, SshInput } from '@shared/types'

const identity = { encrypt: (s: string) => `enc(${s})`, decrypt: (s: string) => s.replace(/^enc\((.*)\)$/s, '$1') }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-ssh-'))

const USER = 'tester'
const PASSWORD = 'ssh-secret-pw'
const PASSPHRASE = 'key-passphrase'
/** 只有跳板机能解析的主机名：能连通说明确实经过了隧道 */
const INTERNAL_HOSTS: Record<string, string> = { 'es.internal': '127.0.0.1', 'db.internal': '127.0.0.1' }

const clientKey = utils.generateKeyPairSync('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr', rounds: 16 })
const clientKeyFile = join(dir, 'id_ed25519')
writeFileSync(clientKeyFile, clientKey.private, { mode: 0o600 })
const allowedPub = (() => {
  const k = utils.parseKey(clientKey.public)
  if (k instanceof Error) throw k
  return k
})()

const sameBuf = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)

interface TestSsh {
  port: number
  hostKey: string
  /** 服务端看到的 SSH 连接（含已断开的），用于统计 */
  accepted: number
  clients: Set<Connection>
  forwards: Array<{ host: string; port: number }>
  /** 服务端收到的认证请求数（含 none 探测） */
  authAttempts: number
  /** 接下来要拒绝的转发请求个数，模拟跳板机到数据库暂时不通 */
  rejectForwards: number
  /** 从服务端踢掉全部客户端，模拟跳板机断开 */
  kick(): void
  close(): Promise<void>
}

function startSsh(port = 0, hostKey = utils.generateKeyPairSync('ed25519').private): Promise<TestSsh> {
  const state: TestSsh = {
    port: 0,
    hostKey,
    accepted: 0,
    clients: new Set(),
    forwards: [],
    authAttempts: 0,
    rejectForwards: 0,
    kick: () => {
      for (const c of state.clients) c.end()
    },
    close: () =>
      new Promise((resolve) => {
        state.kick()
        server.close(() => resolve())
      })
  }
  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    state.accepted++
    state.clients.add(client)
    client.on('close', () => state.clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      state.authAttempts++
      if (ctx.username !== USER) return ctx.reject()
      if (ctx.method === 'password' && ctx.password === PASSWORD) return ctx.accept()
      if (ctx.method === 'publickey') {
        if (ctx.key.algo !== allowedPub.type || !sameBuf(ctx.key.data, allowedPub.getPublicSSH())) return ctx.reject()
        if (ctx.signature && allowedPub.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject()
        return ctx.accept()
      }
      ctx.reject(['password', 'publickey'])
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        state.forwards.push({ host: info.destIP, port: info.destPort })
        if (state.rejectForwards > 0) {
          state.rejectForwards--
          return reject()
        }
        const sock = netConnect(info.destPort, INTERNAL_HOSTS[info.destIP] ?? info.destIP)
        sock.once('error', () => reject())
        sock.once('connect', () => {
          const ch = accept()
          ch.on('error', () => sock.destroy())
          sock.removeAllListeners('error')
          sock.on('error', () => ch.close())
          ch.pipe(sock).pipe(ch)
        })
      })
    })
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      state.port = (server.address() as AddressInfo).port
      resolve(state)
    })
  })
}

/** 回显服务：收到什么就回 echo:什么 */
function startEcho(): Promise<{ server: NetServer; port: number }> {
  const server = createNetServer((s) => s.on('data', (d) => s.write('echo:' + d.toString())))
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port })))
}

/** 模拟 Elasticsearch：GET / 返回版本；记录收到的路径 */
function startFakeEs(): Promise<{ server: HttpServer; port: number; paths: string[] }> {
  const paths: string[] = []
  const server = createHttpServer((req, res) => {
    paths.push(req.url ?? '')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ version: { number: '8.15.0' } }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port, paths })))
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

function roundTrip(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: '127.0.0.1', port }, () => s.write(text))
    s.once('data', (d) => {
      resolve(d.toString())
      s.end()
    })
    s.once('error', reject)
    s.once('close', () => reject(new Error('连接被关闭')))
  })
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.end()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
    sock.setTimeout(1000, () => (sock.destroy(), resolve(false)))
  })
}

let ssh: TestSsh
let echo: { server: NetServer; port: number }
let es: Awaited<ReturnType<typeof startFakeEs>>
let n = 0
/** 每个用例一份独立的配置目录（known_hosts.json 互不影响） */
const newStore = () => new AppStore(join(dir, `cfg-${++n}`), identity)

const pwSsh = (): SshInput => ({ enabled: true, host: '127.0.0.1', port: ssh.port, user: USER, authMode: 'password', password: PASSWORD })

beforeAll(async () => {
  ssh = await startSsh()
  echo = await startEcho()
  es = await startFakeEs()
})

afterAll(async () => {
  await ssh.close()
  echo.server.close()
  es.server.close()
})

const tunnels: SshTunnel[] = []
afterEach(async () => {
  await Promise.all(tunnels.splice(0).map((t) => t.close()))
})

async function open(sshCfg: SshInput, target: { host: string; port: number }, store = newStore()): Promise<SshTunnel> {
  const t = await SshTunnel.open(sshCfg, target, store)
  tunnels.push(t)
  return t
}

async function openError(sshCfg: SshInput, target: { host: string; port: number }, store = newStore()): Promise<SshTunnelError> {
  try {
    await open(sshCfg, target, store)
  } catch (e) {
    expect(e).toBeInstanceOf(SshTunnelError)
    return e as SshTunnelError
  }
  throw new Error('应当失败')
}

describe('SshTunnel', () => {
  it('密码认证：经隧道访问本地 TCP 服务，数据往返；只监听 127.0.0.1', async () => {
    const t = await open(pwSsh(), { host: '127.0.0.1', port: echo.port })
    expect(await roundTrip(t.localPort, 'ping')).toBe('echo:ping')
    expect(await roundTrip(t.localPort, '你好')).toBe('echo:你好')
    expect(((t as unknown as { server: NetServer }).server.address() as AddressInfo).address).toBe('127.0.0.1')
    expect(ssh.forwards.at(-1)).toEqual({ host: '127.0.0.1', port: echo.port })
  })

  it('密钥认证：带口令的私钥', async () => {
    const t = await open({ enabled: true, host: '127.0.0.1', port: ssh.port, user: USER, authMode: 'key', privateKeyPath: clientKeyFile, passphrase: PASSPHRASE }, { host: '127.0.0.1', port: echo.port })
    expect(await roundTrip(t.localPort, 'key')).toBe('echo:key')
  })

  it('私钥口令缺失或错误时给出明确报错', async () => {
    const base: SshInput = { enabled: true, host: '127.0.0.1', port: ssh.port, user: USER, authMode: 'key', privateKeyPath: clientKeyFile }
    const noPass = await openError(base, { host: '127.0.0.1', port: echo.port })
    expect(noPass.kind).toBe('auth')
    expect(noPass.message).toMatch(/私钥文件已加密，请填写私钥口令/)
    const wrong = await openError({ ...base, passphrase: 'wrong' }, { host: '127.0.0.1', port: echo.port })
    expect(wrong.message).toMatch(/无法解析私钥文件/)
    const missing = await openError({ ...base, privateKeyPath: join(dir, 'no-such-key') }, { host: '127.0.0.1', port: echo.port })
    expect(missing.message).toMatch(/读取私钥文件失败/)
  })

  it('认证失败：SSH 认证失败', async () => {
    const e = await openError({ ...pwSsh(), password: 'wrong' }, { host: '127.0.0.1', port: echo.port })
    expect(e.kind).toBe('auth')
    expect(e.message).toMatch(/^SSH 认证失败（tester@127\.0\.0\.1:\d+，密码认证）/)
  })

  it('跳板机连不上：SSH 连不上跳板机', async () => {
    const e = await openError({ ...pwSsh(), port: await freePort() }, { host: '127.0.0.1', port: echo.port })
    expect(e.kind).toBe('connect')
    expect(e.message).toMatch(/^SSH 连不上跳板机 127\.0\.0\.1:\d+：连接被拒绝/)
  })

  it('目标不可达：跳板机到数据库不通', async () => {
    const closed = await freePort()
    const t = await open(pwSsh(), { host: '127.0.0.1', port: closed })
    await expect(roundTrip(t.localPort, 'x')).rejects.toThrow()
    const e = t.explain(new Error('socket hang up')) as SshTunnelError
    expect(e.kind).toBe('forward')
    expect(e.message).toMatch(new RegExp(`^跳板机到数据库不通：跳板机 tester@127\\.0\\.0\\.1:\\d+ 无法连接 127\\.0\\.0\\.1:${closed}`))
    // 原始错误附在后面
    expect(e.message).toContain('原始错误：socket hang up')
  })

  it('转发失败后：SQL 语义错误原样返回；连接类错误才改写；超过时间窗口不再改写', async () => {
    const t = await open(pwSsh(), { host: '127.0.0.1', port: echo.port })
    ssh.rejectForwards = 1
    await expect(roundTrip(t.localPort, 'x')).rejects.toThrow()
    const sqlError = Object.assign(new Error('relation "no_such_table" does not exist'), { code: '42P01' })
    expect(t.explain(sqlError)).toBe(sqlError)
    const mysqlError = Object.assign(new Error("Table 'shop.no_such_table' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' })
    expect(t.explain(mysqlError)).toBe(mysqlError)
    // undici 把真实原因放在 cause 里
    const fetchFailed = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
    expect((t.explain(fetchFailed) as Error).message).toMatch(/^跳板机到数据库不通：[\s\S]*原始错误：fetch failed/)
    expect((t.explain(new Error('Connection terminated unexpectedly')) as SshTunnelError).kind).toBe('forward')
    // 时间窗口之外：同样的连接类错误原样返回
    const now = Date.now()
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + FORWARD_ERROR_WINDOW_MS + 1000)
    try {
      const lost = new Error('Connection lost: The server closed the connection.')
      expect(t.explain(lost)).toBe(lost)
    } finally {
      spy.mockRestore()
    }
    // 之后有转发成功，记录清掉
    expect(await roundTrip(t.localPort, 'ok')).toBe('echo:ok')
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    expect(t.explain(reset)).toBe(reset)
  })

  it('isConnectionError：各驱动的连接类错误为 true，语义错误为 false', () => {
    const yes = [
      Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST' }),
      new Error('Connection terminated unexpectedly'),
      new Error('timeout exceeded when trying to connect'),
      new Error('Connection is closed.'),
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      new Error('socket hang up'),
      new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })
    ]
    for (const e of yes) expect(isConnectionError(e), e.message).toBe(true)
    const no = [
      Object.assign(new Error('syntax error at or near "SELEC"'), { code: '42601' }),
      Object.assign(new Error("Unknown column 'x' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' }),
      new Error('[404] index_not_found_exception: no such index [x]'),
      new Error("ERR unknown command 'FOO'"),
      undefined,
      'Connection lost'
    ]
    for (const e of no) expect(isConnectionError(e)).toBe(false)
  })

  it('agent 认证：没有 SSH_AUTH_SOCK 时明确报错', async () => {
    const saved = process.env.SSH_AUTH_SOCK
    delete process.env.SSH_AUTH_SOCK
    try {
      const e = await openError({ enabled: true, host: '127.0.0.1', port: ssh.port, user: USER, authMode: 'agent' }, { host: '127.0.0.1', port: echo.port })
      expect(e.kind).toBe('config')
      expect(e.message).toMatch(/SSH_AUTH_SOCK/)
    } finally {
      if (saved !== undefined) process.env.SSH_AUTH_SOCK = saved
    }
  })

  it('主机指纹：首次记下，之后指纹变化被拒；确认信任新指纹后可连接', async () => {
    const store = newStore()
    const server1 = await startSsh()
    const cfg: SshInput = { ...pwSsh(), port: server1.port }
    const t1 = await open(cfg, { host: '127.0.0.1', port: echo.port }, store)
    const parsedHostKey = utils.parseKey(server1.hostKey)
    if (parsedHostKey instanceof Error) throw parsedHostKey
    const fp1 = hostKeyFingerprint(parsedHostKey.getPublicSSH())
    expect(store.getHostKey('127.0.0.1', server1.port)).toMatchObject({ fingerprint: fp1, keyType: 'ssh-ed25519' })
    // 记录写在 known_hosts.json
    const saved = JSON.parse(readFileSync(join(dir, `cfg-${n}`, 'known_hosts.json'), 'utf8'))
    expect(saved[`127.0.0.1:${server1.port}`].fingerprint).toBe(fp1)
    await t1.close()
    // 同一主机端口换了主机密钥
    await server1.close()
    const server2 = await startSsh(server1.port)
    try {
      const e = await openError(cfg, { host: '127.0.0.1', port: echo.port }, store)
      expect(e.kind).toBe('hostkey')
      expect(e.message).toMatch(/SSH 主机指纹与上次记录的不一致，已拒绝连接/)
      expect(e.message).toContain(`记录的指纹：${fp1}`)
      const fp2 = /当前的指纹：(SHA256:\S+)/.exec(e.message)![1]
      expect(fp2).not.toBe(fp1)
      expect(server2.accepted).toBe(1)
      // 指纹在认证之前校验：密码没有发给冒充的主机
      expect(server2.authAttempts).toBe(0)
      // 被拒绝时不改记录
      expect(store.getHostKey('127.0.0.1', server1.port)?.fingerprint).toBe(fp1)
      // 用户确认后信任新指纹（连接对话框里的「信任新指纹」）
      store.setHostKey('127.0.0.1', server1.port, { fingerprint: fp2, addedAt: Date.now() })
      const t2 = await open(cfg, { host: '127.0.0.1', port: echo.port }, store)
      expect(await roundTrip(t2.localPort, 'ok')).toBe('echo:ok')
    } finally {
      await server2.close()
    }
  })

  it('跳板机断开时通知上层', async () => {
    const t = await open(pwSsh(), { host: '127.0.0.1', port: echo.port })
    const closed = new Promise<void>((resolve) => t.onClose(() => resolve()))
    ssh.kick()
    await closed
    expect(t.closed).toBe(true)
  })
})

describe('地址改写', () => {
  it('SQL / Redis：目标取主机和端口（缺省用默认端口），改写成 127.0.0.1:本地端口', () => {
    const cfg: ConnectionInput = { name: 'm', type: 'mysql', host: ' db.internal ', user: 'root' }
    expect(tunnelTarget(cfg)).toEqual({ host: 'db.internal', port: 3306 })
    expect(tunnelTarget({ ...cfg, type: 'postgres', port: 6543 })).toEqual({ host: 'db.internal', port: 6543 })
    expect(tunnelTarget({ ...cfg, type: 'redis' })).toEqual({ host: 'db.internal', port: 6379 })
    expect(rewriteForTunnel(cfg, 40001)).toMatchObject({ host: '127.0.0.1', port: 40001, user: 'root' })
  })

  it('Elasticsearch 的完整 URL：取出真实目标，改写后保留协议和路径', () => {
    const es1: ConnectionInput = { name: 'e', type: 'elasticsearch', host: 'https://es.internal/prefix/' }
    expect(tunnelTarget(es1)).toEqual({ host: 'es.internal', port: 443 })
    expect(rewriteForTunnel(es1, 40002).host).toBe('https://127.0.0.1:40002/prefix')
    const es2: ConnectionInput = { name: 'e', type: 'elasticsearch', host: 'http://es.internal', port: 9201 }
    expect(tunnelTarget(es2)).toEqual({ host: 'es.internal', port: 9201 })
    expect(tunnelTarget({ ...es2, host: 'http://es.internal:9300' })).toEqual({ host: 'es.internal', port: 9300 })
    expect(tunnelTarget({ ...es2, host: 'es.internal', port: undefined })).toEqual({ host: 'es.internal', port: 9200 })
    expect(tunnelTarget({ ...es2, host: 'http://[::1]:9200' })).toEqual({ host: '::1', port: 9200 })
  })

  it('Elasticsearch：大写的 HTTPS:// 与驱动的判断一致（https 不用端口框的值）', async () => {
    const cfg: ConnectionInput = { name: 'e', type: 'elasticsearch', host: 'HTTPS://es.internal/p', port: 9201 }
    expect(tunnelTarget(cfg)).toEqual({ host: 'es.internal', port: 443 })
    const direct = new ElasticsearchDriver(cfg)
    expect((direct as unknown as { base: string }).base).toBe('https://es.internal/p')
    const rewritten = rewriteForTunnel(cfg, 40003)
    expect(rewritten.host).toBe('https://127.0.0.1:40003/p')
    const viaTunnel = new ElasticsearchDriver(rewritten)
    expect((viaTunnel as unknown as { base: string }).base).toBe('https://127.0.0.1:40003/p')
    await Promise.all([direct.close(), viaTunnel.close()])
  })
})

describe('连接配置：SSH 密文字段', () => {
  it('SSH 密码和口令加密保存；listConnections 只给布尔值；留空不修改；换认证方式后旧密文不保留', () => {
    const store = newStore()
    const info = store.saveConnection({
      name: '经跳板机',
      type: 'mysql',
      host: 'db.internal',
      password: 'db-pw',
      ssh: { ...pwSsh(), password: 'jump-pw' }
    })
    expect(info.ssh).toMatchObject({ enabled: true, user: USER, authMode: 'password', hasPassword: true, hasPassphrase: false })
    const listed = JSON.stringify(store.listConnections())
    expect(listed).not.toContain('jump-pw')
    expect(listed).not.toMatch(/Enc/)
    const file = readFileSync(join(dir, `cfg-${n}`, 'connections.json'), 'utf8')
    expect(file).toContain('enc(jump-pw)')
    expect(JSON.parse(file)[0].ssh.passwordEnc).toBe('enc(jump-pw)')
    expect(store.getConnectionConfig(info.id).ssh?.password).toBe('jump-pw')

    // 编辑时留空（undefined）表示不修改
    store.saveConnection({ ...store.getConnection(info.id)!, password: undefined, ssh: { ...pwSsh(), password: undefined } })
    expect(store.getConnectionConfig(info.id).ssh?.password).toBe('jump-pw')
    // 界面传回的 hasPassword 等字段不进存储
    expect(JSON.parse(readFileSync(join(dir, `cfg-${n}`, 'connections.json'), 'utf8'))[0].ssh.hasPassword).toBeUndefined()

    // 改成私钥认证：密码不再保留，口令单独保存
    store.saveConnection({ id: info.id, name: '经跳板机', type: 'mysql', host: 'db.internal', ssh: { ...pwSsh(), password: undefined, authMode: 'key', privateKeyPath: clientKeyFile, passphrase: 'pp' } })
    const cfg = store.getConnectionConfig(info.id)
    expect(cfg.ssh).toMatchObject({ authMode: 'key', privateKeyPath: clientKeyFile, passphrase: 'pp' })
    expect(cfg.ssh?.password).toBeUndefined()
    expect(store.getConnection(info.id)?.ssh).toMatchObject({ hasPassword: false, hasPassphrase: true })
    expect(JSON.stringify(store.listConnections())).not.toContain('"pp"')
  })

  it('旧数据没有 ssh 字段：不经迁移即可读取，视为未启用', () => {
    const oldDir = join(dir, 'old-cfg')
    mkdirSync(oldDir)
    const old = [{ id: 'old-1', name: '老连接', type: 'postgres', host: '127.0.0.1', port: 5432, user: 'postgres', passwordEnc: 'secret' }]
    writeFileSync(join(oldDir, 'connections.json'), JSON.stringify(old))
    const oldStore = new AppStore(oldDir, identity)
    expect(oldStore.listConnections()[0].ssh).toBeUndefined()
    expect(oldStore.getConnectionConfig('old-1').ssh).toBeUndefined()
    expect(oldStore.getHostKey('127.0.0.1', 22)).toBeUndefined()
    const manager = new ConnectionManager(oldStore)
    // 不走隧道的连接：同步 driver() 照旧可用
    expect(manager.driver('old-1').type).toBe('postgres')
    void manager.closeAll()
  })
})

describe('ConnectionManager 经隧道', () => {
  let store: AppStore
  let manager: ConnectionManager
  let id: string

  beforeAll(() => {
    store = newStore()
    manager = new ConnectionManager(store)
    id = store.saveConnection({ name: '内网 ES', type: 'elasticsearch', host: 'http://es.internal/prefix', port: es.port, ssh: pwSsh() }).id
  })
  afterAll(async () => {
    await manager.closeAll()
  })

  it('隧道未就绪时同步 driver() 抛出明确错误', () => {
    expect(() => manager.driver(id)).toThrow(/经 SSH 隧道访问，隧道还没有建立/)
    expect(() => manager.defaultDatabase(id)).toThrow(/隧道还没有建立/)
  })

  it('ready 并发调用共用同一条隧道；地址经跳板机解析，URL 路径保留', async () => {
    const before = ssh.accepted
    const [a, b, c] = await Promise.all([manager.ready(id), manager.ready(id), manager.ready(id)])
    expect(a).toBe(b)
    expect(b).toBe(c)
    expect(ssh.accepted - before).toBe(1)
    expect(manager.driver(id)).toBe(a)
    expect(await manager.connect(id)).toBe('Elasticsearch 8.15.0')
    expect(es.paths.at(-1)).toBe('/prefix/')
    expect(ssh.forwards.at(-1)).toEqual({ host: 'es.internal', port: es.port })
  })

  it('隧道意外断开：清掉驱动，下次使用自动重连', async () => {
    await manager.ready(id)
    const before = ssh.accepted
    ssh.kick()
    await waitFor(() => !manager.isConnected(id))
    expect(await manager.connect(id)).toBe('Elasticsearch 8.15.0')
    expect(ssh.accepted - before).toBe(1)
  })

  it('disconnect 关闭隧道', async () => {
    await manager.ready(id)
    expect(ssh.clients.size).toBeGreaterThan(0)
    await manager.disconnect(id)
    await waitFor(() => ssh.clients.size === 0)
    expect(manager.isConnected(id)).toBe(false)
  })

  it('test() 临时开隧道，测完关闭；目标不可达时说明是跳板机到数据库不通', async () => {
    const input: ConnectionInput = { name: 't', type: 'elasticsearch', host: '127.0.0.1', port: es.port, ssh: pwSsh() }
    expect(await manager.test(input)).toBe('Elasticsearch 8.15.0')
    await waitFor(() => ssh.clients.size === 0)
    const closed = await freePort()
    await expect(manager.test({ ...input, port: closed })).rejects.toThrow(new RegExp(`^跳板机到数据库不通：.*无法连接 127\\.0\\.0\\.1:${closed}`))
    await expect(manager.test({ ...input, ssh: { ...pwSsh(), password: 'bad' } })).rejects.toThrow(/^SSH 认证失败/)
    await waitFor(() => ssh.clients.size === 0)
  })

  it('connect 失败时清理干净，并说明是哪一段失败', async () => {
    const bad = store.saveConnection({ name: '坏连接', type: 'elasticsearch', host: '127.0.0.1', port: es.port, ssh: { ...pwSsh(), password: 'bad' } }).id
    await expect(manager.connect(bad)).rejects.toThrow(/^SSH 认证失败/)
    expect(manager.isConnected(bad)).toBe(false)
  })
})

// ---------------- docker 示例库（在线时运行） ----------------

const DOCKER = {
  postgres: { port: 15432, cfg: { type: 'postgres' as const, user: 'postgres', password: 'dbtools', database: 'shop' } },
  mysql: { port: 13306, cfg: { type: 'mysql' as const, user: 'root', password: 'dbtools', database: 'shop' } }
}

describe.each(Object.entries(DOCKER))('经隧道访问 docker 示例库：%s', (type, c) => {
  let up = false
  let store: AppStore
  let manager: ConnectionManager
  let id: string
  let roId: string

  beforeAll(async () => {
    up = await portOpen(c.port)
    if (!up) return
    store = newStore()
    manager = new ConnectionManager(store)
    // 目标写成只有跳板机能解析的主机名
    id = store.saveConnection({ name: `${type} 隧道`, host: 'db.internal', port: c.port, ...c.cfg, ssh: pwSsh() }).id
    roId = store.saveConnection({ name: `${type} 隧道只读`, host: 'db.internal', port: c.port, ...c.cfg, ssh: pwSsh(), env: 'prod', readonly: true }).id
  })
  afterAll(async () => {
    await manager?.closeAll()
  })

  it('serverVersion 经隧道跑通', async () => {
    if (!up) return
    const v = await manager.connect(id)
    expect(v).toMatch(type === 'postgres' ? /PostgreSQL/ : /\d+\.\d+/)
    expect(ssh.forwards.some((f) => f.host === 'db.internal' && f.port === c.port)).toBe(true)
    const dbs = await manager.listDatabases(id)
    expect(dbs).toContain('shop')
  })

  it('只读 + SSH 隧道：写语句被拒，查询会话在数据库层面也是只读', async () => {
    if (!up) return
    await expect(manager.execute({ connectionId: roId, database: 'shop', sessionId: `${type}-ro`, sql: 'DELETE FROM users WHERE id = -1' }, 10)).rejects.toThrow(/只读连接/)
    await expect(manager.applyChanges({ ref: { connectionId: roId, database: 'shop', table: 'users' }, changes: [] })).rejects.toThrow(/只读连接/)
    const probe = type === 'postgres' ? 'SHOW transaction_read_only' : 'SELECT @@transaction_read_only AS ro'
    const res = await manager.execute({ connectionId: roId, database: 'shop', sessionId: `${type}-ro`, sql: probe }, 10)
    expect(res.results[0].kind).toBe('rows')
    expect(String(res.results[0].resultSet!.rows[0][0])).toMatch(/^(on|1)$/)
    // 同一条隧道：只读会话和元数据共用
    expect((await manager.tableData({ ref: { connectionId: roId, database: 'shop', schema: type === 'postgres' ? 'public' : undefined, table: 'users' }, limit: 5, offset: 0 })).keyColumns).toEqual([])
  })

  it('跳板机拒绝过一次转发后：真正的不通仍被改写，已有连接上的 SQL 错误原样返回', async () => {
    if (!up) return
    // 先用一次，连接池里留下可用的连接
    expect(await manager.listDatabases(id)).toContain('shop')
    ssh.rejectForwards = 1
    // 新开查询会话需要新连接：这次转发被拒，报“跳板机到数据库不通”并附原始错误
    const err = await manager.execute({ connectionId: id, database: 'shop', sessionId: `${type}-fwd`, sql: 'SELECT 1' }, 10).then(
      () => null,
      (e: Error) => e
    )
    expect(err?.message).toMatch(/^跳板机到数据库不通：[\s\S]*原始错误：/)
    // 连接池里已有的连接上，查不存在的表：原本的 SQL 错误不被改写
    const sqlErr = await manager
      .describeTable({ connectionId: id, database: 'shop', schema: type === 'postgres' ? 'public' : undefined, table: 'no_such_table_e02' })
      .then(
        () => null,
        (e: Error) => e
      )
    expect(sqlErr).not.toBeNull()
    expect(sqlErr!.message).not.toMatch(/跳板机/)
    // 转发恢复后查询会话正常
    const ok = await manager.execute({ connectionId: id, database: 'shop', sessionId: `${type}-fwd`, sql: 'SELECT 1 AS one' }, 10)
    expect(ok.results[0].kind).toBe('rows')
  })
})
