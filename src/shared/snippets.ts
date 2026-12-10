import type { Snippet } from './types'

// SQL 收藏夹：用户命名保存的查询，存在本机 snippets.json。主进程保存和读入都要经过这里的校验。

/** 名称的长度上限（字符） */
export const MAX_SNIPPET_NAME = 100
/** 单个标签的长度上限（字符） */
export const MAX_SNIPPET_TAG = 30
/** 每条收藏最多的标签数 */
export const MAX_SNIPPET_TAGS = 10
/** SQL 的长度上限（字符） */
export const MAX_SNIPPET_SQL = 200000
/** 绑定的连接 id、库名的长度上限（字符） */
export const MAX_SNIPPET_BINDING = 200

/** 校验连接 / 库绑定：只能是字符串、null 或不传（null 和空串表示解除绑定），不能超长 */
export function checkSnippetBinding(v: unknown, label: string): void {
  if (v === undefined || v === null) return
  if (typeof v !== 'string') throw new Error(`收藏绑定的${label}格式不对`)
  if (v.length > MAX_SNIPPET_BINDING) throw new Error(`收藏绑定的${label}不能超过 ${MAX_SNIPPET_BINDING} 个字符`)
}

/** 校验并规范化名称：去掉首尾空白，不能为空，不能超长 */
export function checkSnippetName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : ''
  if (!name) throw new Error('收藏名称不能为空')
  if (name.length > MAX_SNIPPET_NAME) throw new Error(`收藏名称不能超过 ${MAX_SNIPPET_NAME} 个字符`)
  return name
}

/** 校验 SQL：不能为空，不能超长（原样保存，不做 trim 以外的改动） */
export function checkSnippetSql(v: unknown): string {
  const sql = typeof v === 'string' ? v.trim() : ''
  if (!sql) throw new Error('收藏的 SQL 不能为空')
  if (sql.length > MAX_SNIPPET_SQL) throw new Error(`收藏的 SQL 不能超过 ${MAX_SNIPPET_SQL} 个字符`)
  return sql
}

/** 校验并规范化标签：去掉首尾空白和空标签，不区分大小写去重；单个超长或个数超限时报错 */
export function checkSnippetTags(v: unknown): string[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new Error('标签格式不对')
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of v) {
    if (typeof raw !== 'string') throw new Error('标签格式不对')
    const tag = raw.trim()
    if (!tag) continue
    if (tag.length > MAX_SNIPPET_TAG) throw new Error(`单个标签不能超过 ${MAX_SNIPPET_TAG} 个字符：${tag.slice(0, MAX_SNIPPET_TAG)}…`)
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
  }
  if (out.length > MAX_SNIPPET_TAGS) throw new Error(`标签最多 ${MAX_SNIPPET_TAGS} 个`)
  return out
}

/** 把界面里输入的一串标签拆开：逗号（中英文）、顿号、空白都可以分隔 */
export function parseTagText(text: string): string[] {
  return text
    .split(/[,，、\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * 读入 snippets.json 的一条：结构不对（缺 id / 名称 / SQL、字段类型不对）时返回 null 丢弃；
 * 名称和标签超长时截断，SQL 原样保留，不因手工改过文件而丢数据。
 */
export function normalizeStoredSnippet(raw: unknown): Snippet | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id) return null
  if (typeof r.name !== 'string' || typeof r.sql !== 'string') return null
  const name = r.name.trim().slice(0, MAX_SNIPPET_NAME).trim()
  const sql = r.sql.trim()
  if (!name || !sql) return null
  if (r.tags !== undefined && !Array.isArray(r.tags)) return null
  const tags: string[] = []
  const seen = new Set<string>()
  for (const t of (r.tags as unknown[] | undefined) ?? []) {
    if (typeof t !== 'string') continue
    const tag = t.trim().slice(0, MAX_SNIPPET_TAG).trim()
    if (!tag || seen.has(tag.toLowerCase())) continue
    seen.add(tag.toLowerCase())
    tags.push(tag)
    if (tags.length >= MAX_SNIPPET_TAGS) break
  }
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt
  const out: Snippet = { id: r.id, name, sql, tags, createdAt, updatedAt }
  if (typeof r.connectionId === 'string' && r.connectionId) out.connectionId = r.connectionId
  if (typeof r.database === 'string' && r.database) out.database = r.database
  return out
}

/**
 * 搜索匹配：不区分大小写，按空白分词，每个词都要命中名称、某个标签或 SQL 之一。
 * 关键字为空时全部匹配。
 */
export function snippetMatches(snippet: Pick<Snippet, 'name' | 'sql' | 'tags'>, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const name = snippet.name.toLowerCase()
  const sql = snippet.sql.toLowerCase()
  const tags = snippet.tags.map((t) => t.toLowerCase())
  return words.every((w) => name.includes(w) || sql.includes(w) || tags.some((t) => t.includes(w)))
}

/** 按关键字过滤收藏，保持原有顺序 */
export function filterSnippets<T extends Pick<Snippet, 'name' | 'sql' | 'tags'>>(list: T[], query: string): T[] {
  return list.filter((s) => snippetMatches(s, query))
}

/** 新建收藏时的默认名称：取 SQL 的第一行非空内容（去掉注释符号），超长截断 */
export function defaultSnippetName(sql: string): string {
  const line =
    sql
      .split('\n')
      .map((l) => l.replace(/^\s*(--|#|\/\*+|\*+\/?)\s*/, '').trim())
      .find(Boolean) ?? ''
  const oneLine = line.replace(/\s+/g, ' ')
  return oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine
}
