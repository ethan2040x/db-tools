import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentChoice, AiUsage } from '@shared/types'
import { AgentError, type AgentTurnResult, type ChatEmit } from './events'
import { isDbToolName } from './tools'

// 最小的 ACP（Agent Client Protocol，v1）客户端：通过标准输入输出与 agent 进程交换 JSON-RPC。
// 只实现本应用需要的部分：initialize、session/new、session/set_model、session/set_config_option、
// session/prompt、session/cancel，
// 以及 agent 发来的 session/update 通知和 session/request_permission 请求。
// 不向 agent 提供文件读写和终端能力。

export interface AcpMcpServer {
  name: string
  url: string
  token: string
}

export interface AcpLaunch {
  label: string
  command: string
  args: string[]
  env: Record<string, string | undefined>
  cwd: string
  /** 没有登录时给用户的提示 */
  loginHint: string
  mcp?: AcpMcpServer
  model?: string
  /** 推理强度，通过会话配置项 thought_level 设置；留空不设置 */
  effort?: string
}

type Json = Record<string, any>

interface Pending {
  resolve(value: Json): void
  reject(error: Error): void
}

export class AcpSession {
  private child!: ChildProcessWithoutNullStreams
  private nextId = 0
  private pending = new Map<number, Pending>()
  private stderr: string[] = []
  private sessionId = ''
  private emit: ChatEmit | null = null
  private lastBlock: 'text' | 'thinking' | null = null
  private closed = false
  private exitError: Error | null = null
  private models: AgentChoice[] = []

  private constructor(private readonly launch: AcpLaunch) {}

  static async start(launch: AcpLaunch): Promise<AcpSession> {
    const s = new AcpSession(launch)
    try {
      await s.open()
      return s
    } catch (e) {
      s.dispose()
      throw e
    }
  }

  get id(): string {
    return this.sessionId
  }

  get alive(): boolean {
    return !this.closed
  }

  /** 建会话时 agent 返回的可用模型 */
  get availableModels(): AgentChoice[] {
    return this.models
  }

  private async open(): Promise<void> {
    const { launch } = this
    mkdirSync(launch.cwd, { recursive: true })
    this.child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdin.on('error', () => {})
    this.child.stderr.on('data', (d: Buffer) => {
      this.stderr.push(d.toString())
      if (this.stderr.length > 40) this.stderr.shift()
    })
    const fail = (e: Error) => {
      if (this.closed) return
      this.closed = true
      this.exitError = e
      for (const p of this.pending.values()) p.reject(e)
      this.pending.clear()
    }
    this.child.once('error', (e) => fail(new AgentError(`无法启动 ${launch.label}：${e.message}`)))
    this.child.once('close', (code) => fail(new AgentError(`${launch.label} 进程已退出${code ? `（退出码 ${code}）` : ''}${this.stderrTail()}`)))
    createInterface({ input: this.child.stdout }).on('line', (line) => this.onLine(line))

    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ai-db-tools', title: 'AI DB Tools', version: '0.1.0' }
    })
    const mcpServers: Json[] = []
    if (launch.mcp) {
      if (!init.agentCapabilities?.mcpCapabilities?.http) {
        throw new AgentError(`${launch.label} 不支持通过 HTTP 连接 MCP 服务，无法向它提供数据库工具`)
      }
      mcpServers.push({
        type: 'http',
        name: launch.mcp.name,
        url: launch.mcp.url,
        headers: [{ name: 'Authorization', value: `Bearer ${launch.mcp.token}` }]
      })
    }
    let session: Json
    try {
      session = await this.request('session/new', { cwd: launch.cwd, mcpServers })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/auth|login|credential|sign.?in/i.test(msg)) throw new AgentError(launch.loginHint)
      throw e
    }
    this.sessionId = String(session.sessionId ?? '')
    if (!this.sessionId) throw new AgentError(`${launch.label} 没有返回会话`)
    const available: Json[] = Array.isArray(session.models?.availableModels) ? session.models.availableModels : []
    this.models = available
      .filter((m) => typeof m?.modelId === 'string' && m.modelId)
      .map((m) => ({ id: String(m.modelId), label: typeof m.name === 'string' && m.name ? m.name : String(m.modelId) }))
    if (launch.model) {
      try {
        await this.request('session/set_model', { sessionId: this.sessionId, modelId: launch.model })
      } catch (e) {
        const ids = this.models.map((m) => m.id).join('、')
        throw new AgentError(`${launch.label} 无法切换到模型 ${launch.model}${ids ? `。可用的模型：${ids}` : `：${e instanceof Error ? e.message : e}`}`)
      }
    }
    // 先切模型再设强度：模型 id 里可能带着强度后缀，以单独设置的强度为准
    if (launch.effort) {
      const options: Json[] = Array.isArray(session.configOptions) ? session.configOptions : []
      const option = options.find((o) => o?.category === 'thought_level') ?? options.find((o) => o?.id === 'thought_level')
      if (!option?.id) throw new AgentError(`${launch.label} 不支持设置思考深度，请在「设置 → AI」中改为「默认」`)
      try {
        await this.request('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value: launch.effort })
      } catch (e) {
        throw new AgentError(`${launch.label} 无法把思考深度设为 ${launch.effort}：${e instanceof Error ? e.message : e}`)
      }
    }
  }

  private stderrTail(): string {
    const s = this.stderr.join('').replace(/\s+/g, ' ').trim()
    return s ? `：${s.length > 300 ? '…' + s.slice(-300) : s}` : ''
  }

  private send(message: Json): void {
    if (!this.closed) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  private request(method: string, params: Json): Promise<Json> {
    if (this.closed) return Promise.reject(this.exitError ?? new AgentError(`${this.launch.label} 已关闭`))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
    })
  }

  private onLine(line: string): void {
    if (!line.trim().startsWith('{')) return
    let m: Json
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.method === undefined) {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.error) p.reject(new AgentError(`${this.launch.label}：${m.error.message ?? JSON.stringify(m.error)}`))
      else p.resolve(m.result ?? {})
      return
    }
    if (m.method === 'session/update') {
      this.onUpdate(m.params?.update ?? {})
    } else if (m.method === 'session/request_permission') {
      this.send({ id: m.id, result: { outcome: this.decide(m.params ?? {}) } })
    } else if (m.id !== undefined) {
      // 文件、终端等能力一律不提供
      this.send({ id: m.id, error: { code: -32601, message: 'Method not supported by this client' } })
    }
  }

  private onUpdate(u: Json): void {
    const text = u.content?.type === 'text' && typeof u.content.text === 'string' ? u.content.text : ''
    // 工具调用之后的文字另起一段
    if (u.sessionUpdate === 'tool_call') this.lastBlock = null
    const kind = u.sessionUpdate === 'agent_message_chunk' ? 'text' : u.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : null
    if (!this.emit || !text || !kind) return
    if (this.lastBlock !== kind) {
      this.lastBlock = kind
      this.emit({ type: 'block_start', blockType: kind })
    }
    this.emit(kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', text })
  }

  /** 只放行对本应用数据库工具的调用，其他工具（命令、文件、联网等）一律拒绝 */
  private decide(params: Json): Json {
    const options: Json[] = Array.isArray(params.options) ? params.options : []
    const call: Json = params.toolCall ?? {}
    const raw: Json = call.rawInput ?? call.args ?? {}
    const server = this.launch.mcp?.name
    const ours =
      !!server &&
      ((raw.ServerName === server && isDbToolName(String(raw.ToolName ?? ''))) ||
        (raw.server === server && isDbToolName(String(raw.tool ?? ''))) ||
        [call.name, call.title].some((s) => typeof s === 'string' && new RegExp(`^mcp__${server}__(\\w+)$`).test(s) && isDbToolName(s.split('__')[2])))
    const pick = (kinds: string[]) => options.find((o) => kinds.includes(o.kind))
    const option = ours ? pick(['allow_once']) : pick(['reject_once', 'reject_always'])
    return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
  }

  /** 发送一条消息并等待这一轮结束；期间的文本和思考通过 emit 流式推送 */
  async prompt(text: string, emit: ChatEmit, abort: AbortController): Promise<AgentTurnResult> {
    this.emit = emit
    this.lastBlock = null
    const onAbort = () => this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } })
    abort.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const r = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] })
      const u = r.usage
      const usage: AiUsage | undefined = u
        ? {
            inputTokens: Number(u.inputTokens ?? 0),
            outputTokens: Number(u.outputTokens ?? 0),
            cacheReadTokens: Number(u.cachedReadTokens ?? 0)
          }
        : undefined
      const stop = String(r.stopReason ?? 'end_turn')
      if (stop === 'refusal') throw new AgentError(`${this.launch.label} 拒绝回答这个请求。可以换个说法再试。`)
      return { sessionId: this.sessionId, usage, stopReason: stop === 'cancelled' ? 'aborted' : stop }
    } finally {
      abort.signal.removeEventListener('abort', onAbort)
      this.emit = null
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) p.reject(new AgentError(`${this.launch.label} 已关闭`))
    this.pending.clear()
    this.child?.kill('SIGTERM')
  }
}
