import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { Client, utils, type AnyAuthMethod, type ClientChannel } from 'ssh2'
import type { ConnectionInput, SshAuthMode, SshInput } from '@shared/types'
import { DEFAULT_PORT, SSH_DEFAULT_PORT } from '@shared/types'
import type { HostKeyStore } from '../store'
import { errorMessage } from './driver'

// SSH 隧道：用 ssh2 连上跳板机，在 127.0.0.1 的随机端口上开本地监听，
// 每个进来的连接用 forwardOut 转发到目标数据库。一条已保存的连接对应一条隧道，驱动的连接池和查询会话共用。

/** 隧道失败发生在哪一段：连不上跳板机 / 认证失败 / 主机指纹变化 / 跳板机到数据库不通 / 配置不完整 */
export type SshFailureKind = 'connect' | 'auth' | 'hostkey' | 'forward' | 'config'

export class SshTunnelError extends Error {
  constructor(
    readonly kind: SshFailureKind,
    message: string
  ) {
    super(message)
    this.name = 'SshTunnelError'
  }
}

export interface TunnelTarget {
  host: string
  port: number
}

const AUTH_LABEL: Record<SshAuthMode, string> = { password: '密码', key: '私钥', agent: 'SSH agent' }

/** 主机指纹：与 OpenSSH 相同的 SHA256 写法（base64 去掉末尾的 =） */
export function hostKeyFingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

/** 公钥数据开头是一个带长度的类型名，如 ssh-ed25519 */
function hostKeyType(key: Buffer): string | undefined {
  if (key.length < 4) return undefined
  const len = key.readUInt32BE(0)
  if (len <= 0 || len > 64 || key.length < 4 + len) return undefined
  return key.subarray(4, 4 + len).toString('ascii')
}

/**
 * 转发失败后多久之内的驱动报错才可能归因于它。超过这个时间的失败视为已经过去，
 * 避免一次偶发的转发失败把之后无关的错误都误报成“跳板机到数据库不通”。
 */
export const FORWARD_ERROR_WINDOW_MS = 5_000

const CONNECTION_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  // mysql2：服务器关闭了连接
  'PROTOCOL_CONNECTION_LOST',
  // undici（Elasticsearch）：连接被关闭 / 连接超时
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_CLOSED'
])

const CONNECTION_ERROR_TEXT =
  /Connection lost|Connection terminated unexpectedly|Connection terminated due to connection timeout|timeout exceeded when trying to connect|other side closed|socket hang up|Connection is closed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|handshake inactivity timeout|connect timeout/i

/**
 * 驱动报的是不是“连接本身断了 / 连不上”这一类错误（mysql2、pg、ioredis、undici 实际抛出的写法）。
 * SQL 语法、表不存在、权限之类的语义错误返回 false。会沿 cause 链检查（undici 的 fetch failed 把真实原因放在 cause 里）。
 */
export function isConnectionError(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== 'object' || depth > 4) return false
  const err = e as { code?: unknown; message?: unknown; cause?: unknown }
  if (typeof err.code === 'string' && CONNECTION_ERROR_CODES.has(err.code)) return true
  if (typeof err.message === 'string' && CONNECTION_ERROR_TEXT.test(err.message)) return true
  return isConnectionError(err.cause, depth + 1)
}

function hostKeyMismatchError(host: string, port: number, expected: string, actual: string): SshTunnelError {
  return new SshTunnelError(
    'hostkey',
    [
      `SSH 主机指纹与上次记录的不一致，已拒绝连接（可能是跳板机重装或更换了密钥，也可能是中间人攻击）。`,
      `跳板机：${host}:${port}`,
      `记录的指纹：${expected}`,
      `当前的指纹：${actual}`,
      `如果确认新指纹可信，请在连接对话框中点「信任新指纹」后重试。`
    ].join('\n')
  )
}

// ---------------- 目标地址与改写 ----------------

/** IPv6 字面量去掉方括号，供 forwardOut 使用 */
function bareHost(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1')
}

/** 隧道要转发到的真实目标（从跳板机看到的主机和端口） */
export function tunnelTarget(cfg: ConnectionInput): TunnelTarget {
  const host = (cfg.host || '127.0.0.1').trim()
  if (cfg.type === 'elasticsearch' && /^https?:\/\//i.test(host)) {
    // 与 ElasticsearchDriver 解析地址的规则一致：http 地址没写端口时用端口框里的值；https 没写端口用 443
    const url = new URL(host)
    // 与 ElasticsearchDriver 一样按解析后的 protocol 判断（HTTPS://… 也算 https）
    const https = url.protocol === 'https:'
    const port = url.port ? Number(url.port) : !https && cfg.port ? cfg.port : https ? 443 : 80
    return { host: bareHost(url.hostname), port }
  }
  return { host: bareHost(host), port: cfg.port || DEFAULT_PORT[cfg.type] || 0 }
}

/** 把连接地址改写成本地隧道端口；Elasticsearch 的完整 URL 保留协议和路径 */
export function rewriteForTunnel(cfg: ConnectionInput, localPort: number): ConnectionInput {
  const host = (cfg.host || '').trim()
  if (cfg.type === 'elasticsearch' && /^https?:\/\//i.test(host)) {
    const url = new URL(host)
    url.hostname = '127.0.0.1'
    url.port = String(localPort)
    return { ...cfg, host: url.origin + url.pathname.replace(/\/$/, ''), port: localPort }
  }
  return { ...cfg, host: '127.0.0.1', port: localPort }
}

// ---------------- 认证 ----------------

function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? homedir() + p.slice(1) : p
}

async function authMethods(ssh: SshInput, username: string): Promise<AnyAuthMethod[]> {
  switch (ssh.authMode) {
    case 'password': {
      if (!ssh.password) throw new SshTunnelError('config', 'SSH 隧道：认证方式为密码，但没有填写 SSH 密码。')
      const password = ssh.password
      // 有些服务器只开了 keyboard-interactive，同样用这个密码回答
      return [
        { type: 'password', username, password },
        { type: 'keyboard-interactive', username, prompt: (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password)) }
      ]
    }
    case 'key': {
      const path = ssh.privateKeyPath?.trim()
      if (!path) throw new SshTunnelError('config', 'SSH 隧道：认证方式为私钥，但没有选择私钥文件。')
      let data: Buffer
      try {
        data = await readFile(expandHome(path))
      } catch (e) {
        throw new SshTunnelError('config', `SSH 隧道：读取私钥文件失败（${path}）：${(e as Error).message}`)
      }
      const parsed = utils.parseKey(data, ssh.passphrase || undefined)
      if (parsed instanceof Error) {
        const encrypted = /encrypted|passphrase/i.test(parsed.message)
        throw new SshTunnelError(
          'auth',
          encrypted && !ssh.passphrase
            ? `SSH 认证失败：私钥文件已加密，请填写私钥口令（${path}）。`
            : `SSH 认证失败：无法解析私钥文件（${path}）：${parsed.message}。请检查口令是否正确、文件是否为 OpenSSH / PEM 格式的私钥。`
        )
      }
      return [{ type: 'publickey', username, key: data, passphrase: ssh.passphrase || undefined }]
    }
    case 'agent': {
      const sock = process.env.SSH_AUTH_SOCK
      if (!sock) {
        throw new SshTunnelError('config', 'SSH 隧道：认证方式为 SSH agent，但没有找到 ssh-agent（环境变量 SSH_AUTH_SOCK 为空）。请先启动 ssh-agent 并 ssh-add 私钥，或改用私钥文件认证。')
      }
      return [{ type: 'agent', username, agent: sock }]
    }
    default:
      throw new SshTunnelError('config', `SSH 隧道：不支持的认证方式 ${String(ssh.authMode)}`)
  }
}

function socketReason(e: Error & { code?: string; level?: string }): string {
  switch (e.code) {
    case 'ECONNREFUSED':
      return '连接被拒绝，请检查主机和端口，以及跳板机的 sshd 是否在运行'
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '域名解析失败'
    case 'ETIMEDOUT':
      return '连接超时'
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return '网络不可达'
  }
  if (e.level === 'client-timeout') return 'SSH 握手超时'
  return e.message
}

// ---------------- 隧道 ----------------

export interface TunnelOptions {
  /** SSH 握手超时（毫秒），默认 15 秒 */
  readyTimeout?: number
  /** SSH 保活间隔（毫秒），默认 15 秒；连续 3 次无响应视为断开 */
  keepaliveInterval?: number
}

export class SshTunnel {
  private closedFlag = false
  private closing: Promise<void> | undefined
  private listeners: Array<(reason?: Error) => void> = []
  private sockets = new Set<Socket>()
  private lastError: Error | undefined
  /** 最近一次转发失败的原因和时间；之后有转发成功就清掉 */
  private forwardError: { error: Error; at: number } | undefined

  private constructor(
    private readonly client: Client,
    private readonly server: Server,
    readonly localPort: number,
    readonly target: TunnelTarget,
    readonly sshLabel: string
  ) {
    server.on('connection', (sock) => this.forward(sock))
    client.on('error', (e) => (this.lastError = e))
    client.on('close', () => {
      if (this.closedFlag) return
      this.closedFlag = true
      this.teardown()
      const reason = this.lastError
      for (const l of this.listeners.splice(0)) l(reason)
    })
  }

  /** 建立 SSH 连接并开好本地监听；失败时抛出 SshTunnelError，说明是哪一段出的问题 */
  static async open(ssh: SshInput, target: TunnelTarget, hostKeys: HostKeyStore, opts: TunnelOptions = {}): Promise<SshTunnel> {
    const host = (ssh.host ?? '').trim()
    const port = ssh.port || SSH_DEFAULT_PORT
    const username = (ssh.user ?? '').trim()
    if (!host) throw new SshTunnelError('config', 'SSH 隧道：没有填写跳板机主机。')
    if (!username) throw new SshTunnelError('config', 'SSH 隧道：没有填写 SSH 用户名。')
    if (!target.host || !target.port) throw new SshTunnelError('config', 'SSH 隧道：没有填写数据库的主机或端口。')
    const methods = await authMethods(ssh, username)
    const label = `${username}@${host}:${port}`

    const client = new Client()
    // ssh2 可能在握手失败后再发出 error：始终保留一个监听，避免未处理的 error 事件
    client.on('error', () => undefined)
    // 常驻的 close 监听：'ready' 之后、本地监听就绪之前 SSH 就断开时，也能发现并报错
    let closedEarly = false
    client.on('close', () => (closedEarly = true))
    let mismatch: { expected: string; actual: string } | undefined
    let firstSeen: { fingerprint: string; keyType?: string } | undefined

    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error & { code?: string; level?: string }) => {
        cleanup()
        client.end()
        if (mismatch) {
          reject(hostKeyMismatchError(host, port, mismatch.expected, mismatch.actual))
        } else if (e.level === 'client-authentication') {
          reject(new SshTunnelError('auth', `SSH 认证失败（${label}，${AUTH_LABEL[ssh.authMode]}认证）：用户名或${AUTH_LABEL[ssh.authMode]}不正确，或跳板机不接受这种认证方式。`))
        } else if (e.level === 'agent') {
          reject(new SshTunnelError('auth', `SSH 认证失败（${label}）：无法使用 ssh-agent：${e.message}`))
        } else {
          reject(new SshTunnelError('connect', `SSH 连不上跳板机 ${host}:${port}：${socketReason(e)}`))
        }
      }
      const onReady = () => {
        cleanup()
        resolve()
      }
      const onClose = () => {
        cleanup()
        reject(new SshTunnelError('connect', `SSH 连不上跳板机 ${host}:${port}：连接在握手完成前被关闭`))
      }
      const cleanup = () => {
        client.off('error', onError)
        client.off('ready', onReady)
        client.off('close', onClose)
      }
      client.on('error', onError)
      client.on('ready', onReady)
      client.on('close', onClose)
      try {
        client.connect({
          host,
          port,
          username,
          readyTimeout: opts.readyTimeout ?? 15_000,
          keepaliveInterval: opts.keepaliveInterval ?? 15_000,
          keepaliveCountMax: 3,
          authHandler: methods,
          hostVerifier: (key: Buffer) => {
            const fingerprint = hostKeyFingerprint(key)
            const known = hostKeys.getHostKey(host, port)
            if (!known) {
              firstSeen = { fingerprint, keyType: hostKeyType(key) }
              return true
            }
            if (known.fingerprint === fingerprint) return true
            mismatch = { expected: known.fingerprint, actual: fingerprint }
            return false
          }
        })
      } catch (e) {
        cleanup()
        reject(new SshTunnelError('config', `SSH 隧道配置有误：${(e as Error).message}`))
      }
    })
    // 首次连接：认证通过后记下指纹，之后指纹变化就拒绝
    if (firstSeen) {
      // 握手期间可能有另一条连接已经记下了指纹：再查一次，不一致时按指纹变化处理
      const recorded = hostKeys.getHostKey(host, port)
      if (recorded && recorded.fingerprint !== firstSeen.fingerprint) {
        client.end()
        throw hostKeyMismatchError(host, port, recorded.fingerprint, firstSeen.fingerprint)
      }
      if (!recorded) {
        try {
          hostKeys.setHostKey(host, port, { ...firstSeen, addedAt: Date.now() })
        } catch (e) {
          client.end()
          throw new SshTunnelError('config', `SSH 隧道：无法保存跳板机的主机指纹：${(e as Error).message}`)
        }
      }
    }

    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        // 只监听本机回环地址
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch (e) {
      client.end()
      throw new SshTunnelError('config', `SSH 隧道：无法在本机开端口：${(e as Error).message}`)
    }
    server.on('error', () => undefined)
    if (closedEarly) {
      server.close()
      throw new SshTunnelError('connect', `SSH 连接在隧道就绪前断开（${label}）`)
    }
    // 从这里到构造函数挂上 close 监听之间是同步执行，不会漏掉断开事件
    const tunnel = new SshTunnel(client, server, (server.address() as AddressInfo).port, target, label)
    return tunnel
  }

  get closed(): boolean {
    return this.closedFlag
  }

  /** SSH 连接断开（非主动关闭）时调用；reason 为断开前收到的错误 */
  onClose(listener: (reason?: Error) => void): void {
    if (this.closedFlag) listener(this.lastError)
    else this.listeners.push(listener)
  }

  /**
   * 驱动报错时调用。同时满足两个条件才换成“跳板机到数据库不通”（并附上原始错误）：
   * 最近 FORWARD_ERROR_WINDOW_MS 内有转发被跳板机拒绝，且驱动报的是连接类错误。SQL 语义错误一律原样返回。
   */
  explain(e: unknown): unknown {
    if (e instanceof SshTunnelError || !this.forwardError) return e
    if (Date.now() - this.forwardError.at > FORWARD_ERROR_WINDOW_MS || !isConnectionError(e)) return e
    const reason = this.forwardError.error.message.replace(/^\(SSH\)\s*/, '')
    return new SshTunnelError(
      'forward',
      `跳板机到数据库不通：跳板机 ${this.sshLabel} 无法连接 ${this.target.host}:${this.target.port}（${reason}）\n原始错误：${errorMessage(e)}`
    )
  }

  private forward(sock: Socket): void {
    if (this.closedFlag) {
      sock.destroy()
      return
    }
    this.sockets.add(sock)
    sock.on('close', () => this.sockets.delete(sock))
    sock.on('error', () => undefined)
    const done = (err: Error | undefined, stream?: ClientChannel) => {
      if (err || !stream) {
        this.forwardError = { error: err ?? new Error('转发失败'), at: Date.now() }
        sock.destroy()
        return
      }
      this.forwardError = undefined
      if (sock.destroyed) {
        stream.close()
        return
      }
      stream.on('error', () => sock.destroy())
      stream.on('close', () => sock.destroy())
      sock.on('close', () => stream.close())
      sock.pipe(stream).pipe(sock)
    }
    try {
      this.client.forwardOut('127.0.0.1', sock.remotePort ?? 0, this.target.host, this.target.port, done)
    } catch (e) {
      done(e as Error)
    }
  }

  private teardown(): void {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    this.server.close()
  }

  /** 主动关闭：断开本地监听和 SSH 连接；不会触发 onClose */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = new Promise<void>((resolve) => {
      if (this.closedFlag) {
        resolve()
        return
      }
      this.closedFlag = true
      this.listeners = []
      this.teardown()
      const timer = setTimeout(() => {
        this.client.destroy()
        resolve()
      }, 2000)
      this.client.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      this.client.end()
    })
    return this.closing
  }
}
