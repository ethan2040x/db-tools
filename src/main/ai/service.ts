import Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentChoice, AgentKind, AiChatRequest, AiContext, AiEvent, AiInlineEvent, AiInlineRequest, AiUsage, DatabaseAnnotations, DbType, ImportAssistRequest, TestDataRequest } from '@shared/types'
import { stripCodeFence } from '@shared/sql'
import { annotationKey } from '@shared/annotations'
import { AI_SAMPLE_CELL_CHARS, clipSamples, clipText } from '@shared/importing'
import { sqlDialect } from '@shared/types'
import type { ConnectionManager } from '../db/manager'
import { errorMessage, qualifiedName } from '../db/driver'
import { type AcpLaunch, AcpSession } from './agent-acp'
import { runClaudeAgentInline, runClaudeAgentTurn } from './agent-claude'
import { runCodexTurn } from './agent-codex'
import { type AiConfig, createClient, describeAiError } from './client'
import { contextBlock, resultForModel, schemaBlock } from './context'
import { AgentError, type AgentTurnResult, type ChatEmit, type DistributiveOmit } from './events'
import { childEnv, findExecutable } from './executables'
import type { ConversationStore } from './history'
import {
  ANNOTATE_SYSTEM_PROMPT,
  CHAT_SYSTEM_PROMPT,
  IMPORT_DDL_SYSTEM_PROMPT,
  IMPORT_MAPPING_SYSTEM_PROMPT,
  INLINE_SYSTEM_PROMPT,
  TESTDATA_SYSTEM_PROMPT,
  agentPreamble
} from './prompts'
import { buildTestDataPrompt, gatherTestData } from './testData'
import { withUserContext } from './userContext'
import { SESSION_MCP_NAME, SessionMcp, type SessionMcpEndpoint } from '../mcp/session'
import { DB_TOOL_DESCRIPTIONS, DB_TOOL_JSON_SCHEMAS, DB_TOOL_NAMES, type ToolTarget, formatTableDetail, runDbTool } from './tools'

type BetaMessage = Anthropic.Beta.Messages.BetaMessage
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam
type BetaTool = Anthropic.Beta.Messages.BetaTool
type BetaToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock
type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam

/** 「AI 生成备注」最多取的样例行数 */
const ANNOTATE_SAMPLE_ROWS = 5

/** 「AI 生成备注」取样例数据的只读查询；Redis 不单独取（键分组的结构里已有示例键），返回 undefined */
export function sampleQuery(dialect: DbType, ref: { database: string; schema?: string; table: string }): string | undefined {
  const sql = sqlDialect(dialect)
  if (sql) return `SELECT * FROM ${qualifiedName(sql, ref)} LIMIT ${ANNOTATE_SAMPLE_ROWS}`
  if (dialect === 'elasticsearch') return `GET /${encodeURIComponent(ref.table)}/_search\n{"size": ${ANNOTATE_SAMPLE_ROWS}}`
  return undefined
}

/**
 * 结构快照的哈希（schemaKey 的一部分）。业务备注也计入：用户改了备注，下一轮要重新发送结构。
 * 没有任何备注时只哈希结构文本（与加备注功能之前的口径一致，旧对话升级后不会多发一次结构）；
 * 有备注时按键排序后序列化，键的顺序变化不会触发重发。
 */
export function schemaHash(block: string, annotations: DatabaseAnnotations): string {
  const h = createHash('sha1').update(block)
  if (Object.keys(annotations).length > 0) h.update('\u0000').update(stableStringify(annotations))
  return h.digest('hex')
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const obj = v as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

/** 一轮对话中最多的工具调用回合数 */
const MAX_TOOL_ROUNDS = 15

function toolDefinitions(eagerStreaming: boolean): BetaTool[] {
  // 工具参数都很小；只有直连官方 API 时才开启 eager_input_streaming（部分网关不认这个字段）
  const eager = eagerStreaming ? { eager_input_streaming: true } : {}
  return DB_TOOL_NAMES.map((name) => ({
    name,
    description: DB_TOOL_DESCRIPTIONS[name],
    input_schema: DB_TOOL_JSON_SCHEMAS[name],
    ...eager
  }))
}

interface Conversation {
  /** 产生这段历史的后端；切换后端后旧历史不能沿用 */
  backend?: string
  messages: BetaMessageParam[]
  /** Agent 后端的会话标识，用于续接上下文 */
  agentSessionId?: string
  /** Codex / Antigravity：这个对话专用的内部 MCP 入口 */
  mcp?: SessionMcpEndpoint
  /** Antigravity：常驻的 ACP 会话进程，以及创建它时的启动参数签名 */
  acp?: AcpSession
  acpKey?: string
  /** 上次发送给模型的结构快照：`连接::库::内容哈希` */
  schemaKey?: string
  abort?: AbortController
  busy: boolean
  /** 从本机记录恢复、还没有成功跑过一轮 */
  restored?: boolean
  /** 记录已被用户删除，不要再写回磁盘 */
  deleted?: boolean
}

export interface AiServiceDeps {
  getConfig(): AiConfig
  manager: ConnectionManager
  connectionName(id: string): string | undefined
  emit(event: AiEvent): void
  emitInline(event: AiInlineEvent): void
  /** Agent 后端的工作目录（会话记录保存在这里对应的位置）；默认用临时目录 */
  agentWorkdir?: string
  /** 本机对话记录；提供后，模型侧的上下文会随记录保存，重启后可以接着聊 */
  history?: ConversationStore
}

/** 内联生成的输出被截断时的提示（⌘K、AI 生成备注、导入草稿、测试数据共用） */
export const INLINE_TRUNCATED_MESSAGE = '输出被截断：AI 的输出达到长度上限，结果不完整。请缩小范围（例如减少行数、缩短需求）后重试'

function backendKey(cfg: AiConfig): string {
  return cfg.backend === 'agent' ? `agent:${cfg.agentKind}` : 'api'
}

/** Antigravity 会话的启动参数签名：任何一项变化都要重开会话 */
export function acpKeyOf(cfg: AiConfig): string {
  const a = cfg.agents.agy
  return JSON.stringify([a.path, a.model, a.effort ?? '', cfg.proxy])
}

function targetOf(ctx: AiContext): ToolTarget {
  return { connectionId: ctx.connectionId, database: ctx.database }
}

export class AiService {
  private conversations = new Map<string, Conversation>()
  private approvals = new Map<string, (approved: boolean) => void>()
  private inlineAborts = new Map<string, AbortController>()
  private versions = new Map<string, string>()
  /** 建会话时 agent 实际返回的可用模型（目前只有 Antigravity），只保存在内存里 */
  private dynamicModels: Partial<Record<AgentKind, AgentChoice[]>> = {}

  private sessionMcp: SessionMcp

  constructor(private readonly deps: AiServiceDeps) {
    this.sessionMcp = new SessionMcp(deps.manager)
  }

  /** 释放一个对话占用的 agent 进程和 MCP 入口 */
  private release(conv: Conversation): void {
    conv.acp?.dispose()
    conv.mcp?.dispose()
    conv.acp = undefined
    conv.acpKey = undefined
    conv.mcp = undefined
    conv.agentSessionId = undefined
  }

  /** 退出应用前调用：结束所有 agent 进程并关闭内部 MCP 服务 */
  async dispose(): Promise<void> {
    for (const conv of this.conversations.values()) {
      conv.abort?.abort()
      this.release(conv)
    }
    for (const abort of this.inlineAborts.values()) abort.abort()
    await this.sessionMcp.stop()
  }

  private conversation(id: string): Conversation {
    let c = this.conversations.get(id)
    if (!c) {
      c = { messages: [], busy: false }
      const saved = this.deps.history?.loadModel(id)
      if (saved) {
        c.backend = saved.backend
        c.messages = saved.messages as BetaMessageParam[]
        c.agentSessionId = saved.agentSessionId
        c.schemaKey = saved.schemaKey
        c.restored = true
      }
      this.conversations.set(id, c)
    }
    return c
  }

  /** 把模型侧的上下文写入本机记录 */
  private persist(id: string, conv: Conversation): void {
    if (conv.deleted || !this.deps.history) return
    // Antigravity 的上下文在常驻进程里，进程结束后无法续接，不保存会话标识
    const resumable = conv.backend !== 'agent:agy'
    try {
      this.deps.history.saveModel(id, {
        backend: conv.backend,
        messages: conv.messages,
        agentSessionId: resumable ? conv.agentSessionId : undefined,
        schemaKey: resumable ? conv.schemaKey : undefined
      })
    } catch {
      // 写盘失败不影响当前对话
    }
  }

  /** 删除一个对话：结束它占用的资源，并删掉本机记录 */
  forget(conversationId: string): void {
    const conv = this.conversations.get(conversationId)
    if (conv) conv.deleted = true
    this.reset(conversationId)
    this.deps.history?.remove(conversationId)
  }

  /** 清空全部对话：先停止进行中的回答、释放资源，再删掉全部本机记录 */
  forgetAll(): void {
    for (const [id, conv] of [...this.conversations]) {
      conv.deleted = true
      this.reset(id)
    }
    this.deps.history?.clear()
  }

  reset(conversationId: string): void {
    const conv = this.conversations.get(conversationId)
    if (conv) {
      conv.abort?.abort()
      this.release(conv)
    }
    this.conversations.delete(conversationId)
  }

  stop(conversationId: string): void {
    this.conversations.get(conversationId)?.abort?.abort()
  }

  approve(toolUseId: string, approved: boolean): void {
    this.approvals.get(toolUseId)?.(approved)
    this.approvals.delete(toolUseId)
  }

  private async serverVersion(connectionId: string): Promise<string | undefined> {
    if (!this.versions.has(connectionId)) {
      try {
        this.versions.set(connectionId, await (await this.deps.manager.ready(connectionId)).serverVersion())
      } catch {
        return undefined
      }
    }
    return this.versions.get(connectionId)
  }

  /** 连接的方言；走 SSH 隧道且隧道建不起来时返回 undefined（之后的工具调用会给出具体原因） */
  private async dialectOf(ctx: AiContext): Promise<DbType | undefined> {
    if (!ctx.connectionId) return undefined
    try {
      return (await this.deps.manager.ready(ctx.connectionId)).type
    } catch {
      return undefined
    }
  }

  /** 组装用户消息：上下文 +（库变化时）表结构 + 用户输入 */
  private async buildUserText(conv: Conversation | undefined, ctx: AiContext, text: string): Promise<string> {
    // 先取版本：MySQL 协议的连接在这一步识别实际引擎（Doris / SelectDB），之后的方言才准确
    const serverVersion = ctx.connectionId ? await this.serverVersion(ctx.connectionId) : undefined
    const dialect = await this.dialectOf(ctx)
    const parts: string[] = []
    parts.push(
      contextBlock({
        ctx,
        dialect,
        connectionName: ctx.connectionId ? this.deps.connectionName(ctx.connectionId) : undefined,
        serverVersion
      })
    )
    if (ctx.connectionId && dialect) {
      const database = ctx.database || this.deps.manager.defaultDatabase(ctx.connectionId)
      if (database) {
        try {
          const snap = await this.deps.manager.schemaSnapshot(ctx.connectionId, database)
          const annotations = this.deps.manager.annotations(ctx.connectionId, database)
          const block = schemaBlock(snap, dialect, annotations)
          const key = `${ctx.connectionId}::${database}::${schemaHash(block, annotations)}`
          if (!conv || conv.schemaKey !== key) {
            parts.push(block)
            if (conv) conv.schemaKey = key
          }
        } catch (e) {
          parts.push(`（读取表结构失败：${errorMessage(e)}）`)
        }
      }
    }
    parts.push(text)
    return parts.join('\n\n')
  }

  async chat(req: AiChatRequest): Promise<void> {
    const conv = this.conversation(req.conversationId)
    const emit: ChatEmit = (e) => this.deps.emit({ ...e, conversationId: req.conversationId } as AiEvent)
    if (conv.busy) {
      emit({ type: 'error', message: '上一条消息还在处理中，请稍候或先停止' })
      return
    }
    conv.busy = true
    const abort = new AbortController()
    conv.abort = abort
    const cfg = this.deps.getConfig()
    const backend = backendKey(cfg)
    if (conv.backend !== backend) {
      // 两种后端的历史格式不通用，切换后从新会话开始
      conv.backend = backend
      conv.messages = []
      conv.schemaKey = undefined
      this.release(conv)
    }
    try {
      if (cfg.backend === 'agent') {
        await this.runAgent(conv, req, cfg, abort, emit)
      } else {
        const bundle = createClient(cfg)
        const userText = await this.buildUserText(conv, req.context, req.text)
        conv.messages.push({ role: 'user', content: userText })
        await this.runLoop(conv, req.context, cfg, bundle, abort, emit)
      }
    } catch (e) {
      if (abort.signal.aborted || e instanceof Anthropic.APIUserAbortError) emit({ type: 'done', stopReason: 'aborted' })
      else emit({ type: 'error', message: describeAiError(e, cfg.model) })
    } finally {
      conv.busy = false
      conv.abort = undefined
      this.persist(req.conversationId, conv)
    }
  }

  // ---------------- Agent 后端 ----------------

  private agentWorkdir(): string {
    return this.deps.agentWorkdir ?? join(tmpdir(), 'ai-db-tools-agent')
  }

  private acpLaunch(cfg: AiConfig, mcp: SessionMcpEndpoint | undefined): AcpLaunch {
    const custom = cfg.agents.agy.path.trim()
    const command = findExecutable('agy', custom)
    if (!command) {
      throw new AgentError(
        custom
          ? `找不到 Antigravity 可执行文件：${custom}，请在「设置 → AI」中检查路径`
          : '没有找到 Antigravity（agy）：请先安装并登录（运行一次 agy），或在「设置 → AI」中填写 agy 可执行文件的路径'
      )
    }
    return {
      label: 'Antigravity',
      command,
      args: ['acp', '--sandbox'],
      env: childEnv(cfg.proxy),
      cwd: this.agentWorkdir(),
      loginHint: 'Antigravity 还没有登录或登录已过期：请在终端运行 agy 完成登录',
      mcp: mcp ? { name: SESSION_MCP_NAME, url: mcp.url, token: mcp.token } : undefined,
      model: cfg.agents.agy.model.trim() || undefined,
      effort: cfg.agents.agy.effort?.trim() || undefined
    }
  }

  private async startAcp(cfg: AiConfig, mcp: SessionMcpEndpoint | undefined): Promise<AcpSession> {
    const session = await AcpSession.start(this.acpLaunch(cfg, mcp))
    if (session.availableModels.length) this.dynamicModels.agy = session.availableModels
    return session
  }

  /** 设置页的模型候选：agent 建会话时返回过可用模型的，用实际列表覆盖内置列表 */
  agentModels(): Partial<Record<AgentKind, AgentChoice[]>> {
    return { ...this.dynamicModels }
  }

  private async runAgent(conv: Conversation, req: AiChatRequest, cfg: AiConfig, abort: AbortController, emit: ChatEmit): Promise<void> {
    const kind = cfg.agentKind
    // Antigravity 的上下文在常驻进程里；进程没了或启动参数（路径、模型、推理强度、代理）变了，就从新会话开始
    if (kind === 'agy' && conv.acp) {
      const key = acpKeyOf(cfg)
      if (!conv.acp.alive || conv.acpKey !== key) {
        conv.acp.dispose()
        conv.acp = undefined
        conv.agentSessionId = undefined
        conv.schemaKey = undefined
      }
    }
    const userText = await this.buildUserText(conv, req.context, req.text)
    const system = await withUserContext(CHAT_SYSTEM_PROMPT, cfg)
    let result: AgentTurnResult
    let unbind: (() => void) | undefined
    try {
      if (kind === 'claude') {
        result = await runClaudeAgentTurn({
          cfg,
          system,
          userText,
          resume: conv.agentSessionId,
          cwd: this.agentWorkdir(),
          abort,
          manager: this.deps.manager,
          target: targetOf(req.context),
          emit,
          waitForApproval: (id) => this.waitForApproval(id, abort)
        })
      } else {
        const mcp = (conv.mcp ??= await this.sessionMcp.open())
        unbind = mcp.bind({
          target: targetOf(req.context),
          emit,
          confirmReadonly: cfg.confirmReadonly,
          waitForApproval: (id) => this.waitForApproval(id, abort)
        })
        const prompt = conv.agentSessionId ? userText : `${agentPreamble(system, SESSION_MCP_NAME)}\n\n${userText}`
        if (kind === 'codex') {
          result = await runCodexTurn({
            cfg,
            prompt,
            resume: conv.agentSessionId,
            cwd: this.agentWorkdir(),
            abort,
            mcp: { name: SESSION_MCP_NAME, url: mcp.url, token: mcp.token },
            emit
          })
        } else {
          if (!conv.acp) {
            conv.acp = await this.startAcp(cfg, mcp)
            conv.acpKey = acpKeyOf(cfg)
          }
          if (abort.signal.aborted) throw new AgentError('已停止')
          result = await conv.acp.prompt(prompt, emit, abort)
        }
      }
    } catch (e) {
      // 会话没有建立起来时，下一轮需要重新附带设定和表结构
      if (!conv.agentSessionId) {
        conv.schemaKey = undefined
        conv.acp?.dispose()
        conv.acp = undefined
      } else if (conv.restored && !abort.signal.aborted) {
        // 从本机记录恢复的会话续接失败（例如 agent 自己的会话文件已被清理）：下一轮从新会话开始
        conv.agentSessionId = undefined
        conv.schemaKey = undefined
      }
      throw e
    } finally {
      unbind?.()
    }
    if (result.sessionId) conv.agentSessionId = result.sessionId
    conv.restored = false
    emit({ type: 'done', stopReason: result.stopReason, usage: result.usage })
  }

  /** 用 agent 做不带工具的一次性生成，返回完整文本 */
  private async agentInline(
    cfg: AiConfig,
    system: string,
    userText: string,
    abort: AbortController,
    onDelta: (text: string) => void
  ): Promise<string> {
    const cwd = this.agentWorkdir()
    if (cfg.agentKind === 'claude') {
      return runClaudeAgentInline({ cfg, system, userText, cwd, abort, onDelta })
    }
    const prompt = `${agentPreamble(system, null)}\n\n${userText}`
    let out = ''
    const emit: ChatEmit = (e) => {
      if (e.type !== 'text_delta') return
      out += e.text
      onDelta(e.text)
    }
    if (cfg.agentKind === 'codex') {
      await runCodexTurn({ cfg, prompt, cwd, abort, ephemeral: true, emit })
      return out
    }
    const session = await this.startAcp(cfg, undefined)
    try {
      await session.prompt(prompt, emit, abort)
      return out
    } finally {
      session.dispose()
    }
  }

  // ---------------- API 后端（带工具的流式循环） ----------------

  private async runLoop(
    conv: Conversation,
    ctx: AiContext,
    cfg: AiConfig,
    bundle: ReturnType<typeof createClient>,
    abort: AbortController,
    emit: ChatEmit
  ): Promise<void> {
    const tools = toolDefinitions(bundle.official)
    // 整轮对话（含多次工具往返）用同一份系统提示，保持提示缓存命中
    const system = await withUserContext(CHAT_SYSTEM_PROMPT, cfg)
    const usage: AiUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    let retries = 0

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let message: BetaMessage
      try {
        const stream = bundle.client.beta.messages.stream(
          {
            model: cfg.model,
            max_tokens: 64000,
            system,
            tools,
            messages: conv.messages,
            thinking: { type: 'adaptive', display: 'summarized' },
            output_config: { effort: cfg.effort },
            cache_control: { type: 'ephemeral' },
            ...bundle.extraParams
          },
          { signal: abort.signal }
        )
        for await (const event of stream) {
          if (event.type === 'content_block_start') {
            const t = event.content_block.type
            if (t === 'text' || t === 'thinking') emit({ type: 'block_start', blockType: t })
          } else if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') emit({ type: 'text_delta', text: event.delta.text })
            else if (event.delta.type === 'thinking_delta') emit({ type: 'thinking_delta', text: event.delta.thinking })
          }
        }
        message = await stream.finalMessage()
        retries = 0
      } catch (e) {
        // API 错误与用户中止直接抛出；工具参数无法解析或连接中断时重发本轮（最多 2 次）
        if (e instanceof Anthropic.APIError || e instanceof Anthropic.APIUserAbortError || abort.signal.aborted || retries >= 2) throw e
        retries++
        continue
      }

      usage.inputTokens += message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0)
      usage.outputTokens += message.usage.output_tokens
      usage.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0

      // 完整追加模型输出（含 thinking 块），保持对话历史只追加不修改
      conv.messages.push({ role: 'assistant', content: message.content as BetaContentBlockParam[] })
      const toolUses = message.content.filter((b): b is BetaToolUseBlock => b.type === 'tool_use')

      if (message.stop_reason === 'refusal') {
        this.answerToolUses(conv, toolUses, '模型拒绝了这次请求')
        emit({ type: 'error', message: '模型拒绝回答这个请求（安全策略）。可以换个说法再试。' })
        return
      }
      if (toolUses.length === 0) {
        emit({ type: 'done', stopReason: message.stop_reason, usage })
        return
      }
      if (message.stop_reason === 'max_tokens') {
        // 工具参数可能被截断，不执行
        this.answerToolUses(conv, toolUses, '输出达到长度上限，工具参数可能不完整，未执行')
        emit({ type: 'error', message: '回答过长被截断，请把问题拆小一些再试' })
        return
      }

      const results: BetaToolResultBlockParam[] = []
      for (const tu of toolUses) {
        results.push(abort.signal.aborted ? this.errorResult(tu.id, '用户已停止') : await this.runTool(tu, ctx, cfg, abort, emit))
      }
      conv.messages.push({ role: 'user', content: results })
      if (abort.signal.aborted) {
        emit({ type: 'done', stopReason: 'aborted', usage })
        return
      }
    }
    emit({ type: 'error', message: `工具调用超过 ${MAX_TOOL_ROUNDS} 轮，已停止。可以补充更具体的信息后继续提问。` })
  }

  private errorResult(toolUseId: string, message: string): BetaToolResultBlockParam {
    return { type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: message }
  }

  /** 不执行工具时也要给每个 tool_use 回一个结果，保证对话历史合法 */
  private answerToolUses(conv: Conversation, toolUses: BetaToolUseBlock[], reason: string): void {
    if (toolUses.length === 0) return
    conv.messages.push({ role: 'user', content: toolUses.map((tu) => this.errorResult(tu.id, reason)) })
  }

  private waitForApproval(toolUseId: string, abort: AbortController): Promise<boolean> {
    return new Promise((resolve) => {
      const onAbort = () => resolve(false)
      abort.signal.addEventListener('abort', onAbort, { once: true })
      this.approvals.set(toolUseId, (ok) => {
        abort.signal.removeEventListener('abort', onAbort)
        resolve(ok)
      })
    })
  }

  private async runTool(
    tu: BetaToolUseBlock,
    ctx: AiContext,
    cfg: AiConfig,
    abort: AbortController,
    emit: ChatEmit
  ): Promise<BetaToolResultBlockParam> {
    const needsApproval = tu.name === 'run_readonly_query' && cfg.confirmReadonly
    emit({ type: 'tool_start', toolUseId: tu.id, name: tu.name, input: tu.input, needsApproval })
    const outcome = await runDbTool(this.deps.manager, tu.name, tu.input, targetOf(ctx), {
      approve: needsApproval ? () => this.waitForApproval(tu.id, abort) : undefined
    })
    emit({ type: 'tool_result', toolUseId: tu.id, ok: outcome.ok, summary: outcome.summary, resultSet: outcome.resultSet })
    return outcome.ok ? { type: 'tool_result', tool_use_id: tu.id, content: outcome.text } : this.errorResult(tu.id, outcome.text)
  }

  // ---------------- 编辑器内联生成（Cmd+K） ----------------

  async inline(req: AiInlineRequest): Promise<void> {
    const emit = (e: DistributiveOmit<AiInlineEvent, 'requestId'>) => this.deps.emitInline({ ...e, requestId: req.requestId } as AiInlineEvent)
    const abort = new AbortController()
    this.inlineAborts.set(req.requestId, abort)
    const cfg = this.deps.getConfig()
    try {
      const assist = req.importAssist
      const system = req.testData
        ? TESTDATA_SYSTEM_PROMPT
        : assist
          ? assist.kind === 'mapping'
            ? IMPORT_MAPPING_SYSTEM_PROMPT
            : IMPORT_DDL_SYSTEM_PROMPT
          : req.annotate
            ? ANNOTATE_SYSTEM_PROMPT
            : await withUserContext(INLINE_SYSTEM_PROMPT, cfg)
      const text = req.testData
        ? await this.buildTestDataText(req.context, req.testData, req.instruction)
        : assist
          ? await this.buildImportText(req.context, assist, req.instruction)
          : req.annotate
            ? await this.buildAnnotateText(req.context, req.annotate, req.instruction)
            : await this.buildUserText(undefined, req.context, `需求：${req.instruction}`)
      if (cfg.backend === 'agent') {
        const out = await this.agentInline(cfg, system, text, abort, (delta) => emit({ type: 'delta', text: delta }))
        if (abort.signal.aborted) throw new AgentError('已取消')
        emit({ type: 'done', sql: stripCodeFence(out) })
        return
      }
      const bundle = createClient(cfg)
      const stream = bundle.client.beta.messages.stream(
        {
          model: cfg.model,
          // 测试数据最多 200 行，输出可能较长
          max_tokens: req.testData ? 64000 : 16000,
          system,
          messages: [{ role: 'user', content: text }],
          thinking: { type: 'adaptive' },
          output_config: { effort: cfg.effort },
          ...bundle.extraParams
        },
        { signal: abort.signal }
      )
      stream.on('text', (delta) => emit({ type: 'delta', text: delta }))
      const message = await stream.finalMessage()
      if (message.stop_reason === 'refusal') throw new Error('模型拒绝了这个请求，可以换个说法再试')
      // 输出达到长度上限：结果不完整（SQL 或 JSON 会断在半截），不当作成功结果交给界面
      if (message.stop_reason === 'max_tokens') throw new Error(INLINE_TRUNCATED_MESSAGE)
      const out = message.content
        .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      emit({ type: 'done', sql: stripCodeFence(out) })
    } catch (e) {
      if (abort.signal.aborted || e instanceof Anthropic.APIUserAbortError) emit({ type: 'error', message: '已取消' })
      else emit({ type: 'error', message: describeAiError(e, cfg.model) })
    } finally {
      this.inlineAborts.delete(req.requestId)
    }
  }

  /**
   * 「AI 生成备注」的输入：一张表的结构（含已有备注）+ 不超过 5 行样例数据。
   * 样例走驱动的只读执行（runReadonly），不经过任何写库通道。
   */
  private async buildAnnotateText(ctx: AiContext, target: { schema?: string; table: string }, instruction: string): Promise<string> {
    if (!ctx.connectionId) throw new Error('没有选中数据库连接')
    const connectionId = ctx.connectionId
    const serverVersion = await this.serverVersion(connectionId)
    const driver = await this.deps.manager.ready(connectionId)
    const dialect = driver.type
    const database = ctx.database || this.deps.manager.defaultDatabase(connectionId) || ''
    const schema = dialect === 'postgres' ? target.schema || 'public' : undefined
    const detail = await this.deps.manager.describeTable({ connectionId, database, schema, table: target.table })
    const ann = this.deps.manager.annotations(connectionId, database)[annotationKey(dialect, schema, target.table)]
    let samples: string
    const sampleText = sampleQuery(dialect, { database, schema, table: target.table })
    if (!sampleText) samples = '（这类数据库不单独取样例，结构里已包含示例）'
    else {
      try {
        const check = driver.checkReadonly(sampleText)
        if (!check.ok) throw new Error(check.reason)
        samples = resultForModel(await driver.runReadonly(database, sampleText, ANNOTATE_SAMPLE_ROWS), ANNOTATE_SAMPLE_ROWS)
      } catch (e) {
        samples = `（读取样例数据失败：${errorMessage(e)}）`
      }
    }
    const header = contextBlock({ ctx: { connectionId, database }, dialect, connectionName: this.deps.connectionName(connectionId), serverVersion })
    const extra = instruction.trim() ? `\n\n补充要求：${instruction.trim()}` : ''
    return `${header}\n\n<table>\n${formatTableDetail(detail, ann)}\n</table>\n\n<samples rows="${ANNOTATE_SAMPLE_ROWS}">\n${samples}\n</samples>\n\n请为表 ${target.table} 及其每一列写业务备注草稿。${extra}`
  }

  /**
   * 数据导入向导的 AI 草稿输入：只有文件列名、不超过 5 行样例（每个值最多 200 字符，这里再截断一次，不信任界面传来的数量）
   * 和目标表结构（映射时）。不读文件、不查表里的数据。
   */
  private async buildImportText(ctx: AiContext, a: ImportAssistRequest, instruction: string): Promise<string> {
    if (!ctx.connectionId) throw new Error('没有选中数据库连接')
    const connectionId = ctx.connectionId
    const serverVersion = await this.serverVersion(connectionId)
    const driver = await this.deps.manager.ready(connectionId)
    const dialect = driver.type
    const database = ctx.database || this.deps.manager.defaultDatabase(connectionId) || ''
    const schema = dialect === 'postgres' ? a.schema || 'public' : undefined
    const columns = (Array.isArray(a.fileColumns) ? a.fileColumns : []).slice(0, 500).map((c) => clipText(String(c), AI_SAMPLE_CELL_CHARS))
    const samples = clipSamples((Array.isArray(a.samples) ? a.samples : []).map((r) => (Array.isArray(r) ? r.slice(0, columns.length) : [])))
    const header = contextBlock({ ctx: { connectionId, database }, dialect, connectionName: this.deps.connectionName(connectionId), serverVersion })
    const fileBlock = `<file_columns>\n${JSON.stringify(columns)}\n</file_columns>\n\n<samples rows="${samples.length}">\n${JSON.stringify(samples)}\n</samples>`
    const extra = instruction?.trim() ? `\n\n补充要求：${instruction.trim()}` : ''
    const table = clipText(String(a.table ?? ''), AI_SAMPLE_CELL_CHARS)
    if (a.kind === 'mapping') {
      const detail = await this.deps.manager.describeTable({ connectionId, database, schema, table: a.table })
      return `${header}\n\n<table>\n${formatTableDetail(detail)}\n</table>\n\n${fileBlock}\n\n请给出文件列到表 ${table} 字段的映射。${extra}`
    }
    const types = (Array.isArray(a.inferredTypes) ? a.inferredTypes : []).slice(0, columns.length).map((t) => clipText(String(t), 40))
    const target = `<target table="${table}"${schema ? ` schema="${schema}"` : ''} />`
    return `${header}\n\n${target}\n\n${fileBlock}\n\n<inferred_types>\n${JSON.stringify(types)}\n</inferred_types>\n\n请为新表 ${table} 写建表语句。${extra}`
  }

  /**
   * 「AI 生成测试数据」的输入：目标表结构（含业务备注）、每个外键最多 50 组现有键值、勾选时各表最多 5 行样例。
   * 键值和样例都走驱动的只读执行；被引用的表为空时在这里抛错，不调用模型。
   */
  private async buildTestDataText(ctx: AiContext, req: TestDataRequest, instruction: string): Promise<string> {
    if (!ctx.connectionId) throw new Error('没有选中数据库连接')
    const connectionId = ctx.connectionId
    const serverVersion = await this.serverVersion(connectionId)
    const driver = await this.deps.manager.ready(connectionId)
    const database = ctx.database || this.deps.manager.defaultDatabase(connectionId) || ''
    const header = contextBlock({ ctx: { connectionId, database }, dialect: driver.type, connectionName: this.deps.connectionName(connectionId), serverVersion })
    const input = await gatherTestData(this.deps.manager, { connectionId, database, header, req, instruction })
    return buildTestDataPrompt(input)
  }

  cancelInline(requestId: string): void {
    this.inlineAborts.get(requestId)?.abort()
  }
}
