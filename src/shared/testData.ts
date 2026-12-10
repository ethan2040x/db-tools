// AI 生成测试数据：常量与生成结果的本地校验（纯函数，界面和测试共用）
import { endsInsideQuote, hasExecutableComment, splitStatements, tokenize, type SqlToken } from './sql'
import type { DbType, SqlDialect } from './types'
import { sqlDialect } from './types'

/** 默认行数与行数上限（主进程同样校验上限） */
export const TESTDATA_DEFAULT_ROWS = 20
export const TESTDATA_MAX_ROWS = 200
/** 补充说明的长度上限 */
export const TESTDATA_MAX_NOTE = 1000
/** 每个外键最多取多少个被引用表里不同的键值 */
export const TESTDATA_FK_VALUES = 50
/** 勾选「参考现有数据」时每张表最多带几行样例 */
export const TESTDATA_SAMPLE_ROWS = 5
/** 样例和键值里每个值最多保留的字符数 */
export const TESTDATA_CELL_CHARS = 200

/** 支持生成测试数据的连接类型：MySQL、PostgreSQL、SQLite、Doris、SelectDB */
export function supportsTestData(type: DbType): boolean {
  return sqlDialect(type) !== null
}

export interface TestDataIssue {
  /** error：标红；warning：提醒 */
  level: 'error' | 'warning'
  message: string
  /** 第几条语句（从 1 开始），整体问题没有 */
  statement?: number
}

export interface TestDataCheck {
  statements: number
  /** 按 VALUES 数出的总行数 */
  rows: number
  /** 出现了 INSERT 以外的语句（DELETE、UPDATE、DDL、INSERT … SELECT、ON DUPLICATE KEY UPDATE 等） */
  nonInsert: boolean
  /** 有 INSERT 写到了目标表以外的表 */
  otherTable: boolean
  issues: TestDataIssue[]
}

export interface TestDataTarget {
  table: string
  /** PostgreSQL 的 schema */
  schema?: string
  /** MySQL 的库名 */
  database?: string
}

/** 带引号的标识符去掉引号；字符串（单引号）返回 undefined */
function identOf(t: SqlToken): { name: string; quoted: boolean } | undefined {
  if (t.kind === 'word') return { name: t.raw, quoted: false }
  if (t.kind !== 'quoted') return undefined
  const open = t.text[0]
  const close = open === '[' ? ']' : open
  if (open !== '"' && open !== '`' && open !== '[') return undefined
  const inner = t.text.slice(1, t.text.endsWith(close) && t.text.length > 1 ? -1 : undefined)
  return { name: open === '[' ? inner : inner.split(close + close).join(close), quoted: true }
}

/**
 * 标识符是否指向同一个名字：PostgreSQL 未加引号的名字折成小写后比较、加引号的按原样比较；
 * MySQL / SQLite 的表名和列名按不区分大小写比较（MySQL 表名是否区分大小写取决于服务器配置，这里从宽）。
 */
function sameName(dialect: SqlDialect, id: { name: string; quoted: boolean }, actual: string): boolean {
  if (dialect === 'postgres') return id.quoted ? id.name === actual : id.name.toLowerCase() === actual
  return id.name.toLowerCase() === actual.toLowerCase()
}

const WRITE_WORDS = new Set(['UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'CREATE', 'RENAME', 'GRANT', 'REVOKE', 'MERGE'])

/**
 * 校验模型生成的测试数据 SQL：每条都应是写入目标表的 INSERT … VALUES，列名都存在，总行数与要求相符。
 * 只给出问题清单，不修改 SQL，也不阻止用户使用。
 */
export function checkTestDataSql(sql: string, dialect: SqlDialect, target: TestDataTarget, columns: string[], expectedRows: number): TestDataCheck {
  const res: TestDataCheck = { statements: 0, rows: 0, nonInsert: false, otherTable: false, issues: [] }
  const stmts = splitStatements(sql, dialect)
  res.statements = stmts.length
  if (stmts.length === 0) {
    res.issues.push({ level: 'error', message: '没有可执行的 SQL 语句' })
    return res
  }
  // 模型输出被截断的典型形态：字符串没有结束、括号没有闭合
  if (endsInsideQuote(sql, dialect)) {
    res.issues.push({ level: 'error', statement: stmts.length, message: '字符串或引号没有结束，AI 的输出可能被截断了' })
  }
  const unknownColumns = new Set<string>()
  stmts.forEach((s, idx) => {
    const n = idx + 1
    const bad = (message: string) => {
      res.nonInsert = true
      res.issues.push({ level: 'error', statement: n, message })
    }
    if (hasExecutableComment(s.sql, dialect)) {
      bad('含 MySQL 可执行注释（/*! … */），其中的内容会被当作语句执行')
      return
    }
    const tokens = tokenize(s.sql, dialect)
    const opened = tokens.reduce((d, t) => (t.kind !== 'punct' ? d : t.text === '(' ? d + 1 : t.text === ')' ? d - 1 : d), 0)
    if (opened > 0) res.issues.push({ level: 'error', statement: n, message: '括号没有闭合，AI 的输出可能被截断了' })
    // 去掉末尾的分号
    while (tokens.length && tokens[tokens.length - 1].text === ';') tokens.pop()
    let i = 0
    const peek = (k = 0) => tokens[i + k]
    const isWord = (t: SqlToken | undefined, ...words: string[]) => t?.kind === 'word' && words.includes(t.text)
    const first = peek()
    if (!isWord(first, 'INSERT')) {
      const kw = first?.kind === 'word' ? first.text : first?.text ?? ''
      bad(kw === 'REPLACE' ? 'REPLACE 会先删除冲突的旧行，不是单纯的 INSERT' : `不是 INSERT 语句（以 ${kw || '未知内容'} 开头）`)
      return
    }
    i++
    // 修饰词：MySQL 的 IGNORE / LOW_PRIORITY …，SQLite 的 OR <冲突处理>
    while (isWord(peek(), 'IGNORE', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED')) i++
    if (isWord(peek(), 'OR') && peek(1)?.kind === 'word') {
      if (peek(1).text === 'REPLACE') {
        bad('INSERT OR REPLACE 会先删除冲突的旧行，不是单纯的 INSERT')
        return
      }
      i += 2
    }
    if (isWord(peek(), 'INTO')) i++
    // 表名：a、a.b、a.b.c
    const parts: { name: string; quoted: boolean }[] = []
    for (;;) {
      const t = peek()
      const id = t ? identOf(t) : undefined
      if (!id) break
      parts.push(id)
      i++
      if (peek()?.text === '.') i++
      else break
    }
    if (parts.length === 0) {
      bad('INSERT 之后找不到表名')
      return
    }
    const table = parts[parts.length - 1]
    const qualifiers = parts.slice(0, -1)
    let sameTable = sameName(dialect, table, target.table)
    if (sameTable && qualifiers.length) {
      const q = qualifiers[qualifiers.length - 1]
      if (dialect === 'postgres') sameTable = sameName(dialect, q, target.schema || 'public')
      else if (dialect === 'mysql') sameTable = qualifiers.length === 1 && !!target.database && sameName(dialect, q, target.database)
      else sameTable = qualifiers.length === 1 && sameName(dialect, q, 'main')
    }
    const shownName = parts.map((p) => p.name).join('.')
    if (!sameTable) {
      res.otherTable = true
      res.issues.push({ level: 'error', statement: n, message: `写入的是「${shownName}」，不是目标表「${target.table}」` })
    }
    // PostgreSQL 的别名：INSERT INTO t AS x
    if (dialect === 'postgres' && isWord(peek(), 'AS')) i += 2
    // 列清单
    let columnCount: number | undefined
    if (peek()?.text === '(' && !isWord(peek(1), 'SELECT', 'WITH', 'VALUES')) {
      const depth = peek().depth + 1
      i++
      columnCount = 0
      while (i < tokens.length && !(tokens[i].text === ')' && tokens[i].depth === depth - 1)) {
        const t = tokens[i]
        if (t.depth === depth && t.text !== ',') {
          const id = identOf(t)
          columnCount++
          if (id && sameTable && !columns.some((c) => sameName(dialect, id, c))) unknownColumns.add(id.name)
          // 跳过同一列里的其他单元（例如 a.b 这种写法），直到下一个逗号
          while (i + 1 < tokens.length && tokens[i + 1].depth === depth && tokens[i + 1].text !== ',' && tokens[i + 1].text !== ')') i++
        }
        i++
      }
      i++
    } else if (sameTable) {
      res.issues.push({ level: 'warning', statement: n, message: '没有写出列名，会按表定义的全部列顺序写入' })
    }
    // PostgreSQL：OVERRIDING SYSTEM / USER VALUE
    if (isWord(peek(), 'OVERRIDING')) i += 3
    const body = peek()
    let rows = 0
    if (isWord(body, 'DEFAULT') && isWord(peek(1), 'VALUES')) {
      rows = 1
      i += 2
    } else if (isWord(body, 'SET') && dialect === 'mysql') {
      rows = 1
      i++
    } else if (isWord(body, 'VALUES', 'VALUE')) {
      i++
      const base = body!.depth
      let arityWarned = false
      while (i < tokens.length) {
        const t = tokens[i]
        if (t.depth === base && t.text === '(') {
          rows++
          // 数一下这一行有几个值（逗号数 + 1）
          let values = 1
          let j = i + 1
          while (j < tokens.length && !(tokens[j].text === ')' && tokens[j].depth === base)) {
            if (tokens[j].depth === base + 1 && tokens[j].text === ',') values++
            j++
          }
          if (columnCount !== undefined && values !== columnCount && !arityWarned) {
            arityWarned = true
            res.issues.push({ level: 'error', statement: n, message: `第 ${rows} 行有 ${values} 个值，和列名的数量（${columnCount}）不一致` })
          }
          i = j + 1
          continue
        }
        if (t.depth === base && t.text === ',') {
          i++
          continue
        }
        // MySQL 8 的 VALUES ROW(…)
        if (t.depth === base && isWord(t, 'ROW')) {
          i++
          continue
        }
        break
      }
    } else {
      const what = isWord(body, 'SELECT', 'WITH', 'TABLE') || body?.text === '(' ? 'INSERT … SELECT' : `INSERT 之后不是 VALUES（${body?.text ?? '缺少数据'}）`
      bad(what === 'INSERT … SELECT' ? 'INSERT … SELECT 会按查询结果写入，不是逐行给出的测试数据' : what)
      return
    }
    // VALUES 之后：ON DUPLICATE KEY UPDATE、ON CONFLICT … DO UPDATE 会改已有的行
    for (let k = i; k < tokens.length; k++) {
      const t = tokens[k]
      if (isWord(t, 'ON') && isWord(tokens[k + 1], 'DUPLICATE')) {
        bad('ON DUPLICATE KEY UPDATE 会修改已有的行，不是单纯的 INSERT')
        return
      }
      if (isWord(t, 'ON') && isWord(tokens[k + 1], 'CONFLICT')) {
        const doAt = tokens.findIndex((x, m) => m > k && isWord(x, 'DO'))
        if (doAt >= 0 && isWord(tokens[doAt + 1], 'UPDATE')) {
          bad('ON CONFLICT … DO UPDATE 会修改已有的行，不是单纯的 INSERT')
          return
        }
      }
    }
    // 兜底：语句其他位置出现写操作关键字（跟着括号的是函数，如 REPLACE(…)；前面是点号的是限定名）
    for (let k = 1; k < tokens.length; k++) {
      const t = tokens[k]
      if (t.kind !== 'word' || !WRITE_WORDS.has(t.text)) continue
      if (tokens[k + 1]?.text === '(' || tokens[k - 1]?.text === '.') continue
      bad(`语句里出现了写操作 ${t.text}，不是单纯的 INSERT`)
      return
    }
    res.rows += rows
  })
  if (unknownColumns.size) {
    res.issues.push({ level: 'error', message: `目标表没有这些列：${[...unknownColumns].join('、')}` })
  }
  if (!res.nonInsert && res.rows !== expectedRows) {
    res.issues.push({ level: 'error', message: `要求 ${expectedRows} 行，实际 ${res.rows} 行` })
  }
  return res
}

/** 「执行」前是否需要额外确认：出现 INSERT 以外的语句，或写到了别的表 */
export function testDataNeedsConfirm(check: TestDataCheck): boolean {
  return check.nonInsert || check.otherTable
}
