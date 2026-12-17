import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { AppStore } from '../src/main/store'
import { applyConnectionImport, parseConnectionsYaml, parseImportFile } from '../src/main/connImport'
import { connectionsToYaml, contractHome, defaultExportFileName } from '../src/main/connExport'
import type { ConnectionInput } from '../src/shared/types'

const identity = { encrypt: (s: string) => s, decrypt: (s: string) => s }
const dir = mkdtempSync(join(tmpdir(), 'dbtools-connexport-'))
let n = 0
const newStore = () => new AppStore(join(dir, `cfg-${++n}`), identity)
const home = homedir()

/** 覆盖各种类型和字段的连接；密码里放了 YAML 里容易出问题的字符 */
const SAMPLES: ConnectionInput[] = [
  { name: '订单库', type: 'mysql', host: '10.0.0.12', port: 3306, user: 'app', password: '0123', database: 'orders', env: 'test', color: '#30a46c' },
  {
    name: '报表库（生产）',
    type: 'postgres',
    host: 'pg.internal',
    user: 'report',
    password: ' a: #b \'c" ~ null\n第二行 ',
    database: 'report',
    ssl: true,
    env: 'prod',
    readonly: true,
    ssh: { enabled: true, host: 'jump.example.com', port: 2222, user: 'deploy', authMode: 'key', privateKeyPath: join(home, '.ssh/id_ed25519'), passphrase: 'true' }
  },
  // 生产环境但可写：导出时必须显式写 readonly: false，否则导入后变成只读
  { name: '生产可写', type: 'mysql', host: 'db.prod', user: 'root', password: 'null', env: 'prod', readonly: false, ssh: { enabled: true, host: 'bastion', user: 'ops', authMode: 'password', password: '~' } },
  // 未启用的 SSH 配置也要保留下来
  { name: '暂不走跳板机', type: 'doris', host: 'doris.internal', port: 9030, user: 'u', ssh: { enabled: false, host: 'jump', user: 'ops', authMode: 'agent' } },
  { name: '本地示例', type: 'sqlite', filePath: join(home, 'data/sample.sqlite') },
  { name: '外部文件', type: 'sqlite', filePath: '/var/data/x.sqlite' },
  { name: '日志检索', type: 'elasticsearch', host: 'https://es.internal:9200/prefix', authMode: 'apikey', password: 'api-key==' },
  { name: '缓存', type: 'redis', host: '127.0.0.1', port: 6379, password: 'r', database: '2' },
  { name: '缓存集群', type: 'redis', redisMode: 'cluster', nodes: ['10.0.1.1:7000', '10.0.1.2:7000'], password: 'c', natMap: ['10.0.1.1:7000=127.0.0.1:17000'] },
  { name: '哨兵', type: 'redis', redisMode: 'sentinel', sentinels: ['s1:26379', 's2:26379'], masterName: 'mymaster', password: 'm', sentinelPassword: 'sp' },
  { name: 'SelectDB', type: 'selectdb', host: 'sd', user: 'admin' }
]

/** 存进一个空 store，再读出完整配置（与 IPC 导出时读到的一致） */
function seed(): { store: AppStore; configs: Array<ConnectionInput & { id: string }> } {
  const store = newStore()
  for (const c of SAMPLES) store.saveConnection(structuredClone(c))
  return { store, configs: store.listConnections().map((c) => store.getConnectionConfig(c.id)) }
}

/** 比较用：去掉 id，readonly 未设置视为 false */
const normalize = (c: ConnectionInput): ConnectionInput => {
  const rest = structuredClone(c)
  delete rest.id
  rest.readonly = !!rest.readonly
  if (!rest.password) delete rest.password
  for (const k of Object.keys(rest) as (keyof ConnectionInput)[]) if (rest[k] === undefined) delete rest[k]
  // 导入时启用的 SSH 没写端口会补成 22，与未设置等价
  if (rest.ssh?.enabled && !rest.ssh.port) rest.ssh.port = 22
  if (rest.ssh) for (const k of Object.keys(rest.ssh) as (keyof typeof rest.ssh)[]) if (rest.ssh[k] === undefined) delete rest.ssh[k]
  return rest
}

describe('导出连接', () => {
  it('含密码导出后再导入，所有连接原样还原', () => {
    const { configs } = seed()
    const text = connectionsToYaml(configs, { includePasswords: true })
    const { source, candidates } = parseImportFile(defaultExportFileName(), text)
    expect(source).toBe('yaml')
    expect(candidates.map((c) => [c.input.name, c.errors, c.warnings])).toEqual(configs.map((c) => [c.name, [], []]))

    const target = newStore()
    const r = applyConnectionImport(target, candidates, candidates.map((_, i) => i), 'skip')
    expect(r.created).toEqual(configs.map((c) => c.name))
    const restored = target.listConnections().map((c) => normalize(target.getConnectionConfig(c.id)))
    expect(restored).toEqual(configs.map(normalize))
  })

  it('不含密码：文件里没有任何密码字段，导入预览显示无密码，其余字段照常还原', () => {
    const { configs } = seed()
    const text = connectionsToYaml(configs, { includePasswords: false })
    for (const secret of ['0123', 'api-key==', 'sp', 'passphrase', 'sentinel_password', 'password']) expect(text).not.toMatch(new RegExp(`^\\s*-?\\s*${secret}:`, 'm'))
    expect(text).toContain('不含密码')
    const candidates = parseConnectionsYaml(text)
    expect(candidates.every((c) => c.errors.length === 0 && !c.input.password && !c.input.sentinelPassword && !c.input.ssh?.password && !c.input.ssh?.passphrase)).toBe(true)

    const target = newStore()
    applyConnectionImport(target, candidates, candidates.map((_, i) => i), 'skip')
    const strip = (c: ConnectionInput) => {
      const o = normalize(c)
      delete o.password
      delete o.sentinelPassword
      if (o.ssh) {
        delete o.ssh.password
        delete o.ssh.passphrase
      }
      return o
    }
    expect(target.listConnections().map((c) => strip(target.getConnectionConfig(c.id)))).toEqual(configs.map(strip))
  })

  it('不含密码导出后按「覆盖」导回原机器：已保存的密码不丢', () => {
    const { store, configs } = seed()
    const candidates = parseConnectionsYaml(connectionsToYaml(configs, { includePasswords: false }))
    const r = applyConnectionImport(store, candidates, candidates.map((_, i) => i), 'overwrite')
    expect(r.updated).toHaveLength(configs.length)
    expect(store.listConnections().map((c) => normalize(store.getConnectionConfig(c.id)))).toEqual(configs.map(normalize))
  })

  it('字段写法：与导入模板一致，主目录写成 ~，生产可写显式 readonly: false，未启用的 SSH 写 enabled: false', () => {
    const { configs } = seed()
    const doc = parseYaml(connectionsToYaml(configs, { includePasswords: true, now: new Date(2026, 11, 16, 9, 5) })) as { connections: Record<string, unknown>[] }
    const byName = Object.fromEntries(doc.connections.map((c) => [c.name, c]))
    expect(byName['本地示例']).toEqual({ name: '本地示例', type: 'sqlite', file: '~/data/sample.sqlite' })
    expect(byName['外部文件']).toMatchObject({ file: '/var/data/x.sqlite' })
    expect(byName['报表库（生产）']).toMatchObject({ readonly: true, ssl: true, ssh: { host: 'jump.example.com', port: 2222, auth: 'key', private_key: '~/.ssh/id_ed25519', passphrase: 'true' } })
    expect(byName['生产可写']).toMatchObject({ env: 'prod', readonly: false })
    expect(byName['订单库']).not.toHaveProperty('readonly')
    expect(byName['暂不走跳板机']).toMatchObject({ ssh: { enabled: false, host: 'jump', auth: 'agent' } })
    expect(byName['缓存集群']).toEqual({ name: '缓存集群', type: 'redis', redis_mode: 'cluster', nodes: ['10.0.1.1:7000', '10.0.1.2:7000'], password: 'c', nat_map: ['10.0.1.1:7000=127.0.0.1:17000'] })
    expect(byName['哨兵']).toMatchObject({ redis_mode: 'sentinel', master_name: 'mymaster', sentinel_password: 'sp' })
    expect(byName['日志检索']).toMatchObject({ auth_mode: 'apikey' })
  })

  it('文件头和默认文件名', () => {
    const text = connectionsToYaml([], { includePasswords: true, now: new Date(2026, 11, 16, 9, 5) })
    expect(text).toContain('# 导出时间：2026-12-16 09:05，共 0 个连接，包含密码明文')
    expect(defaultExportFileName(new Date(2026, 0, 2))).toBe('connections-20260102.yaml')
  })

  it('contractHome 只替换完整的主目录前缀', () => {
    expect(contractHome('/Users/a/x.db', '/Users/a')).toBe('~/x.db')
    expect(contractHome('/Users/a', '/Users/a/')).toBe('~')
    expect(contractHome('/Users/ab/x.db', '/Users/a')).toBe('/Users/ab/x.db')
    expect(contractHome('/x.db', '/')).toBe('/x.db')
  })
})
