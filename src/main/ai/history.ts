import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMessage, ConversationMeta, ConversationRecord, ConversationSaveInput } from '@shared/types'

/** 模型侧的上下文：重启后凭它接着聊 */
export interface ModelState {
  /** 产生这段历史的后端（api / agent:claude / …） */
  backend?: string
  /** API 后端发给模型的完整消息历史 */
  messages: unknown[]
  /** Agent 后端的会话标识 */
  agentSessionId?: string
  schemaKey?: string
}

interface StoredConversation extends ConversationRecord {
  model?: ModelState
}

/** 最多保留的对话数，超出后删除最久没有更新的 */
const MAX_CONVERSATIONS = 200
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const INTERRUPTED = '已中断（应用退出时这条回答还没有完成）'

/**
 * AI 对话记录：每个对话一个 JSON 文件，只保存在本机应用数据目录，不上传到任何地方。
 * 文件里有两部分：界面展示的消息，以及模型侧的上下文。
 */
export class ConversationStore {
  private metas = new Map<string, ConversationMeta>()

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const c = this.read(name.slice(0, -5))
      if (c) this.metas.set(c.id, metaOf(c))
    }
  }

  private file(id: string): string {
    // id 会用作文件名，只接受不含路径分隔符的简单标识
    if (!ID_PATTERN.test(id)) throw new Error('对话标识不合法')
    return join(this.dir, `${id}.json`)
  }

  private read(id: string): StoredConversation | null {
    try {
      const p = this.file(id)
      if (!existsSync(p)) return null
      const c = JSON.parse(readFileSync(p, 'utf8')) as StoredConversation
      if (!c || c.id !== id || !Array.isArray(c.messages)) return null
      return c
    } catch {
      return null
    }
  }

  private write(c: StoredConversation): void {
    const p = this.file(c.id)
    const tmp = p + '.tmp'
    writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 })
    renameSync(tmp, p)
    this.metas.set(c.id, metaOf(c))
    this.prune()
  }

  private prune(): void {
    if (this.metas.size <= MAX_CONVERSATIONS) return
    for (const m of this.list().slice(MAX_CONVERSATIONS)) this.remove(m.id)
  }

  /** 按最近更新时间倒序；还没有任何消息的记录不列出 */
  list(): ConversationMeta[] {
    return [...this.metas.values()].filter((m) => m.messageCount > 0).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 读取界面展示用的记录；上次没有跑完的回答标记为已中断 */
  load(id: string): ConversationRecord | null {
    const c = this.read(id)
    if (!c) return null
    const { model: _model, ...record } = c
    return { ...record, messages: record.messages.map(settle) }
  }

  save(input: ConversationSaveInput): void {
    const now = Date.now()
    const prev = this.read(input.id)
    this.write({
      id: input.id,
      title: input.title.trim().slice(0, 120) || '新对话',
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      messageCount: input.messages.length,
      messages: input.messages,
      model: prev?.model
    })
  }

  loadModel(id: string): ModelState | undefined {
    const m = this.read(id)?.model
    return m && Array.isArray(m.messages) ? m : undefined
  }

  saveModel(id: string, model: ModelState): void {
    const now = Date.now()
    const prev = this.read(id)
    this.write({
      id,
      title: prev?.title ?? '新对话',
      createdAt: prev?.createdAt ?? now,
      updatedAt: prev?.updatedAt ?? now,
      messageCount: prev?.messages.length ?? 0,
      messages: prev?.messages ?? [],
      model
    })
  }

  remove(id: string): void {
    rmSync(this.file(id), { force: true })
    this.metas.delete(id)
  }
}

function metaOf(c: StoredConversation): ConversationMeta {
  return {
    id: c.id,
    title: c.title || '新对话',
    createdAt: c.createdAt ?? 0,
    updatedAt: c.updatedAt ?? 0,
    messageCount: c.messages.length
  }
}

function settle(m: ChatMessage): ChatMessage {
  if (m.role !== 'assistant' || m.done) return m
  return {
    ...m,
    done: true,
    error: m.error ?? INTERRUPTED,
    parts: m.parts.map((p) => (p.type === 'tool' && (p.status === 'awaiting' || p.status === 'running') ? { ...p, status: 'error' as const } : p))
  }
}
