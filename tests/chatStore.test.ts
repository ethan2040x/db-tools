import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationMeta } from '@shared/types'

// 界面里的对话 store（src/renderer/src/chat.ts）：替换掉 preload 注入的 api 和应用 store，只测状态变化

const meta = (id: string): ConversationMeta => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 2 })

const ai = {
  clearConversations: vi.fn<() => Promise<ConversationMeta[]>>(),
  listConversations: vi.fn<() => Promise<ConversationMeta[]>>()
}

vi.mock('../src/renderer/src/lib/api', () => ({ api: { ai } }))
vi.mock('../src/renderer/src/store', () => ({ getAiContext: () => ({}), useApp: { getState: () => ({ toggleAi: () => undefined }) } }))

// 用变量路径动态导入：界面代码依赖 DOM 类型，不进主进程这套 tsconfig 的类型检查
interface ChatStore {
  getState(): { history: ConversationMeta[]; clearAll(): Promise<void> }
  setState(s: Record<string, unknown>): void
}
const chatModule = '../src/renderer/src/chat'
const { useChat } = (await import(/* @vite-ignore */ chatModule)) as { useChat: ChatStore }

describe('清空全部对话记录', () => {
  beforeEach(() => {
    ai.clearConversations.mockReset()
    ai.listConversations.mockReset()
    useChat.setState({ history: [meta('a'), meta('b')], messages: [], busy: false })
  })

  it('成功时历史为空', async () => {
    ai.clearConversations.mockResolvedValue([])
    await useChat.getState().clearAll()
    expect(useChat.getState().history).toEqual([])
    expect(ai.listConversations).not.toHaveBeenCalled()
  })

  it('接口失败时重新拉取历史列表，并把错误抛给调用方', async () => {
    ai.clearConversations.mockRejectedValue(new Error('磁盘只读'))
    ai.listConversations.mockResolvedValue([meta('b')])
    await expect(useChat.getState().clearAll()).rejects.toThrow('磁盘只读')
    expect(ai.listConversations).toHaveBeenCalledTimes(1)
    expect(useChat.getState().history).toEqual([meta('b')])
  })

  it('重新拉取也失败时仍抛出原来的错误', async () => {
    ai.clearConversations.mockRejectedValue(new Error('磁盘只读'))
    ai.listConversations.mockRejectedValue(new Error('读不到'))
    await expect(useChat.getState().clearAll()).rejects.toThrow('磁盘只读')
  })
})
