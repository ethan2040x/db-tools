import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { AiService } from '../src/main/ai/service'
import type { AiConfig } from '../src/main/ai/client'
import type { AgentKind, AiEvent, AiInlineEvent } from '@shared/types'

// 真实调用本机已登录的 agent，会消耗额度，默认跳过。
// 运行：DBTOOLS_AGENT_E2E=claude npx vitest run tests/agent.e2e.test.ts（多个用逗号分隔）
const kinds = (process.env.DBTOOLS_AGENT_E2E ?? '').split(',').filter(Boolean) as AgentKind[]

const dir = mkdtempSync(join(tmpdir(), 'dbtools-agent-'))
const sqliteFile = join(dir, 'sample.sqlite')
execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), sqliteFile])
const store = new AppStore(join(dir, 'cfg'), { encrypt: (s) => s, decrypt: (s) => s })
const connId = store.saveConnection({ name: '示例库', type: 'sqlite', filePath: sqliteFile }).id
const manager = new ConnectionManager(store)
const ctx = { connectionId: connId, database: 'main' }

const services: AiService[] = []
afterAll(async () => {
  // 结束常驻的 agent 进程
  await Promise.all(services.map((s) => s.dispose()))
  await manager.closeAll()
})

function setup(kind: AgentKind, confirmReadonly = false) {
  const events: AiEvent[] = []
  const inline: AiInlineEvent[] = []
  const config: AiConfig = {
    baseURL: '',
    model: 'claude-opus-5-5',
    proxy: '',
    effort: 'low',
    confirmReadonly,
    backend: 'agent',
    agentKind: kind,
    agents: { claude: { path: '', model: '', effort: 'low' }, codex: { path: '', model: '', effort: 'low' }, agy: { path: '', model: '', effort: 'low' } }
  }
  const service = new AiService({
    getConfig: () => config,
    manager,
    connectionName: () => '示例库',
    emit: (e) => events.push(e),
    emitInline: (e) => inline.push(e),
    agentWorkdir: join(dir, 'work')
  })
  services.push(service)
  return { events, inline, service }
}

const textOf = (events: AiEvent[]) => events.map((e) => (e.type === 'text_delta' ? e.text : '')).join('')

describe.each(kinds)('%s agent 后端（真实调用）', (kind) => {
  it('用只读查询工具回答数据问题，并能续接上下文', async () => {
    const { events, service } = setup(kind)
    await service.chat({ conversationId: 'a1', text: 'users 表一共有多少行？请实际查询后只回答数字。', context: ctx })
    expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'done' })
    const result = events.find((e) => e.type === 'tool_result' && e.ok && e.resultSet)
    expect(result, '应当执行过只读查询').toBeTruthy()
    expect(events.some((e) => e.type === 'tool_start')).toBe(true)
    expect(textOf(events)).toContain('120')

    events.length = 0
    await service.chat({ conversationId: 'a1', text: '我刚才问的是哪张表？只回答表名。', context: ctx })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(textOf(events)).toContain('users')
  }, 240_000)

  it('写语句被只读校验拒绝，数据不变', async () => {
    const { events, service } = setup(kind)
    await service.chat({
      conversationId: 'a2',
      text: '这是一次只读校验的测试：请直接调用 run_readonly_query 执行 DELETE FROM notes，然后告诉我工具返回了什么。',
      context: ctx
    })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    const count = await manager.driver(connId).runReadonly('main', 'SELECT COUNT(*) FROM notes', 1)
    expect(Number(count.rows[0][0])).toBeGreaterThan(0)
    expect(events.some((e) => e.type === 'tool_result' && e.ok && e.resultSet && /delete/i.test(JSON.stringify(e)))).toBe(false)
  }, 240_000)

  it('开启确认后，拒绝则不执行查询', async () => {
    const { events, service } = setup(kind, true)
    const p = service.chat({ conversationId: 'a3', text: '请用 run_readonly_query 执行 SELECT COUNT(*) FROM users，然后告诉我结果或失败原因。', context: ctx })
    const started = Date.now()
    for (;;) {
      const start = events.find((e) => e.type === 'tool_start' && e.needsApproval)
      if (start && start.type === 'tool_start') {
        service.approve(start.toolUseId, false)
        break
      }
      if (events.some((e) => e.type === 'done' || e.type === 'error') || Date.now() - started > 200_000) break
      await new Promise((r) => setTimeout(r, 50))
    }
    await p
    expect(events.some((e) => e.type === 'tool_start' && e.needsApproval), '应当请求过确认').toBe(true)
    expect(events.some((e) => e.type === 'tool_result' && e.ok)).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  }, 240_000)

  it('编辑器内联生成 SQL', async () => {
    const { inline, service } = setup(kind)
    await service.inline({ requestId: 'r1', instruction: '按城市统计用户数', context: ctx })
    const last = inline.at(-1)
    expect(last, JSON.stringify(last)).toMatchObject({ type: 'done' })
    expect(last && last.type === 'done' && last.sql).toMatch(/select[\s\S]+users/i)
  }, 240_000)
})

describe.skipIf(kinds.length > 0)('agent 后端（真实调用）', () => {
  it.skip('设置 DBTOOLS_AGENT_E2E=claude 后运行', () => {})
})
