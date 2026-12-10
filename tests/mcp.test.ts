import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { McpBridge } from '../src/main/mcp/bridge'

const dir = mkdtempSync(join(tmpdir(), 'dbtools-mcp-'))
const sqliteFile = join(dir, 'sample.sqlite')
execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), sqliteFile])
const store = new AppStore(join(dir, 'cfg'), { encrypt: (s) => s, decrypt: (s) => s })
store.saveConnection({ name: '示例库', type: 'sqlite', filePath: sqliteFile })
const manager = new ConnectionManager(store)

let confirmOn = false
let answer = true
const asked: string[] = []
const bridge = new McpBridge({
  manager,
  listConnections: () => store.listConnections(),
  getSettings: () => store.getSettings().mcp,
  getToken: (regenerate) => store.getMcpToken(regenerate),
  confirmReadonly: () => confirmOn,
  confirm: async (q) => {
    asked.push(q.sql)
    return answer
  }
})

let url = ''
let token = ''

async function connect(bearer = token): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }))
  return client
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('')

beforeAll(async () => {
  // 取一个空闲端口再写入设置
  const { createServer } = await import('node:net')
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
  store.updateSettings({ mcp: { enabled: true, port } })
  const status = await bridge.sync()
  expect(status).toMatchObject({ enabled: true, running: true, port })
  url = status.url
  token = status.token
})

afterAll(async () => {
  await bridge.stop()
  await manager.closeAll()
})

describe('对外 MCP 服务', () => {
  it('列出工具，全部标记为只读', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(['describe_table', 'list_connections', 'list_databases', 'list_tables', 'run_readonly_query'])
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true)
    expect(client.getInstructions()).toContain('只读')
    await client.close()
  })

  it('查看连接、结构并执行只读查询', async () => {
    const client = await connect()
    expect(textOf(await client.callTool({ name: 'list_connections', arguments: {} }))).toContain('示例库（SQLite')
    expect(textOf(await client.callTool({ name: 'list_tables', arguments: {} }))).toContain('users(id INTEGER PK')
    expect(textOf(await client.callTool({ name: 'describe_table', arguments: { connection: '示例库', table: 'notes' } }))).toContain('idx_notes_user')
    const r = await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'SELECT COUNT(*) AS n FROM users', purpose: '计数' } })
    expect(r.isError).toBeFalsy()
    expect(JSON.parse(textOf(r)).rows).toEqual([[120]])
    await client.close()
  })

  it('拒绝写语句和不存在的连接', async () => {
    const client = await connect()
    const w = await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'DELETE FROM users' } })
    expect(w.isError).toBe(true)
    expect(textOf(w)).toContain('已拒绝执行')
    const n = await client.callTool({ name: 'list_tables', arguments: { connection: '不存在' } })
    expect(n.isError).toBe(true)
    expect(textOf(n)).toContain('可用的连接：示例库')
    const count = await manager.driver(store.listConnections()[0].id).runReadonly('main', 'SELECT COUNT(*) FROM users', 1)
    expect(Number(count.rows[0][0])).toBe(120)
    await client.close()
  })

  it('带引号的别名像关键字时不误拒，带引号的函数调用仍被拒', async () => {
    const client = await connect()
    const ok = await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'SELECT name AS "for update" FROM users WHERE id = 1' } })
    expect(ok.isError).toBeFalsy()
    expect(JSON.parse(textOf(ok)).columns).toEqual(['for update'])
    const bad = await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'SELECT "load_extension" (\'x\')' } })
    expect(bad.isError).toBe(true)
    expect(textOf(bad)).toContain('load_extension')
    await client.close()
  })

  it('开启确认后，用户拒绝则不执行；写语句不会弹确认', async () => {
    confirmOn = true
    answer = false
    const client = await connect()
    const r = await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'SELECT 1' } })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('用户拒绝')
    await client.callTool({ name: 'run_readonly_query', arguments: { sql: 'DROP TABLE users' } })
    expect(asked).toEqual(['SELECT 1'])
    confirmOn = false
    await client.close()
  })

  it('没有令牌、令牌错误或来自网页的请求被拒绝', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', headers: { ...headers, authorization: 'Bearer wrong' }, body })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}`, origin: 'https://evil.example' }, body })).status).toBe(403)
    expect((await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}` } })).status).toBe(405)
    expect((await fetch(url.replace('/mcp', '/other'), { method: 'POST', headers, body })).status).toBe(404)
  })

  it('重新生成令牌后旧令牌失效；关闭后停止监听', async () => {
    const old = token
    token = (await bridge.regenerateToken()).token
    expect(token).not.toBe(old)
    await expect(connect(old)).rejects.toThrow()
    const client = await connect()
    await client.close()
    store.updateSettings({ mcp: { enabled: false } })
    expect(await bridge.sync()).toMatchObject({ enabled: false, running: false, token: '' })
    await expect(fetch(url, { method: 'POST' })).rejects.toThrow()
  })

  it('端口被占用时报告原因而不是抛出', async () => {
    const { createServer } = await import('node:net')
    const blocker = createServer()
    const port = await new Promise<number>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as { port: number }).port)))
    store.updateSettings({ mcp: { enabled: true, port } })
    const status = await bridge.sync()
    expect(status.running).toBe(false)
    expect(status.error).toContain('已被占用')
    blocker.close()
    store.updateSettings({ mcp: { enabled: false } })
    await bridge.sync()
  })
})
