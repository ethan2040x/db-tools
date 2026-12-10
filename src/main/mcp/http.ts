import { createHash, timingSafeEqual } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

// 只监听本机回环地址的 MCP（Streamable HTTP）宿主。
// 无状态：每个请求新建一个 McpServer，处理完即销毁；每条路由有自己的访问令牌。

export interface McpRoute {
  /** 访问令牌，客户端放在 Authorization: Bearer 头里 */
  token: string
  create(): McpServer
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
const MAX_BODY = 4 * 1024 * 1024

function sameToken(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求体不是合法的 JSON'))
      }
    })
    req.on('error', reject)
  })
}

export class McpHttpHost {
  private server: Server | null = null
  private routes = new Map<string, McpRoute>()
  private boundPort = 0

  get port(): number {
    return this.boundPort
  }

  get running(): boolean {
    return this.server !== null
  }

  url(path: string): string {
    return `http://127.0.0.1:${this.boundPort}${path}`
  }

  setRoute(path: string, route: McpRoute): void {
    this.routes.set(path, route)
  }

  removeRoute(path: string): void {
    this.routes.delete(path)
  }

  /** 开始监听；port 为 0 时由系统分配。端口被占用等错误会抛出 */
  async start(port: number): Promise<void> {
    if (this.server) {
      if (port === 0 || port === this.boundPort) return
      await this.stop()
    }
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((e) => reply(res, 500, e instanceof Error ? e.message : String(e)))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.boundPort = (server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    this.boundPort = 0
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 防 DNS 重绑定：只接受发往本机地址、且不是来自网页的请求
    if (!LOCAL_HOST.test(req.headers.host ?? '')) return reply(res, 403, 'forbidden host')
    const origin = req.headers.origin
    if (origin && !LOCAL_ORIGIN.test(origin)) return reply(res, 403, 'forbidden origin')

    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = this.routes.get(path)
    if (!route) return reply(res, 404, 'not found')

    const auth = req.headers.authorization ?? ''
    const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!given || !sameToken(given, route.token)) {
      return reply(res, 401, '缺少或错误的访问令牌', { 'www-authenticate': 'Bearer' })
    }
    if (req.method !== 'POST') return reply(res, 405, 'method not allowed', { allow: 'POST' })

    let body: unknown
    try {
      body = await readBody(req)
    } catch (e) {
      return reply(res, 400, e instanceof Error ? e.message : String(e))
    }

    const mcp = route.create()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void mcp.close()
    })
    await mcp.connect(transport)
    await transport.handleRequest(req, res, body)
  }
}
