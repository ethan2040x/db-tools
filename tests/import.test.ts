import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { CsvParser, detectDelimiter, parseCsv } from '@shared/csv'
import { JSON_SOURCE_SUPPORTED, createJsonSplitter, detectJsonLayout, numberRoundTrips, parseJsonRecord, quoteBigIntLiterals } from '@shared/jsonRecords'
import {
  PARAM_LIMIT,
  acceptAiMapping,
  autoMatchColumns,
  buildInsertSql,
  checkCreateTableSql,
  clipSamples,
  columnKind,
  convertValue,
  draftCreateTable,
  effectiveBatchRows,
  inferKind,
  isTransactionalEngine
} from '@shared/importing'
import type { ConnectionInput, ImportEvent, ImportParseOptions, ImportResult, ImportStartRequest } from '@shared/types'
import { AppStore } from '../src/main/store'
import { ConnectionManager } from '../src/main/db/manager'
import { HARD_CANCEL_MS, ImportService } from '../src/main/db/import'
import { isPgConnectionError, pgTerminateAllowed } from '../src/main/db/postgres'
import { mysqlKillAllowed } from '../src/main/db/mysql'
import mysql from 'mysql2/promise'
import pg from 'pg'
import { ImportFiles, detectEncoding, previewFile, readSourceRows } from '../src/main/db/importSource'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-import-'))

/** 把文本切成随机大小的块喂给解析器，结果应与一次性解析相同 */
function chunked(text: string, delimiter: string, sizes: number[]): { line: number; fields: string[] }[] {
  const p = new CsvParser({ delimiter })
  const out = []
  let i = 0
  let k = 0
  while (i < text.length) {
    const n = sizes[k++ % sizes.length]
    out.push(...p.push(text.slice(i, i + n)))
    i += n
  }
  out.push(...p.end())
  return out
}

describe('CSV 解析', () => {
  it('引号、引号内换行和逗号、转义引号、CRLF、空行', () => {
    const text = 'id,name,memo\r\n1,"Smith, John","第一行\r\n第二行"\r\n\r\n2,"say ""hi""",plain\r\n3,,\r\n'
    const recs = parseCsv(text, ',')
    expect(recs).toEqual([
      { line: 1, fields: ['id', 'name', 'memo'] },
      { line: 2, fields: ['1', 'Smith, John', '第一行\r\n第二行'] },
      { line: 5, fields: ['2', 'say "hi"', 'plain'] },
      { line: 6, fields: ['3', '', ''] }
    ])
  })

  it('任意切块的结果与一次性解析一致（含跨块的 CRLF 和转义引号）', () => {
    const text = '﻿a;b;c\r\n"x;\r\ny";"q""q";3\r\n4;5;"6"\n"7"\r\n;8;9'
    const whole = parseCsv(text, ';')
    expect(whole[0]).toEqual({ line: 1, fields: ['a', 'b', 'c'] })
    expect(whole[1]).toEqual({ line: 2, fields: ['x;\r\ny', 'q"q', '3'] })
    expect(whole.slice(2)).toEqual([
      { line: 4, fields: ['4', '5', '6'] },
      { line: 5, fields: ['7'] },
      { line: 6, fields: ['', '8', '9'] }
    ])
    for (const sizes of [[1], [2], [3], [1, 4, 2], [7, 1]]) expect(chunked(text, ';', sizes)).toEqual(whole)
  })

  it('BOM 被去掉，最后一行没有换行也能读到', () => {
    expect(parseCsv('﻿a,b\n1,2', ',')).toEqual([
      { line: 1, fields: ['a', 'b'] },
      { line: 2, fields: ['1', '2'] }
    ])
  })

  it('制表符分隔与分隔符探测', () => {
    expect(parseCsv('a\tb\n1\t"x\ty"\n', '\t')[1].fields).toEqual(['1', 'x\ty'])
    expect(detectDelimiter('a,b,c\n1,2,3\n')).toBe(',')
    expect(detectDelimiter('a;b;c\n1;2,5;3\n4;5;6\n')).toBe(';')
    expect(detectDelimiter('a\tb\n1\t2\n')).toBe('\t')
    expect(detectDelimiter('"x,y";b\n"1,2";3\n')).toBe(';')
    expect(detectDelimiter('single\nvalue\n')).toBe(',')
  })

  it('引号没有闭合时报错并给出起始行号', () => {
    const p = new CsvParser({ delimiter: ',' })
    p.push('a,b\n1,"oops\nmore')
    expect(() => p.end()).toThrow(/第 2 行/)
  })

  it('单条记录过大时报错（有界内存）', () => {
    const p = new CsvParser({ delimiter: ',', maxRecordChars: 100 })
    expect(() => p.push('"' + 'x'.repeat(200))).toThrow(/超过 100 个字符/)
  })
})

describe('JSON 切分', () => {
  it('对象数组：切出每个元素和起始行号，任意切块结果一致', () => {
    const text = '[\n  {"a": 1, "b": "x,]}"},\n  {"a": 2,\n   "b": {"n": [1,2]}},\n  {"a": "q\\"}"}\n]\n'
    expect(detectJsonLayout(text)).toBe('array')
    const whole = createJsonSplitter('array')
    const all = [...whole.push(text), ...whole.end()]
    expect(all.map((c) => c.line)).toEqual([2, 3, 5])
    expect(all.map((c) => JSON.parse(c.text).a)).toEqual([1, 2, 'q"}'])
    for (const size of [1, 3, 5]) {
      const s = createJsonSplitter('array')
      const got = []
      for (let i = 0; i < text.length; i += size) got.push(...s.push(text.slice(i, i + size)))
      got.push(...s.end())
      expect(got).toEqual(all)
    }
  })

  it('NDJSON：每行一个对象，空行跳过，行号按物理行', () => {
    const text = '﻿{"a":1}\n\n{"a":2}\r\n{"a":3}'
    expect(detectJsonLayout(text)).toBe('ndjson')
    const s = createJsonSplitter('ndjson')
    const all = [...s.push(text), ...s.end()]
    expect(all).toEqual([
      { line: 1, text: '{"a":1}' },
      { line: 3, text: '{"a":2}' },
      { line: 4, text: '{"a":3}' }
    ])
  })

  it('数组没有结束时报错', () => {
    const s = createJsonSplitter('array')
    s.push('[{"a":1},')
    expect(() => s.end()).toThrow(/没有结束/)
  })
})

describe('名称匹配、类型推断与转换', () => {
  it('按名称匹配：忽略大小写和下划线，一个字段只用一次', () => {
    expect(autoMatchColumns(['ID', 'User_Name', 'username', 'e-mail', 'other'], ['id', 'username', 'email'])).toEqual([
      'id',
      'username',
      null,
      'email',
      null
    ])
  })

  it('采纳 AI 映射：只接受真实存在的列', () => {
    const text = '```json\n{"姓名": "name", "邮箱": "email", "城市": "not_exist", "备注": null, "额外": "name"}\n```'
    expect(acceptAiMapping(text, ['姓名', '邮箱', '城市', '备注', '额外', '没给'], ['id', 'name', 'email'])).toEqual([
      'name',
      'email',
      undefined,
      null,
      undefined,
      undefined
    ])
    expect(() => acceptAiMapping('不是 JSON', ['a'], ['a'])).toThrow(/不是 JSON/)
  })

  it('样例最多 5 行，每个值截断到 200 字符', () => {
    const rows = Array.from({ length: 8 }, (_, i) => [String(i), 'x'.repeat(300), null])
    const out = clipSamples(rows)
    expect(out).toHaveLength(5)
    expect(out[0][1]).toHaveLength(201)
    expect(out[0][2]).toBeNull()
  })

  it('按样例推断类型', () => {
    expect(inferKind(['1', '22', '', null])).toBe('integer')
    expect(inferKind(['1.5', '2'])).toBe('decimal')
    expect(inferKind(['007', '12'])).toBe('text')
    expect(inferKind(['true', 'FALSE'])).toBe('boolean')
    expect(inferKind(['2024-01-02', '2024/1/3'])).toBe('date')
    expect(inferKind(['2024-01-02 10:00:00', '2024-01-03T11:22:33Z'])).toBe('datetime')
    expect(inferKind(['12345678901234567890'])).toBe('text')
    expect(inferKind([{ a: 1 }])).toBe('text')
    expect(draftCreateTable('postgres', 'imp_x', 'public', ['a b', 'n'], ['text', 'integer'])).toBe(
      'CREATE TABLE "public"."imp_x" (\n  "a b" TEXT,\n  "n" BIGINT\n);'
    )
  })

  it('按列类型做保守转换，转不了原样交给数据库', () => {
    expect(columnKind('tinyint(1)', 'mysql')).toBe('boolean')
    expect(columnKind('character varying(20)', 'postgres')).toBe('text')
    expect(columnKind('timestamp without time zone', 'postgres')).toBe('datetime')
    expect(columnKind('bigint unsigned', 'mysql')).toBe('integer')
    expect(columnKind('numeric(10,2)', 'postgres')).toBe('decimal')
    expect(convertValue('', 'text', 'sqlite', true)).toBeNull()
    expect(convertValue('', 'text', 'sqlite', false)).toBe('')
    expect(convertValue(undefined, 'text', 'sqlite', false)).toBeNull()
    expect(convertValue('Yes', 'boolean', 'postgres', false)).toBe(true)
    expect(convertValue('0', 'boolean', 'mysql', false)).toBe(0)
    expect(convertValue(true, 'boolean', 'sqlite', false)).toBe(1)
    expect(convertValue('maybe', 'boolean', 'postgres', false)).toBe('maybe')
    expect(convertValue(' 42 ', 'integer', 'postgres', false)).toBe('42')
    expect(convertValue('4x', 'integer', 'postgres', false)).toBe('4x')
    expect(convertValue(true, 'integer', 'mysql', false)).toBe('true')
    expect(convertValue(3.5, 'decimal', 'mysql', false)).toBe(3.5)
    expect(convertValue(' 2024/1/2 ', 'date', 'mysql', false)).toBe('2024-01-02')
    expect(convertValue({ a: [1] }, 'text', 'mysql', false)).toBe('{"a":[1]}')
    expect(convertValue([1, 2], 'json', 'postgres', false)).toBe('[1,2]')
    expect(convertValue(7, 'text', 'postgres', false)).toBe('7')
  })

  it('批大小按参数个数上限自动降低', () => {
    expect(effectiveBatchRows('postgres', 10, 500)).toBe(500)
    expect(effectiveBatchRows('sqlite', 100, 500)).toBe(327)
    expect(effectiveBatchRows('mysql', 200, 1000)).toBe(327)
    expect(effectiveBatchRows('postgres', 70000, 10)).toBe(1)
    const sql = buildInsertSql('postgres', '"t"', ['a', 'b'], 2)
    expect(sql).toBe('INSERT INTO "t" ("a", "b") VALUES ($1, $2), ($3, $4)')
    expect(buildInsertSql('mysql', '`d`.`t`', ['a`b'], 1)).toBe('INSERT INTO `d`.`t` (`a``b`) VALUES (?)')
    expect(() => buildInsertSql('sqlite', '"t"', ['a', 'b'], PARAM_LIMIT.sqlite)).toThrow(/参数个数/)
  })

  it('建表语句只接受一条 CREATE TABLE', () => {
    expect(checkCreateTableSql('-- 草稿\nCREATE TABLE "t" (a TEXT);', 'sqlite')).toEqual({ ok: true, sql: '-- 草稿\nCREATE TABLE "t" (a TEXT)' })
    expect(checkCreateTableSql('CREATE TABLE t (a int); DROP TABLE users;', 'mysql').ok).toBe(false)
    expect(checkCreateTableSql('DROP TABLE users', 'postgres').ok).toBe(false)
    expect(checkCreateTableSql('CREATE TEMPORARY TABLE t (a int)', 'postgres').ok).toBe(false)
    expect(checkCreateTableSql('CREATE VIEW v AS SELECT 1', 'postgres').ok).toBe(false)
    expect(checkCreateTableSql('CREATE TABLE t (a int) /*!50000 , b int */', 'mysql').ok).toBe(false)
    expect(checkCreateTableSql('   ', 'sqlite').ok).toBe(false)
  })
})

// ---------------- 文件读取 ----------------

function file(name: string, content: string | Uint8Array): string {
  const p = join(dir, name)
  writeFileSync(p, content)
  return p
}

describe('文件读取与预览', () => {
  const files = new ImportFiles()

  it('路径只能来自对话框登记的 token', async () => {
    const p = file('t1.csv', 'a\n1\n')
    expect(() => files.resolve(p)).toThrow(/对话框/)
    expect(() => files.resolve('not-a-token')).toThrow(/对话框/)
    const info = await files.register(p)
    expect(files.resolve(info.token).path).toBe(p)
  })

  it('GBK 文件：自动探测编码并正确解码', async () => {
    // "姓名,城市\n张三,北京\n" 的 GBK 编码
    const gbk = Buffer.from('d0d5c3fb2cb3c7cad00ad5c5c8fd2cb1b1bea90a', 'hex')
    const p = file('gbk.csv', gbk)
    expect(detectEncoding(gbk)).toBe('gbk')
    const info = await files.register(p)
    const pv = await previewFile(files.resolve(info.token), { token: info.token })
    expect(pv.encoding).toBe('gbk')
    expect(pv.columns).toEqual(['姓名', '城市'])
    expect(pv.rows).toEqual([['张三', '北京']])
    // 强制按 UTF-8 解码时直接报错，提示切换编码（不再出现替换字符）
    await expect(previewFile(files.resolve(info.token), { token: info.token, encoding: 'utf-8' })).rejects.toThrow(/可能是 GBK/)
  })

  it('BOM + 分号 + 无表头 + 引号内换行的行号', async () => {
    const p = file('bom.csv', '﻿1;"多\n行";x\n2;b;y\n')
    const info = await files.register(p)
    const pv = await previewFile(files.resolve(info.token), { token: info.token, hasHeader: false })
    expect(pv.delimiter).toBe(';')
    expect(pv.encoding).toBe('utf-8')
    expect(pv.columns).toEqual(['column_1', 'column_2', 'column_3'])
    expect(pv.rows[0]).toEqual(['1', '多\n行', 'x'])
    expect(pv.lines).toEqual([1, 3])
    expect(pv.complete).toBe(true)
  })

  it('NDJSON 预览：列为出现过的键，嵌套对象转成 JSON 文本', async () => {
    const p = file('rows.ndjson', '{"id":1,"tags":["a"]}\n{"id":2,"extra":{"k":true},"name":null}\n')
    const info = await files.register(p)
    const pv = await previewFile(files.resolve(info.token), { token: info.token })
    expect(pv.format).toBe('json')
    expect(pv.jsonLayout).toBe('ndjson')
    expect(pv.columns).toEqual(['id', 'tags', 'extra', 'name'])
    expect(pv.rows).toEqual([
      ['1', '["a"]', null, null],
      ['2', null, '{"k":true}', null]
    ])
    expect(pv.kinds[0]).toBe('integer')
  })

  it('大文件预览只读开头', async () => {
    const lines = ['id,v']
    for (let i = 0; i < 5000; i++) lines.push(`${i},${'x'.repeat(50)}`)
    const p = file('big.csv', lines.join('\n'))
    const info = await files.register(p)
    const pv = await previewFile(files.resolve(info.token), { token: info.token })
    expect(pv.rows).toHaveLength(50)
    expect(pv.complete).toBe(false)
  })

  it('导入时逐行读取：列数不一致和坏 JSON 只影响这一行', async () => {
    const opts: ImportParseOptions = { format: 'csv', encoding: 'utf-8', delimiter: ',', hasHeader: true }
    const p = file('rows.csv', 'a,b\n1,2\n3\n4,5\n')
    const rows = []
    for await (const r of readSourceRows(p, opts, ['a', 'b'])) rows.push(r)
    expect(rows).toEqual([{ line: 2, values: ['1', '2'] }, { line: 3, error: expect.stringMatching(/列数不一致/) }, { line: 4, values: ['4', '5'] }])
    const j = file('rows.json', '[{"a":1},{"a":oops},3,{"b":2}]')
    const jrows = []
    for await (const r of readSourceRows(j, { ...opts, format: 'json' }, ['a', 'b'])) jrows.push(r)
    expect(jrows[0]).toEqual({ line: 1, values: [1, undefined] })
    expect(jrows[1].error).toMatch(/JSON/)
    expect(jrows[2].error).toMatch(/不是 JSON 对象/)
    expect(jrows[3]).toEqual({ line: 1, values: [undefined, 2] })
  })
})

// ---------------- 完整导入 ----------------

interface Harness {
  store: AppStore
  manager: ConnectionManager
  files: ImportFiles
  service: ImportService
  events: ImportEvent[]
  /** 收到写入阶段、已读到数据的进度事件时调用 */
  onProgress?: (jobId: string) => void
}

function harness(name: string, prepareTimeoutMs?: number): Harness {
  const store = new AppStore(join(dir, `cfg-${name}`), identity)
  const manager = new ConnectionManager(store)
  const files = new ImportFiles()
  const h: Harness = { store, manager, files, events: [], service: undefined as unknown as ImportService }
  h.service = new ImportService({
    manager,
    files,
    emit: (e) => {
      h.events.push(e)
      if (e.type === 'progress' && e.progress.phase === 'importing' && e.progress.processed > 0) h.onProgress?.(e.jobId)
    },
    prepareTimeoutMs
  })
  return h
}

/** start 是同步的：包成 Promise，方便用 rejects 断言 */
function startP(h: Harness, req: ImportStartRequest): Promise<string> {
  return Promise.resolve().then(() => h.service.start(req))
}

async function runImport(h: Harness, req: ImportStartRequest): Promise<ImportResult> {
  const id = await h.service.start(req)
  const done = h.service.wait(id)
  if (done) return done
  const ev = h.events.find((e) => e.jobId === id && e.type === 'done')
  if (ev?.type !== 'done') throw new Error('任务丢失')
  return ev.result
}

const CSV: ImportParseOptions = { format: 'csv', encoding: 'utf-8', delimiter: ',', hasHeader: true }

describe('SQLite 上的完整导入', () => {
  const dbFile = join(dir, 'sample.sqlite')
  execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), dbFile])
  const h = harness('sqlite')
  const conn = h.store.saveConnection({ name: 'sqlite', type: 'sqlite', filePath: dbFile } as ConnectionInput)
  const ro = h.store.saveConnection({ name: '只读库', type: 'sqlite', filePath: dbFile, readonly: true } as ConnectionInput)
  const count = (table = 'users') => {
    const db = new DatabaseSync(dbFile)
    try {
      return Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n)
    } catch {
      return -1
    } finally {
      db.close()
    }
  }
  const usersReq = async (content: string, patch: Partial<ImportStartRequest> = {}): Promise<ImportStartRequest> => {
    const info = await h.files.register(file(`u-${Math.random().toString(36).slice(2)}.csv`, content))
    return {
      token: info.token,
      parse: CSV,
      fileColumns: ['name', 'email', 'city'],
      target: { connectionId: conn.id, database: 'main', table: 'users' },
      mapping: [
        { source: 0, target: 'name' },
        { source: 1, target: 'email' },
        { source: 2, target: 'city' }
      ],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 2,
      ...patch
    }
  }

  afterAll(async () => {
    await h.manager.closeAll()
  })

  it('成功导入，空字符串按 NULL', async () => {
    const before = count()
    const r = await runImport(h, await usersReq('name,email,city\nA,a@imp.test,\n"B, Jr.","b@imp.test","多\n行"\nC,c@imp.test,深圳\n'))
    expect(r.status).toBe('done')
    expect(r.inserted).toBe(3)
    expect(r.processed).toBe(3)
    expect(count()).toBe(before + 3)
    const db = new DatabaseSync(dbFile)
    const rows = db.prepare(`SELECT name, city FROM users WHERE email LIKE '%@imp.test' ORDER BY email`).all()
    db.close()
    expect(rows).toEqual([
      { name: 'A', city: null },
      { name: 'B, Jr.', city: '多\n行' },
      { name: 'C', city: '深圳' }
    ])
    const progress = h.events.filter((e) => e.type === 'progress')
    expect(progress.length).toBeGreaterThan(0)
  })

  it('整体回滚：中途出错后行数不变，报告出错的行号', async () => {
    const before = count()
    // 第 5 行（物理行，前面有一条跨两行的记录）的 email 与已有数据重复，违反 UNIQUE
    const r = await runImport(h, await usersReq('name,email,city\nD,d@imp.test,x\n"E","e@imp.test","跨\n行"\nF,user1@example.com,y\nG,g@imp.test,z\n'))
    expect(r.status).toBe('failed')
    expect(r.inserted).toBe(0)
    expect(r.errors).toEqual([{ line: 5, message: expect.stringMatching(/UNIQUE/i) }])
    expect(r.message).toMatch(/整体回滚/)
    expect(count()).toBe(before)
  })

  it('整体回滚：解析错误（列数不对）也回滚', async () => {
    const before = count()
    const r = await runImport(h, await usersReq('name,email,city\nH,h@imp.test,x\nI,i@imp.test\n'))
    expect(r.status).toBe('failed')
    expect(r.errors[0]).toEqual({ line: 3, message: expect.stringMatching(/列数不一致/) })
    expect(count()).toBe(before)
  })

  it('跳过出错的行：坏行被跳过，行号正确，其余写入', async () => {
    const before = count()
    const r = await runImport(
      h,
      await usersReq('name,email,city\nJ,j@imp.test,x\n,k@imp.test,"空名\n字"\nL,user2@example.com,y\nM,m@imp.test\nN,n@imp.test,z\n', {
        onError: 'skip'
      })
    )
    expect(r.status).toBe('done')
    expect(r.inserted).toBe(2)
    expect(r.skipped).toBe(3)
    const lines = r.errors.map((e) => e.line).sort((a, b) => a - b)
    expect(lines).toEqual([3, 5, 6])
    expect(r.errors.find((e) => e.line === 3)?.message).toMatch(/NOT NULL/i)
    expect(r.errors.find((e) => e.line === 5)?.message).toMatch(/UNIQUE/i)
    expect(r.errors.find((e) => e.line === 6)?.message).toMatch(/列数不一致/)
    expect(count()).toBe(before + 2)
  })

  it('结果最多带 20 条错误', async () => {
    const lines = ['name,email,city']
    for (let i = 0; i < 30; i++) lines.push(`,bad${i}@imp.test,x`)
    const r = await runImport(h, await usersReq(lines.join('\n'), { onError: 'skip', batchSize: 7 }))
    expect(r.skipped).toBe(30)
    expect(r.errors).toHaveLength(20)
  })

  function bigCsv(n: number, prefix: string): string {
    const lines = ['name,email,city']
    for (let i = 0; i < n; i++) lines.push(`${prefix}${i},${prefix}${i}@imp.test,c`)
    return lines.join('\n')
  }

  it('整体回滚模式取消：行数不变', async () => {
    const before = count()
    h.onProgress = (id) => h.service.cancel(id)
    const r = await runImport(h, await usersReq(bigCsv(3000, 'rc'), { batchSize: 100 }))
    h.onProgress = undefined
    expect(r.status).toBe('cancelled')
    expect(r.inserted).toBe(0)
    expect(r.message).toMatch(/回滚/)
    expect(count()).toBe(before)
  })

  it('跳过模式取消：已提交的批保留，结果里写明已写入多少行', async () => {
    const before = count()
    h.onProgress = (id) => h.service.cancel(id)
    const r = await runImport(h, await usersReq(bigCsv(3000, 'sc'), { batchSize: 100, onError: 'skip' }))
    h.onProgress = undefined
    expect(r.status).toBe('cancelled')
    expect(r.inserted).toBeGreaterThan(0)
    expect(r.inserted).toBeLessThan(3000)
    expect(r.message).toContain(`已写入 ${r.inserted} 行`)
    expect(count()).toBe(before + r.inserted)
  })

  it('应用退出时中止进行中的导入并回滚', async () => {
    const before = count()
    const id = await h.service.start(await usersReq(bigCsv(3000, 'ex'), { batchSize: 50 }))
    const done = h.service.wait(id)!
    await h.service.abortAll()
    const r = await done
    expect(r.status).toBe('cancelled')
    expect(count()).toBe(before)
  })

  it('同一张表同时只允许一个导入任务', async () => {
    const id = await h.service.start(await usersReq(bigCsv(2000, 'dup'), { batchSize: 50 }))
    await expect(startP(h, await usersReq('name,email,city\nX,x@imp.test,x\n'))).rejects.toThrow(/正在导入/)
    h.service.cancel(id)
    await h.service.wait(id)
  })

  it('只读连接被拒，什么都不写', async () => {
    const before = count()
    const req = await usersReq('name,email,city\nR,r@imp.test,x\n')
    await expect(startP(h, { ...req, target: { ...req.target, connectionId: ro.id } })).rejects.toThrow(/只读连接/)
    await expect(startP(h, { ...req, target: { connectionId: ro.id, database: 'main', table: 'imp_ro' }, createTableSql: 'CREATE TABLE imp_ro (name TEXT)' })
    ).rejects.toThrow(/只读连接/)
    expect(count()).toBe(before)
    expect(count('imp_ro')).toBe(-1)
  })

  it('路径不是对话框选过的被拒', async () => {
    const req = await usersReq('name,email,city\n')
    await expect(startP(h, { ...req, token: join(dir, 'u.csv') })).rejects.toThrow(/对话框/)
  })

  it('映射到不存在的字段、映射重复时被拒', async () => {
    const req = await usersReq('name,email,city\n')
    // 表结构在任务的准备阶段读取：结果为失败，什么都不写
    const bad = await runImport(h, { ...req, mapping: [{ source: 0, target: 'nope' }] })
    expect(bad.status).toBe('failed')
    expect(bad.message).toMatch(/无法开始导入：.*没有字段/)
    await expect(startP(h, {
        ...req,
        mapping: [
          { source: 0, target: 'name' },
          { source: 1, target: 'name' }
        ]
      })
    ).rejects.toThrow(/多次/)
  })

  it('导入为新表：建表语句不是单条 CREATE TABLE 时被拒', async () => {
    const req = await usersReq('name,email,city\n')
    const target = { connectionId: conn.id, database: 'main', table: 'imp_new' }
    for (const sql of ['CREATE TABLE imp_new (a TEXT); DROP TABLE users', 'DROP TABLE users', 'CREATE TEMP TABLE imp_new (a TEXT)', 'CREATE TABLE other (a TEXT)']) {
      await expect(startP(h, { ...req, target, createTableSql: sql })).rejects.toThrow(/建表语句/)
    }
    const exists = await runImport(h, { ...req, target: { ...target, table: 'users' }, createTableSql: 'CREATE TABLE users (a TEXT)' })
    expect(exists.status).toBe('failed')
    expect(exists.message).toMatch(/已经存在/)
    expect(count('imp_new')).toBe(-1)
    expect(count()).toBeGreaterThan(0)
  })

  it('导入为新表：JSON 数组，嵌套对象转 JSON 文本', async () => {
    const info = await h.files.register(file('new.json', '[{"Name":"甲","Score":"90","Meta":{"a":1}},\n{"Name":"乙","Score":"85.5","Meta":null}]'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['Name', 'Score', 'Meta'],
      target: { connectionId: conn.id, database: 'main', table: 'imp_scores' },
      mapping: [
        { source: 0, target: 'Name' },
        { source: 1, target: 'Score' },
        { source: 2, target: 'Meta' }
      ],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 500,
      createTableSql: 'CREATE TABLE "imp_scores" ("name" TEXT, "score" REAL, "meta" TEXT);'
    })
    expect(r.status).toBe('done')
    expect(r.tableCreated).toBe(true)
    const db = new DatabaseSync(dbFile)
    const rows = db.prepare('SELECT name, score, meta FROM imp_scores ORDER BY name').all()
    db.close()
    expect(rows).toEqual([
      { name: '乙', score: 85.5, meta: null },
      { name: '甲', score: 90, meta: '{"a":1}' }
    ])
  })

  it('导入为新表：整体回滚失败时数据回滚、空表保留并说明', async () => {
    const info = await h.files.register(file('new2.ndjson', '{"id":1}\n{"id":1}\n'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['id'],
      target: { connectionId: conn.id, database: 'main', table: 'imp_pk' },
      mapping: [{ source: 0, target: 'id' }],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 500,
      createTableSql: 'CREATE TABLE imp_pk (id INTEGER PRIMARY KEY)'
    })
    expect(r.status).toBe('failed')
    expect(r.tableCreated).toBe(true)
    expect(r.message).toContain('表「imp_pk」已创建但没有数据')
    expect(r.errors[0].line).toBe(2)
    expect(count('imp_pk')).toBe(0)
  })

  it('列很多时按参数个数上限自动分批', async () => {
    const cols = Array.from({ length: 400 }, (_, i) => `c${i}`)
    const lines = [cols.join(',')]
    for (let r = 0; r < 250; r++) lines.push(cols.map((_, i) => String(r * 1000 + i)).join(','))
    const info = await h.files.register(file('wide.csv', lines.join('\n')))
    const r = await runImport(h, {
      token: info.token,
      parse: CSV,
      fileColumns: cols,
      target: { connectionId: conn.id, database: 'main', table: 'imp_wide' },
      mapping: cols.map((c, i) => ({ source: i, target: c })),
      emptyAsNull: true,
      onError: 'rollback',
      // 400 列 × 500 行 = 20 万个参数，远超 SQLite 的 32766；应自动降到 81 行一批
      batchSize: 500,
      createTableSql: `CREATE TABLE imp_wide (${cols.map((c) => `${c} INTEGER`).join(', ')})`
    })
    expect(effectiveBatchRows('sqlite', 400, 500)).toBe(81)
    expect(r.status).toBe('done')
    expect(r.inserted).toBe(250)
    expect(count('imp_wide')).toBe(250)
  })
})

describe('E02-09 顺带：建表后读表结构超时', () => {
  it('提示表已创建、读取表结构超时，不报成需要自行清理建表语句', async () => {
    const dbFile = join(dir, 'sample-timeout.sqlite')
    execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), dbFile])
    const h = harness('describe-timeout', 300)
    const conn = h.store.saveConnection({ name: 'sqlite', type: 'sqlite', filePath: dbFile } as ConnectionInput)
    // 建表之前不读表结构（只查对象列表）；建表之后读表结构一直等不到
    const spy = vi.spyOn(h.manager, 'describeTable').mockImplementation(() => new Promise(() => undefined))
    try {
      const info = await h.files.register(file('timeout.csv', 'a\n1\n'))
      const r = await runImport(h, {
        token: info.token,
        parse: CSV,
        fileColumns: ['a'],
        target: { connectionId: conn.id, database: 'main', table: 'imp_timeout' },
        mapping: [{ source: 0, target: 'a' }],
        emptyAsNull: true,
        onError: 'rollback',
        batchSize: 500,
        createTableSql: 'CREATE TABLE imp_timeout (a TEXT)'
      })
      expect(r.status).toBe('failed')
      expect(r.tableCreated).toBe(true)
      expect(r.message).toContain('表「imp_timeout」已创建，但读取表结构超时')
      expect(r.message).not.toContain('自行清理')
      expect(r.inserted).toBe(0)
    } finally {
      spy.mockRestore()
      await h.manager.closeAll()
    }
    const db = new DatabaseSync(dbFile)
    const n = Number((db.prepare('SELECT COUNT(*) AS n FROM imp_timeout').get() as { n: number }).n)
    db.close()
    expect(n).toBe(0)
  })
})

// ---------------- MySQL / PostgreSQL（docker 示例库可用时） ----------------

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.end()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
    sock.setTimeout(1000, () => (sock.destroy(), resolve(false)))
  })
}

describe.each([
  ['mysql', 13306, { name: 'mysql', type: 'mysql', host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop' }],
  ['postgres', 15432, { name: 'pg', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' }]
] as const)('%s 上的导入', (type, port, cfg) => {
  const h = harness(type)
  const conn = h.store.saveConnection(cfg as ConnectionInput)
  const table = `imp_test_${Date.now().toString(36)}`
  const schema = type === 'postgres' ? 'public' : undefined
  const qt = type === 'mysql' ? `\`shop\`.\`${table}\`` : `"public"."${table}"`
  let available = false
  const exec = async (sql: string) => {
    const res = await h.manager.execute({ connectionId: conn.id, database: 'shop', sessionId: `imp-${type}`, sql }, 1000)
    const err = res.results.find((r) => r.kind === 'error')
    if (err) throw new Error(err.error)
    return res.results
  }
  const count = async () => Number((await exec(`SELECT COUNT(*) FROM ${qt}`))[0].resultSet!.rows[0][0])

  beforeAll(async () => {
    available = await portOpen(port)
  })

  afterAll(async () => {
    if (available) await exec(`DROP TABLE IF EXISTS ${qt}`).catch(() => undefined)
    await h.manager.closeAll()
  })

  const req = async (content: string, patch: Partial<ImportStartRequest> = {}): Promise<ImportStartRequest> => {
    const info = await h.files.register(file(`${type}-${Math.random().toString(36).slice(2)}.csv`, content))
    return {
      token: info.token,
      parse: CSV,
      fileColumns: ['id', 'name', 'amount', 'active', 'born'],
      target: { connectionId: conn.id, database: 'shop', schema, table },
      mapping: ['id', 'name', 'amount', 'active', 'born'].map((c, i) => ({ source: i, target: c })),
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 2,
      ...patch
    }
  }

  it('导入为新表并写入', async () => {
    if (!available) return
    const ddl =
      type === 'mysql'
        ? `CREATE TABLE ${qt} (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, amount DECIMAL(10,2), active TINYINT(1), born DATE)`
        : `CREATE TABLE ${qt} (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, amount NUMERIC(10,2), active BOOLEAN, born DATE)`
    const r = await runImport(
      h,
      await req('id,name,amount,active,born\n1,甲,12.5,yes,2024/1/2\n2,"乙, 二",,false,\n3,丙, 7 ,1,2024-03-04\n', { createTableSql: ddl })
    )
    expect(r.message).toMatch(/导入完成/)
    expect(r.inserted).toBe(3)
    expect(await count()).toBe(3)
    const rows = (await exec(`SELECT name, amount, active, born FROM ${qt} ORDER BY id`))[0].resultSet!.rows
    expect(rows.map((x) => x[0])).toEqual(['甲', '乙, 二', '丙'])
    expect(rows[1][1]).toBeNull()
    expect(String(rows[0][3])).toMatch(/^2024-01-02/)
    expect([true, 1, '1']).toContain(rows[0][2])
  })

  it('整体回滚：出错后行数不变', async () => {
    if (!available) return
    const before = await count()
    const r = await runImport(h, await req('id,name,amount,active,born\n10,a,1,0,\n11,b,1,0,\n12,c,1,0,\n1,dup,1,0,\n13,d,1,0,\n'))
    expect(r.status).toBe('failed')
    expect(r.errors[0].line).toBe(5)
    expect(await count()).toBe(before)
  })

  it('跳过出错的行：坏行跳过，其余提交', async () => {
    if (!available) return
    const before = await count()
    const r = await runImport(
      h,
      await req('id,name,amount,active,born\n20,a,1,0,\n21,,1,0,\n22,c,abc,0,\n23,d,1,0,2024-13-45\n24,e,2,1,\n', { onError: 'skip' })
    )
    expect(r.status).toBe('done')
    expect(r.inserted).toBe(2)
    expect(r.errors.map((e) => e.line).sort()).toEqual([3, 4, 5])
    expect(await count()).toBe(before + 2)
  })

  it('取消（整体回滚）：行数不变', async () => {
    if (!available) return
    const before = await count()
    const lines = ['id,name,amount,active,born']
    for (let i = 0; i < 2000; i++) lines.push(`${1000 + i},n${i},1,0,`)
    h.onProgress = (id) => h.service.cancel(id)
    const r = await runImport(h, await req(lines.join('\n'), { batchSize: 50 }))
    h.onProgress = undefined
    expect(r.status).toBe('cancelled')
    expect(await count()).toBe(before)
  })
})

// ---------------- 修复轮：建表语句结构检查、编码、大整数、空行、JSON 形状、连接错误判断 ----------------

describe('建表语句按结构检查', () => {
  const pgT = { table: 'imp_x', schema: 'public' }
  const myT = { table: 'imp_x', database: 'shop' }
  const ok = (sql: string, d: 'mysql' | 'postgres' | 'sqlite', t: { table: string; schema?: string; database?: string }) =>
    expect(checkCreateTableSql(sql, d, t)).toMatchObject({ ok: true })
  const bad = (sql: string, d: 'mysql' | 'postgres' | 'sqlite', t: { table: string; schema?: string; database?: string }, reason: RegExp) => {
    const r = checkCreateTableSql(sql, d, t)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(reason)
  }

  it('放行：带引号 / 限定名 / 表选项 / 生成列 / 约束', () => {
    ok('CREATE TABLE "public"."imp_x" ("a b" TEXT, n BIGINT)', 'postgres', pgT)
    ok('create table imp_x (id serial primary key, v text check (v <> \'select\'))', 'postgres', pgT)
    ok('CREATE TABLE IMP_X (a int)', 'postgres', pgT) // 未加引号按 PostgreSQL 规则折成小写
    ok('CREATE TABLE `shop`.`imp_x` (a INT, b INT GENERATED ALWAYS AS (a + 1)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4', 'mysql', myT)
    ok('CREATE TABLE imp_x (a INT) PARTITION BY HASH(a) PARTITIONS 4', 'mysql', myT)
    ok('CREATE TABLE [imp_x] (a TEXT); -- 注释', 'sqlite', { table: 'imp_x' })
    ok('CREATE TABLE "imp_x" (a int, EXCLUDE USING gist (a WITH =))', 'postgres', pgT)
  })

  it('拒绝：评审给出的 CREATE TABLE … AS WITH … DELETE', () => {
    bad('CREATE TABLE t AS WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d', 'postgres', { table: 't', schema: 'public' }, /AS/)
  })

  it('拒绝：表名不一致（不再是子串包含）、限定名不一致', () => {
    bad('CREATE TABLE users (a int)', 'postgres', { table: 'a', schema: 'public' }, /不一致/)
    bad('CREATE TABLE "Imp_X" (a int)', 'postgres', pgT, /不一致/)
    bad('CREATE TABLE other.imp_x (a int)', 'postgres', pgT, /限定名/)
    bad('CREATE TABLE `mysql`.`imp_x` (a int)', 'mysql', myT, /限定名/)
    bad('CREATE TABLE a.b.imp_x (a int)', 'postgres', pgT, /一级限定/)
  })

  it('拒绝：IF NOT EXISTS、临时表、AS / SELECT / WITH / LIKE、FEDERATED、CONNECTION、可执行注释、分号', () => {
    bad('CREATE TABLE IF NOT EXISTS imp_x (a int)', 'postgres', pgT, /IF NOT EXISTS/)
    bad('CREATE TEMP TABLE imp_x (a int)', 'postgres', pgT, /临时表/)
    bad('CREATE GLOBAL TEMPORARY TABLE imp_x (a int)', 'postgres', pgT, /临时表/)
    bad('CREATE TABLE imp_x (a int) AS SELECT 1', 'postgres', pgT, /SELECT|AS/)
    bad('CREATE TABLE imp_x (a int) SELECT * FROM users', 'mysql', myT, /SELECT/)
    bad('CREATE TABLE imp_x (a int) WITH OIDS', 'postgres', pgT, /WITH/)
    bad('CREATE TABLE imp_x LIKE users', 'mysql', myT, /LIKE/)
    bad('CREATE TABLE imp_x (LIKE users INCLUDING ALL)', 'postgres', pgT, /LIKE/)
    bad('CREATE TABLE imp_x (a int DEFAULT (SELECT 1))', 'postgres', pgT, /SELECT/)
    bad('CREATE TABLE imp_x (a int) ENGINE = FEDERATED', 'mysql', myT, /FEDERATED/)
    bad("CREATE TABLE imp_x (a int) CONNECTION='mysql://u@h/db/t'", 'mysql', myT, /CONNECTION/)
    bad('CREATE TABLE imp_x (a int) /*!50000 , b int */', 'mysql', myT, /可执行注释/)
    bad('CREATE TABLE imp_x (a int); DROP TABLE users', 'postgres', pgT, /一条/)
    bad('CREATE VIEW imp_x AS SELECT 1', 'postgres', pgT, /TABLE/)
    bad('CREATE TABLE imp_x', 'postgres', pgT, /左括号/)
    bad('CREATE TABLE imp_x (a int', 'postgres', pgT, /没有闭合/)
  })

  it('本地草稿生成的语句能通过', () => {
    expect(checkCreateTableSql(draftCreateTable('postgres', 'imp_x', 'public', ['a', '列 b'], ['text', 'integer']), 'postgres', pgT).ok).toBe(true)
    expect(checkCreateTableSql(draftCreateTable('mysql', 'imp_x', undefined, ['a'], ['date']), 'mysql', myT).ok).toBe(true)
  })
})

describe('JSON 大整数、空行、JSON 形状、连接错误判断', () => {
  it('超出安全整数范围的整数保留原文；两种实现结果一致', () => {
    expect(JSON_SOURCE_SUPPORTED).toBe(true)
    const text = '{"id":12345678901234567891,"n":-9007199254740993,"ok":42,"f":1.5,"e":1e21,"s":"12345678901234567891 \\"x\\" 99999999999999999999"}'
    const viaSource = parseJsonRecord(text)
    const viaLexer = JSON.parse(quoteBigIntLiterals(text))
    expect(viaSource).toEqual({ id: '12345678901234567891', n: '-9007199254740993', ok: 42, f: 1.5, e: 1e21, s: '12345678901234567891 "x" 99999999999999999999' })
    expect(viaLexer).toEqual(viaSource)
  })

  it('一列的 CSV：空行是空值，不被跳过；多列时空行跳过', async () => {
    const one = file('one.csv', 'v\na\n\nb\n')
    const rows = []
    for await (const r of readSourceRows(one, CSV, ['v'])) rows.push(r)
    expect(rows).toEqual([
      { line: 2, values: ['a'] },
      { line: 3, values: [''] },
      { line: 4, values: ['b'] }
    ])
    const two = file('two.csv', 'a,b\n1,2\n\n3,4\n')
    const rows2 = []
    for await (const r of readSourceRows(two, CSV, ['a', 'b'])) rows2.push(r)
    expect(rows2.map((r) => r.line)).toEqual([2, 4])
    const files = new ImportFiles()
    const info = await files.register(one)
    const pv = await previewFile(files.resolve(info.token), { token: info.token })
    expect(pv.rows).toEqual([['a'], [''], ['b']])
  })

  it('JSON 顶层是单个对象或标量数组时明确报错', async () => {
    const files = new ImportFiles()
    for (const [name, content] of [
      ['single.json', '{\n  "a": 1,\n  "b": 2\n}\n'],
      ['scalars.json', '[1, 2, 3]']
    ]) {
      const info = await files.register(file(name, content))
      await expect(previewFile(files.resolve(info.token), { token: info.token })).rejects.toThrow(/JSON 应为对象数组，或每行一个对象/)
    }
  })

  it('PostgreSQL 连接错误的判断', () => {
    expect(isPgConnectionError(new Error('Connection terminated'))).toBe(true)
    expect(isPgConnectionError({ severity: 'FATAL', code: '57P01' })).toBe(true)
    expect(isPgConnectionError({ severity: 'ERROR', code: '08006' })).toBe(true)
    expect(isPgConnectionError({ severity: 'ERROR', code: '57P03' })).toBe(true)
    expect(isPgConnectionError({ severity: 'ERROR', code: '23505' })).toBe(false)
    expect(isPgConnectionError({ severity: 'ERROR', code: '57014' })).toBe(false)
  })

  it('存储引擎白名单', () => {
    expect(isTransactionalEngine('InnoDB')).toBe(true)
    expect(isTransactionalEngine('NDBCLUSTER')).toBe(true)
    expect(isTransactionalEngine('MyISAM')).toBe(false)
    expect(isTransactionalEngine('MEMORY')).toBe(false)
    expect(isTransactionalEngine(null)).toBe(false)
  })
})

describe('SQLite：编码错误、大整数、一列空行', () => {
  const dbFile = join(dir, 'fix.sqlite')
  execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), dbFile])
  const h = harness('sqlite-fix')
  const conn = h.store.saveConnection({ name: 'fix', type: 'sqlite', filePath: dbFile } as ConnectionInput)
  const db = () => new DatabaseSync(dbFile)
  const q = <T,>(sql: string): T[] => {
    const d = db()
    try {
      return d.prepare(sql).all() as T[]
    } finally {
      d.close()
    }
  }
  const countUsers = () => Number(q<{ n: number }>('SELECT COUNT(*) AS n FROM users')[0].n)
  afterAll(async () => {
    await h.manager.closeAll()
  })

  /** 前 kb KB 全是 ASCII、后面是 GBK 中文的文件：开头 64 KB 探测为 UTF-8 */
  function gbkTail(prefix: string, kb = 600): string {
    const head = ['name,email,city']
    let i = 0
    while (head.join('\n').length < kb * 1024) head.push(`${prefix}${i},${prefix}${i++}@enc.test,ascii`)
    const tail = Buffer.from(`\n${prefix}x,${prefix}x@enc.test,`, 'ascii')
    const gbk = Buffer.from('b1b1bea90a', 'hex') // "北京\n" 的 GBK
    const p = join(dir, `${prefix}.csv`)
    writeFileSync(p, Buffer.concat([Buffer.from(head.join('\n'), 'ascii'), tail, gbk]))
    return p
  }

  const usersReq = async (path: string, patch: Partial<ImportStartRequest> = {}): Promise<ImportStartRequest> => {
    const info = await h.files.register(path)
    const pv = await previewFile(h.files.resolve(info.token), { token: info.token })
    return {
      token: info.token,
      parse: { format: pv.format, encoding: pv.encoding, delimiter: pv.delimiter, hasHeader: pv.hasHeader },
      fileColumns: pv.columns,
      target: { connectionId: conn.id, database: 'main', table: 'users' },
      mapping: [
        { source: 0, target: 'name' },
        { source: 1, target: 'email' },
        { source: 2, target: 'city' }
      ],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 100,
      ...patch
    }
  }

  it('评审的场景（前 70 KB 是 ASCII）：预览就报编码错误', async () => {
    const info = await h.files.register(gbkTail('enc70', 70))
    await expect(previewFile(h.files.resolve(info.token), { token: info.token })).rejects.toThrow(/非 UTF-8 字节，可能是 GBK/)
  })

  it('GBK 误判为 UTF-8：整体回滚模式中止并回滚，不写入乱码', async () => {
    const before = countUsers()
    const req = await usersReq(gbkTail('encrb'))
    expect(req.parse.encoding).toBe('utf-8')
    const r = await runImport(h, req)
    expect(r.status).toBe('failed')
    expect(r.message).toMatch(/非 UTF-8 字节，可能是 GBK/)
    expect(r.inserted).toBe(0)
    expect(countUsers()).toBe(before)
    expect(q('SELECT 1 FROM users WHERE city LIKE \'%�%\'')).toHaveLength(0)
  })

  it('GBK 误判为 UTF-8：跳过模式也中止整个任务，如实报告已提交的批', async () => {
    const before = countUsers()
    const r = await runImport(h, await usersReq(gbkTail('encsk'), { onError: 'skip' }))
    expect(r.status).toBe('failed')
    expect(r.message).toMatch(/非 UTF-8 字节/)
    expect(r.message).toContain(`已写入 ${r.inserted} 行`)
    expect(countUsers()).toBe(before + r.inserted)
    expect(q('SELECT 1 FROM users WHERE city LIKE \'%�%\'')).toHaveLength(0)
  })

  it('预览读到编码错误时直接报错', async () => {
    const p = file('bad-utf8.csv', Buffer.concat([Buffer.from('a,b\n1,', 'ascii'), Buffer.from('b1b1bea9', 'hex'), Buffer.from('\n', 'ascii')]))
    const info = await h.files.register(p)
    await expect(previewFile(h.files.resolve(info.token), { token: info.token, encoding: 'utf-8' })).rejects.toThrow(/可能是 GBK/)
  })

  it('JSON 里的大整数原样写入文本列', async () => {
    const info = await h.files.register(file('big.ndjson', '{"code":12345678901234567891,"n":1}\n'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['code', 'n'],
      target: { connectionId: conn.id, database: 'main', table: 'imp_big' },
      mapping: [
        { source: 0, target: 'code' },
        { source: 1, target: 'n' }
      ],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 10,
      createTableSql: 'CREATE TABLE imp_big (code TEXT, n INTEGER)'
    })
    expect(r.status).toBe('done')
    expect(q<{ code: string }>('SELECT code FROM imp_big')[0].code).toBe('12345678901234567891')
  })

  it('一列的 CSV：空行作为空值导入', async () => {
    const info = await h.files.register(file('one-col.csv', 'v\na\n\nb\n'))
    const r = await runImport(h, {
      token: info.token,
      parse: CSV,
      fileColumns: ['v'],
      target: { connectionId: conn.id, database: 'main', table: 'imp_one' },
      mapping: [{ source: 0, target: 'v' }],
      emptyAsNull: false,
      onError: 'rollback',
      batchSize: 10,
      createTableSql: 'CREATE TABLE imp_one (v TEXT)'
    })
    expect(r.inserted).toBe(3)
    expect(q<{ v: string }>('SELECT v FROM imp_one ORDER BY rowid').map((x) => x.v)).toEqual(['a', '', 'b'])
  })
})

// ---------------- 修复轮：MySQL / PostgreSQL 专项 ----------------

function dockerHarness(type: 'mysql' | 'postgres') {
  const cfg =
    type === 'mysql'
      ? { name: 'mysql-fix', type: 'mysql', host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop' }
      : { name: 'pg-fix', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' }
  const h = harness(`${type}-fix`)
  const conn = h.store.saveConnection(cfg as ConnectionInput)
  const exec = async (sql: string) => {
    const res = await h.manager.execute({ connectionId: conn.id, database: 'shop', sessionId: `imp-fix-${type}`, sql }, 1000)
    const err = res.results.find((r) => r.kind === 'error')
    if (err) throw new Error(err.error)
    return res.results
  }
  const count = async (qt: string) => Number((await exec(`SELECT COUNT(*) FROM ${qt}`))[0].resultSet!.rows[0][0])
  const csvReq = async (table: string, columns: string[], content: string, patch: Partial<ImportStartRequest> = {}): Promise<ImportStartRequest> => {
    const info = await h.files.register(file(`${type}-fix-${Math.random().toString(36).slice(2)}.csv`, content))
    return {
      token: info.token,
      parse: CSV,
      fileColumns: columns,
      target: { connectionId: conn.id, database: 'shop', schema: type === 'postgres' ? 'public' : undefined, table },
      mapping: columns.map((c, i) => ({ source: i, target: c })),
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 50,
      ...patch
    }
  }
  return { h, conn, exec, count, csvReq }
}

const suffix = Date.now().toString(36)

describe('MySQL 修复轮', () => {
  const { h, exec, count, csvReq, conn } = dockerHarness('mysql')
  const tables: string[] = []
  const t = (name: string) => {
    const full = `imp_${name}_${suffix}`
    tables.push(full)
    return full
  }
  let available = false
  beforeAll(async () => {
    available = await portOpen(13306)
  })
  afterAll(async () => {
    if (available) for (const x of tables) await exec(`DROP TABLE IF EXISTS \`shop\`.\`${x}\``).catch(() => undefined)
    await h.manager.closeAll()
  })

  it('MyISAM 表：整体回滚被拒，跳过模式逐行写入且统计和行号正确，结果注明不支持事务', async () => {
    if (!available) return
    const tb = t('myisam')
    await exec(`CREATE TABLE \`shop\`.\`${tb}\` (id INT PRIMARY KEY, n INT NOT NULL) ENGINE=MyISAM`)
    expect(await h.service.targetInfo({ connectionId: conn.id, database: 'shop', table: tb })).toEqual({ targetEngine: 'MyISAM', targetTransactional: false })
    const content = 'id,n\n1,10\n2,20\n1,30\n3,abc\n4,40\n'
    const refused = await runImport(h, await csvReq(tb, ['id', 'n'], content))
    expect(refused.status).toBe('failed')
    expect(refused.message).toMatch(/MyISAM.*不支持事务/)
    expect(await count(`\`shop\`.\`${tb}\``)).toBe(0)
    const r = await runImport(h, await csvReq(tb, ['id', 'n'], content, { onError: 'skip', batchSize: 500 }))
    expect(r.status).toBe('done')
    expect(r.inserted).toBe(3)
    expect(r.skipped).toBe(2)
    expect(r.errors.map((e) => e.line)).toEqual([4, 5])
    expect(r.message).toMatch(/MyISAM，不支持事务/)
    expect(await count(`\`shop\`.\`${tb}\``)).toBe(3)
    const rows = (await exec(`SELECT id, n FROM \`shop\`.\`${tb}\` ORDER BY id`))[0].resultSet!.rows
    expect(rows.map((x) => Number(x[1]))).toEqual([10, 20, 40])
  })

  it('导入为新表时建表语句指定了 MyISAM：整体回滚模式失败、表保留且为空', async () => {
    if (!available) return
    const tb = t('newmy')
    const r = await runImport(
      h,
      await csvReq(tb, ['id'], 'id\n1\n2\n', { createTableSql: `CREATE TABLE \`${tb}\` (id INT) ENGINE=MyISAM` })
    )
    expect(r.status).toBe('failed')
    expect(r.tableCreated).toBe(true)
    expect(r.message).toMatch(/MyISAM.*不支持事务/)
    expect(r.message).toContain('已创建但没有数据')
    expect(await count(`\`shop\`.\`${tb}\``)).toBe(0)
  })

  it('InnoDB 表的 targetInfo 为支持事务', async () => {
    if (!available) return
    expect(await h.service.targetInfo({ connectionId: conn.id, database: 'shop', table: 'users' })).toEqual({
      targetEngine: 'InnoDB',
      targetTransactional: true
    })
  })

  it('会话 sql_mode 为空时仍按严格模式：坏值报错而不是写成 0', async () => {
    if (!available) return
    const tb = t('strict')
    await exec(`CREATE TABLE \`shop\`.\`${tb}\` (id INT NOT NULL, n INT NOT NULL)`)
    // 模拟服务器默认 sql_mode 为空：导入的写连接一建好就把会话 sql_mode 清空
    const orig = mysql.createConnection.bind(mysql)
    const spy = vi.spyOn(mysql, 'createConnection').mockImplementation((async (opts: unknown) => {
      const c = await orig(opts as never)
      await c.query("SET SESSION sql_mode = ''")
      return c
    }) as never)
    try {
      const r = await runImport(h, await csvReq(tb, ['id', 'n'], 'id,n\n1,abc\n2,5\n', { onError: 'skip' }))
      expect(spy).toHaveBeenCalled()
      expect(r.inserted).toBe(1)
      expect(r.errors).toEqual([{ line: 2, message: expect.stringMatching(/Incorrect integer value/i) }])
    } finally {
      spy.mockRestore()
    }
    const rows = (await exec(`SELECT id, n FROM \`shop\`.\`${tb}\``))[0].resultSet!.rows
    expect(rows.map((x) => Number(x[1]))).toEqual([5])
  })

  it('JSON 大整数原样写入 BIGINT UNSIGNED', async () => {
    if (!available) return
    const tb = t('bigint')
    const info = await h.files.register(file(`big-${suffix}.json`, '[{"id":12345678901234567891}]'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['id'],
      target: { connectionId: conn.id, database: 'shop', table: tb },
      mapping: [{ source: 0, target: 'id' }],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 10,
      createTableSql: `CREATE TABLE \`${tb}\` (id BIGINT UNSIGNED)`
    })
    expect(r.status).toBe('done')
    expect(String((await exec(`SELECT id FROM \`shop\`.\`${tb}\``))[0].resultSet!.rows[0][0])).toBe('12345678901234567891')
  })

  it('硬取消：表被另一条连接锁住时，取消后几秒内结束，行数不变（跳过模式，在飞的批报告为结果未知）', async () => {
    if (!available) return
    const tb = t('lock')
    await exec(`CREATE TABLE \`shop\`.\`${tb}\` (id INT)`)
    const locker = await mysql.createConnection({ host: '127.0.0.1', port: 13306, user: 'root', password: 'dbtools', database: 'shop' })
    try {
      await locker.query(`LOCK TABLES \`${tb}\` WRITE`)
      const id = await h.service.start(await csvReq(tb, ['id'], 'id\n1\n2\n3\n', { onError: 'skip' }))
      const done = h.service.wait(id)!
      await new Promise((r) => setTimeout(r, 500))
      const t0 = Date.now()
      h.service.cancel(id)
      const r = await done
      expect(Date.now() - t0).toBeLessThan(HARD_CANCEL_MS + 3000)
      expect(r.status).toBe('cancelled')
      expect(r.unknownRows).toBe(3)
      expect(r.message).toMatch(/结果未知/)
      // 同一张表的互斥已释放
      const again = h.service.start(await csvReq(tb, ['id'], 'id\n', { onError: 'skip' }))
      expect(again).toBeTruthy()
      h.service.cancel(again)
      await h.service.wait(again)
    } finally {
      await locker.query('UNLOCK TABLES').catch(() => undefined)
      await locker.end()
    }
    await new Promise((r) => setTimeout(r, 300))
    expect(await count(`\`shop\`.\`${tb}\``)).toBe(0)
  })
})

describe('PostgreSQL 修复轮', () => {
  const { h, exec, count, csvReq } = dockerHarness('postgres')
  const tables: string[] = []
  const t = (name: string) => {
    const full = `imp_${name}_${suffix}`
    tables.push(full)
    return full
  }
  let available = false
  beforeAll(async () => {
    available = await portOpen(15432)
  })
  afterAll(async () => {
    if (available) for (const x of [...tables].reverse()) await exec(`DROP TABLE IF EXISTS "public"."${x}"`).catch(() => undefined)
    await h.manager.closeAll()
  })

  it('评审给出的 CREATE TABLE … AS WITH … DELETE 被拒，源表行数不变', async () => {
    if (!available) return
    const before = await count('public.users')
    await expect(startP(h, 
        await csvReq('t', ['id'], 'id\n1\n', { createTableSql: 'CREATE TABLE t AS WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d' })
      )
    ).rejects.toThrow(/建表语句不能执行/)
    // 表名填成任意子串也不行
    await expect(startP(h, await csvReq('a', ['id'], 'id\n1\n', { createTableSql: 'CREATE TABLE users_backup (a int)' }))).rejects.toThrow(
      /不一致/
    )
    expect(await count('public.users')).toBe(before)
  })

  it('COMMIT 失败（延迟约束）时按出错处理：成功行数为 0、表里没有数据', async () => {
    if (!available) return
    const parent = t('parent')
    const child = t('child')
    await exec(`CREATE TABLE "public"."${parent}" (id INT PRIMARY KEY)`)
    await exec(`CREATE TABLE "public"."${child}" (id INT, pid INT REFERENCES "public"."${parent}"(id) DEFERRABLE INITIALLY DEFERRED)`)
    const r = await runImport(h, await csvReq(child, ['id', 'pid'], 'id,pid\n1,999\n2,999\n'))
    expect(r.status).toBe('failed')
    expect(r.inserted).toBe(0)
    expect(r.message).toMatch(/提交时出错/)
    expect(r.message).not.toMatch(/成功/)
    expect(await count(`"public"."${child}"`)).toBe(0)
  })

  it('硬取消：表被另一条连接加了 ACCESS EXCLUSIVE 锁时，取消后几秒内结束，行数不变（整体回滚模式）', async () => {
    if (!available) return
    const tb = t('lock')
    await exec(`CREATE TABLE "public"."${tb}" (id INT)`)
    const locker = new pg.Client({ host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query(`LOCK TABLE "public"."${tb}" IN ACCESS EXCLUSIVE MODE`)
      const id = await h.service.start(await csvReq(tb, ['id'], 'id\n1\n2\n3\n'))
      const done = h.service.wait(id)!
      await new Promise((r) => setTimeout(r, 500))
      const t0 = Date.now()
      h.service.cancel(id)
      const r = await done
      expect(Date.now() - t0).toBeLessThan(HARD_CANCEL_MS + 3000)
      expect(r.status).toBe('cancelled')
      expect(r.inserted).toBe(0)
      expect(r.message).toMatch(/未写入任何数据/)
      await locker.query('COMMIT')
    } finally {
      await locker.end()
    }
    await new Promise((r) => setTimeout(r, 300))
    expect(await count(`"public"."${tb}"`)).toBe(0)
    // 互斥已释放，可以再次导入
    const again = await runImport(h, await csvReq(tb, ['id'], 'id\n7\n'))
    expect(again.status).toBe('done')
  })
})

// ---------------- 第三轮：外部数据路径、引擎白名单、存储参数、大小写、数字精度、KILL 核对、准备阶段取消 ----------------

describe('第三轮：建表语句', () => {
  const pgT = { table: 'imp_x', schema: 'public' }
  const myT = { table: 'imp_x', database: 'shop' }
  const check = (sql: string, d: 'mysql' | 'postgres' | 'sqlite', t: object) => checkCreateTableSql(sql, d, t as { table: string })
  const reason = (sql: string, d: 'mysql' | 'postgres' | 'sqlite', t: object) => {
    const r = check(sql, d, t)
    return r.ok ? '' : r.reason
  }

  it('拒绝把数据写到别的表或外部的写法', () => {
    expect(reason('CREATE TABLE imp_x (id int) INHERITS (orders)', 'postgres', pgT)).toMatch(/INHERITS/)
    expect(reason('CREATE TABLE imp_x (id INT) ENGINE=MERGE UNION=(orders) INSERT_METHOD=LAST', 'mysql', myT)).toMatch(/ENGINE=MERGE|UNION/)
    expect(reason('CREATE TABLE imp_x (id INT) UNION=(orders)', 'mysql', myT)).toMatch(/UNION/)
    expect(reason('CREATE TABLE imp_x (id INT) INSERT_METHOD=LAST', 'mysql', myT)).toMatch(/INSERT_METHOD/)
    expect(reason("CREATE TABLE imp_x (id INT) ENGINE=MYSQL PROPERTIES ('host' = 'h', 'table' = 'orders')", 'mysql', { ...myT, engineFamily: 'doris' })).toMatch(
      /ENGINE=MYSQL/
    )
    expect(reason("CREATE TABLE imp_x (id INT) ENGINE=ODBC PROPERTIES ('odbc_catalog_resource' = 'r')", 'mysql', myT)).toMatch(/ENGINE=ODBC/)
    expect(reason("CREATE TABLE imp_x (id INT) ENGINE=JDBC PROPERTIES ('resource' = 'r')", 'mysql', myT)).toMatch(/ENGINE=JDBC/)
    expect(reason("CREATE TABLE imp_x (id INT) ENGINE=CONNECT TABLE_TYPE=CSV FILE_NAME='/etc/passwd'", 'mysql', myT)).toMatch(/ENGINE=CONNECT/)
    expect(reason("CREATE TABLE imp_x (id INT) DATA DIRECTORY = '/tmp/x'", 'mysql', myT)).toMatch(/DATA DIRECTORY/)
    expect(reason("CREATE TABLE imp_x (id INT) INDEX DIRECTORY = '/tmp/x'", 'mysql', myT)).toMatch(/INDEX DIRECTORY/)
    expect(reason("CREATE TABLE imp_x (id INT) CONNECTION = 'mysql://u@h/db/t'", 'mysql', myT)).toMatch(/CONNECTION/)
    expect(reason('CREATE TABLE imp_x (id INT) ENGINE=OLAP', 'mysql', { ...myT, engineFamily: 'mysql' })).toMatch(/ENGINE=OLAP/)
    expect(reason('CREATE TABLE imp_x (id INT) ENGINE=InnoDB', 'mysql', { ...myT, engineFamily: 'doris' })).toMatch(/ENGINE=InnoDB/)
    expect(reason("CREATE TABLE imp_x (a int) WITH (fillfactor = (SELECT 1))", 'postgres', pgT)).toMatch(/SELECT|WITH/)
    expect(reason('CREATE TABLE imp_x (a int) WITH OIDS', 'postgres', pgT)).toMatch(/WITH/)
    expect(reason('CREATE TABLE imp_x (a int) WITH (fillfactor)', 'postgres', pgT)).toMatch(/WITH/)
    expect(reason('CREATE TABLE imp_x (a int) WITH (fillfactor = 70)', 'mysql', myT)).toMatch(/WITH/)
  })

  it('放行：白名单引擎、PostgreSQL 存储参数、MySQL / SQLite 表名不区分大小写', () => {
    for (const e of ['InnoDB', 'innodb', 'MyISAM', 'Aria', 'MEMORY', 'ndbcluster', 'NDB']) {
      expect(check(`CREATE TABLE imp_x (id INT) ENGINE=${e}`, 'mysql', { ...myT, engineFamily: 'mysql' }).ok).toBe(true)
    }
    expect(check('CREATE TABLE imp_x (id INT) ENGINE=OLAP DUPLICATE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 1', 'mysql', { ...myT, engineFamily: 'doris' }).ok).toBe(true)
    expect(check('CREATE TABLE imp_x (id INT) ENGINE=OLAP', 'mysql', myT).ok).toBe(true) // 未识别引擎时取并集
    expect(check('CREATE TABLE imp_x (a int) WITH (fillfactor = 70, autovacuum_enabled = false, toast.autovacuum_enabled = off)', 'postgres', pgT).ok).toBe(true)
    expect(check("CREATE TABLE imp_x (a int) WITH (parallel_workers = -1, x = 'y') TABLESPACE pg_default", 'postgres', pgT).ok).toBe(true)
    expect(check('CREATE TABLE IMP_X (a INT)', 'mysql', myT).ok).toBe(true)
    expect(check('CREATE TABLE `SHOP`.`Imp_X` (a INT)', 'mysql', myT).ok).toBe(true)
    expect(check('CREATE TABLE Imp_X (a TEXT)', 'sqlite', { table: 'imp_x' }).ok).toBe(true)
    expect(check('CREATE TABLE "Imp_X" (a int)', 'postgres', pgT).ok).toBe(false) // PostgreSQL 带引号区分大小写
  })
})

describe('第三轮：数字精度与连接核对', () => {
  it('有效位数超出双精度的数字（整数或小数）保留原文，两种实现一致', () => {
    expect(numberRoundTrips('1.5')).toBe(true)
    expect(numberRoundTrips('0.1')).toBe(true)
    expect(numberRoundTrips('1e21')).toBe(true)
    expect(numberRoundTrips('100.50')).toBe(true)
    expect(numberRoundTrips('1234567890123456.78')).toBe(false)
    expect(numberRoundTrips('0.12345678901234567890123')).toBe(false)
    expect(numberRoundTrips('1e400')).toBe(false)
    const text = '[1234567890123456.78, 12345678901234567891, 3.25, 0.1, 1e400, -0.0000000000000000000123456789012345678901]'
    const a = parseJsonRecord(text)
    expect(a).toEqual(['1234567890123456.78', '12345678901234567891', 3.25, 0.1, '1e400', '-0.0000000000000000000123456789012345678901'])
    expect(JSON.parse(quoteBigIntLiterals(text))).toEqual(a)
  })

  it('MySQL：PROCESSLIST 核对不上就不 KILL', () => {
    const expectOk = { id: 42, user: 'root', infoPrefixes: ['INSERT INTO `shop`.`imp_t`', 'COMMIT'] }
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: 'INSERT INTO `shop`.`imp_t` (`id`) VALUES (?)' }, expectOk)).toBe(true)
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: 'COMMIT' }, expectOk)).toBe(true)
    expect(mysqlKillAllowed(undefined, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 43, USER: 'root', INFO: 'INSERT INTO `shop`.`imp_t` VALUES (1)' }, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 42, USER: 'app', INFO: 'INSERT INTO `shop`.`imp_t` VALUES (1)' }, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: 'SELECT * FROM orders' }, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: 'INSERT INTO `shop`.`orders` VALUES (1)' }, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: null }, expectOk)).toBe(false)
    expect(mysqlKillAllowed({ ID: 42, USER: 'root', INFO: 'COMMIT' }, { ...expectOk, user: '' })).toBe(false)
  })

  it('PostgreSQL：pg_stat_activity 核对不上就不终止', () => {
    const e = { pid: 7, user: 'postgres', appName: 'dbtools-import-abc' }
    expect(pgTerminateAllowed({ pid: 7, usename: 'postgres', application_name: 'dbtools-import-abc' }, e)).toBe(true)
    expect(pgTerminateAllowed({ pid: 7, usename: 'postgres', application_name: 'AI DB Tools' }, e)).toBe(false)
    expect(pgTerminateAllowed({ pid: 7, usename: 'other', application_name: 'dbtools-import-abc' }, e)).toBe(false)
    expect(pgTerminateAllowed({ pid: 8, usename: 'postgres', application_name: 'dbtools-import-abc' }, e)).toBe(false)
    expect(pgTerminateAllowed(undefined, e)).toBe(false)
  })
})

describe('第三轮：SQLite 小数精度', () => {
  const dbFile = join(dir, 'prec.sqlite')
  execFileSync(process.execPath, [join(__dirname, '../scripts/make-sample-sqlite.mjs'), dbFile])
  const h = harness('sqlite-prec')
  const conn = h.store.saveConnection({ name: 'prec', type: 'sqlite', filePath: dbFile } as ConnectionInput)
  afterAll(async () => {
    await h.manager.closeAll()
  })

  it('JSON 里 1234567890123456.78 原样写入文本列', async () => {
    const info = await h.files.register(file('prec.json', '[{"v":1234567890123456.78}]'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['v'],
      target: { connectionId: conn.id, database: 'main', table: 'imp_prec' },
      mapping: [{ source: 0, target: 'v' }],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 10,
      createTableSql: 'CREATE TABLE imp_prec (v TEXT)'
    })
    expect(r.status).toBe('done')
    const d = new DatabaseSync(dbFile)
    const v = (d.prepare('SELECT v FROM imp_prec').get() as { v: string }).v
    d.close()
    expect(v).toBe('1234567890123456.78')
  })
})

describe('第三轮：MySQL', () => {
  const { h, exec, conn } = dockerHarness('mysql')
  const tables: string[] = []
  const views: string[] = []
  let available = false
  beforeAll(async () => {
    available = await portOpen(13306)
  })
  afterAll(async () => {
    if (available) {
      for (const v of views) await exec(`DROP VIEW IF EXISTS \`shop\`.\`${v}\``).catch(() => undefined)
      for (const x of tables) await exec(`DROP TABLE IF EXISTS \`shop\`.\`${x}\``).catch(() => undefined)
    }
    await h.manager.closeAll()
  })

  it('查不到存储引擎（视图）时预览也告诉界面：不支持事务、没有引擎名', async () => {
    if (!available) return
    const v = `imp_v_${suffix}`
    views.push(v)
    await exec(`CREATE VIEW \`shop\`.\`${v}\` AS SELECT 1 AS a`)
    expect(await h.service.targetInfo({ connectionId: conn.id, database: 'shop', table: v })).toEqual({ targetTransactional: false })
  })

  it('JSON 里 1234567890123456.78 原样写入 DECIMAL(20,2)', async () => {
    if (!available) return
    const tb = `imp_dec_${suffix}`
    tables.push(tb)
    const info = await h.files.register(file(`dec-${suffix}.json`, '[{"v":1234567890123456.78}]'))
    const r = await runImport(h, {
      token: info.token,
      parse: { ...CSV, format: 'json' },
      fileColumns: ['v'],
      target: { connectionId: conn.id, database: 'shop', table: tb },
      mapping: [{ source: 0, target: 'v' }],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 10,
      createTableSql: `CREATE TABLE \`${tb}\` (v DECIMAL(20,2))`
    })
    expect(r.status).toBe('done')
    expect(String((await exec(`SELECT v FROM \`shop\`.\`${tb}\``))[0].resultSet!.rows[0][0])).toBe('1234567890123456.78')
  })
})

describe('第三轮：PostgreSQL 带主键的表被锁住时的准备阶段', () => {
  const { h, exec, count, csvReq } = dockerHarness('postgres')
  const slow = harness('pg-timeout', 1000)
  const slowConn = slow.store.saveConnection({ name: 'pg-t', type: 'postgres', host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' } as ConnectionInput)
  const tb = `imp_pklock_${suffix}`
  let available = false
  beforeAll(async () => {
    available = await portOpen(15432)
    if (available) await exec(`CREATE TABLE "public"."${tb}" (id INT PRIMARY KEY, name TEXT)`)
  })
  afterAll(async () => {
    if (available) await exec(`DROP TABLE IF EXISTS "public"."${tb}"`).catch(() => undefined)
    await h.manager.closeAll()
    await slow.manager.closeAll()
  })

  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const locker = new pg.Client({ host: '127.0.0.1', port: 15432, user: 'postgres', password: 'dbtools', database: 'shop' })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query(`LOCK TABLE "public"."${tb}" IN ACCESS EXCLUSIVE MODE`)
      return await fn()
    } finally {
      await locker.query('COMMIT').catch(() => undefined)
      await locker.end()
    }
  }

  const lines = (n: number) => ['id,name', ...Array.from({ length: n }, (_, i) => `${i + 1},n${i}`)].join('\n')

  it('start 立即返回任务 id；准备阶段取消后几秒内结束，锁释放后行数不变', async () => {
    if (!available) return
    await withLock(async () => {
      const t0 = Date.now()
      const id = h.service.start(await csvReq(tb, ['id', 'name'], lines(300)))
      expect(Date.now() - t0).toBeLessThan(200)
      const done = h.service.wait(id)!
      await new Promise((r) => setTimeout(r, 500))
      const prep = h.events.filter((e) => e.jobId === id && e.type === 'progress')
      const last = prep.at(-1)
      expect(last?.type === 'progress' ? last.progress.phase : undefined).toBe('preparing')
      const t1 = Date.now()
      h.service.cancel(id)
      const r = await done
      expect(Date.now() - t1).toBeLessThan(HARD_CANCEL_MS)
      expect(r.status).toBe('cancelled')
      expect(r.message).toMatch(/还没有开始写入/)
    })
    // 锁释放后被放弃的查询才返回：多等一会儿，确认之后没有开始写入
    await new Promise((r) => setTimeout(r, 1500))
    expect(await count(`"public"."${tb}"`)).toBe(0)
  })

  it('准备阶段超时：报目标表可能被锁住，什么都不写', async () => {
    if (!available) return
    const info = await slow.files.register(file(`pk-${suffix}.csv`, lines(10)))
    const req: ImportStartRequest = {
      token: info.token,
      parse: CSV,
      fileColumns: ['id', 'name'],
      target: { connectionId: slowConn.id, database: 'shop', schema: 'public', table: tb },
      mapping: [
        { source: 0, target: 'id' },
        { source: 1, target: 'name' }
      ],
      emptyAsNull: true,
      onError: 'rollback',
      batchSize: 50
    }
    // 先连上（连接本身不受表锁影响），再在持锁期间开始导入
    await slow.manager.ready(slowConn.id)
    const r = await withLock(() => runImport(slow, req))
    expect(r.status).toBe('failed')
    expect(r.message).toMatch(/目标表可能被锁住/)
    await new Promise((r2) => setTimeout(r2, 1000))
    expect(await count(`"public"."${tb}"`)).toBe(0)
  })
})
