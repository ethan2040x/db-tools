import { describe, expect, it } from 'vitest'
import { createCipheriv } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppStore } from '../src/main/store'
import {
  CONNECTIONS_YAML_TEMPLATE,
  applyConnectionImport,
  decryptNavicatPassword,
  parseConnectionsYaml,
  parseImportFile,
  parseNavicatNcx,
  toPreviewItems,
  uniqueName
} from '../src/main/connImport'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-connimport-'))
let n = 0
const newStore = () => new AppStore(join(dir, `cfg-${++n}`), identity)

/** 按 Navicat 12+ 的格式加密（测试里构造 .ncx 用） */
const navicatEncrypt = (s: string) => {
  const c = createCipheriv('aes-128-cbc', Buffer.from('libcckeylibcckey'), Buffer.from('libcciv libcciv '))
  return Buffer.concat([c.update(s, 'utf8'), c.final()]).toString('hex').toUpperCase()
}

describe('YAML 连接文件', () => {
  it('connections + defaults：默认值合并、类型和环境别名、生产默认只读、密码原样保留', () => {
    const items = parseConnectionsYaml(`
defaults:
  env: test
  ssh:
    host: jump.example.com
    user: deploy
connections:
  - name: 订单库
    type: MariaDB
    host: 10.0.0.12
    port: 3306
    user: app
    password: 0123
    database: orders
    ssh:
      auth: key
      private_key: ~/.ssh/id_ed25519
      UserName: deploy2
  - name: 报表库
    type: postgresql
    host: pg.internal
    Environment: production
    color: 红
    ssh:
      enabled: false
`)
    expect(items.map((i) => i.errors)).toEqual([[], []])
    const [a, b] = items.map((i) => i.input)
    expect(a).toMatchObject({ name: '订单库', type: 'mysql', host: '10.0.0.12', port: 3306, user: 'app', password: '0123', database: 'orders', env: 'test', readonly: false })
    expect(a.ssh).toMatchObject({ enabled: true, host: 'jump.example.com', port: 22, user: 'deploy2', authMode: 'key', privateKeyPath: join(homedir(), '.ssh/id_ed25519') })
    expect(b).toMatchObject({ name: '报表库', type: 'postgres', env: 'prod', readonly: true, color: '#e5484d' })
    expect(b.ssh?.enabled).toBe(false)
  })

  it('顶层直接是列表；锚点与 <<: 合并；字段名大小写与下划线写法都认', () => {
    const items = parseConnectionsYaml(`
- &base
  type: redis
  host: cache-1
  Password: "p@ss: #1"
  readOnly: yes
- <<: *base
  name: cache-2
  host: cache-2
- name: cluster
  type: redis
  redis_mode: cluster
  nodes: 10.0.0.1:7000, 10.0.0.2:7000
`)
    expect(items.every((i) => i.errors.length === 0)).toBe(true)
    expect(items[0].input).toMatchObject({ name: 'cache-1', type: 'redis', host: 'cache-1', password: 'p@ss: #1', readonly: true })
    expect(items[1].input).toMatchObject({ name: 'cache-2', host: 'cache-2', password: 'p@ss: #1', readonly: true })
    expect(items[2].input).toMatchObject({ name: 'cluster', redisMode: 'cluster', nodes: ['10.0.0.1:7000', '10.0.0.2:7000'] })
  })

  it('缺字段或取值不对时报错，未识别的字段给提示', () => {
    const items = parseConnectionsYaml(`
connections:
  - name: 无类型
    host: a
  - name: 不支持
    type: oracle
    host: b
  - name: 无地址
    type: mysql
  - name: 无文件
    type: sqlite
  - name: 端口错
    type: mysql
    host: c
    port: 70000
  - name: 哨兵
    type: redis
    redis_mode: sentinel
  - name: 跳板机缺用户
    type: postgres
    host: d
    ssh:
      host: jump
  - name: 多余字段
    type: mysql
    host: e
    group: 订单
  - name: 多余字段
    type: mysql
    host: f
`)
    const errs = items.map((i) => i.errors.join(' | '))
    expect(errs[0]).toMatch(/缺少类型/)
    expect(errs[1]).toMatch(/不支持的类型「oracle」/)
    expect(errs[2]).toMatch(/缺少主机地址/)
    expect(errs[3]).toMatch(/缺少数据库文件路径/)
    expect(errs[4]).toMatch(/port 应为 1–65535/)
    expect(errs[5]).toMatch(/哨兵地址.*主节点名称|主节点名称/)
    expect(errs[6]).toMatch(/SSH 缺少用户名/)
    expect(errs[7]).toBe('')
    expect(items[7].warnings.join()).toMatch(/未识别的字段.*group/)
    expect(errs[8]).toMatch(/与文件中第 8 项重名/)
  })

  it('没有名称时按地址起名；SQLite 展开 ~ 并忽略 SSH', () => {
    const [a, b] = parseConnectionsYaml(`
- type: mysql
  host: 10.1.1.1
  port: 3307
- type: sqlite
  file: ~/data/x.sqlite
  ssh:
    host: jump
    user: u
`)
    expect(a.input.name).toBe('10.1.1.1:3307')
    expect(b.input).toMatchObject({ name: 'x.sqlite', filePath: join(homedir(), 'data/x.sqlite') })
    expect(b.input.ssh).toBeUndefined()
    expect(b.warnings.join()).toMatch(/已忽略 SSH/)
  })

  it('格式错误、没有列表时给出可读的错误', () => {
    expect(() => parseConnectionsYaml('connections:\n  - name: a\n   type: mysql')).toThrow(/YAML 格式有误/)
    expect(() => parseConnectionsYaml('foo: 1')).toThrow(/没有找到连接列表/)
    expect(() => parseConnectionsYaml('connections: []')).toThrow(/列表是空的/)
  })

  it('模板文件本身可以直接导入', () => {
    const items = parseConnectionsYaml(CONNECTIONS_YAML_TEMPLATE)
    expect(items).toHaveLength(5)
    expect(items.flatMap((i) => i.errors)).toEqual([])
    expect(items.flatMap((i) => i.warnings)).toEqual([])
    expect(items.map((i) => i.input.type)).toEqual(['mysql', 'postgres', 'sqlite', 'elasticsearch', 'redis'])
    expect(items[3].input.authMode).toBe('apikey')
  })
})

describe('Navicat 迁移（.ncx）', () => {
  it('Navicat 12+ 的密码格式：公开测试向量能解开；旧格式和非法内容返回 null', () => {
    expect(decryptNavicatPassword('B75D320B6211468D63EB3B67C9E85933')).toBe('This is a test')
    expect(decryptNavicatPassword(navicatEncrypt('中文密码!@#'))).toBe('中文密码!@#')
    expect(decryptNavicatPassword('')).toBe('')
    expect(decryptNavicatPassword('XYZ')).toBeNull()
    expect(decryptNavicatPassword('0123456789ABCDEF0123456789ABCDEF')).toBeNull()
  })

  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<Connections Ver="1.5">
  <Connection ConnectionName="订单 &amp; 支付" ProjectUUID="" ConnType="MYSQL" Host="10.0.0.5" Port="3306" Database="" UserName="root" Password="${navicatEncrypt('r00t')}" SavePassword="true" SSL="false" SSH="true" SSH_Host="jump.example.com" SSH_Port="2222" SSH_UserName="ops" SSH_AuthenMethod="PASSWORD" SSH_Password="${navicatEncrypt('jump-pw')}" SSH_SavePassword="true" SSH_PrivateKey="" SSH_Passphrase="" HTTP="false"/>
  <Connection ConnectionName="pg-report" ConnType="POSTGRESQL" Host="pg.internal" Port="5432" Database="report" UserName="reader" Password="" SavePassword="true" SSL="true" SSL_CACert="/tmp/ca.pem" SSH="true" SSH_Host="bastion" SSH_Port="22" SSH_UserName="me" SSH_AuthenMethod="PUBLICKEY" SSH_PrivateKey="/Users/me/.ssh/id_rsa" SSH_Passphrase="${navicatEncrypt('kp')}" />
  <Connection ConnectionName="本地文件" ConnType="SQLITE" DatabaseFileName="/data/app.db" Port="0" />
  <Connection ConnectionName="老 Oracle" ConnType="ORACLE" Host="ora" Port="1521" />
  <Connection ConnectionName="旧版密码" ConnType="MARIADB" Host="m" Port="3306" UserName="u" Password="0123456789ABCDEF0123456789ABCDEF" SavePassword="true" SSH="false" />
</Connections>`

  it('映射类型、地址、账号、SSH（密码 / 私钥）和密码；不支持的类型和解不开的密码给出说明', () => {
    const items = parseNavicatNcx(ncx)
    expect(items).toHaveLength(5)
    const [mysql, pg, lite, ora, old] = items
    expect(mysql.errors).toEqual([])
    expect(mysql.input).toMatchObject({ name: '订单 & 支付', type: 'mysql', host: '10.0.0.5', port: 3306, user: 'root', password: 'r00t' })
    expect(mysql.input.ssh).toMatchObject({ enabled: true, host: 'jump.example.com', port: 2222, user: 'ops', authMode: 'password', password: 'jump-pw' })
    expect(pg.input).toMatchObject({ type: 'postgres', database: 'report', user: 'reader', ssl: true })
    expect(pg.input.password).toBeUndefined()
    expect(pg.input.ssh).toMatchObject({ authMode: 'key', privateKeyPath: '/Users/me/.ssh/id_rsa', passphrase: 'kp' })
    expect(pg.warnings.join()).toMatch(/SSL 证书/)
    expect(lite.input).toMatchObject({ type: 'sqlite', filePath: '/data/app.db' })
    expect(lite.input.port).toBeUndefined()
    expect(ora.errors).toEqual(['暂不支持 Oracle 连接'])
    expect(old.errors).toEqual([])
    expect(old.input.password).toBeUndefined()
    expect(old.warnings.join()).toMatch(/无法解密/)
  })

  it('按扩展名或内容识别来源；不是 .ncx 时报错', () => {
    expect(parseImportFile('a.ncx', ncx).source).toBe('navicat')
    expect(parseImportFile('export.xml', ncx).source).toBe('navicat')
    expect(parseImportFile('a.yaml', '- type: mysql\n  host: h').source).toBe('yaml')
    expect(() => parseNavicatNcx('<foo/>')).toThrow(/不是 Navicat 导出的连接文件/)
    expect(() => parseNavicatNcx('<Connections Ver="1.5"></Connections>')).toThrow(/没有连接/)
  })
})

describe('预览与导入', () => {
  it('预览不含任何密码明文，标出已有同名连接', () => {
    const store = newStore()
    const existing = store.saveConnection({ name: '订单 & 支付', type: 'mysql', host: 'old' })
    const items = toPreviewItems(parseNavicatNcx(`<Connections><Connection ConnectionName="订单 &amp; 支付" ConnType="MYSQL" Host="h" Port="3306" UserName="u" Password="${navicatEncrypt('top-secret')}" SSH="true" SSH_Host="j" SSH_UserName="s" SSH_AuthenMethod="PASSWORD" SSH_Password="${navicatEncrypt('ssh-secret')}"/></Connections>`), store.listConnections())
    const json = JSON.stringify(items)
    expect(json).not.toContain('top-secret')
    expect(json).not.toContain('ssh-secret')
    expect(items[0]).toMatchObject({ hasPassword: true, ssh: 's@j', existingId: existing.id, target: 'h:3306' })
  })

  it('新增；同名时跳过 / 覆盖（文件没写密码则保留原密码）/ 改名；有错误的项不导入', () => {
    const store = newStore()
    const old = store.saveConnection({ name: 'a', type: 'mysql', host: 'old-host', user: 'u', password: 'keep-me' })
    const cands = parseConnectionsYaml(`
- name: a
  type: mysql
  host: new-host
- name: b
  type: postgres
  host: pg
  password: pw
- name: bad
  type: nope
`)
    // 跳过
    let r = applyConnectionImport(store, cands, [0, 1, 2], 'skip')
    expect(r.created).toEqual(['b'])
    expect(r.skipped.map((s) => s.name)).toEqual(['a', 'bad'])
    expect(store.getConnectionConfig(old.id).host).toBe('old-host')
    expect(store.getConnectionConfig(store.listConnections().find((c) => c.name === 'b')!.id).password).toBe('pw')

    // 覆盖：地址更新，密码保留
    r = applyConnectionImport(store, cands, [0], 'overwrite')
    expect(r).toMatchObject({ created: [], updated: ['a'], updatedIds: [old.id] })
    expect(store.getConnectionConfig(old.id)).toMatchObject({ host: 'new-host', password: 'keep-me' })
    expect(store.listConnections()).toHaveLength(2)

    // 改名
    r = applyConnectionImport(store, cands, [0, 1], 'rename')
    expect(r.created).toEqual(['a (2)', 'b (2)'])
    expect(store.listConnections().map((c) => c.name).sort()).toEqual(['a', 'a (2)', 'b', 'b (2)'])
    // 新连接不继承任何密码
    expect(store.getConnectionConfig(store.listConnections().find((c) => c.name === 'a (2)')!.id).password).toBeFalsy()
  })

  it('uniqueName 依次编号', () => {
    expect(uniqueName('x', new Set())).toBe('x')
    expect(uniqueName('x', new Set(['x', 'x (2)']))).toBe('x (3)')
  })
})
