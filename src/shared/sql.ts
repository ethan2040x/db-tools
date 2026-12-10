import type { SqlDialect } from './types'

/**
 * 语句首尾可以去掉的空白：ASCII 的 \t \n \v \f \r 和空格（MySQL 的 my_isspace、PostgreSQL scan.l 的 space、
 * SQLite 的 sqlite3Isspace 都认），外加 U+FEFF（BOM）：SQLite 的词法把它当空白，以 BOM 开头的 DELETE 在 SQLite 上
 * 会真的执行，必须认出首关键字；MySQL / PostgreSQL 遇到前导 BOM 会报错，去掉后执行的就是检查过的同一份文本。
 * JS 的 \s 和 trim() 还包含 U+2028、NBSP、U+3000 等，数据库不当空白（MySQL / PostgreSQL 还把非 ASCII 字符
 * 当作标识符的一部分），语句首尾的这些字符原样保留、交给数据库。
 */
const SQL_SPACE_CHARS = '\t\n\v\f\r \ufeff'

function trimSqlSpace(s: string): string {
  return trimSqlSpaceEnd(trimSqlSpaceStart(s))
}

function trimSqlSpaceStart(s: string): string {
  let i = 0
  while (i < s.length && SQL_SPACE_CHARS.includes(s[i])) i++
  return s.slice(i)
}

function trimSqlSpaceEnd(s: string): string {
  let j = s.length
  while (j > 0 && SQL_SPACE_CHARS.includes(s[j - 1])) j--
  return s.slice(0, j)
}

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
    // 只去掉 SQL_SPACE_CHARS（ASCII 空白和 BOM）：其他 Unicode 空白数据库不当空白，原样保留；检查与执行用同一份文本
    const trimmedStartOffset = raw.length - trimSqlSpaceStart(raw).length
    const sql = trimSqlSpace(raw)
    if (sql && !isOnlyComments(sql, dialect)) {
      const start = stmtStart + trimmedStartOffset
      out.push({ sql, start, end: start + sql.length })
    }
  }

  while (i < n) {
    const ch = text[i]

    // MySQL 客户端 DELIMITER 指令：只在行首（忽略前导空白）识别
    if (dialect === 'mysql' && (ch === 'D' || ch === 'd') && isDirectivePosition(text, i, stmtStart, dialect)) {
      // mysql 客户端按 ASCII 空白切分 DELIMITER 的参数（Unicode 空白算作分隔符的一部分）
      const m = /^delimiter[ \t]+([^\x00-\x20]+)[^\n]*(\n|$)/i.exec(text.slice(i))
      if (m) {
        push(i)
        delimiter = m[1]
        i += m[0].length
        stmtStart = i
        continue
      }
    }

    const seg = scanSpecial(text, i, dialect)
    if (seg) {
      i = seg.end
      continue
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
  return isOnlyComments(text.slice(stmtStart, i), dialect) || trimSqlSpace(text.slice(stmtStart, i)) === ''
}

/**
 * 行注释的结束位置（含换行符）。与各数据库的词法一致：PostgreSQL 把单独的 \r 也当作行结束，
 * MySQL 和 SQLite 只认 \n（实测）。PostgreSQL 若也只认 \n，`--\r` 之后真正会执行的内容会被当成注释看漏。
 */
function skipToLineEnd(text: string, i: number, dialect: SqlDialect): number {
  if (dialect === 'postgres') {
    for (let j = i; j < text.length; j++) if (text[j] === '\n' || text[j] === '\r') return j + 1
    return text.length
  }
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

// ---------------- 共用的词法扫描：切分、去注释、结构检查都走这一个函数，避免规则不一致 ----------------

type SegmentKind = 'line-comment' | 'block-comment' | 'exec-comment' | 'string' | 'ident'

interface Segment {
  kind: SegmentKind
  /** 结束位置（不含） */
  end: number
}

const IDENT_CHAR = /[A-Za-z0-9_$]/

function isCommentKind(kind: SegmentKind): boolean {
  return kind === 'line-comment' || kind === 'block-comment' || kind === 'exec-comment'
}

/**
 * 位置 i 处如果开始了注释、字符串或带引号的标识符，返回它的类型和结束位置；否则返回 undefined。
 * - `--`：MySQL 只在后面跟空白、控制字符或行尾时才是注释（`SELECT 1 --1` 是减负数）；其他方言总是注释。
 * - `#`：MySQL 的行注释。
 * - `/* … *\/`：PostgreSQL 支持嵌套；MySQL 的 `/*! … *\/`、`/*M! … *\/` 是会被执行的“可执行注释”，单独标出。
 * - `'…'`：MySQL 支持反斜杠转义；PostgreSQL 只有 `E'…'`（不区分大小写，且 E 不是更长标识符的一部分）才支持。
 * - `"…"`：MySQL 是字符串（可反斜杠转义），PostgreSQL / SQLite 是标识符。
 * - `` `…` ``：MySQL / SQLite 的标识符（PostgreSQL 里反引号是普通运算符字符）；`[…]`：SQLite 的标识符。
 * - `$tag$ … $tag$`：PostgreSQL 的 dollar 字符串，前一个字符是标识符字符时不算（如 `a$x$` 是一个标识符）。
 */
function scanSpecial(text: string, i: number, dialect: SqlDialect): Segment | undefined {
  const ch = text[i]
  const next = text[i + 1]
  if (ch === '-' && next === '-') {
    const after = text[i + 2]
    // MySQL 只在 -- 后面紧跟 ASCII 空白或控制字符时才当注释；U+2028、NBSP 等紧跟时不是注释（JS 的 \s 会误判）
    if (dialect !== 'mysql' || after === undefined || /[\x00-\x20]/.test(after)) return { kind: 'line-comment', end: skipToLineEnd(text, i, dialect) }
    return undefined
  }
  if (ch === '#' && dialect === 'mysql') return { kind: 'line-comment', end: skipToLineEnd(text, i, dialect) }
  if (ch === '/' && next === '*') {
    // MariaDB 的 /*M! … */ 不区分大小写（/*m! … */ 同样会被执行）
    if (dialect === 'mysql' && (text[i + 2] === '!' || ((text[i + 2] === 'M' || text[i + 2] === 'm') && text[i + 3] === '!'))) {
      const endIdx = text.indexOf('*/', i + 2)
      return { kind: 'exec-comment', end: endIdx === -1 ? text.length : endIdx + 2 }
    }
    if (dialect === 'postgres') {
      let depth = 0
      let j = i
      while (j < text.length) {
        if (text[j] === '/' && text[j + 1] === '*') {
          depth++
          j += 2
        } else if (text[j] === '*' && text[j + 1] === '/') {
          depth--
          j += 2
          if (depth === 0) return { kind: 'block-comment', end: j }
        } else j++
      }
      return { kind: 'block-comment', end: text.length }
    }
    const endIdx = text.indexOf('*/', i + 2)
    return { kind: 'block-comment', end: endIdx === -1 ? text.length : endIdx + 2 }
  }
  if (ch === "'") {
    const pgEscape = dialect === 'postgres' && (text[i - 1] === 'E' || text[i - 1] === 'e') && !IDENT_CHAR.test(text[i - 2] ?? '')
    return { kind: 'string', end: skipQuoted(text, i, "'", dialect === 'mysql' || pgEscape) }
  }
  if (ch === '"') return dialect === 'mysql' ? { kind: 'string', end: skipQuoted(text, i, '"', true) } : { kind: 'ident', end: skipQuoted(text, i, '"', false) }
  if (ch === '`' && dialect !== 'postgres') return { kind: 'ident', end: skipQuoted(text, i, '`', false) }
  if (ch === '[' && dialect === 'sqlite') {
    const endIdx = text.indexOf(']', i + 1)
    return { kind: 'ident', end: endIdx === -1 ? text.length : endIdx + 1 }
  }
  if (ch === '$' && dialect === 'postgres' && !IDENT_CHAR.test(text[i - 1] ?? '')) {
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64))
    if (m) {
      const endIdx = text.indexOf(m[0], i + m[0].length)
      return { kind: 'string', end: endIdx === -1 ? text.length : endIdx + m[0].length }
    }
  }
  return undefined
}

/**
 * 文本是否停在没有结束的字符串、带引号的标识符或块注释里（模型输出被截断的典型形态）。
 * 做法：在末尾补一个换行和分号再扫描，若某个字符串 / 注释吞掉了补上的内容，说明它在原文里没有结束。
 */
export function endsInsideQuote(sql: string, dialect: SqlDialect): boolean {
  const probe = sql + '\n;'
  for (let i = 0; i < sql.length; ) {
    const seg = scanSpecial(probe, i, dialect)
    if (!seg) {
      i++
      continue
    }
    if (seg.end > sql.length) return seg.kind !== 'line-comment'
    i = seg.end
  }
  return false
}

/** 语句里是否有 MySQL 的可执行注释（`/*! … *\/`、`/*M! … *\/`，M 不区分大小写） */
export function hasExecutableComment(sql: string, dialect: SqlDialect): boolean {
  if (dialect !== 'mysql') return false
  for (let i = 0; i < sql.length; ) {
    const seg = scanSpecial(sql, i, dialect)
    if (seg?.kind === 'exec-comment') return true
    i = seg ? seg.end : i + 1
  }
  return false
}

/** 去掉所有注释（保留字符串内容），用于关键字判断 */
export function stripComments(sql: string, dialect: SqlDialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const seg = scanSpecial(sql, i, dialect)
    if (seg) {
      out += isCommentKind(seg.kind) ? ' ' : sql.slice(i, seg.end)
      i = seg.end
      continue
    }
    out += sql[i]
    i++
  }
  return out
}

/** 带引号的标识符在结构文本里的占位符（两侧留空格，避免和相邻的词连成一个词） */
const QUOTED_IDENT_PLACEHOLDER = ' _quoted_ident_ '

/** 从 i 开始跳过空白和注释后，下一个字符是不是左括号（用来识别带引号的函数名调用） */
function followedByParen(sql: string, i: number, dialect: SqlDialect): boolean {
  while (i < sql.length) {
    // 有意用比数据库宽的 \s：多跳过的 Unicode 空白只会让更多带引号的名字被当成函数名检查（只会多拒绝）
    if (/\s/.test(sql[i])) {
      i++
      continue
    }
    const seg = scanSpecial(sql, i, dialect)
    if (seg && isCommentKind(seg.kind)) {
      i = seg.end
      continue
    }
    return sql[i] === '('
  }
  return false
}

/**
 * 用于正则检查的“结构文本”：注释换成空格，字符串换成 ''。
 * 带引号的标识符后面紧跟 `(`（中间可以有空白和注释）时去掉引号，这样 "pg_sleep"(1)、`sleep`(1) 这类写法也能被函数黑名单认出来；
 * 其余带引号的标识符换成占位符，避免 SELECT "for update" FROM t、名为 `into outfile` 的列被误认成关键字。
 */
function structuralText(sql: string, dialect: SqlDialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const seg = scanSpecial(sql, i, dialect)
    if (seg) {
      if (isCommentKind(seg.kind)) out += ' '
      else if (seg.kind === 'string') out += "''"
      else if (followedByParen(sql, seg.end, dialect)) {
        const q = sql[i] === '[' ? ']' : sql[i]
        out += sql.slice(i + 1, seg.end - 1).split(q + q).join(q)
      } else out += QUOTED_IDENT_PLACEHOLDER
      i = seg.end
      continue
    }
    out += sql[i]
    i++
  }
  return out
}

function isOnlyComments(sql: string, dialect: SqlDialect): boolean {
  // 去掉注释后只剩空白（按 JS 的 \s，含 U+FEFF、NBSP、U+3000 等）的片段没有可执行内容，丢掉不会漏检；
  // 这样 SELECT 1;<U+3000> 不会多切出一条语句。有内容的语句首尾仍只去 SQL_SPACE_CHARS
  return stripComments(sql, dialect).trim() === ''
}

/** 语句的第一个关键字（大写），会跳过注释与左括号 */
export function firstKeyword(sql: string, dialect: SqlDialect): string {
  // 只跳过 SQL_SPACE_CHARS（ASCII 空白和 BOM）：前面有其他 Unicode 空白时数据库不认这个关键字，这里也认不出（只会多拒绝）
  const s = trimSqlSpaceStart(stripComments(sql, dialect)).replace(/^\(+[\t\n\v\f\r \ufeff]*/, '')
  const m = /^[A-Za-z]+/.exec(s)
  return m ? m[0].toUpperCase() : ''
}

const READONLY_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE'])

/** 有副作用、不允许 AI 自动调用的函数 */
const BLOCKED_FUNCTIONS = [
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'set_config',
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

// ---------------- 结构检查：EXPLAIN 的目标语句、WITH 的主语句与可写 CTE ----------------

export interface SqlToken {
  /** word：未加引号的关键字或标识符（已转大写）；quoted：字符串或带引号的标识符；punct：其他符号 */
  kind: 'word' | 'quoted' | 'punct'
  text: string
  /** 原文（word 未转大写） */
  raw: string
  depth: number
}

/** 把 SQL 切成词法单元：注释跳过，字符串和带引号的标识符作为一个 quoted 单元 */
export function tokenize(sql: string, dialect: SqlDialect): SqlToken[] {
  const out: SqlToken[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    // 有意用 \s：单词只匹配 ASCII，非 ASCII 字符本来就是单词边界，把 Unicode 空白当空白不会让任何关键字被漏认
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const seg = scanSpecial(sql, i, dialect)
    if (seg) {
      if (!isCommentKind(seg.kind)) out.push({ kind: 'quoted', text: sql.slice(i, seg.end), raw: sql.slice(i, seg.end), depth })
      i = seg.end
      continue
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, i + 256))
    if (word) {
      out.push({ kind: 'word', text: word[0].toUpperCase(), raw: word[0], depth })
      i += word[0].length
      continue
    }
    const num = /^[0-9][0-9.]*/.exec(sql.slice(i, i + 256))
    if (num) {
      out.push({ kind: 'punct', text: num[0], raw: num[0], depth })
      i += num[0].length
      continue
    }
    if (ch === ')') depth = Math.max(0, depth - 1)
    out.push({ kind: 'punct', text: ch, raw: ch, depth })
    if (ch === '(') depth++
    i++
  }
  return out
}

/** 能作为一条语句开头的关键字（用于定位 EXPLAIN 的目标语句和 WITH 的主语句） */
const STATEMENT_KEYWORDS = new Set([
  'SELECT', 'WITH', 'VALUES', 'TABLE',
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT',
  'CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE',
  'CALL', 'DO', 'EXECUTE', 'EXEC', 'COPY', 'LOAD', 'SET', 'LOCK', 'DECLARE'
])
/** EXPLAIN / WITH 之后允许的主语句 */
const READ_STATEMENTS = new Set(['SELECT', 'VALUES', 'TABLE'])
/** WITH 的主语句只在这些关键字里找：CTE 列表后可能出现 SEARCH … SET / CYCLE … SET 子句，不能把 SET 当成主语句 */
const WITH_MAIN_KEYWORDS = new Set(['SELECT', 'VALUES', 'TABLE', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE'])

/**
 * 写操作关键字：INSERT / UPDATE / DELETE 后面紧跟括号时是函数（如 MySQL 的 INSERT(str, ...)），
 * 前面是点号时是限定名里的列名；MERGE / REPLACE 只在后面跟 INTO 时才算写操作（它们也可能是普通列名或函数）。
 */
function dmlAt(tokens: SqlToken[], i: number): string | undefined {
  const t = tokens[i]
  if (t.kind !== 'word') return undefined
  const prev = tokens[i - 1]
  const next = tokens[i + 1]
  if (prev?.kind === 'punct' && prev.text === '.') return undefined
  // PostgreSQL 允许 AS 后面用关键字作列别名，如 SELECT 1 AS delete
  if (prev?.kind === 'word' && prev.text === 'AS') return undefined
  if (next?.kind === 'punct' && next.text === '(') return undefined
  if (['INSERT', 'UPDATE', 'DELETE'].includes(t.text)) return t.text
  if (['MERGE', 'REPLACE'].includes(t.text) && next?.kind === 'word' && next.text === 'INTO') return t.text
  return undefined
}

/** 从 start 开始、在 depth 层上找第一个语句关键字 */
function statementKeywordAt(
  tokens: SqlToken[],
  start: number,
  depth: number,
  keywords: Set<string> = STATEMENT_KEYWORDS
): { kw: string; index: number } | undefined {
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.depth < depth) return undefined
    if (t.depth === depth && t.kind === 'word' && keywords.has(t.text) && tokens[i - 1]?.text !== '.') {
      return { kw: t.text, index: i }
    }
  }
  return undefined
}

/** 兜底：去掉末尾分号后，语句里（字符串、引号标识符、注释之外）不应再有分号；有就说明切分和数据库的理解可能不一致 */
function hasTokenSemicolonInside(tokens: SqlToken[]): boolean {
  let last = tokens.length - 1
  while (last >= 0 && tokens[last].text === ';') last--
  return tokens.slice(0, last + 1).some((t) => t.kind === 'punct' && t.text === ';')
}

/** 一条语句的中间（字符串、带引号的标识符、注释之外）是否还有分号；末尾的分号不算 */
export function hasInnerSemicolon(stmt: string, dialect: SqlDialect): boolean {
  return hasTokenSemicolonInside(tokenize(stmt, dialect))
}

/**
 * PostgreSQL 的 Unicode 标识符 U&"…"（可带 UESCAPE）：里面的字符可以用转义写出，
 * 函数黑名单按名字匹配认不出来（如 U&"\0070g_sleep"(1)），所以一律拒绝。
 * U&'…' 是 Unicode 字符串字面量，只是字符串，照常放行。
 */
export function hasUnicodeIdentifier(sql: string, dialect: SqlDialect): boolean {
  if (dialect !== 'postgres') return false
  for (let i = 0; i < sql.length; ) {
    const seg = scanSpecial(sql, i, dialect)
    if (seg?.kind === 'ident' && sql[i] === '"' && (sql[i - 1] === '&') && (sql[i - 2] === 'U' || sql[i - 2] === 'u') && !IDENT_CHAR.test(sql[i - 3] ?? '')) {
      return true
    }
    i = seg ? seg.end : i + 1
  }
  return false
}

/** 检查 EXPLAIN 的目标语句、WITH 的主语句，以及语句中任何位置出现的写操作关键字 */
function checkStatementStructure(stmt: string, dialect: SqlDialect): ReadonlyCheck {
  const tokens = tokenize(stmt, dialect)
  if (hasTokenSemicolonInside(tokens)) return { ok: false, reason: '语句中间出现了分号，一次只能执行一条语句' }
  for (let i = 0; i < tokens.length; i++) {
    const dml = dmlAt(tokens, i)
    if (dml) return { ok: false, reason: `语句中包含写操作 ${dml}（如 WITH 里的可写 CTE 或 EXPLAIN 的目标语句），不是只读语句` }
    // PostgreSQL 的 SELECT … INTO 会建表；不论出现在 WITH、EXPLAIN 还是子句里都拒绝（INTO 是保留字，列名必须加引号）
    const t = tokens[i]
    if (dialect === 'postgres' && t.kind === 'word' && t.text === 'INTO' && !(tokens[i - 1]?.kind === 'word' && tokens[i - 1].text === 'AS') && tokens[i - 1]?.text !== '.') {
      return { ok: false, reason: '不允许 SELECT … INTO（会新建表）' }
    }
  }
  let i = tokens.findIndex((t) => t.kind === 'word')
  // EXPLAIN [ANALYZE] [(选项)] [FORMAT=…] 目标语句：目标必须是只读查询；没有目标语句时（MySQL 的 EXPLAIN 表名）放行
  while (i >= 0 && tokens[i].text === 'EXPLAIN') {
    const found = statementKeywordAt(tokens, i + 1, tokens[i].depth)
    if (!found) return { ok: true }
    if (found.kw !== 'WITH' && !READ_STATEMENTS.has(found.kw)) {
      return { ok: false, reason: `EXPLAIN 的目标语句不是只读查询（${found.kw}），EXPLAIN ANALYZE 会真正执行它` }
    }
    i = found.index
  }
  // WITH … AS (…) 主语句：主语句必须是 SELECT / VALUES / TABLE（括号包起来的查询也算）
  if (i >= 0 && tokens[i].text === 'WITH') {
    const found = statementKeywordAt(tokens, i + 1, tokens[i].depth, WITH_MAIN_KEYWORDS)
    if (found && !READ_STATEMENTS.has(found.kw)) {
      return { ok: false, reason: `WITH 之后的主语句不是只读查询（${found.kw}）` }
    }
  }
  return { ok: true }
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
  if (hasExecutableComment(stmt, dialect)) {
    return { ok: false, reason: '不允许 MySQL 可执行注释（/*! … */、/*M! … */）：其中的内容会被服务器当作语句执行' }
  }
  if (hasUnicodeIdentifier(stmt, dialect)) {
    return { ok: false, reason: '不允许 PostgreSQL 的 Unicode 标识符（U&"…"）：其中的转义字符可能用来隐藏函数名，请改用普通写法' }
  }
  const kw = firstKeyword(stmt, dialect)
  if (!READONLY_KEYWORDS.has(kw)) {
    return { ok: false, reason: `只允许只读语句（SELECT / SHOW / EXPLAIN 等），当前语句以 ${kw || '未知内容'} 开头` }
  }
  const structural = structuralText(stmt, dialect).toLowerCase()
  // 下面的 \b、\s 比数据库宽（数据库把 $ 和非 ASCII 字符当标识符的一部分、不把 Unicode 空白当空白），
  // 只会多匹配、多拒绝，不会漏掉数据库认得出的写法，所以保留
  if (/\binto\s+(outfile|dumpfile)\b/.test(structural)) {
    return { ok: false, reason: '不允许写出文件（INTO OUTFILE / DUMPFILE）' }
  }
  for (const fn of BLOCKED_FUNCTIONS) {
    if (new RegExp(`\\b${fn}\\s*\\(`).test(structural)) {
      return { ok: false, reason: `不允许调用有副作用的函数 ${fn}()` }
    }
  }
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b/.test(structural)) {
    return { ok: false, reason: '不允许加锁读取（FOR UPDATE / FOR SHARE）' }
  }
  // 关键字白名单只看第一个词：WITH 里的可写 CTE、EXPLAIN ANALYZE 写语句都要再看结构
  return checkStatementStructure(stmt, dialect)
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
    const structural = structuralText(stmt, dialect)
    const short = stmt.length > 160 ? stmt.slice(0, 160) + '…' : stmt
    if (kw === 'DROP') warnings.push({ sql: short, reason: '删除数据库对象（DROP）' })
    else if (kw === 'TRUNCATE') warnings.push({ sql: short, reason: '清空表数据（TRUNCATE）' })
    else if (kw === 'ALTER') warnings.push({ sql: short, reason: '修改表结构（ALTER）' })
    else if (kw === 'RENAME') warnings.push({ sql: short, reason: '重命名对象（RENAME）' })
    // 不能用 \b：它按 ASCII 判断词边界，而 MySQL / PostgreSQL 把 $ 和非 ASCII 字符当标识符的一部分，
    // DELETE FROM éwhere 里并没有 WHERE
    else if ((kw === 'DELETE' || kw === 'UPDATE') && !/(?<![A-Za-z0-9_$\u0080-\uffff])where(?![A-Za-z0-9_$\u0080-\uffff])/i.test(structural)) {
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
