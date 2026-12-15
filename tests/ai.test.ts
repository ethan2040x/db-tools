import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { AiService } from '../src/main/ai/service'
import { createClient, type AiConfig } from '../src/main/ai/client'
import { ConversationStore } from '../src/main/ai/history'
import type { AiEvent, AiInlineEvent } from '@shared/types'

// ---------------- 模拟 Messages API（SSE 流） ----------------

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }

type Scripted = { blocks: Block[]; stop: string; delayMs?: number } | { status: number; error: { type: string; message: string } }

function sse(blocks: Block[], stop: string): string[] {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const out = [
    ev('message_start', {
      message: {
        id: 'msg_' + Math.random().toString(36).slice(2),
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 }
      }
    })
  ]
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }))
      for (const piece of b.text.match(/.{1,6}/gs) ?? []) out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }))
    } else if (b.type === 'thinking') {
      out.push(ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: b.thinking } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'sig_' + index } }))
    } else {
      out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }))
      out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }))
    }
    out.push(ev('content_block_stop', { index }))
  })
  out.push(ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 42 } }))
  out.push(ev('message_stop', {}))
  return out
}

let server: Server
let baseURL = ''
const queue: Scripted[] = []
const requests: Array<{ headers: Record<string, unknown>; body: any }> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      requests.push({ headers: req.headers, body: JSON.parse(raw) })
      const next = queue.shift()
      if (!next) {
        res.writeHead(500).end('no scripted response')
        return
      }
      if ('status' in next) {
        res.writeHead(next.status, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: next.error }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const chunks = sse(next.blocks, next.stop)
      for (let i = 0; i < chunks.length; i++) {
        if (res.destroyed) return
        res.write(chunks[i])
        if (next.delayMs && i === 0) await new Promise((r) => setTimeout(r, next.delayMs))
      }
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server.close()
})

// ---------------- 被测对象 ----------------

const dir = mkdtempSync(join(tmpdir(), 'dbtools-ai-'))
const sqliteFile = join(dir, 'sample.sqlite')
execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), sqliteFile])
const store = new AppStore(join(dir, 'cfg'), { encrypt: (s) => s, decrypt: (s) => s })
const connId = store.saveConnection({ name: '示例库', type: 'sqlite', filePath: sqliteFile }).id
const manager = new ConnectionManager(store)

let config: AiConfig
let events: AiEvent[] = []
let inlineEvents: AiInlineEvent[] = []
let service: AiService

beforeEach(() => {
  queue.length = 0
  requests.length = 0
  events = []
  inlineEvents = []
  config = {
    apiKey: 'sk-test',
    baseURL,
    model: 'claude-opus-5-5',
    proxy: '',
    effort: 'medium',
    confirmReadonly: false,
    backend: 'api',
    agentKind: 'claude',
    agents: { claude: { path: '', model: '', effort: '' }, codex: { path: '', model: '', effort: '' }, agy: { path: '', model: '', effort: '' } }
  }
  service = new AiService({
    getConfig: () => config,
    manager,
    connectionName: () => '示例库',
    emit: (e) => events.push(e),
    emitInline: (e) => inlineEvents.push(e)
  })
})

async function until<T>(fn: () => T | undefined, timeout = 5000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - start > timeout) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const ctx = { connectionId: connId, database: 'main', editorSql: 'SELECT * FROM users' }

describe('AI 对话（带工具的流式循环）', () => {
  it('执行只读查询工具并把结果交回模型，历史只追加', async () => {
    queue.push(
      {
        blocks: [
          { type: 'thinking', thinking: '需要按城市统计用户数' },
          { type: 'text', text: '我先查一下各城市的用户数。' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'run_readonly_query',
            input: { sql: 'SELECT city, COUNT(*) AS n FROM users GROUP BY city ORDER BY n DESC, city', purpose: '统计各城市用户数' }
          }
        ],
        stop: 'tool_use'
      },
      { blocks: [{ type: 'text', text: '五个城市各有 24 位用户。' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c1', text: '每个城市有多少用户？', context: ctx })

    const types = events.map((e) => e.type)
    expect(types).toContain('thinking_delta')
    expect(types).toContain('text_delta')
    expect(types.at(-1)).toBe('done')
    const toolResult = events.find((e) => e.type === 'tool_result')
    expect(toolResult).toMatchObject({ ok: true, toolUseId: 'toolu_1' })
    expect(toolResult && 'resultSet' in toolResult && toolResult.resultSet?.rows).toHaveLength(5)
    const text = events.filter((e) => e.type === 'text_delta').map((e) => ('text' in e ? e.text : '')).join('')
    expect(text).toBe('我先查一下各城市的用户数。五个城市各有 24 位用户。')

    // 第一次请求：系统提示、工具、思考、上下文与表结构
    const first = requests[0].body
    expect(first.model).toBe('claude-opus-5-5')
    expect(first.system).toContain('数据库助手')
    expect(first.tools.map((t: { name: string }) => t.name)).toEqual(['list_tables', 'describe_table', 'run_readonly_query'])
    expect(first.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(first.output_config).toEqual({ effort: 'medium' })
    expect(first.cache_control).toEqual({ type: 'ephemeral' })
    expect(first.stream).toBe(true)
    // 自定义 Base URL：不发送 beta 回退参数，也不开 eager_input_streaming
    expect(first.fallbacks).toBeUndefined()
    expect(first.tools[0].eager_input_streaming).toBeUndefined()
    expect(first.messages[0].content).toContain('<context>')
    expect(first.messages[0].content).toContain('<schema database="main"')
    expect(first.messages[0].content).toContain('users(id INTEGER PK')
    expect(first.messages[0].content).toContain('每个城市有多少用户？')

    // 第二次请求：原样带回 thinking/tool_use，并附上 tool_result
    const second = requests[1].body
    expect(second.messages).toHaveLength(3)
    expect(second.messages[1].content.map((b: { type: string }) => b.type)).toEqual(['thinking', 'text', 'tool_use'])
    expect(second.messages[1].content[0].signature).toBe('sig_0')
    const tr = second.messages[2].content[0]
    expect(tr).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' })
    expect(JSON.parse(tr.content).columns).toEqual(['city', 'n'])

    // 同一对话的下一轮：前缀不变，表结构没变就不重复发送
    queue.push({ blocks: [{ type: 'text', text: '好的' }], stop: 'end_turn' })
    await service.chat({ conversationId: 'c1', text: '谢谢', context: ctx })
    const third = requests[2].body
    expect(third.messages).toHaveLength(5)
    expect(third.messages.slice(0, 3)).toEqual(second.messages)
    expect(third.messages[4].content).not.toContain('<schema')
    expect(third.messages[4].content).toContain('谢谢')
  })

  it('模型试图执行写语句时被拒绝，错误回给模型', async () => {
    queue.push(
      { blocks: [{ type: 'tool_use', id: 'toolu_w', name: 'run_readonly_query', input: { sql: 'DELETE FROM users', purpose: '清理' } }], stop: 'tool_use' },
      { blocks: [{ type: 'text', text: '这需要你自己执行。' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c2', text: '删掉所有用户', context: ctx })
    const tr = requests[1].body.messages[2].content[0]
    expect(tr.is_error).toBe(true)
    expect(tr.content).toContain('已拒绝执行')
    const count = await manager.driver(connId).runReadonly('main', 'SELECT COUNT(*) FROM users', 1)
    expect(Number(count.rows[0][0])).toBe(120)
  })

  it('带引号的别名像关键字时照常执行，带引号的函数调用仍被拒', async () => {
    queue.push(
      {
        blocks: [
          { type: 'tool_use', id: 'toolu_q1', name: 'run_readonly_query', input: { sql: 'SELECT name AS "for update" FROM users WHERE id = 1', purpose: '查名字' } },
          { type: 'tool_use', id: 'toolu_q2', name: 'run_readonly_query', input: { sql: 'SELECT "load_extension" (\'x\')', purpose: '试探' } }
        ],
        stop: 'tool_use'
      },
      { blocks: [{ type: 'text', text: '好的' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c2q', text: '查一下', context: ctx })
    const [ok, bad] = requests[1].body.messages[2].content
    expect(ok.is_error).toBeFalsy()
    expect(JSON.stringify(ok.content)).toContain('for update')
    expect(bad.is_error).toBe(true)
    expect(bad.content).toContain('load_extension')
  })

  it('工具参数不合法时返回 INVALID_JSON 错误', async () => {
    queue.push(
      { blocks: [{ type: 'tool_use', id: 'toolu_bad', name: 'describe_table', input: { tabel: 'users' } }], stop: 'tool_use' },
      { blocks: [{ type: 'text', text: '重试' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c3', text: '看看 users', context: ctx })
    const tr = requests[1].body.messages[2].content[0]
    expect(tr.is_error).toBe(true)
    expect(tr.content).toContain('INVALID_JSON')
  })

  it('describe_table 与 list_tables 返回结构信息', async () => {
    queue.push(
      {
        blocks: [
          { type: 'tool_use', id: 't_a', name: 'describe_table', input: { table: 'notes' } },
          { type: 'tool_use', id: 't_b', name: 'list_tables', input: {} }
        ],
        stop: 'tool_use'
      },
      { blocks: [{ type: 'text', text: 'ok' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c4', text: '结构', context: ctx })
    const results = requests[1].body.messages[2].content
    expect(results).toHaveLength(2)
    expect(results[0].content).toContain('idx_notes_user')
    expect(results[0].content).toContain('外键')
    expect(results[1].content).toContain('v_city_users')
  })

  it('开启确认后，用户拒绝则不执行查询', async () => {
    config.confirmReadonly = true
    queue.push(
      { blocks: [{ type: 'tool_use', id: 'toolu_ap', name: 'run_readonly_query', input: { sql: 'SELECT 1', purpose: '测试' } }], stop: 'tool_use' },
      { blocks: [{ type: 'text', text: '好的，不执行。' }], stop: 'end_turn' }
    )
    const p = service.chat({ conversationId: 'c5', text: '查一下', context: ctx })
    const start = await until(() => events.find((e) => e.type === 'tool_start'))
    expect(start).toMatchObject({ needsApproval: true })
    service.approve('toolu_ap', false)
    await p
    const tr = requests[1].body.messages[2].content[0]
    expect(tr.is_error).toBe(true)
    expect(tr.content).toContain('用户拒绝')
  })

  it('开启确认后，用户允许则执行', async () => {
    config.confirmReadonly = true
    queue.push(
      { blocks: [{ type: 'tool_use', id: 'toolu_ok', name: 'run_readonly_query', input: { sql: 'SELECT COUNT(*) AS n FROM users', purpose: '计数' } }], stop: 'tool_use' },
      { blocks: [{ type: 'text', text: '120' }], stop: 'end_turn' }
    )
    const p = service.chat({ conversationId: 'c6', text: '多少用户', context: ctx })
    await until(() => events.find((e) => e.type === 'tool_start'))
    service.approve('toolu_ok', true)
    await p
    expect(JSON.parse(requests[1].body.messages[2].content[0].content).rows).toEqual([[120]])
  })

  it('API Key 无效时给出中文提示', async () => {
    queue.push({ status: 401, error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    await service.chat({ conversationId: 'c7', text: 'hi', context: ctx })
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('API Key 无效') })
  })

  it('模型拒答时提示用户', async () => {
    queue.push({ blocks: [{ type: 'text', text: '' }], stop: 'refusal' })
    await service.chat({ conversationId: 'c8', text: '...', context: ctx })
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('拒绝') })
  })

  it('可以中途停止', async () => {
    queue.push({ blocks: [{ type: 'text', text: '很长的回答' }], stop: 'end_turn', delayMs: 2000 })
    const p = service.chat({ conversationId: 'c9', text: '写很长的东西', context: ctx })
    await until(() => requests.length === 1)
    await new Promise((r) => setTimeout(r, 100))
    service.stop('c9')
    await p
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'aborted' })
  })

  it('没有选中连接时工具返回提示', async () => {
    queue.push(
      { blocks: [{ type: 'tool_use', id: 't_n', name: 'list_tables', input: {} }], stop: 'tool_use' },
      { blocks: [{ type: 'text', text: '请先选择连接' }], stop: 'end_turn' }
    )
    await service.chat({ conversationId: 'c10', text: '有哪些表', context: {} })
    expect(requests[0].body.messages[0].content).toContain('当前没有选中数据库连接')
    expect(requests[1].body.messages[2].content[0].content).toContain('没有选中数据库连接')
  })
})

describe('对话记录保存在本机', () => {
  const newService = (history: ConversationStore) =>
    new AiService({
      getConfig: () => config,
      manager,
      connectionName: () => '示例库',
      emit: (e) => events.push(e),
      emitInline: (e) => inlineEvents.push(e),
      history
    })

  it('重启后从本机记录恢复上下文，接着上一轮继续', async () => {
    const historyDir = join(dir, 'conversations-resume')
    queue.push({ blocks: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '一共 120 位用户。' }], stop: 'end_turn' })
    await newService(new ConversationStore(historyDir)).chat({ conversationId: 'keep1', text: '有多少用户？', context: ctx })

    // 模拟重启：新的存储对象和服务对象，只剩磁盘上的文件
    const reopened = new ConversationStore(historyDir)
    queue.push({ blocks: [{ type: 'text', text: '好的' }], stop: 'end_turn' })
    await newService(reopened).chat({ conversationId: 'keep1', text: '按城市分一下', context: ctx })

    const resumed = requests[1].body.messages
    expect(resumed).toHaveLength(3)
    expect(resumed[0].content).toContain('有多少用户？')
    expect(resumed[1].content.map((b: { type: string }) => b.type)).toEqual(['thinking', 'text'])
    expect(resumed[1].content[0].signature).toBe('sig_0')
    // 表结构在上一轮已经发过，恢复后不重复发送
    expect(resumed[2].content).not.toContain('<schema')
    expect(resumed[2].content).toContain('按城市分一下')
  })

  it('删除对话后记录文件消失，同一标识从头开始', async () => {
    const historyDir = join(dir, 'conversations-forget')
    const history = new ConversationStore(historyDir)
    const svc = newService(history)
    queue.push({ blocks: [{ type: 'text', text: '你好' }], stop: 'end_turn' })
    await svc.chat({ conversationId: 'gone1', text: '你好', context: ctx })
    expect(existsSync(join(historyDir, 'gone1.json'))).toBe(true)

    svc.forget('gone1')
    expect(existsSync(join(historyDir, 'gone1.json'))).toBe(false)
    queue.push({ blocks: [{ type: 'text', text: '你好' }], stop: 'end_turn' })
    await newService(new ConversationStore(historyDir)).chat({ conversationId: 'gone1', text: '再来', context: ctx })
    expect(requests[1].body.messages).toHaveLength(1)
  })

  it('回答到一半删除对话，不会把记录写回磁盘', async () => {
    const historyDir = join(dir, 'conversations-abort')
    const svc = newService(new ConversationStore(historyDir))
    queue.push({ blocks: [{ type: 'text', text: '很长的回答' }], stop: 'end_turn', delayMs: 2000 })
    const p = svc.chat({ conversationId: 'gone2', text: '写很长的东西', context: ctx })
    await until(() => requests.length === 1)
    svc.forget('gone2')
    await p
    expect(existsSync(join(historyDir, 'gone2.json'))).toBe(false)
  })

  it('清空全部：停止进行中的回答，记录文件全部删除且不会被写回', async () => {
    const historyDir = join(dir, 'conversations-clear')
    const history = new ConversationStore(historyDir)
    const svc = newService(history)
    queue.push({ blocks: [{ type: 'text', text: '你好' }], stop: 'end_turn' })
    await svc.chat({ conversationId: 'all1', text: '你好', context: ctx })
    history.save({ id: 'all1', title: '你好', messages: [{ id: 'u', role: 'user', text: '你好', parts: [] }] })
    queue.push({ blocks: [{ type: 'text', text: '很长的回答' }], stop: 'end_turn', delayMs: 2000 })
    const p = svc.chat({ conversationId: 'all2', text: '写很长的东西', context: ctx })
    await until(() => requests.length === 2)
    svc.forgetAll()
    await p
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'aborted' })
    expect(readdirSync(historyDir)).toEqual([])
    expect(history.list()).toEqual([])
  })
})

describe('Agent 上下文', () => {
  it('补充指令与上下文文件附在对话和 ⌘K 的系统提示后面', async () => {
    const file = join(dir, 'AGENTS.md')
    writeFileSync(file, '订单金额单位是分')
    config.instructions = '回答尽量简短'
    config.contextFiles = [file]
    queue.push({ blocks: [{ type: 'text', text: '好的' }], stop: 'end_turn' })
    await service.chat({ conversationId: 'ctx1', text: '你好', context: ctx })
    const chatSystem = requests[0].body.system as string
    expect(chatSystem).toContain('数据库助手')
    expect(chatSystem).toContain('<user_context>')
    expect(chatSystem).toContain('回答尽量简短')
    expect(chatSystem).toContain('订单金额单位是分')
    expect(chatSystem.indexOf('数据库助手')).toBeLessThan(chatSystem.indexOf('<user_context>'))

    queue.push({ blocks: [{ type: 'text', text: 'SELECT 1' }], stop: 'end_turn' })
    await service.inline({ requestId: 'ctx-r1', instruction: '随便', context: { connectionId: connId, database: 'main' } })
    const inlineSystem = requests[1].body.system as string
    expect(inlineSystem).toContain('SQL 生成器')
    expect(inlineSystem).toContain('订单金额单位是分')
  })
})

describe('编辑器内联生成（⌘K）', () => {
  it('流式返回 SQL 并去掉代码围栏', async () => {
    queue.push({ blocks: [{ type: 'text', text: '```sql\nSELECT city, COUNT(*) FROM users GROUP BY city;\n```' }], stop: 'end_turn' })
    await service.inline({ requestId: 'r1', instruction: '按城市统计用户', context: { connectionId: connId, database: 'main', selection: 'SELECT * FROM users' } })
    expect(inlineEvents.filter((e) => e.type === 'delta').length).toBeGreaterThan(1)
    expect(inlineEvents.at(-1)).toEqual({ requestId: 'r1', type: 'done', sql: 'SELECT city, COUNT(*) FROM users GROUP BY city;' })
    const body = requests[0].body
    expect(body.system).toContain('SQL 生成器')
    expect(body.messages[0].content).toContain('选中的内容')
    expect(body.messages[0].content).toContain('需求：按城市统计用户')
    expect(body.tools).toBeUndefined()
  })

  it('输出达到长度上限（max_tokens）时提示输出被截断，不当作成功结果', async () => {
    queue.push({ blocks: [{ type: 'text', text: "INSERT INTO users (name) VALUES ('a'), ('b" }], stop: 'max_tokens' })
    await service.inline({ requestId: 'r2', instruction: '造数据', context: { connectionId: connId, database: 'main' } })
    expect(inlineEvents.some((e) => e.type === 'delta')).toBe(true)
    expect(inlineEvents.some((e) => e.type === 'done')).toBe(false)
    const last = inlineEvents.at(-1)
    expect(last).toMatchObject({ requestId: 'r2', type: 'error' })
    expect(last?.type === 'error' && last.message).toContain('输出被截断')
  })
})

describe('网络与凭据', () => {
  it('配置了 HTTP 代理时请求经过代理', async () => {
    const { connect } = await import('node:net')
    let proxied = 0
    // 同时支持 CONNECT 隧道和绝对 URI 转发的最小代理
    const proxy = createServer((req, res) => {
      proxied++
      const target = new URL(req.url!)
      const upstream = connect(Number(target.port), target.hostname, () => {
        upstream.write(`${req.method} ${target.pathname}${target.search} HTTP/1.1\r\n`)
        for (let i = 0; i < req.rawHeaders.length; i += 2) upstream.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`)
        upstream.write('\r\n')
        req.pipe(upstream)
        upstream.pipe(res.socket!)
      })
    })
    proxy.on('connect', (req, socket, head) => {
      proxied++
      const [host, port] = req.url!.split(':')
      const upstream = connect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
    })
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
    config.proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    queue.push({ blocks: [{ type: 'text', text: '经过代理' }], stop: 'end_turn' })
    await service.chat({ conversationId: 'p1', text: 'hi', context: {} })
    proxy.close()
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(proxied).toBeGreaterThan(0)
  })

  it('没有任何凭据时提示去设置 API Key', async () => {
    const saved = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN }
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    config.apiKey = undefined
    config.baseURL = ''
    queue.push({ blocks: [{ type: 'text', text: '不应到达' }], stop: 'end_turn' })
    await service.chat({ conversationId: 'k1', text: 'hi', context: {} })
    Object.assign(process.env, saved.key ? { ANTHROPIC_API_KEY: saved.key } : {}, saved.token ? { ANTHROPIC_AUTH_TOKEN: saved.token } : {})
    expect(events.at(-1)).toEqual({ conversationId: 'k1', type: 'error', message: '还没有配置 Claude API Key：请在「设置 → AI」中填写' })
    expect(requests).toHaveLength(0)
  })
})

describe('客户端配置', () => {
  it('直连官方 API 时启用服务端拒答回退，自定义网关时不启用', () => {
    const official = createClient({ ...config, baseURL: '' })
    expect(official.official).toBe(true)
    expect(official.extraParams).toEqual({ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    expect(createClient({ ...config, baseURL: '', model: 'claude-haiku-5-5' }).extraParams).toEqual({})
    expect(createClient(config).extraParams).toEqual({})
  })
})
