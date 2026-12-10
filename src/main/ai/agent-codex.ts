import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AiUsage } from '@shared/types'
import type { AiConfig } from './client'
import { AgentError, type AgentTurnResult, type ChatEmit } from './events'
import { childEnv, findExecutable } from './executables'

// Codex 后端：驱动本机的 codex CLI（codex exec --json），复用它的登录。
// 数据库工具通过应用内部的 MCP 服务提供；Codex 自身运行在只读沙箱和空目录里。

const TOKEN_ENV = 'DBTOOLS_MCP_TOKEN'

export interface CodexMcp {
  name: string
  url: string
  token: string
}

export interface CodexTurn {
  cfg: AiConfig
  prompt: string
  /** 上一轮返回的 thread id；有则续接 */
  resume?: string
  cwd: string
  abort: AbortController
  mcp?: CodexMcp
  /** 不保存会话（一次性生成） */
  ephemeral?: boolean
  emit: ChatEmit
}

function toml(value: string): string {
  return JSON.stringify(value)
}

function tail(lines: string[], max = 300): string {
  const s = lines.join('').replace(/\s+/g, ' ').trim()
  return s.length > max ? '…' + s.slice(-max) : s
}

/** codex exec 的命令行参数；模型和推理强度取 agents.codex，留空则不加对应参数、由 Codex 自己的配置决定 */
export function codexArgs(p: Pick<CodexTurn, 'cfg' | 'resume' | 'mcp' | 'ephemeral'>): string[] {
  const args = ['exec']
  if (p.resume) args.push('resume')
  args.push('--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"')
  const effort = p.cfg.agents.codex.effort?.trim()
  if (effort) args.push('-c', `model_reasoning_effort=${toml(effort)}`)
  if (p.ephemeral) args.push('--ephemeral')
  const model = p.cfg.agents.codex.model.trim()
  if (model) args.push('-m', model)
  if (p.mcp) {
    args.push('-c', `mcp_servers.${p.mcp.name}.url=${toml(p.mcp.url)}`, '-c', `mcp_servers.${p.mcp.name}.bearer_token_env_var=${toml(TOKEN_ENV)}`)
  }
  if (p.resume) args.push(p.resume)
  args.push('-') // 提示词从标准输入传入，避免命令行长度限制
  return args
}

export async function runCodexTurn(p: CodexTurn): Promise<AgentTurnResult> {
  const custom = p.cfg.agents.codex.path.trim()
  const executable = findExecutable('codex', custom)
  if (!executable) {
    throw new AgentError(
      custom
        ? `找不到 Codex 可执行文件：${custom}，请在「设置 → AI」中检查路径`
        : '没有找到 Codex：请先安装并登录（运行一次 codex），或在「设置 → AI」中填写 codex 可执行文件的路径'
    )
  }
  mkdirSync(p.cwd, { recursive: true })

  const args = codexArgs(p)
  const child = spawn(executable, args, {
    cwd: p.cwd,
    env: { ...childEnv(p.cfg.proxy), ...(p.mcp ? { [TOKEN_ENV]: p.mcp.token } : {}) },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const onAbort = () => child.kill('SIGTERM')
  p.abort.signal.addEventListener('abort', onAbort, { once: true })

  const stderr: string[] = []
  child.stderr.on('data', (d: Buffer) => {
    stderr.push(d.toString())
    if (stderr.length > 40) stderr.shift()
  })
  child.stdin.on('error', () => {})
  child.stdin.end(p.prompt)

  let sessionId = p.resume
  let usage: AiUsage | undefined
  let failure: string | undefined
  let completed = false

  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })

  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim().startsWith('{')) continue
      let ev: Record<string, any>
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      switch (ev.type) {
        case 'thread.started':
          if (typeof ev.thread_id === 'string') sessionId = ev.thread_id
          break
        case 'item.completed': {
          const item = ev.item ?? {}
          if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
            p.emit({ type: 'block_start', blockType: 'text' })
            p.emit({ type: 'text_delta', text: item.text })
          } else if (item.type === 'reasoning' && typeof item.text === 'string' && item.text) {
            p.emit({ type: 'block_start', blockType: 'thinking' })
            p.emit({ type: 'thinking_delta', text: item.text })
          }
          break
        }
        case 'turn.completed': {
          completed = true
          const u = ev.usage ?? {}
          usage = {
            inputTokens: Number(u.input_tokens ?? 0),
            outputTokens: Number(u.output_tokens ?? 0),
            cacheReadTokens: Number(u.cached_input_tokens ?? 0)
          }
          break
        }
        case 'turn.failed':
          failure = String(ev.error?.message ?? '未知错误')
          break
        case 'error':
          failure = String(ev.message ?? '未知错误')
          break
      }
    }
    const code = await exited
    if (p.abort.signal.aborted) return { sessionId, usage, stopReason: 'aborted' }
    if (completed && !failure) return { sessionId, usage, stopReason: 'end_turn' }
    const detail = failure ?? tail(stderr)
    if (/login|not logged in|unauthorized|401/i.test(detail)) {
      throw new AgentError('Codex 还没有登录或登录已过期：请在终端运行 codex login')
    }
    throw new AgentError(`Codex 运行失败${code ? `（退出码 ${code}）` : ''}：${detail || '没有返回结果'}`)
  } catch (e) {
    if (e instanceof AgentError || p.abort.signal.aborted) throw e
    throw new AgentError(`无法运行 Codex：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    p.abort.signal.removeEventListener('abort', onAbort)
    if (child.exitCode === null) child.kill('SIGTERM')
  }
}
