import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConversationStore, snippetAround } from '../src/main/ai/history'
import type { ChatMessage } from '@shared/types'

const newDir = () => join(mkdtempSync(join(tmpdir(), 'dbtools-history-')), 'conversations')

const turn = (q: string, a: string): ChatMessage[] => [
  { id: q, role: 'user', text: q, parts: [] },
  { id: q + '-a', role: 'assistant', parts: [{ type: 'text', text: a }], done: true }
]

describe('AI 对话记录（本机文件）', () => {
  it('保存后重新打开仍能读到，列表按最近更新排序', async () => {
    const dir = newDir()
    const store = new ConversationStore(dir)
    store.save({ id: 'a1', title: '  有多少用户？ ', messages: turn('有多少用户？', '120') })
    await new Promise((r) => setTimeout(r, 5))
    store.save({ id: 'b2', title: '订单统计', messages: turn('订单统计', '…') })

    const reopened = new ConversationStore(dir)
    expect(reopened.list().map((m) => m.id)).toEqual(['b2', 'a1'])
    expect(reopened.list()[1]).toMatchObject({ title: '有多少用户？', messageCount: 2 })
    expect(reopened.load('a1')?.messages).toEqual(turn('有多少用户？', '120'))

    await new Promise((r) => setTimeout(r, 5))
    reopened.save({ id: 'a1', title: '有多少用户？', messages: [...turn('有多少用户？', '120'), ...turn('再细一点', '好')] })
    expect(reopened.list().map((m) => m.id)).toEqual(['a1', 'b2'])
    expect(statSync(join(dir, 'a1.json')).mode & 0o777).toBe(0o600)
  })

  it('界面消息和模型上下文各自保存，互不覆盖', () => {
    const store = new ConversationStore(newDir())
    store.saveModel('c1', { backend: 'api', messages: [{ role: 'user', content: 'hi' }], schemaKey: 'k' })
    // 只有模型上下文、还没有界面消息的记录不出现在列表里
    expect(store.list()).toEqual([])
    store.save({ id: 'c1', title: 'hi', messages: turn('hi', 'hello') })
    expect(store.loadModel('c1')).toEqual({ backend: 'api', messages: [{ role: 'user', content: 'hi' }], schemaKey: 'k' })
    store.saveModel('c1', { backend: 'agent:claude', messages: [], agentSessionId: 's1' })
    expect(store.load('c1')?.messages).toHaveLength(2)
    // 读给界面的记录不带模型上下文
    expect(store.load('c1')).not.toHaveProperty('model')
    expect(store.loadModel('c1')?.agentSessionId).toBe('s1')
  })

  it('上次没有跑完的回答，读取时标记为已中断', () => {
    const store = new ConversationStore(newDir())
    store.save({
      id: 'd1',
      title: '查询',
      messages: [
        { id: 'u', role: 'user', text: '查询', parts: [] },
        { id: 'a', role: 'assistant', parts: [{ type: 'tool', toolUseId: 't1', name: 'run_readonly_query', input: {}, status: 'running' }] }
      ]
    })
    const last = store.load('d1')!.messages[1]
    expect(last.done).toBe(true)
    expect(last.error).toContain('已中断')
    expect(last.parts[0]).toMatchObject({ type: 'tool', status: 'error' })
  })

  it('删除后文件不再存在', () => {
    const dir = newDir()
    const store = new ConversationStore(dir)
    store.save({ id: 'e1', title: 't', messages: turn('q', 'a') })
    store.remove('e1')
    expect(readdirSync(dir)).toEqual([])
    expect(store.list()).toEqual([])
    expect(store.load('e1')).toBeNull()
  })

  it('拒绝带路径的标识，忽略损坏的文件', () => {
    const dir = newDir()
    const store = new ConversationStore(dir)
    expect(() => store.save({ id: '../evil', title: 't', messages: [] })).toThrow('不合法')
    expect(() => store.remove('a/b')).toThrow('不合法')
    expect(store.load('../../etc/passwd')).toBeNull()
    writeFileSync(join(dir, 'broken.json'), '{oops')
    store.save({ id: 'ok1', title: 't', messages: turn('q', 'a') })
    expect(new ConversationStore(dir).list().map((m) => m.id)).toEqual(['ok1'])
    expect(JSON.parse(readFileSync(join(dir, 'ok1.json'), 'utf8')).id).toBe('ok1')
  })

  it('全文搜索：命中标题、提问、回答、SQL，不区分大小写，不匹配模型上下文', async () => {
    const store = new ConversationStore(newDir())
    store.save({ id: 's1', title: '订单统计', messages: turn('最近 30 天的订单量', '可以按 created_at 分组统计') })
    await new Promise((r) => setTimeout(r, 5))
    store.save({
      id: 's2',
      title: '用户留存',
      messages: [
        { id: 'u', role: 'user', text: '算一下次日留存', parts: [] },
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { type: 'thinking', text: '思考里的 SecretThought' },
            { type: 'tool', toolUseId: 't', name: 'run_readonly_query', input: { sql: 'SELECT COUNT(*) FROM Login_Events' }, status: 'ok', summary: '1 行' },
            { type: 'text', text: '次日留存率是 42%' }
          ],
          done: true
        }
      ]
    })
    store.saveModel('s2', { backend: 'api', messages: [{ role: 'user', content: 'CREATE TABLE hidden_schema_table' }] })

    // 标题
    expect(store.search('订单统计')).toMatchObject([{ id: 's1', matchedIn: 'title' }])
    expect(store.search('留存').map((h) => h.id)).toEqual(['s2'])
    const titleOnly = new ConversationStore(newDir())
    titleOnly.save({ id: 't1', title: '只在标题里', messages: turn('q', 'a') })
    expect(titleOnly.search('标题')).toEqual([expect.objectContaining({ id: 't1', matchedIn: 'title' })])
    expect(titleOnly.search('标题')[0].snippet).toBeUndefined()
    // 提问 / 回答 / SQL，大小写不敏感
    expect(store.search('30 天')).toMatchObject([{ id: 's1', matchedIn: 'question', snippet: '最近 30 天的订单量' }])
    expect(store.search('CREATED_AT')).toMatchObject([{ id: 's1', matchedIn: 'answer' }])
    const sqlHit = store.search('login_events')
    expect(sqlHit).toMatchObject([{ id: 's2', matchedIn: 'sql' }])
    expect(sqlHit[0].snippet).toContain('Login_Events')
    // 思考过程和发给模型的上下文不参与匹配，结果里也不带模型上下文
    expect(store.search('SecretThought')).toEqual([])
    expect(store.search('hidden_schema_table')).toEqual([])
    expect(JSON.stringify(store.search('留存'))).not.toContain('hidden_schema_table')
    // 无结果、空搜索、正则特殊字符
    expect(store.search('不存在的词')).toEqual([])
    expect(store.search('   ')).toEqual([])
    expect(store.search('COUNT(*)')).toMatchObject([{ id: 's2', matchedIn: 'sql' }])
  })

  it('全文搜索：片段取命中处前后约 40 个字符，结果最多 50 条', () => {
    const store = new ConversationStore(newDir())
    const long = 'a'.repeat(100) + '关键词' + 'b'.repeat(100)
    store.save({ id: 'l1', title: 't', messages: turn(long, 'x') })
    const [hit] = store.search('关键词')
    expect(hit.snippet).toBe('…' + 'a'.repeat(40) + '关键词' + 'b'.repeat(40) + '…')
    for (let i = 0; i < 60; i++) store.save({ id: `m${i}`, title: `批量 ${i}`, messages: turn('批量提问', 'x') })
    expect(store.search('批量')).toHaveLength(50)
  })

  it('搜索片段的截断不落在 emoji 代理对中间', () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    // 起点：命中前 40 个 UTF-16 单元正好切在一个 emoji 的两半之间
    const before = '😀' + 'a'.repeat(39)
    const text = 'x'.repeat(10) + before + '关键词' + 'b'.repeat(39) + '😀' + 'y'.repeat(10)
    const index = text.indexOf('关键词')
    const snip = snippetAround(text, index, 3)
    expect(snip).not.toMatch(lone)
    expect(snip).toBe('…' + before + '关键词' + 'b'.repeat(39) + '😀' + '…')
    // 不在代理对中间时保持原来的 40 个字符
    expect(snippetAround('c'.repeat(100), 50, 1)).toBe('…' + 'c'.repeat(81) + '…')
  })

  it('重命名后，自动保存不再覆盖标题；旧记录照常用自动标题', () => {
    const dir = newDir()
    const store = new ConversationStore(dir)
    store.save({ id: 'r1', title: '第一条提问', messages: turn('第一条提问', 'a') })
    const before = store.list()[0].updatedAt
    store.rename('r1', '  我的  标题 ')
    expect(store.list()[0]).toMatchObject({ title: '我的 标题', titleEdited: true, updatedAt: before })
    store.save({ id: 'r1', title: '第一条提问', messages: [...turn('第一条提问', 'a'), ...turn('追问', 'b')] })
    store.saveModel('r1', { backend: 'api', messages: [] })
    const reopened = new ConversationStore(dir)
    expect(reopened.list()[0]).toMatchObject({ title: '我的 标题', messageCount: 4 })
    expect(reopened.load('r1')?.title).toBe('我的 标题')
    expect(() => store.rename('r1', '   ')).toThrow('不能为空')
    expect(() => store.rename('nope', 'x')).toThrow('读取不到')
    expect(store.rename('r1', 'x'.repeat(200))).toBeUndefined()
    expect(store.list()[0].title).toHaveLength(120)

    // 旧记录（没有 titleEdited 字段）保存时仍用新的自动标题
    writeFileSync(join(dir, 'old1.json'), JSON.stringify({ id: 'old1', title: '旧标题', createdAt: 1, updatedAt: 1, messageCount: 2, messages: turn('旧标题', 'a') }))
    const store2 = new ConversationStore(dir)
    expect(store2.list().find((m) => m.id === 'old1')).not.toHaveProperty('titleEdited')
    store2.save({ id: 'old1', title: '新的自动标题', messages: turn('旧标题', 'a') })
    expect(store2.load('old1')?.title).toBe('新的自动标题')
  })

  it('清空：删除全部记录文件', () => {
    const dir = newDir()
    const store = new ConversationStore(dir)
    store.save({ id: 'c1', title: 't', messages: turn('q', 'a') })
    store.saveModel('c2', { backend: 'api', messages: [] })
    writeFileSync(join(dir, 'c3.json.tmp'), '{}')
    writeFileSync(join(dir, 'keep.txt'), 'x')
    store.clear()
    expect(readdirSync(dir)).toEqual(['keep.txt'])
    expect(store.list()).toEqual([])
    expect(store.search('q')).toEqual([])
    expect(new ConversationStore(dir).list()).toEqual([])
  })
})
