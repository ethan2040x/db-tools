import type { ConnectionInfo, McpStatus } from '@shared/types'
import type { ConnectionManager } from '../db/manager'
import { errorMessage } from '../db/driver'
import { createExternalMcpServer } from './external'
import { McpHttpHost } from './http'

const PATH = '/mcp'

export interface McpBridgeDeps {
  manager: ConnectionManager
  listConnections(): ConnectionInfo[]
  getSettings(): { enabled: boolean; port: number }
  getToken(regenerate?: boolean): string
  /** 是否在执行只读查询前征求用户同意 */
  confirmReadonly(): boolean
  confirm(query: { sql: string; purpose?: string; connectionName: string }): Promise<boolean>
}

/** 按设置启停对外的 MCP 服务，并向界面报告状态 */
export class McpBridge {
  private host = new McpHttpHost()
  private error: string | undefined

  constructor(private readonly deps: McpBridgeDeps) {}

  /** 让运行状态与设置一致；启动失败（例如端口被占用）记录到状态里，不抛出 */
  async sync(): Promise<McpStatus> {
    const { enabled, port } = this.deps.getSettings()
    this.error = undefined
    if (!enabled) {
      await this.host.stop()
      return this.status()
    }
    const deps = this.deps
    this.host.setRoute(PATH, {
      token: deps.getToken(),
      create: () =>
        createExternalMcpServer({
          manager: deps.manager,
          listConnections: deps.listConnections,
          approve: (q) => (deps.confirmReadonly() ? deps.confirm(q) : Promise.resolve(true))
        })
    })
    try {
      await this.host.start(port)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      this.error = code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请换一个端口` : errorMessage(e)
    }
    return this.status()
  }

  async regenerateToken(): Promise<McpStatus> {
    this.deps.getToken(true)
    return this.sync()
  }

  status(): McpStatus {
    const { enabled, port } = this.deps.getSettings()
    return {
      enabled,
      running: this.host.running,
      port,
      url: `http://127.0.0.1:${port}${PATH}`,
      token: enabled ? this.deps.getToken() : '',
      error: this.error
    }
  }

  stop(): Promise<void> {
    return this.host.stop()
  }
}
