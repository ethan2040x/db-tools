import { randomBytes, randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ConnectionManager } from '../db/manager'
import type { ChatEmit } from '../ai/events'
import { DB_TOOL_DESCRIPTIONS, DB_TOOL_NAMES, DB_TOOL_SHAPES, type ToolTarget, readonlyRejection, runDbTool } from '../ai/tools'
import { McpHttpHost } from './http'

// 给应用自己驱动的 agent（Codex、Antigravity）用的内部 MCP 服务。
// 每个对话一条带独立令牌的路由，工具绑定在该对话当前的连接上；
// 工具卡片和“执行前确认”都在这里产生，所以不依赖各家 agent 自己的事件格式和权限机制。

export const SESSION_MCP_NAME = 'db'

/** 一轮对话期间工具调用所需的上下文 */
export interface TurnBinding {
  target: ToolTarget
  emit: ChatEmit
  confirmReadonly: boolean
  waitForApproval(toolUseId: string): Promise<boolean>
}

export interface SessionMcpEndpoint {
  url: string
  token: string
  /** 开始一轮对话前绑定上下文；返回的函数在这一轮结束时调用 */
  bind(binding: TurnBinding): () => void
  dispose(): void
}

export class SessionMcp {
  private host = new McpHttpHost()

  constructor(private readonly manager: ConnectionManager) {}

  async open(): Promise<SessionMcpEndpoint> {
    await this.host.start(0)
    const path = `/s/${randomUUID()}`
    const token = randomBytes(24).toString('base64url')
    let current: TurnBinding | null = null
    const manager = this.manager

    this.host.setRoute(path, {
      token,
      create: () => {
        const server = new McpServer({ name: SESSION_MCP_NAME, version: '0.1.0' })
        for (const name of DB_TOOL_NAMES) {
          server.registerTool(
            name,
            { description: DB_TOOL_DESCRIPTIONS[name], inputSchema: DB_TOOL_SHAPES[name], annotations: { readOnlyHint: true, openWorldHint: false } },
            async (args: unknown) => {
              const turn = current
              if (!turn) return { content: [{ type: 'text' as const, text: '当前没有进行中的对话，工具不可用' }], isError: true }
              const id = `mcp_${randomUUID()}`
              // 注定被只读校验拒绝的语句不需要用户确认
              const ask = name === 'run_readonly_query' && turn.confirmReadonly && !(await readonlyRejection(manager, turn.target, args))
              turn.emit({ type: 'tool_start', toolUseId: id, name, input: args, needsApproval: ask })
              const outcome = await runDbTool(manager, name, args, turn.target, { approve: ask ? () => turn.waitForApproval(id) : undefined })
              turn.emit({ type: 'tool_result', toolUseId: id, ok: outcome.ok, summary: outcome.summary, resultSet: outcome.resultSet })
              return { content: [{ type: 'text' as const, text: outcome.text }], isError: !outcome.ok }
            }
          )
        }
        return server
      }
    })

    return {
      url: this.host.url(path),
      token,
      bind: (binding) => {
        current = binding
        return () => {
          if (current === binding) current = null
        }
      },
      dispose: () => this.host.removeRoute(path)
    }
  }

  stop(): Promise<void> {
    return this.host.stop()
  }
}
