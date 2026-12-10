import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppStore } from '../src/main/store'
import {
  MAX_SNIPPET_BINDING,
  MAX_SNIPPET_NAME,
  MAX_SNIPPET_SQL,
  MAX_SNIPPET_TAG,
  MAX_SNIPPET_TAGS,
  checkSnippetTags,
  defaultSnippetName,
  filterSnippets,
  normalizeStoredSnippet,
  parseTagText,
  snippetMatches
} from '@shared/snippets'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-snippets-'))
let n = 0
const newDir = () => join(dir, `cfg-${++n}`)

// ---------------- 本机存储 ----------------

describe('收藏的本机存储', () => {
  it('新增、修改、删除，持久化到 snippets.json（权限 600），重新打开后仍在', () => {
    const cfg = newDir()
    const store = new AppStore(cfg, identity)
    expect(store.listSnippets()).toEqual([])

    const a = store.saveSnippet({ name: '  订单统计 ', sql: '  SELECT count(*) FROM orders  ', tags: [' 报表 ', '订单', '报表', ''], connectionId: 'c1', database: 'shop' })
    expect(a).toMatchObject({ name: '订单统计', sql: 'SELECT count(*) FROM orders', tags: ['报表', '订单'], connectionId: 'c1', database: 'shop' })
    expect(a.id).toBeTruthy()
    expect(a.createdAt).toBe(a.updatedAt)
    const b = store.saveSnippet({ name: '活跃用户', sql: 'SELECT * FROM users WHERE active = 1' })
    expect(b.tags).toEqual([])
    expect(b.connectionId).toBeUndefined()

    // 修改：只改传入的字段，其余保持；updatedAt 前进，排在最前
    const a2 = store.saveSnippet({ id: a.id, name: '订单数', tags: ['统计'] })
    expect(a2).toMatchObject({ id: a.id, name: '订单数', sql: a.sql, tags: ['统计'], connectionId: 'c1', database: 'shop', createdAt: a.createdAt })
    expect(a2.updatedAt).toBeGreaterThan(a.updatedAt)
    expect(store.listSnippets().map((s) => s.id)).toEqual([a.id, b.id])
    // null 解除绑定
    expect(store.saveSnippet({ id: a.id, database: null }).database).toBeUndefined()

    const file = join(cfg, 'snippets.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const reopened = new AppStore(cfg, identity)
    expect(reopened.listSnippets().map((s) => s.name).sort()).toEqual(['活跃用户', '订单数'])
    // 返回的是副本
    reopened.listSnippets()[0].tags.push('x')
    expect(reopened.listSnippets().some((s) => s.tags.includes('x'))).toBe(false)

    reopened.deleteSnippet(b.id)
    reopened.deleteSnippet('不存在的 id')
    expect(reopened.listSnippets().map((s) => s.id)).toEqual([a.id])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1)
    expect(() => reopened.saveSnippet({ id: b.id, name: 'x' })).toThrow('收藏不存在')
  })

  it('主进程保存时校验长度与必填', () => {
    const store = new AppStore(newDir(), identity)
    expect(() => store.saveSnippet({ name: ' ', sql: 'SELECT 1' })).toThrow('名称不能为空')
    expect(() => store.saveSnippet({ name: 'a', sql: '  ' })).toThrow('SQL 不能为空')
    expect(() => store.saveSnippet({ name: 'a'.repeat(MAX_SNIPPET_NAME + 1), sql: 'SELECT 1' })).toThrow(`${MAX_SNIPPET_NAME}`)
    expect(() => store.saveSnippet({ name: 'a', sql: 'x'.repeat(MAX_SNIPPET_SQL + 1) })).toThrow(`${MAX_SNIPPET_SQL}`)
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', tags: ['t'.repeat(MAX_SNIPPET_TAG + 1)] })).toThrow(`${MAX_SNIPPET_TAG}`)
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', tags: Array.from({ length: MAX_SNIPPET_TAGS + 1 }, (_, i) => `t${i}`) })).toThrow(
      `${MAX_SNIPPET_TAGS}`
    )
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', tags: [1 as unknown as string] })).toThrow('标签格式')
    // 刚好到上限可以保存
    const ok = store.saveSnippet({
      name: 'a'.repeat(MAX_SNIPPET_NAME),
      sql: 'x'.repeat(MAX_SNIPPET_SQL),
      tags: Array.from({ length: MAX_SNIPPET_TAGS }, (_, i) => `${i}`.padEnd(MAX_SNIPPET_TAG, 't'))
    })
    expect(ok.tags).toHaveLength(MAX_SNIPPET_TAGS)
    // 修改时同样校验，失败不改动原数据
    expect(() => store.saveSnippet({ id: ok.id, name: '' })).toThrow()
    expect(store.listSnippets()[0].name).toBe(ok.name)
    expect(store.listSnippets()).toHaveLength(1)
  })

  it('参数不是对象、连接 / 库绑定格式不对或超长时报错，且不改动已有数据', () => {
    const store = new AppStore(newDir(), identity)
    for (const bad of [null, undefined, 'x', 1, ['a']]) {
      expect(() => store.saveSnippet(bad as never)).toThrow('收藏参数格式不对')
    }
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', connectionId: 1 as unknown as string })).toThrow('连接格式不对')
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', database: { x: 1 } as unknown as string })).toThrow('数据库格式不对')
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', connectionId: 'c'.repeat(MAX_SNIPPET_BINDING + 1) })).toThrow(`${MAX_SNIPPET_BINDING}`)
    expect(() => store.saveSnippet({ name: 'a', sql: 'SELECT 1', database: 'd'.repeat(MAX_SNIPPET_BINDING + 1) })).toThrow(`${MAX_SNIPPET_BINDING}`)
    expect(store.listSnippets()).toEqual([])
    // 刚好到上限、null 和不传都可以
    const ok = store.saveSnippet({ name: 'a', sql: 'SELECT 1', connectionId: 'c'.repeat(MAX_SNIPPET_BINDING), database: null })
    expect(ok.connectionId).toHaveLength(MAX_SNIPPET_BINDING)
    expect(ok.database).toBeUndefined()
    // 修改时同样校验，失败不改动原数据
    expect(() => store.saveSnippet({ id: ok.id, name: 'b', database: false as unknown as string })).toThrow('数据库格式不对')
    expect(store.listSnippets()[0]).toEqual(ok)
  })

  it('连续修改按 id 单条生效，不会互相覆盖', () => {
    const store = new AppStore(newDir(), identity)
    const a = store.saveSnippet({ name: 'a', sql: 'SELECT 1' })
    const b = store.saveSnippet({ name: 'b', sql: 'SELECT 2' })
    store.saveSnippet({ id: a.id, name: 'a2' })
    store.saveSnippet({ id: b.id, tags: ['t'] })
    store.saveSnippet({ id: a.id, tags: ['x'] })
    const byId = Object.fromEntries(store.listSnippets().map((s) => [s.id, s]))
    expect(byId[a.id]).toMatchObject({ name: 'a2', tags: ['x'] })
    expect(byId[b.id]).toMatchObject({ name: 'b', tags: ['t'] })
  })

  it('删除连接时收藏保留', () => {
    const store = new AppStore(newDir(), identity)
    const conn = store.saveConnection({ name: 'x', type: 'sqlite', filePath: '/tmp/x.sqlite' })
    const s = store.saveSnippet({ name: 'a', sql: 'SELECT 1', connectionId: conn.id, database: 'main' })
    store.deleteConnection(conn.id)
    expect(store.listSnippets()).toEqual([s])
  })

  it('snippets.json 损坏时备份原文件后从空开始；结构不对的条目丢弃', () => {
    const cfg = newDir()
    mkdirSync(cfg, { recursive: true })
    const file = join(cfg, 'snippets.json')
    writeFileSync(file, '[{"id": "a", "name": "坏')
    const store = new AppStore(cfg, identity)
    expect(store.listSnippets()).toEqual([])
    expect(existsSync(file)).toBe(false)
    const backups = readdirSync(cfg).filter((f) => f.startsWith('snippets.json.corrupt-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(cfg, backups[0]), 'utf8')).toBe('[{"id": "a", "name": "坏')
    // 之后正常保存
    store.saveSnippet({ name: 'a', sql: 'SELECT 1' })
    expect(new AppStore(cfg, identity).listSnippets()).toHaveLength(1)

    // 顶层不是数组也按损坏处理
    const cfg2 = newDir()
    mkdirSync(cfg2, { recursive: true })
    writeFileSync(join(cfg2, 'snippets.json'), '{"a": 1}')
    expect(new AppStore(cfg2, identity).listSnippets()).toEqual([])
    expect(readdirSync(cfg2).some((f) => f.startsWith('snippets.json.corrupt-'))).toBe(true)

    // 条目级别：丢弃结构不对的和重复 id，保留合法的
    const cfg3 = newDir()
    mkdirSync(cfg3, { recursive: true })
    writeFileSync(
      join(cfg3, 'snippets.json'),
      JSON.stringify([
        { id: 'ok', name: '好的', sql: 'SELECT 1', tags: ['a'], createdAt: 1, updatedAt: 2, connectionId: 'c', database: 'd' },
        { id: 'ok', name: '重复', sql: 'SELECT 2', tags: [] },
        { id: 'no-sql', name: 'x' },
        { name: '没有 id', sql: 'SELECT 3' },
        { id: 'bad-tags', name: 'x', sql: 'SELECT 4', tags: 'a,b' },
        'string',
        null,
        { id: 'loose', name: 'n'.repeat(MAX_SNIPPET_NAME + 5), sql: 'SELECT 5', tags: ['t', 3, 'T', ' '] }
      ])
    )
    const s3 = new AppStore(cfg3, identity)
    const list = s3.listSnippets()
    expect(list.map((s) => s.id).sort()).toEqual(['loose', 'ok'])
    expect(list.find((s) => s.id === 'ok')).toEqual({ id: 'ok', name: '好的', sql: 'SELECT 1', tags: ['a'], createdAt: 1, updatedAt: 2, connectionId: 'c', database: 'd' })
    const loose = list.find((s) => s.id === 'loose')!
    expect(loose.name).toHaveLength(MAX_SNIPPET_NAME)
    expect(loose.tags).toEqual(['t'])
    // 条目级别的问题不触发整文件备份
    expect(readdirSync(cfg3).some((f) => f.includes('corrupt'))).toBe(false)
  })

  it('没有 snippets.json 的旧数据目录照常打开', () => {
    const cfg = newDir()
    mkdirSync(cfg, { recursive: true })
    writeFileSync(join(cfg, 'connections.json'), '[]')
    writeFileSync(join(cfg, 'settings.json'), '{}')
    const store = new AppStore(cfg, identity)
    expect(store.listSnippets()).toEqual([])
    expect(existsSync(join(cfg, 'snippets.json'))).toBe(false)
  })
})

// ---------------- 搜索与辅助函数 ----------------

describe('收藏的搜索匹配', () => {
  const s = { name: '订单日报', sql: 'SELECT date(created_at), COUNT(*) FROM Orders GROUP BY 1', tags: ['Report', '财务'] }

  it('关键字为空时全部匹配', () => {
    expect(snippetMatches(s, '')).toBe(true)
    expect(snippetMatches(s, '   ')).toBe(true)
  })

  it('不区分大小写，分别命中名称、标签、SQL', () => {
    expect(snippetMatches(s, '日报')).toBe(true)
    expect(snippetMatches(s, 'report')).toBe(true)
    expect(snippetMatches(s, 'REP')).toBe(true)
    expect(snippetMatches(s, '财务')).toBe(true)
    expect(snippetMatches(s, 'orders')).toBe(true)
    expect(snippetMatches(s, 'group by')).toBe(true)
    expect(snippetMatches(s, 'users')).toBe(false)
  })

  it('按空白分词，每个词都要命中（可以命中不同字段）', () => {
    expect(snippetMatches(s, '订单 report count')).toBe(true)
    expect(snippetMatches(s, '  订单\treport  ')).toBe(true)
    expect(snippetMatches(s, '订单 users')).toBe(false)
  })

  it('filterSnippets 保持原顺序', () => {
    const list = [
      { id: '1', name: 'a', sql: 'select 1', tags: [] },
      { id: '2', name: 'b', sql: 'select users', tags: ['x'] },
      { id: '3', name: 'users', sql: 'select 3', tags: [] }
    ]
    expect(filterSnippets(list, 'USERS').map((x) => x.id)).toEqual(['2', '3'])
    expect(filterSnippets(list, '').map((x) => x.id)).toEqual(['1', '2', '3'])
  })
})

describe('收藏的辅助函数', () => {
  it('parseTagText 支持中英文逗号、顿号和空白分隔', () => {
    expect(parseTagText(' 报表, 订单，财务、 周报  daily ')).toEqual(['报表', '订单', '财务', '周报', 'daily'])
    expect(parseTagText('   ')).toEqual([])
  })

  it('checkSnippetTags 去重时不区分大小写，保留第一次的写法', () => {
    expect(checkSnippetTags(['Report', 'report', ' REPORT ', 'b'])).toEqual(['Report', 'b'])
    expect(checkSnippetTags(undefined)).toEqual([])
  })

  it('defaultSnippetName 取第一行非空内容并去掉注释符号', () => {
    expect(defaultSnippetName('\n-- 最近订单\nSELECT 1')).toBe('最近订单')
    expect(defaultSnippetName('SELECT   *\nFROM t')).toBe('SELECT *')
    expect(defaultSnippetName('x'.repeat(60))).toBe('x'.repeat(40) + '…')
  })

  it('normalizeStoredSnippet 缺 updatedAt 时取 createdAt', () => {
    expect(normalizeStoredSnippet({ id: 'a', name: 'n', sql: 's', createdAt: 5 })).toEqual({ id: 'a', name: 'n', sql: 's', tags: [], createdAt: 5, updatedAt: 5 })
    expect(normalizeStoredSnippet([])).toBeNull()
  })
})
