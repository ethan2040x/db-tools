import type { DbType, TableAnnotation } from './types'
import { stripCodeFence } from './sql'

// 表和字段的业务备注：用户自己写的说明，保存在本机 annotations.json，随表结构一起发给模型。

/**
 * 备注在一个库里的键：PostgreSQL 为 `schema.表名`（缺省 public），其他数据库直接用表名
 * （Elasticsearch 为索引名，Redis 为键分组如 user:*）。
 */
export function annotationKey(dialect: DbType | undefined, schema: string | undefined, table: string): string {
  return dialect === 'postgres' ? `${schema || 'public'}.${table}` : table
}

/** 表说明的长度上限（字符），超出截断 */
export const MAX_TABLE_NOTE = 1000
/** 单列备注的长度上限（字符），超出截断 */
export const MAX_COLUMN_NOTE = 500

function clipNote(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max).trim() : ''
}

/**
 * 规范化一张表的备注：去掉首尾空白和空的列备注，超长截断；结构不对（如缺 columns、值不是字符串）时丢弃不合法的部分。
 * 整张表都没有内容时返回 null。主进程保存和读入 annotations.json 都必须经过这里。
 */
export function normalizeAnnotation(input: unknown): TableAnnotation | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const raw = input as { note?: unknown; columns?: unknown }
  const note = clipNote(raw.note, MAX_TABLE_NOTE)
  const columns: Record<string, string> = {}
  const cols = raw.columns && typeof raw.columns === 'object' && !Array.isArray(raw.columns) ? (raw.columns as Record<string, unknown>) : {}
  for (const [name, value] of Object.entries(cols)) {
    const v = clipNote(value, MAX_COLUMN_NOTE)
    if (name && v) columns[name] = v
  }
  if (!note && Object.keys(columns).length === 0) return null
  return note ? { note, columns } : { columns }
}

/** AI 生成的备注草稿：表说明 + 每列说明 */
export interface AnnotationDraft {
  note?: string
  columns: Record<string, string>
}

/**
 * 解析模型返回的备注草稿（JSON）。容忍代码围栏、前后多余文字，
 * 以及 columns 写成数组 [{ name, note }] 的情况。解析失败时抛出中文错误。
 */
export function parseAnnotationDraft(text: string): AnnotationDraft {
  const raw = stripCodeFence(text)
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('AI 返回的内容不是 JSON，请重新生成')
  let data: unknown
  try {
    data = JSON.parse(raw.slice(start, end + 1))
  } catch {
    throw new Error('AI 返回的 JSON 无法解析，请重新生成')
  }
  if (!data || typeof data !== 'object') throw new Error('AI 返回的 JSON 格式不对，请重新生成')
  const obj = data as Record<string, unknown>
  const noteValue = obj.note ?? obj.table ?? obj.table_note
  const note = clipNote(noteValue, MAX_TABLE_NOTE) || undefined
  const columns: Record<string, string> = {}
  const cols = obj.columns
  if (Array.isArray(cols)) {
    for (const c of cols) {
      if (c && typeof c === 'object') {
        const { name, note: n, comment } = c as Record<string, unknown>
        const v = clipNote(typeof n === 'string' ? n : comment, MAX_COLUMN_NOTE)
        if (typeof name === 'string' && name && v) columns[name] = v
      }
    }
  } else if (cols && typeof cols === 'object') {
    for (const [name, v] of Object.entries(cols as Record<string, unknown>)) {
      const c = clipNote(v, MAX_COLUMN_NOTE)
      if (c) columns[name] = c
    }
  }
  if (!note && Object.keys(columns).length === 0) throw new Error('AI 没有给出任何备注，请重新生成')
  return { note, columns }
}
