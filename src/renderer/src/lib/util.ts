import type { CellValue, ResultColumn } from '@shared/types'

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}

// ---------------- 命令总线：菜单快捷键 → 当前活动标签页 ----------------

type CommandListener = (command: string, payload?: unknown) => void
const listeners = new Set<CommandListener>()

export const commands = {
  on(fn: CommandListener): () => void {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
  emit(command: string, payload?: unknown): void {
    for (const fn of listeners) fn(command, payload)
  }
}

// ---------------- 提示 ----------------

export interface Toast {
  id: string
  text: string
  kind: 'info' | 'error' | 'success'
}
type ToastListener = (toasts: Toast[]) => void
let toasts: Toast[] = []
const toastListeners = new Set<ToastListener>()

export function toast(text: string, kind: Toast['kind'] = 'info'): void {
  const t = { id: uid(), text, kind }
  toasts = [...toasts, t]
  toastListeners.forEach((fn) => fn(toasts))
  setTimeout(
    () => {
      toasts = toasts.filter((x) => x.id !== t.id)
      toastListeners.forEach((fn) => fn(toasts))
    },
    kind === 'error' ? 6000 : 2800
  )
}

export function onToasts(fn: ToastListener): () => void {
  toastListeners.add(fn)
  return () => toastListeners.delete(fn)
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ---------------- 导出 ----------------

function csvCell(v: CellValue): string {
  if (v === null) return ''
  const s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(columns: ResultColumn[], rows: CellValue[][]): string {
  // 带 BOM，方便 Excel 正确识别 UTF-8 中文
  return '﻿' + [columns.map((c) => csvCell(c.name)).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n')
}

export function toJson(columns: ResultColumn[], rows: CellValue[][]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]]))),
    null,
    2
  )
}

export function toTsv(columns: ResultColumn[] | null, rows: CellValue[][]): string {
  const line = (r: (CellValue | string)[]) => r.map((v) => (v === null ? 'NULL' : String(v).replace(/[\t\n]/g, ' '))).join('\t')
  return [...(columns ? [line(columns.map((c) => c.name))] : []), ...rows.map(line)].join('\n')
}

export function formatDuration(ms: number): string {
  if (ms < 1) return '<1 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

export function isNumericType(type?: string): boolean {
  return !!type && /int|numeric|decimal|float|double|real|serial|money|number|newdecimal|long|short|tiny|byte/i.test(type)
}

// ---------------- 简单的 SQL 高亮（用于 AI 回答里的代码块） ----------------

const KEYWORDS = new Set(
  (
    'select from where and or not in is null like between group by order having limit offset join left right inner outer full cross on as ' +
    'insert into values update set delete create table view index drop alter add column primary key foreign references unique default ' +
    'distinct union all case when then else end exists with recursive asc desc count sum avg min max cast coalesce if ifnull nullif ' +
    'begin commit rollback transaction truncate explain analyze show describe use database schema interval over partition window ' +
    'returning conflict do nothing lateral natural using auto_increment comment engine charset collate constraint check'
  ).split(' ')
)

export interface Token {
  text: string
  cls?: string
}

export function highlightSql(code: string, lang: 'sql' | 'es' = 'sql'): Token[] {
  const out: Token[] = []
  const re = /(--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.|'')*'?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)(\s*\()?|("(?:[^"\\]|\\.)*"?)|([\s\S])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    if (m[6]) {
      // 双引号：ES 的 JSON 字符串；SQL 里是标识符
      out.push({ text: m[6], cls: lang === 'es' ? 'tok-str' : undefined })
      continue
    }
    if (m[7] !== undefined) {
      out.push({ text: m[7] })
      continue
    }
    if (lang === 'es' && m[4] && /^(GET|POST|PUT|DELETE|HEAD)$/.test(m[4])) {
      out.push({ text: m[4], cls: 'tok-kw' })
      if (m[5]) out.push({ text: m[5] })
      continue
    }
    if (m[1]) out.push({ text: m[1], cls: 'tok-cm' })
    else if (m[2]) out.push({ text: m[2], cls: 'tok-str' })
    else if (m[3]) out.push({ text: m[3], cls: 'tok-num' })
    else if (m[4]) {
      const word = m[4]
      if (KEYWORDS.has(word.toLowerCase())) out.push({ text: word, cls: 'tok-kw' })
      else if (m[5]) out.push({ text: word, cls: 'tok-fn' })
      else out.push({ text: word })
      if (m[5]) out.push({ text: m[5] })
    }
  }
  return out
}
