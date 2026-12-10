import { create } from 'zustand'
import type { AiContext, AiEvent, ChatMessage, ChatPart, ConversationMeta } from '@shared/types'
import { api } from './lib/api'
import { errMsg, toast, uid } from './lib/util'
import { getAiContext, useApp } from './store'

export type { ChatMessage, ChatPart }

interface ChatState {
  conversationId: string
  messages: ChatMessage[]
  busy: boolean
  /** 保存在本机的历史对话，最近更新的在前 */
  history: ConversationMeta[]
  /** 启动时调用：读取本机的对话记录，并回到上次的对话 */
  init(): Promise<void>
  open(id: string): Promise<void>
  remove(id: string): Promise<void>
  /** 手动修改标题；之后不再被第一条提问自动覆盖 */
  rename(id: string, title: string): Promise<void>
  /** 停止进行中的回答、删除全部本机记录，回到一个新的空对话 */
  clearAll(): Promise<void>
  send(text: string, context?: AiContext): Promise<void>
  stop(): void
  reset(): void
  approve(toolUseId: string, approved: boolean): void
  handle(e: AiEvent): void
}

function updateLastAssistant(messages: ChatMessage[], fn: (m: ChatMessage) => ChatMessage): ChatMessage[] {
  const idx = messages.length - 1
  if (idx < 0 || messages[idx].role !== 'assistant') return messages
  const copy = messages.slice()
  copy[idx] = fn(messages[idx])
  return copy
}

function appendDelta(m: ChatMessage, type: 'text' | 'thinking', text: string): ChatMessage {
  const parts = m.parts.slice()
  const last = parts[parts.length - 1]
  if (last && last.type === type) parts[parts.length - 1] = { ...last, text: last.text + text }
  else parts.push({ type, text })
  return { ...m, parts }
}

/** 自动标题：第一条提问 */
export function autoTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === 'user')?.text ?? ''
  return first.replace(/\s+/g, ' ').trim().slice(0, 60) || '新对话'
}

/** 把当前对话写入本机记录（主进程落盘），并刷新历史列表 */
function persist(): void {
  const s = useChat.getState()
  if (s.messages.length === 0) return
  // 手动改过的标题由主进程保留，这里照常传自动标题
  const title = autoTitle(s.messages)
  api.ai
    .saveConversation({ id: s.conversationId, title, messages: s.messages })
    .then((history) => useChat.setState({ history }))
    .catch((e) => toast(`对话记录保存失败：${errMsg(e)}`, 'error'))
}

export const useChat = create<ChatState>()((set, get) => ({
  conversationId: uid(),
  messages: [],
  busy: false,
  history: [],

  async init() {
    const history = await api.ai.listConversations()
    set({ history })
    if (history[0] && get().messages.length === 0) await get().open(history[0].id)
  },

  async open(id) {
    if (id === get().conversationId) return
    if (get().busy) {
      toast('当前回答还没有结束，请等待或先停止', 'error')
      return
    }
    const record = await api.ai.loadConversation(id)
    if (!record) {
      toast('这段对话记录读取不到，可能已被删除', 'error')
      set({ history: await api.ai.listConversations() })
      return
    }
    // 释放上一个对话占用的 agent 进程等资源；它的记录仍在本机
    void api.ai.reset(get().conversationId)
    set({ conversationId: record.id, messages: record.messages, busy: false })
  },

  async remove(id) {
    if (id === get().conversationId) set({ conversationId: uid(), messages: [], busy: false })
    set({ history: await api.ai.deleteConversation(id) })
  },

  async rename(id, title) {
    set({ history: await api.ai.renameConversation(id, title) })
  },

  async clearAll() {
    // 先切到新的空对话：旧对话停止时发来的事件会因为对话标识不同而被忽略，也就不会再写回记录
    set({ conversationId: uid(), messages: [], busy: false, history: [] })
    try {
      set({ history: await api.ai.clearConversations() })
    } catch (e) {
      // 清空失败时记录可能还在（或只删了一部分）：重新拉取列表，别让界面停在「历史为空」
      try {
        set({ history: await api.ai.listConversations() })
      } catch {
        // 拉取也失败时保持现状，错误照常抛给调用方提示
      }
      throw e
    }
  },

  async send(text, context) {
    const trimmed = text.trim()
    if (!trimmed || get().busy) return
    const ctx = context ?? getAiContext()
    set((s) => ({
      busy: true,
      messages: [
        ...s.messages,
        { id: uid(), role: 'user', text: trimmed, parts: [] },
        { id: uid(), role: 'assistant', parts: [] }
      ]
    }))
    useApp.getState().toggleAi(true)
    persist()
    try {
      await api.ai.chat({ conversationId: get().conversationId, text: trimmed, context: ctx })
    } catch (e) {
      set((s) => ({ busy: false, messages: updateLastAssistant(s.messages, (m) => ({ ...m, error: errMsg(e), done: true })) }))
      persist()
    }
  },

  stop() {
    void api.ai.stop(get().conversationId)
  },

  reset() {
    if (get().busy) {
      // 回答到一半就开新对话：把已有内容按“已停止”存下来
      set((s) => ({ messages: updateLastAssistant(s.messages, (m) => ({ ...m, error: m.error ?? '已停止', done: true })) }))
      persist()
    }
    void api.ai.reset(get().conversationId)
    set({ conversationId: uid(), messages: [], busy: false })
  },

  approve(toolUseId, approved) {
    void api.ai.approve(toolUseId, approved)
    set((s) => ({
      messages: updateLastAssistant(s.messages, (m) => ({
        ...m,
        parts: m.parts.map((p) => (p.type === 'tool' && p.toolUseId === toolUseId ? { ...p, status: approved ? 'running' : 'error' } : p))
      }))
    }))
  },

  handle(e) {
    if (e.conversationId !== get().conversationId) return
    set((s) => {
      switch (e.type) {
        case 'block_start':
          return s
        case 'text_delta':
          return { messages: updateLastAssistant(s.messages, (m) => appendDelta(m, 'text', e.text)) }
        case 'thinking_delta':
          return { messages: updateLastAssistant(s.messages, (m) => appendDelta(m, 'thinking', e.text)) }
        case 'tool_start':
          return {
            messages: updateLastAssistant(s.messages, (m) => ({
              ...m,
              parts: [
                ...m.parts,
                {
                  type: 'tool',
                  toolUseId: e.toolUseId,
                  name: e.name,
                  input: (e.input ?? {}) as Record<string, unknown>,
                  status: e.needsApproval ? 'awaiting' : 'running'
                }
              ]
            }))
          }
        case 'tool_result':
          return {
            messages: updateLastAssistant(s.messages, (m) => ({
              ...m,
              parts: m.parts.map((p) =>
                p.type === 'tool' && p.toolUseId === e.toolUseId
                  ? { ...p, status: e.ok ? 'ok' : 'error', summary: e.summary, resultSet: e.resultSet }
                  : p
              )
            }))
          }
        case 'done':
          return {
            busy: false,
            messages: updateLastAssistant(s.messages, (m) => ({
              ...m,
              done: true,
              usage: e.usage,
              error: e.stopReason === 'aborted' ? '已停止' : m.error
            }))
          }
        case 'error':
          return { busy: false, messages: updateLastAssistant(s.messages, (m) => ({ ...m, error: e.message, done: true })) }
      }
    })
    if (e.type === 'done' || e.type === 'error') persist()
  }
}))
