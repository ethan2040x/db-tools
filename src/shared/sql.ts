import type { SqlDialect } from './types'

export interface SqlStatement {
  sql: string
  /** 在原文本中的起止偏移（含 sql 部分，不含分隔符） */
  start: number
  end: number
}

/**
 * 把一段脚本切分成多条语句。
 * 处理：单/双引号与反引号字符串、-- 与 # 注释、块注释、PostgreSQL 的 $tag$ 引用、
 * MySQL 客户端的 DELIMITER 指令。
 */
export function splitStatements(text: string, dialect: SqlDialect): SqlStatement[] {
  const out: SqlStatement[] = []
  let delimiter = ';'
  let i = 0
  let stmtStart = 0
  const n = text.length

  const push = (endExclusive: number) => {
    const raw = text.slice(stmtStart, endExclusive)
    const trimmedStartOffset = raw.length - raw.trimStart().length
    const sql = raw.trim()
    if (sql && !isOnlyComments(sql, dialect)) {
      const start = stmtStart + trimmedStartOffset
      out.push({ sql, start, end: start + sql.length })
    }
  }

  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]

    // MySQL 客户端 DELIMITER 指令：只在行首（忽略前导空白）识别
    if (dialect === 'mysql' && (ch === 'D' || ch === 'd') && isDirectivePosition(text, i, stmtStart, dialect)) {
      const m = /^delimiter[ \t]+(\S+)[^\n]*(\n|$)/i.exec(text.slice(i))
      if (m) {
        push(i)
        delimiter = m[1]
        i += m[0].length
        stmtStart = i
        continue
      }
    }

    if (ch === '-' && next === '-') {
      i = skipToLineEnd(text, i)
      continue
    }
    if (ch === '#' && dialect === 'mysql') {
      i = skipToLineEnd(text, i)
      continue
    }
    if (ch === '/' && next === '*') {
      const endIdx = text.indexOf('*/', i + 2)
      i = endIdx === -1 ? n : endIdx + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(text, i, ch, dialect === 'mysql')
      continue
    }
    if (ch === '$' && dialect === 'postgres') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64))
      if (m) {
        const tag = m[0]
        const endIdx = text.indexOf(tag, i + tag.length)
        i = endIdx === -1 ? n : endIdx + tag.length
        continue
      }
    }
    if (text.startsWith(delimiter, i)) {
      push(i)
      i += delimiter.length
      stmtStart = i
      continue
    }
    i++
  }
  push(n)
  return out
}

/** DELIMITER 指令必须位于行首，且当前语句此前只有空白或注释 */
function isDirectivePosition(text: string, i: number, stmtStart: number, dialect: SqlDialect): boolean {
  let j = i - 1
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--
  if (j >= 0 && text[j] !== '\n') return false
  return isOnlyComments(text.slice(stmtStart, i), dialect) || text.slice(stmtStart, i).trim() === ''
}

function skipToLineEnd(text: string, i: number): number {
  const endIdx = text.indexOf('\n', i)
  return endIdx === -1 ? text.length : endIdx + 1
}

function skipQuoted(text: string, i: number, quote: string, backslashEscapes: boolean): number {
  let j = i + 1
  while (j < text.length) {
    const c = text[j]
    if (backslashEscapes && c === '\\' && quote !== '`') {
      j += 2
      continue
    }
    if (c === quote) {
      if (text[j + 1] === quote) {
        j += 2
        continue
      }
      return j + 1
    }
    j++
  }
  return text.length
}

/** 去掉所有注释（保留字符串内容），用于关键字判断 */
export function stripComments(sql: string, dialect: SqlDialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      i = skipToLineEnd(sql, i)
      out += ' '
      continue
    }
    if (ch === '#' && dialect === 'mysql') {
      i = skipToLineEnd(sql, i)
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      const endIdx = sql.indexOf('*/', i + 2)
      i = endIdx === -1 ? sql.length : endIdx + 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const j = skipQuoted(sql, i, ch, dialect === 'mysql')
      out += sql.slice(i, j)
      i = j
      continue
    }
    out += ch
    i++
  }
  return out
}

/** 把字符串字面量替换为空串，便于在 SQL 结构上做正则判断 */
function blankStrings(sql: string, dialect: SqlDialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'" || (ch === '"' && dialect === 'mysql')) {
      const j = skipQuoted(sql, i, ch, dialect === 'mysql')
      out += "''"
      i = j
      continue
    }
    if (ch === '$' && dialect === 'postgres') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64))
      if (m) {
        const endIdx = sql.indexOf(m[0], i + m[0].length)
        i = endIdx === -1 ? sql.length : endIdx + m[0].length
        out += "''"
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

function isOnlyComments(sql: string, dialect: SqlDialect): boolean {
  return stripComments(sql, dialect).trim() === ''
}

/** 语句的第一个关键字（大写），会跳过注释与左括号 */
export function firstKeyword(sql: string, dialect: SqlDialect): string {
  const s = stripComments(sql, dialect).trimStart().replace(/^\(+\s*/, '')
  const m = /^[A-Za-z]+/.exec(s)
  return m ? m[0].toUpperCase() : ''
}

const READONLY_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE'])

/** 有副作用、不允许 AI 自动调用的函数 */
const BLOCKED_FUNCTIONS = [
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'pg_promote',
  'pg_switch_wal',
  'pg_create_restore_point',
  'pg_advisory_lock',
  'pg_advisory_xact_lock',
  'pg_sleep',
  'lo_import',
  'lo_export',
  'lo_unlink',
  'dblink',
  'dblink_exec',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'get_lock',
  'release_lock',
  'release_all_locks',
  'sleep',
  'benchmark',
  'load_file',
  'sys_exec',
  'sys_eval',
  'load_extension',
  'writefile',
  'readfile',
  'fts3_tokenizer'
]

export interface ReadonlyCheck {
  ok: boolean
  reason?: string
}

/**
 * 判断一段 SQL 能否作为“只读查询”由 AI 自动执行。
 * 这是第一道防线；执行时还会放在只读事务 / 只读连接里。
 */
export function checkReadonlySql(sql: string, dialect: SqlDialect): ReadonlyCheck {
  const statements = splitStatements(sql, dialect)
  if (statements.length === 0) return { ok: false, reason: 'SQL 为空' }
  if (statements.length > 1) return { ok: false, reason: '一次只能执行一条语句' }
  const stmt = statements[0].sql
  const kw = firstKeyword(stmt, dialect)
  if (!READONLY_KEYWORDS.has(kw)) {
    return { ok: false, reason: `只允许只读语句（SELECT / SHOW / EXPLAIN 等），当前语句以 ${kw || '未知内容'} 开头` }
  }
  const structural = blankStrings(stripComments(stmt, dialect), dialect).toLowerCase()
  if (/\binto\s+(outfile|dumpfile)\b/.test(structural)) {
    return { ok: false, reason: '不允许写出文件（INTO OUTFILE / DUMPFILE）' }
  }
  if (/\binto\s+(temp|temporary|unlogged)?\s*(table\s+)?[a-z_"`]/.test(structural) && kw === 'SELECT' && dialect === 'postgres') {
    return { ok: false, reason: '不允许 SELECT INTO 建表' }
  }
  for (const fn of BLOCKED_FUNCTIONS) {
    if (new RegExp(`\\b${fn}\\s*\\(`).test(structural)) {
      return { ok: false, reason: `不允许调用有副作用的函数 ${fn}()` }
    }
  }
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b/.test(structural)) {
    return { ok: false, reason: '不允许加锁读取（FOR UPDATE / FOR SHARE）' }
  }
  return { ok: true }
}

export interface DangerWarning {
  sql: string
  reason: string
}

/** 用户手动执行前需要二次确认的语句 */
export function findDangerousStatements(sql: string, dialect: SqlDialect): DangerWarning[] {
  const warnings: DangerWarning[] = []
  for (const { sql: stmt } of splitStatements(sql, dialect)) {
    const kw = firstKeyword(stmt, dialect)
    const structural = blankStrings(stripComments(stmt, dialect), dialect)
    const short = stmt.length > 160 ? stmt.slice(0, 160) + '…' : stmt
    if (kw === 'DROP') warnings.push({ sql: short, reason: '删除数据库对象（DROP）' })
    else if (kw === 'TRUNCATE') warnings.push({ sql: short, reason: '清空表数据（TRUNCATE）' })
    else if (kw === 'ALTER') warnings.push({ sql: short, reason: '修改表结构（ALTER）' })
    else if (kw === 'RENAME') warnings.push({ sql: short, reason: '重命名对象（RENAME）' })
    else if ((kw === 'DELETE' || kw === 'UPDATE') && !/\bwhere\b/i.test(structural)) {
      warnings.push({ sql: short, reason: kw === 'DELETE' ? '没有 WHERE 条件，将删除整张表的数据' : '没有 WHERE 条件，将更新整张表的数据' })
    }
  }
  return warnings
}

/** 找到光标所在的语句（用于“执行当前语句”） */
export function statementAt(text: string, offset: number, dialect: SqlDialect): SqlStatement | undefined {
  const stmts = splitStatements(text, dialect)
  if (stmts.length === 0) return undefined
  for (const s of stmts) {
    if (offset >= s.start && offset <= s.end + 1) return s
  }
  // 光标在两条语句之间：取前一条
  let best: SqlStatement | undefined
  for (const s of stmts) if (s.start <= offset) best = s
  return best ?? stmts[0]
}

export function quoteIdent(dialect: SqlDialect, name: string): string {
  if (dialect === 'mysql') return '`' + name.replace(/`/g, '``') + '`'
  return '"' + name.replace(/"/g, '""') + '"'
}

/** 从 AI 输出中剥离 markdown 代码围栏 */
export function stripCodeFence(text: string): string {
  const t = text.trim()
  const m = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/.exec(t)
  return m ? m[1].trim() : t
}
