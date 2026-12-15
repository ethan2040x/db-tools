import Anthropic from '@anthropic-ai/sdk'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { net } from 'electron'
import type { AgentKind, AgentSettings, AiBackend, EffortSetting } from '@shared/types'
import { AgentError } from './events'

export interface AiConfig {
  apiKey?: string
  baseURL: string
  model: string
  proxy: string
  effort: EffortSetting
  confirmReadonly: boolean
  /** Agent 上下文：补充指令（类似 AGENTS.md 的内容） */
  instructions?: string
  /** Agent 上下文文件的绝对路径 */
  contextFiles?: string[]
  /** api：用 API Key 直连；agent：驱动本机已登录的 agent */
  backend: AiBackend
  agentKind: AgentKind
  agents: Record<AgentKind, AgentSettings>
}

export class AiConfigError extends Error {}

/** 支持服务端拒答回退（server-side fallback）的模型 */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1'])

export interface ClientBundle {
  client: Anthropic
  /** 是否直连 Anthropic 官方 API（自定义网关可能不支持 beta 字段） */
  official: boolean
  /** 本次请求可附加的 beta 参数 */
  extraParams: { betas?: Anthropic.Beta.AnthropicBeta[]; fallbacks?: 'default' }
}

export function createClient(cfg: AiConfig): ClientBundle {
  const official = !cfg.baseURL || /(^|\.)api\.anthropic\.com/.test(safeHost(cfg.baseURL))
  const options: NonNullable<ConstructorParameters<typeof Anthropic>[0]> = {
    baseURL: cfg.baseURL || undefined,
    maxRetries: 2,
    timeout: 10 * 60 * 1000
  }
  if (cfg.apiKey) options.apiKey = cfg.apiKey
  if (cfg.proxy) {
    // 显式代理：使用 undici 自带的 fetch + ProxyAgent，两者版本一致
    options.fetch = undiciFetch as unknown as typeof fetch
    options.fetchOptions = { dispatcher: new ProxyAgent(cfg.proxy) }
  } else if (process.versions.electron && net?.fetch) {
    // 未配置代理：使用 Chromium 网络栈，自动遵循 macOS 系统代理设置
    options.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      net.fetch(input instanceof URL ? input.toString() : input, init)) as typeof fetch
  }

  let client: Anthropic
  try {
    // 未填写 API Key 时，SDK 会尝试 ANTHROPIC_API_KEY 环境变量或 `ant auth login` 的登录凭据
    client = new Anthropic(options)
  } catch (e) {
    if (e instanceof Anthropic.AnthropicError) {
      throw new AiConfigError('还没有配置 Claude API Key：请在「设置 → AI」中填写')
    }
    throw e
  }

  const extraParams: ClientBundle['extraParams'] = {}
  if (official && FALLBACK_MODELS.has(cfg.model)) {
    extraParams.betas = ['server-side-fallback-2026-07-01']
    extraParams.fallbacks = 'default'
  }
  return { client, official, extraParams }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** 把 SDK 的异常转换成给用户看的中文提示 */
export function describeAiError(e: unknown, model: string): string {
  if (e instanceof AiConfigError || e instanceof AgentError) return e.message
  if (e instanceof Anthropic.AuthenticationError) return 'API Key 无效或已过期，请在「设置 → AI」中检查'
  if (e instanceof Anthropic.PermissionDeniedError) return `当前 API Key 没有权限使用模型 ${model}`
  if (e instanceof Anthropic.NotFoundError) return `找不到模型 ${model}，请在「设置 → AI」中更换模型或检查 Base URL`
  if (e instanceof Anthropic.RateLimitError) return '请求过于频繁（触发限流），请稍后再试'
  if (e instanceof Anthropic.BadRequestError) return `请求被拒绝：${e.message}`
  if (e instanceof Anthropic.InternalServerError) return `Claude 服务暂时不可用（${e.status}），请稍后再试`
  if (e instanceof Anthropic.APIConnectionTimeoutError) return '请求 Claude API 超时，请检查网络'
  if (e instanceof Anthropic.APIConnectionError) {
    return '无法连接到 Claude API：请检查网络，或在「设置 → AI」中配置代理（例如 http://127.0.0.1:7890）'
  }
  if (e instanceof Anthropic.APIError) return `Claude API 错误（${e.status ?? '未知'}）：${e.message}`
  if (e instanceof Anthropic.AnthropicError) {
    return /api.?key|auth/i.test(e.message) ? '还没有配置 Claude API Key：请在「设置 → AI」中填写' : e.message
  }
  return e instanceof Error ? e.message : String(e)
}
