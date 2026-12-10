import { afterAll, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { AiService, acpKeyOf } from '../src/main/ai/service'
import { AcpSession } from '../src/main/ai/agent-acp'
import { baseOptions } from '../src/main/ai/agent-claude'
import { codexArgs } from '../src/main/ai/agent-codex'
import type { AiConfig } from '../src/main/ai/client'
import { AGENT_EFFORT_OPTIONS, AGENT_MODEL_OPTIONS, AGENT_OPTIONS, MODEL_OPTIONS, type AgentKind, type AiEvent, type AiInlineEvent } from '@shared/types'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-agent-settings-'))

function config(patch: Partial<Record<AgentKind, { model?: string; effort?: string; path?: string }>> = {}, kind: AgentKind = 'claude'): AiConfig {
  const agent = (k: AgentKind) => ({ path: '', model: '', effort: '', ...(patch[k] ?? {}) })
  return {
    baseURL: '',
    model: 'claude-opus-5-5',
    proxy: '',
    effort: 'medium',
    confirmReadonly: false,
    backend: 'agent',
    agentKind: kind,
    agents: { claude: agent('claude'), codex: agent('codex'), agy: agent('agy') }
  }
}

// ---------------- 设置的存取 ----------------

describe('agent 的推理强度设置（settings.json）', () => {
  it('旧设置文件没有 agents.<kind>.effort：读出来是「默认」（空字符串），保存后再读一致', () => {
    const cfg = join(dir, 'old-cfg')
    mkdirSync(cfg, { recursive: true })
    // 模拟旧版本写下的文件：agent 只有 path 和 model，全局有 effort
    writeFileSync(
      join(cfg, 'settings.json'),
      JSON.stringify({ ai: { effort: 'high', backend: 'agent', agentKind: 'codex', agents: { claude: { path: '', model: 'claude-opus-5-5' }, codex: { path: '/x/codex', model: '' } } } })
    )
    const store = new AppStore(cfg, identity)
    const ai = store.getSettings().ai
    expect(ai.effort).toBe('high')
    expect(ai.agents.claude).toEqual({ path: '', model: 'claude-opus-5-5', effort: '' })
    expect(ai.agents.codex).toEqual({ path: '/x/codex', model: '', effort: '' })
    expect(ai.agents.agy).toEqual({ path: '', model: '', effort: '' })

    // 只改 codex 的强度：其他 agent 和全局强度不受影响
    store.updateSettings({ ai: { agents: { ...ai.agents, codex: { ...ai.agents.codex, effort: 'xhigh' } } } })
    const again = new AppStore(cfg, identity).getSettings().ai
    expect(again.agents.codex).toEqual({ path: '/x/codex', model: '', effort: 'xhigh' })
    expect(again.agents.claude.effort).toBe('')
    expect(again.effort).toBe('high')
    const raw = JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8'))
    expect(raw.ai.agents.codex.effort).toBe('xhigh')
  })

  it('完全没有设置文件时也是「默认」', () => {
    const ai = new AppStore(join(dir, 'fresh-cfg'), identity).getSettings().ai
    for (const a of AGENT_OPTIONS) expect(ai.agents[a.id].effort).toBe('')
  })
})

// ---------------- 各 agent 的候选项 ----------------

describe('各 agent 的模型候选与强度档位', () => {
  // Claude Agent SDK 的 EffortLevel：Record<EffortLevel, true> 要求键与 SDK 的类型完全一致，SDK 改了这里会编译失败
  const SDK_EFFORT: Record<EffortLevel, true> = { low: true, medium: true, high: true, xhigh: true, max: true }
  // codex-cli 0.169.0 的 model_reasoning_effort 枚举（二进制里的 serde 取值）；可见模型都支持的是 low…max
  const CODEX_ACCEPTED = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  // agy 1.5.28 的 ACP 会话配置项 thought_level 的取值
  const AGY_ACCEPTED = ['low', 'medium', 'high', 'xhigh']

  it('强度档位里没有该 agent 不接受的值，也没有空值和重复', () => {
    const accepted: Record<AgentKind, string[]> = { claude: Object.keys(SDK_EFFORT), codex: CODEX_ACCEPTED, agy: AGY_ACCEPTED }
    for (const a of AGENT_OPTIONS) {
      const ids = AGENT_EFFORT_OPTIONS[a.id].map((o) => o.id)
      expect(ids.length, a.id).toBeGreaterThan(0)
      expect(new Set(ids).size, a.id).toBe(ids.length)
      for (const id of ids) {
        expect(id, a.id).not.toBe('')
        expect(accepted[a.id], `${a.id} 不接受 ${id}`).toContain(id)
      }
    }
    expect(AGENT_EFFORT_OPTIONS.claude.map((o) => o.id)).toEqual(Object.keys(SDK_EFFORT))
  })

  it('Claude Code 的模型候选就是 API 后端的那批模型 id；候选里没有空值和重复', () => {
    expect(AGENT_MODEL_OPTIONS.claude.map((m) => m.id)).toEqual(MODEL_OPTIONS.map((m) => m.id))
    for (const a of AGENT_OPTIONS) {
      const ids = AGENT_MODEL_OPTIONS[a.id].map((m) => m.id)
      expect(ids.every((id) => id.trim() === id && id)).toBe(true)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })
})

// ---------------- 后端传参 ----------------

describe('Codex 启动参数', () => {
  const effortArg = (args: string[]) => args.find((a) => a.startsWith('model_reasoning_effort='))

  it('强度为空时不加 model_reasoning_effort；有值时加且值正确', () => {
    expect(effortArg(codexArgs({ cfg: config() }))).toBeUndefined()
    expect(effortArg(codexArgs({ cfg: config({ codex: { effort: '  ' } }) }))).toBeUndefined()
    // 全局 ai.effort 只给 API 后端用，不再传给 Codex
    expect(codexArgs({ cfg: config() }).join(' ')).not.toContain('medium')
    const args = codexArgs({ cfg: config({ codex: { effort: 'xhigh' } }) })
    expect(args[args.indexOf('model_reasoning_effort="xhigh"') - 1]).toBe('-c')
  })

  it('模型为空时不加 -m；有值时加且值正确；续接时会话 id 在提示词之前', () => {
    expect(codexArgs({ cfg: config() })).not.toContain('-m')
    const args = codexArgs({ cfg: config({ codex: { model: ' gpt-6-luna ', effort: 'low' } }), resume: 'thread-1' })
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-6-luna')
    expect(args.slice(0, 2)).toEqual(['exec', 'resume'])
    expect(args.slice(-2)).toEqual(['thread-1', '-'])
    expect(args).toContain('sandbox_mode="read-only"')
  })
})

describe('Claude Code 的 SDK 选项', () => {
  const opts = (patch: { model?: string; effort?: string }) => baseOptions(config({ claude: patch }), join(dir, 'claude-work'), new AbortController(), [])

  it('强度为空时 effort 为 undefined；有值时原样传入', () => {
    expect(opts({}).effort).toBeUndefined()
    expect(opts({ effort: 'max' }).effort).toBe('max')
    expect(opts({ effort: 'low' }).effort).toBe('low')
  })

  it('模型为空时不传；有值时原样传入', () => {
    expect(opts({}).model).toBeUndefined()
    expect(opts({ model: 'claude-sonnet-5-5' }).model).toBe('claude-sonnet-5-5')
  })
})

// ---------------- Antigravity（ACP）：用模拟的 agent 进程，不联网 ----------------

const fakeAgy = join(dir, 'fake-agy')
writeFileSync(fakeAgy, `#!/bin/sh\nexec "${process.execPath}" "${join(__dirname, 'fixtures/fake-acp-agent.mjs')}" "$@"\n`)
chmodSync(fakeAgy, 0o755)

let logN = 0
function newLog(): { file: string; requests(): { method: string; params: any }[] } {
  const file = join(dir, `acp-${++logN}.log`)
  return {
    file,
    requests: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  }
}

function launch(log: string, extra: { model?: string; effort?: string; env?: Record<string, string> } = {}) {
  return {
    label: 'Antigravity',
    command: fakeAgy,
    args: ['acp'],
    env: { ...process.env, FAKE_ACP_LOG: log, ...(extra.env ?? {}) },
    cwd: join(dir, 'acp-work'),
    loginHint: '请登录',
    model: extra.model,
    effort: extra.effort
  }
}

describe('Antigravity：模型与推理强度', () => {
  it('建会话后记下 agent 返回的可用模型；强度留空时不设置', async () => {
    const log = newLog()
    const s = await AcpSession.start(launch(log.file))
    try {
      expect(s.availableModels).toEqual([
        { id: 'fake-model-a', label: 'Fake Model A' },
        { id: 'fake-model-b', label: 'Fake Model B' }
      ])
      expect(log.requests().map((r) => r.method)).toEqual(['initialize', 'session/new'])
    } finally {
      s.dispose()
    }
  })

  it('有强度时先切模型，再通过会话配置项 thought_level 设置', async () => {
    const log = newLog()
    const s = await AcpSession.start(launch(log.file, { model: 'fake-model-b', effort: 'low' }))
    s.dispose()
    const reqs = log.requests()
    expect(reqs.map((r) => r.method)).toEqual(['initialize', 'session/new', 'session/set_model', 'session/set_config_option'])
    expect(reqs[3].params).toEqual({ sessionId: 'fake-session', configId: 'thought_level', value: 'low' })
  })

  it('agent 不接受的档位、不提供 thought_level 时给出中文提示', async () => {
    await expect(AcpSession.start(launch(newLog().file, { effort: 'xhigh' }))).rejects.toThrow('无法把思考深度设为 xhigh')
    await expect(AcpSession.start(launch(newLog().file, { effort: 'low', env: { FAKE_ACP_NO_THOUGHT: '1' } }))).rejects.toThrow('不支持设置思考深度')
  })

  it('会话重开的判断包含推理强度', () => {
    const a = config({ agy: { effort: '' } }, 'agy')
    expect(acpKeyOf(a)).toBe(acpKeyOf(config({ agy: { effort: '' } }, 'agy')))
    expect(acpKeyOf(a)).not.toBe(acpKeyOf(config({ agy: { effort: 'low' } }, 'agy')))
    expect(acpKeyOf(a)).not.toBe(acpKeyOf(config({ agy: { model: 'fake-model-b' } }, 'agy')))
  })
})

describe('Antigravity：AiService 里的行为', () => {
  const store = new AppStore(join(dir, 'svc-cfg'), identity)
  const manager = new ConnectionManager(store)
  const services: AiService[] = []
  afterAll(async () => {
    for (const s of services) await s.dispose()
    await manager.closeAll()
  })

  function setup(cfg: AiConfig) {
    const events: AiEvent[] = []
    const inline: AiInlineEvent[] = []
    const service = new AiService({
      getConfig: () => cfg,
      manager,
      connectionName: () => undefined,
      emit: (e) => events.push(e),
      emitInline: (e) => inline.push(e),
      agentWorkdir: join(dir, 'svc-work')
    })
    services.push(service)
    return { service, events, inline }
  }

  it('还没建过会话时没有动态模型；建过之后用 agent 返回的列表', async () => {
    const log = newLog()
    process.env.FAKE_ACP_LOG = log.file
    try {
      const { service, inline } = setup(config({ agy: { path: fakeAgy, effort: 'medium' } }, 'agy'))
      expect(service.agentModels()).toEqual({})
      await service.inline({ requestId: 'r1', instruction: '查用户', context: {} })
      expect(inline.at(-1)).toMatchObject({ type: 'done', sql: 'FAKE_REPLY model=fake-model-a thought=medium' })
      expect(service.agentModels().agy?.map((m) => m.id)).toEqual(['fake-model-a', 'fake-model-b'])
      expect(log.requests().find((r) => r.method === 'session/set_config_option')?.params.value).toBe('medium')
    } finally {
      delete process.env.FAKE_ACP_LOG
    }
  })

  it('对话中途改强度：从新会话开始；不改则沿用同一个会话', async () => {
    const log = newLog()
    process.env.FAKE_ACP_LOG = log.file
    try {
      const cfg = config({ agy: { path: fakeAgy, effort: 'low' } }, 'agy')
      const { service, events } = setup(cfg)
      const turn = async (text: string) => {
        const n = events.length
        await service.chat({ conversationId: 'c1', text, context: {} })
        const done = events.slice(n).find((e) => e.type === 'done' || e.type === 'error')
        expect(done?.type).toBe('done')
      }
      const sessions = () => log.requests().filter((r) => r.method === 'session/new').length
      await turn('第一句')
      await turn('第二句')
      expect(sessions()).toBe(1)
      cfg.agents.agy = { ...cfg.agents.agy, effort: 'high' }
      await turn('第三句')
      expect(sessions()).toBe(2)
      expect(log.requests().filter((r) => r.method === 'session/set_config_option').map((r) => r.params.value)).toEqual(['low', 'high'])
    } finally {
      delete process.env.FAKE_ACP_LOG
    }
  })
})
