import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMessage, ConversationMeta, ConversationRecord, ConversationSaveInput, ConversationSearchHit } from '@shared/types'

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
const MAX_TITLE = 120
/** 搜索词最长字符数，超出部分忽略 */
export const MAX_SEARCH_QUERY = 200
/** 搜索最多返回的对话数 */
export const MAX_SEARCH_RESULTS = 50
/** 片段在命中处前后各取的字符数 */
const SNIPPET_CONTEXT = 40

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
    // 手动改过的标题不再被界面的自动标题（第一条提问）覆盖
    const keepTitle = prev?.titleEdited === true
    this.write({
      id: input.id,
      title: keepTitle ? prev.title : input.title.trim().slice(0, MAX_TITLE) || '新对话',
      titleEdited: keepTitle || undefined,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      messageCount: input.messages.length,
      messages: input.messages,
      model: prev?.model
    })
  }

  /** 手动修改标题；不改变更新时间，列表顺序不变 */
  rename(id: string, title: string): void {
    const c = this.read(id)
    if (!c) throw new Error('这段对话记录读取不到，可能已被删除')
    const next = title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE)
    if (!next) throw new Error('标题不能为空')
    this.write({ ...c, title: next, titleEdited: true })
  }

  /**
   * 按标题和界面消息全文搜索，不区分大小写。只匹配用户提问、助手的文字回答和工具调用里的 SQL，
   * 不匹配也不返回发给模型的上下文（model 部分）。结果按最近更新排序，最多 50 条。
   */
  search(query: string): ConversationSearchHit[] {
    const q = query.trim().slice(0, MAX_SEARCH_QUERY)
    if (!q) return []
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    const hits: ConversationSearchHit[] = []
    for (const meta of this.list()) {
      if (hits.length >= MAX_SEARCH_RESULTS) break
      const c = this.read(meta.id)
      if (!c) continue
      const titleHit = re.test(c.title)
      const found = findInMessages(c.messages, re)
      if (found) hits.push({ ...metaOf(c), matchedIn: found.kind, snippet: found.snippet })
      else if (titleHit) hits.push({ ...metaOf(c), matchedIn: 'title' })
    }
    return hits
  }

  /** 删除全部对话记录文件 */
  clear(): void {
    for (const name of readdirSync(this.dir)) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : name.endsWith('.json.tmp') ? name.slice(0, -9) : ''
      if (ID_PATTERN.test(id)) rmSync(join(this.dir, name), { force: true })
    }
    this.metas.clear()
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
      titleEdited: prev?.titleEdited,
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
    messageCount: c.messages.length,
    ...(c.titleEdited ? { titleEdited: true } : {})
  }
}

type MatchKind = ConversationSearchHit['matchedIn']

/** 在界面消息里找第一处命中，返回位置类别和前后片段；思考过程和报错不参与匹配 */
function findInMessages(messages: ChatMessage[], re: RegExp): { kind: MatchKind; snippet: string } | null {
  for (const m of messages) {
    const texts: [MatchKind, string][] = []
    if (m.role === 'user') texts.push(['question', m.text ?? ''])
    else
      for (const p of m.parts ?? []) {
        if (p.type === 'text') texts.push(['answer', p.text])
        else if (p.type === 'tool' && typeof p.input?.sql === 'string') texts.push(['sql', p.input.sql])
      }
    for (const [kind, text] of texts) {
      if (typeof text !== 'string') continue
      const hit = re.exec(text)
      if (hit) return { kind, snippet: snippetAround(text, hit.index, hit[0].length) }
    }
  }
  return null
}

/** 命中处前后各取约 40 个字符；空白逐个换成空格，长度不变，方便界面按原词高亮 */
export function snippetAround(text: string, index: number, length: number): string {
  let start = Math.max(0, index - SNIPPET_CONTEXT)
  let end = Math.min(text.length, index + length + SNIPPET_CONTEXT)
  // 不把 emoji 等代理对从中间截断：起点落在低位代理上时前移一位，终点前一位是高位代理时后移一位
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start--
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end++
  const body = text.slice(start, end).replace(/\s/g, ' ')
  return (start > 0 ? '…' : '') + body + (end < text.length ? '…' : '')
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff

function settle(m: ChatMessage): ChatMessage {
  if (m.role !== 'assistant' || m.done) return m
  return {
    ...m,
    done: true,
    error: m.error ?? INTERRUPTED,
    parts: m.parts.map((p) => (p.type === 'tool' && (p.status === 'awaiting' || p.status === 'running') ? { ...p, status: 'error' as const } : p))
  }
}
