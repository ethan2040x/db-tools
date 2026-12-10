import { mkdirSync } from 'node:fs'
import type { CanUseTool, EffortLevel, Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AiUsage } from '@shared/types'
import type { ConnectionManager } from '../db/manager'
import type { AiConfig } from './client'
import { AgentError, type AgentTurnResult, type ChatEmit } from './events'
import { childEnv, findExecutable } from './executables'
import {
  DB_TOOL_DESCRIPTIONS,
  DB_TOOL_NAMES,
  DB_TOOL_SHAPES,
  QUERY_DENIED_MESSAGE,
  type ToolOutcome,
  type ToolTarget,
  isDbToolName,
  readonlyRejection,
  runDbTool
} from './tools'

// Claude Agent 后端：用 Claude Agent SDK 驱动本机的 Claude Code，复用它的登录凭据。
// 内置工具全部关闭，只通过进程内 MCP 服务暴露三个只读数据库工具。

const SERVER = 'db'
const PREFIX = `mcp__${SERVER}__`
const CLIENT_APP = 'ai-db-tools/0.1.0'

const ASSISTANT_ERRORS: Record<string, string> = {
  authentication_failed: 'Claude Code 还没有登录或登录已过期：请在终端运行 claude 并执行 /login',
  oauth_org_not_allowed: '当前登录的 Claude 账号所在组织不允许使用，请在终端运行 claude 并重新 /login',
  billing_error: 'Claude 账号的额度或账单有问题，请在 Claude Code 中检查',
  rate_limit: '触发了 Claude 的用量限制，请稍后再试',
  overloaded: 'Claude 服务繁忙，请稍后再试',
  server_error: 'Claude 服务暂时不可用，请稍后再试'
}

function stripPrefix(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name
}

/** 同一次工具调用在「执行回调」和「消息流」里没有共同的 id，用工具名加关键参数对应 */
function callKey(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  return JSON.stringify([name, i.sql ?? i.table ?? '', i.schema ?? '', i.database ?? ''])
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => (b && typeof b === 'object' && 'text' in b && typeof b.text === 'string' ? b.text : ''))
    .join('')
}

function oneLine(text: string, max = 200): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

/** 每轮共用的 SDK 选项；模型和推理强度取 agents.claude，留空则不传、由 Claude Code 自己决定 */
export function baseOptions(cfg: AiConfig, cwd: string, abort: AbortController, stderr: string[]): Options {
  mkdirSync(cwd, { recursive: true })
  const custom = cfg.agents.claude.path.trim()
  const executable = findExecutable('claude', custom)
  if (custom && !executable) throw new AgentError(`找不到 Claude Code 可执行文件：${custom}，请在「设置 → AI」中检查路径`)
  return {
    abortController: abort,
    cwd,
    // 找不到本机安装时留空，交给 SDK 使用随包附带的 Claude Code
    pathToClaudeCodeExecutable: executable,
    model: cfg.agents.claude.model.trim() || undefined,
    effort: (cfg.agents.claude.effort?.trim() || undefined) as EffortLevel | undefined,
    thinking: { type: 'adaptive', display: 'summarized' },
    // 关闭全部内置工具（Bash、读写文件、联网等），agent 只能使用下面注册的数据库工具
    tools: [],
    strictMcpConfig: true,
    permissionMode: 'default',
    includePartialMessages: true,
    // 读取用户级设置，沿用本机 Claude Code 的登录方式和网关配置；不读项目级设置
    settingSources: ['user'],
    env: { ...childEnv(cfg.proxy), CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP },
    stderr: (data) => {
      stderr.push(data)
      if (stderr.length > 40) stderr.shift()
    }
  }
}

async function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  try {
    return await import('@anthropic-ai/claude-agent-sdk')
  } catch (e) {
    throw new AgentError(`无法加载 Claude Agent SDK：${e instanceof Error ? e.message : String(e)}`)
  }
}

function startupError(e: unknown, stderr: string[]): AgentError {
  const msg = e instanceof Error ? e.message : String(e)
  if (/ENOENT|not found|executable/i.test(msg)) {
    return new AgentError('没有找到 Claude Code：请先安装（https://claude.com/claude-code），或在「设置 → AI」中填写 claude 可执行文件的路径')
  }
  const tail = oneLine(stderr.join(''), 300)
  return new AgentError(`Claude Agent 运行失败：${msg}${tail ? `（${tail}）` : ''}`)
}

export interface ClaudeAgentTurn {
  cfg: AiConfig
  system: string
  userText: string
  /** 上一轮返回的会话标识；有则续接上下文 */
  resume?: string
  cwd: string
  abort: AbortController
  manager: ConnectionManager
  target: ToolTarget
  emit: ChatEmit
  waitForApproval(toolUseId: string): Promise<boolean>
}

export async function runClaudeAgentTurn(p: ClaudeAgentTurn): Promise<AgentTurnResult> {
  const sdk = await loadSdk()
  const stderr: string[] = []
  const options = baseOptions(p.cfg, p.cwd, p.abort, stderr)

  /** 工具执行结果，等消息流里对应的 tool_result 到达时再推给界面 */
  const outcomes = new Map<string, ToolOutcome[]>()
  const uses = new Map<string, { name: string; input: unknown }>()
  const started = new Set<string>()

  const start = (id: string, name: string, input: unknown, needsApproval: boolean): void => {
    if (started.has(id)) return
    started.add(id)
    uses.set(id, { name, input })
    p.emit({ type: 'tool_start', toolUseId: id, name, input, needsApproval })
  }

  const server = sdk.createSdkMcpServer({
    name: SERVER,
    version: '0.1.0',
    alwaysLoad: true,
    tools: DB_TOOL_NAMES.map((name) =>
      sdk.tool(
        name,
        DB_TOOL_DESCRIPTIONS[name],
        DB_TOOL_SHAPES[name],
        async (args: unknown) => {
          const outcome = await runDbTool(p.manager, name, args, p.target)
          const key = callKey(name, args)
          outcomes.set(key, [...(outcomes.get(key) ?? []), outcome])
          return { content: [{ type: 'text' as const, text: outcome.text }], isError: !outcome.ok }
        },
        { annotations: { readOnlyHint: true } }
      )
    )
  })

  const confirm = p.cfg.confirmReadonly
  const queryTool = `${PREFIX}run_readonly_query`

  // 不设 allowedTools，所有工具调用都由这里裁决：只放行三个数据库工具
  const canUseTool: CanUseTool = async (toolName, input, { toolUseID }) => {
    if (!toolName.startsWith(PREFIX) || !isDbToolName(stripPrefix(toolName))) {
      return { behavior: 'deny', message: `不允许使用工具 ${toolName}` }
    }
    if (toolName !== queryTool || !confirm) return { behavior: 'allow', updatedInput: input }
    // 注定会被只读校验拒绝的语句不必打扰用户，放行后由工具自己返回拒绝原因
    if (await readonlyRejection(p.manager, p.target, input)) {
      start(toolUseID, 'run_readonly_query', input, false)
      return { behavior: 'allow', updatedInput: input }
    }
    start(toolUseID, 'run_readonly_query', input, true)
    return (await p.waitForApproval(toolUseID))
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: QUERY_DENIED_MESSAGE }
  }

  options.systemPrompt = p.system
  options.mcpServers = { [SERVER]: server }
  options.canUseTool = canUseTool
  options.resume = p.resume

  // canUseTool 需要流式输入模式：以只产出一条消息的异步迭代器传入
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: p.userText }, parent_tool_use_id: null } as SDKUserMessage
  }

  let sessionId: string | undefined
  let assistantError: string | undefined
  try {
    for await (const m of sdk.query({ prompt: prompt(), options })) {
      if ('session_id' in m && typeof m.session_id === 'string' && m.session_id) sessionId = m.session_id

      if (m.type === 'stream_event') {
        if (m.parent_tool_use_id) continue
        const ev = m.event
        if (ev.type === 'content_block_start') {
          const t = ev.content_block.type
          if (t === 'text' || t === 'thinking') p.emit({ type: 'block_start', blockType: t })
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta.type === 'text_delta') p.emit({ type: 'text_delta', text: ev.delta.text })
          else if (ev.delta.type === 'thinking_delta') p.emit({ type: 'thinking_delta', text: ev.delta.thinking })
        }
      } else if (m.type === 'assistant') {
        if (m.error) assistantError = ASSISTANT_ERRORS[m.error] ?? assistantError
        for (const block of m.message.content) {
          if (block.type !== 'tool_use') continue
          const name = stripPrefix(block.name)
          uses.set(block.id, { name, input: block.input })
          // 需要确认的查询由 canUseTool 负责发出 tool_start（带确认按钮）
          if (!(confirm && name === 'run_readonly_query')) start(block.id, name, block.input, false)
        }
      } else if (m.type === 'user') {
        const content = m.message.content
        if (!Array.isArray(content)) continue
        for (const block of content) {
          if (block.type !== 'tool_result') continue
          const use = uses.get(block.tool_use_id)
          if (!use) continue
          start(block.tool_use_id, use.name, use.input, false)
          const outcome = outcomes.get(callKey(use.name, use.input))?.shift()
          if (outcome) {
            p.emit({ type: 'tool_result', toolUseId: block.tool_use_id, ok: outcome.ok, summary: outcome.summary, resultSet: outcome.resultSet })
          } else {
            // 工具没有真正执行（被拒绝、被中止等），用 agent 回填的文本做摘要
            const text = oneLine(resultText(block.content))
            const denied = text.includes(QUERY_DENIED_MESSAGE.slice(0, 12))
            p.emit({ type: 'tool_result', toolUseId: block.tool_use_id, ok: false, summary: denied ? '已拒绝执行' : text || '未执行' })
          }
        }
      } else if (m.type === 'result') {
        const usage: AiUsage = {
          inputTokens: m.usage.input_tokens + (m.usage.cache_read_input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0),
          outputTokens: m.usage.output_tokens,
          cacheReadTokens: m.usage.cache_read_input_tokens ?? 0
        }
        if (m.subtype === 'success' && !m.is_error) return { sessionId, usage, stopReason: m.stop_reason ?? 'end_turn' }
        const detail = m.subtype === 'success' ? m.result : m.subtype === 'error_max_turns' ? '工具调用轮数超过上限' : m.errors.join('；')
        throw new AgentError(assistantError ?? `Claude Agent 返回错误：${oneLine(detail, 300) || m.subtype}`)
      }
    }
  } catch (e) {
    if (e instanceof AgentError || p.abort.signal.aborted) throw e
    throw assistantError ? new AgentError(assistantError) : startupError(e, stderr)
  }
  if (p.abort.signal.aborted) return { sessionId, stopReason: 'aborted' }
  throw new AgentError(assistantError ?? 'Claude Agent 没有返回结果就结束了')
}

export interface ClaudeAgentInline {
  cfg: AiConfig
  system: string
  userText: string
  cwd: string
  abort: AbortController
  onDelta(text: string): void
}

/** 不带工具的一次性生成（编辑器内联 ⌘K），返回完整文本 */
export async function runClaudeAgentInline(p: ClaudeAgentInline): Promise<string> {
  const sdk = await loadSdk()
  const stderr: string[] = []
  const options = baseOptions(p.cfg, p.cwd, p.abort, stderr)
  options.systemPrompt = p.system
  options.mcpServers = {}
  options.thinking = { type: 'adaptive' }
  options.maxTurns = 1
  options.persistSession = false

  let assistantError: string | undefined
  let streamed = ''
  try {
    for await (const m of sdk.query({ prompt: p.userText, options })) {
      if (m.type === 'stream_event') {
        const ev = m.event
        if (!m.parent_tool_use_id && ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          streamed += ev.delta.text
          p.onDelta(ev.delta.text)
        }
      } else if (m.type === 'assistant') {
        if (m.error) assistantError = ASSISTANT_ERRORS[m.error] ?? assistantError
      } else if (m.type === 'result') {
        if (m.subtype === 'success' && !m.is_error) return streamed || m.result
        const detail = m.subtype === 'success' ? m.result : m.errors.join('；')
        throw new AgentError(assistantError ?? `Claude Agent 返回错误：${oneLine(detail, 300) || m.subtype}`)
      }
    }
  } catch (e) {
    if (e instanceof AgentError || p.abort.signal.aborted) throw e
    throw assistantError ? new AgentError(assistantError) : startupError(e, stderr)
  }
  throw new AgentError(assistantError ?? 'Claude Agent 没有返回结果就结束了')
}
