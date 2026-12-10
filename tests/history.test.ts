import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConversationStore } from '../src/main/ai/history'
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
})
