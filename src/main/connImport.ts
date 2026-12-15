// 批量导入连接：解析自定义 YAML 文件或 Navicat 导出的 .ncx 文件，得到待导入的连接（含密码明文，只留在主进程）
import { createDecipheriv } from 'node:crypto'
import { homedir } from 'node:os'
import { parse as parseYaml } from 'yaml'
import {
  CONNECTION_COLORS,
  CONNECTION_ENVS,
  DB_TYPES,
  DB_TYPE_LABEL,
  SSH_DEFAULT_PORT,
  redisModeOf,
  type ConnectionEnv,
  type ConnectionImportConflict,
  type ConnectionImportItem,
  type ConnectionImportResult,
  type ConnectionInfo,
  type ConnectionInput,
  type DbType,
  type RedisMode,
  type SshAuthMode,
  type SshInput
} from '@shared/types'

/** 解析出的一项：input 带密码明文，不能发给渲染进程 */
export interface ImportCandidate {
  input: ConnectionInput
  errors: string[]
  warnings: string[]
}

/** 导入文件的大小上限：连接配置不会很大，超过多半是选错了文件 */
export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024

// ---------------- 通用取值 ----------------

/** 字段名规范化：忽略大小写、下划线、连字符和空格（password_env、passwordEnv 视为同一个） */
const norm = (k: string) => k.toLowerCase().replace(/[_\-\s]/g, '')

type Raw = Record<string, unknown>

const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * 字段名规范化；给了别名表时，别名统一换成该字段的第一个名字。
 * 这样 defaults 里写 env、连接里写 environment 时，连接里的值能正确覆盖默认值。
 */
function normalizeKeys(o: Raw, aliases?: Record<string, string[]>): Raw {
  const canonical = new Map<string, string>()
  for (const names of Object.values(aliases ?? {})) for (const n of names) canonical.set(n, names[0])
  const out: Raw = {}
  for (const [k, v] of Object.entries(o)) {
    const key = norm(k)
    out[canonical.get(key) ?? key] = v
  }
  return out
}

class Reader {
  readonly used = new Set<string>()
  constructor(
    private readonly o: Raw,
    private readonly errors: string[],
    private readonly prefix = ''
  ) {}

  /** 取第一个出现的别名对应的值 */
  raw(...keys: string[]): unknown {
    for (const k of keys) {
      if (k in this.o) {
        this.used.add(k)
        return this.o[k]
      }
    }
    return undefined
  }

  /** 文本：去掉首尾空白，空串视为未填 */
  str(...keys: string[]): string | undefined {
    const v = this.raw(...keys)
    if (v == null) return undefined
    if (typeof v !== 'string') {
      this.errors.push(`${this.prefix}${keys[0]} 应为文本`)
      return undefined
    }
    return v.trim() || undefined
  }

  /** 密码类字段：原样保留（不去空白），空串视为未填 */
  secret(...keys: string[]): string | undefined {
    const v = this.raw(...keys)
    if (v == null) return undefined
    if (typeof v !== 'string') {
      this.errors.push(`${this.prefix}${keys[0]} 应为文本`)
      return undefined
    }
    return v === '' ? undefined : v
  }

  bool(...keys: string[]): boolean | undefined {
    const v = this.str(...keys)
    if (v === undefined) return undefined
    const s = v.toLowerCase()
    if (['true', 'yes', 'on', '1', '是'].includes(s)) return true
    if (['false', 'no', 'off', '0', '否'].includes(s)) return false
    this.errors.push(`${this.prefix}${keys[0]} 应为 true 或 false，实际为「${v}」`)
    return undefined
  }

  port(...keys: string[]): number | undefined {
    const v = this.str(...keys)
    if (v === undefined) return undefined
    const n = Number(v)
    if (!/^\d+$/.test(v) || n < 1 || n > 65535) {
      this.errors.push(`${this.prefix}${keys[0]} 应为 1–65535 的整数，实际为「${v}」`)
      return undefined
    }
    return n
  }

  /** 列表：YAML 数组，或用逗号 / 换行分隔的一段文本 */
  list(...keys: string[]): string[] | undefined {
    const v = this.raw(...keys)
    if (v == null) return undefined
    const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : null
    if (!items || items.some((x) => x != null && typeof x !== 'string')) {
      this.errors.push(`${this.prefix}${keys[0]} 应为列表`)
      return undefined
    }
    const out = items.map((x) => String(x ?? '').trim()).filter(Boolean)
    return out.length ? out : undefined
  }

  unknown(): string[] {
    return Object.keys(this.o).filter((k) => !this.used.has(k))
  }
}

const TYPE_ALIASES: Record<string, DbType> = {
  mysql: 'mysql',
  mariadb: 'mysql',
  tidb: 'mysql',
  postgres: 'postgres',
  postgresql: 'postgres',
  pg: 'postgres',
  pgsql: 'postgres',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  doris: 'doris',
  selectdb: 'selectdb',
  elasticsearch: 'elasticsearch',
  elastic: 'elasticsearch',
  es: 'elasticsearch',
  redis: 'redis'
}

const ENV_ALIASES: Record<string, ConnectionEnv> = {
  dev: 'dev',
  development: 'dev',
  开发: 'dev',
  test: 'test',
  testing: 'test',
  qa: 'test',
  测试: 'test',
  staging: 'staging',
  stage: 'staging',
  pre: 'staging',
  uat: 'staging',
  预发: 'staging',
  prod: 'prod',
  production: 'prod',
  生产: 'prod'
}

const SSH_AUTH_ALIASES: Record<string, SshAuthMode> = {
  password: 'password',
  key: 'key',
  publickey: 'key',
  privatekey: 'key',
  agent: 'agent',
  sshagent: 'agent'
}

/** 展开路径开头的 ~ */
export function expandHome(p: string | undefined, home = homedir()): string | undefined {
  if (!p) return p
  return p === '~' ? home : p.startsWith('~/') ? `${home}${p.slice(1)}` : p
}

/** 与连接对话框一致的默认名称 */
export function defaultConnectionName(c: ConnectionInput): string {
  if (c.type === 'sqlite') return c.filePath?.split('/').pop() || 'SQLite'
  const mode = redisModeOf(c)
  if (c.type === 'redis' && mode === 'cluster') return c.nodes?.[0] ?? 'Redis Cluster'
  if (c.type === 'redis' && mode === 'sentinel') return c.masterName || 'Redis Sentinel'
  return c.host ? `${c.host}${c.port ? `:${c.port}` : ''}` : DB_TYPE_LABEL[c.type]
}

/** 必填项检查：缺了就不能导入（与连接对话框、驱动的要求一致） */
function checkRequired(c: ConnectionInput, errors: string[], warnings: string[]): void {
  if (c.type === 'sqlite') {
    if (!c.filePath) errors.push('SQLite 连接缺少数据库文件路径（file）')
    if (c.ssh?.enabled) {
      warnings.push('SQLite 是本机文件，已忽略 SSH 配置')
      c.ssh = undefined
    }
    return
  }
  const mode = redisModeOf(c)
  if (c.type === 'redis' && mode === 'cluster') {
    if (!c.nodes?.length) errors.push('Redis Cluster 缺少种子节点（nodes）')
  } else if (c.type === 'redis' && mode === 'sentinel') {
    if (!c.sentinels?.length) errors.push('Redis Sentinel 缺少哨兵地址（sentinels）')
    if (!c.masterName) errors.push('Redis Sentinel 缺少主节点名称（master_name）')
  } else if (!c.host) errors.push('缺少主机地址（host）')
  if (c.ssh?.enabled) {
    if (c.type === 'redis' && mode !== 'standalone') {
      warnings.push(`Redis ${mode === 'cluster' ? 'Cluster' : 'Sentinel'} 不支持 SSH 隧道，已保留跳板机信息但不启用`)
      c.ssh.enabled = false
    } else {
      if (!c.ssh.host) errors.push('SSH 缺少跳板机地址（ssh.host）')
      if (!c.ssh.user) errors.push('SSH 缺少用户名（ssh.user）')
      if (c.ssh.authMode === 'key' && !c.ssh.privateKeyPath) errors.push('SSH 使用私钥认证，但缺少私钥文件路径（ssh.private_key）')
    }
  }
}

// ---------------- YAML ----------------

const CONNECTION_KEYS = {
  name: ['name', 'title', 'label'],
  type: ['type', 'dbtype', 'kind'],
  host: ['host', 'hostname', 'address'],
  port: ['port'],
  user: ['user', 'username', 'login'],
  password: ['password', 'pass', 'pwd'],
  database: ['database', 'db', 'dbname', 'initialdatabase'],
  filePath: ['file', 'filepath', 'path', 'databasefile'],
  ssl: ['ssl', 'tls'],
  authMode: ['authmode', 'auth'],
  env: ['env', 'environment'],
  color: ['color', 'colour'],
  readonly: ['readonly'],
  ssh: ['ssh'],
  redisMode: ['redismode', 'mode'],
  nodes: ['nodes'],
  sentinels: ['sentinels'],
  masterName: ['mastername', 'master'],
  sentinelPassword: ['sentinelpassword'],
  natMap: ['natmap']
}

const SSH_KEYS = {
  enabled: ['enabled', 'enable'],
  auth: ['auth', 'authmode', 'method'],
  host: ['host', 'hostname', 'address'],
  port: ['port'],
  user: ['user', 'username', 'login'],
  password: ['password', 'pass', 'pwd'],
  privateKey: ['privatekey', 'privatekeypath', 'key', 'keyfile', 'identityfile'],
  passphrase: ['passphrase']
}

function readSsh(v: unknown, errors: string[], warnings: string[]): SshInput | undefined {
  if (v == null) return undefined
  if (!isObj(v)) {
    errors.push('ssh 应为一组键值（host、user、auth 等）')
    return undefined
  }
  const r = new Reader(normalizeKeys(v, SSH_KEYS), errors, 'ssh.')
  const enabled = r.bool(...SSH_KEYS.enabled)
  const authText = r.str(...SSH_KEYS.auth)
  const password = r.secret(...SSH_KEYS.password)
  const privateKeyPath = expandHome(r.str(...SSH_KEYS.privateKey))
  const passphrase = r.secret(...SSH_KEYS.passphrase)
  let authMode: SshAuthMode
  if (authText) {
    const a = SSH_AUTH_ALIASES[norm(authText)]
    if (!a) errors.push(`ssh.auth 只能是 password、key 或 agent，实际为「${authText}」`)
    authMode = a ?? 'password'
  } else authMode = privateKeyPath ? 'key' : password ? 'password' : 'agent'
  const ssh: SshInput = {
    enabled: enabled ?? true,
    host: r.str(...SSH_KEYS.host) ?? '',
    port: r.port(...SSH_KEYS.port),
    user: r.str(...SSH_KEYS.user) ?? '',
    authMode,
    privateKeyPath: authMode === 'key' ? privateKeyPath : undefined,
    password: authMode === 'password' ? password : undefined,
    passphrase: authMode === 'key' ? passphrase : undefined
  }
  const unknown = r.unknown()
  if (unknown.length) warnings.push(`ssh 下有未识别的字段，已忽略：${unknown.join('、')}`)
  return ssh
}

/** 把 YAML 里的一项转成连接；defaults 里的字段作为每一项的默认值（ssh 按字段合并） */
function fromYamlItem(raw: unknown, defaults: Raw): ImportCandidate {
  const errors: string[] = []
  const warnings: string[] = []
  if (!isObj(raw)) {
    return { input: { name: '', type: 'mysql' }, errors: ['应为一组键值（name、type、host 等）'], warnings }
  }
  const item = normalizeKeys(raw, CONNECTION_KEYS)
  const merged: Raw = { ...defaults, ...item }
  if (isObj(defaults.ssh) && isObj(item.ssh)) merged.ssh = { ...normalizeKeys(defaults.ssh, SSH_KEYS), ...normalizeKeys(item.ssh, SSH_KEYS) }
  const r = new Reader(merged, errors)

  const typeText = r.str(...CONNECTION_KEYS.type)
  let type: DbType | undefined
  if (!typeText) errors.push(`缺少类型（type），可选：${DB_TYPES.join('、')}`)
  else {
    type = TYPE_ALIASES[norm(typeText)]
    if (!type) errors.push(`不支持的类型「${typeText}」，可选：${DB_TYPES.join('、')}`)
  }
  const envText = r.str(...CONNECTION_KEYS.env)
  let env: ConnectionEnv | undefined
  if (envText) {
    env = ENV_ALIASES[norm(envText)]
    if (!env) errors.push(`环境（env）只能是 ${CONNECTION_ENVS.join('、')}，实际为「${envText}」`)
  }
  const colorText = r.str(...CONNECTION_KEYS.color)
  let color: string | undefined
  if (colorText) {
    color = CONNECTION_COLORS.find((c) => c.value.toLowerCase() === colorText.toLowerCase() || c.label === colorText)?.value
    if (!color) warnings.push(`颜色「${colorText}」不在预设色板中，已忽略（可用：${CONNECTION_COLORS.map((c) => `${c.label} ${c.value}`).join('、')}）`)
  }
  const redisText = r.str(...CONNECTION_KEYS.redisMode)
  let redisMode: RedisMode | undefined
  if (redisText) {
    const m = norm(redisText)
    redisMode = m === 'cluster' ? 'cluster' : m === 'sentinel' ? 'sentinel' : m === 'standalone' || m === 'single' ? 'standalone' : undefined
    if (!redisMode) errors.push(`Redis 模式（redis_mode）只能是 standalone、cluster 或 sentinel，实际为「${redisText}」`)
  }
  const authText = r.str(...CONNECTION_KEYS.authMode)
  let authMode: 'basic' | 'apikey' | undefined
  if (authText) {
    const a = norm(authText)
    authMode = a === 'basic' ? 'basic' : a === 'apikey' ? 'apikey' : undefined
    if (!authMode) errors.push(`Elasticsearch 认证方式（auth_mode）只能是 basic 或 apikey，实际为「${authText}」`)
  }

  const t: DbType = type ?? 'mysql'
  const readonly = r.bool(...CONNECTION_KEYS.readonly)
  const input: ConnectionInput = {
    name: r.str(...CONNECTION_KEYS.name) ?? '',
    type: t,
    host: t === 'sqlite' ? undefined : r.str(...CONNECTION_KEYS.host),
    port: r.port(...CONNECTION_KEYS.port),
    user: r.str(...CONNECTION_KEYS.user),
    password: r.secret(...CONNECTION_KEYS.password),
    database: r.str(...CONNECTION_KEYS.database),
    filePath: expandHome(r.str(...CONNECTION_KEYS.filePath)),
    ssl: r.bool(...CONNECTION_KEYS.ssl),
    env,
    color,
    // 与连接对话框一致：生产环境没写 readonly 时默认只读
    readonly: readonly ?? env === 'prod',
    ssh: readSsh(r.raw(...CONNECTION_KEYS.ssh), errors, warnings)
  }
  if (t === 'sqlite' && r.raw(...CONNECTION_KEYS.host) != null) warnings.push('SQLite 是本机文件，已忽略 host')
  if (t === 'elasticsearch') input.authMode = authMode ?? 'basic'
  if (t === 'redis') {
    if (redisMode && redisMode !== 'standalone') input.redisMode = redisMode
    input.nodes = r.list(...CONNECTION_KEYS.nodes)
    input.sentinels = r.list(...CONNECTION_KEYS.sentinels)
    input.masterName = r.str(...CONNECTION_KEYS.masterName)
    input.sentinelPassword = r.secret(...CONNECTION_KEYS.sentinelPassword)
    input.natMap = r.list(...CONNECTION_KEYS.natMap)
  } else {
    // 非 Redis 连接不用这些字段：标记为已读，不再报“未识别”
    for (const k of ['nodes', 'sentinels', 'masterName', 'sentinelPassword', 'natMap'] as const) r.raw(...CONNECTION_KEYS[k])
  }
  if (t === 'sqlite' && input.port) input.port = undefined
  if (input.ssh?.enabled && !input.ssh.port) input.ssh.port = SSH_DEFAULT_PORT

  const unknown = r.unknown()
  if (unknown.length) warnings.push(`有未识别的字段，已忽略：${unknown.join('、')}`)
  if (type) checkRequired(input, errors, warnings)
  if (!input.name) input.name = defaultConnectionName(input)
  // 去掉值为 undefined 的键，保存的 JSON 更干净
  for (const k of Object.keys(input) as (keyof ConnectionInput)[]) if (input[k] === undefined) delete input[k]
  return { input, errors, warnings }
}

/**
 * 解析连接 YAML。支持两种写法：顶层直接是列表，或 `connections:` 下的列表；
 * 可选的 `defaults:` 作为每一项的默认值。所有值按文本读入，密码里的前导 0 等不会被改写；
 * 支持锚点和 `<<:` 合并。
 */
export function parseConnectionsYaml(text: string): ImportCandidate[] {
  let doc: unknown
  try {
    doc = parseYaml(text, { schema: 'failsafe', customTags: ['null', 'merge'], merge: true, maxAliasCount: 1000, prettyErrors: true })
  } catch (e) {
    throw new Error(`YAML 格式有误：${e instanceof Error ? e.message : String(e)}`)
  }
  let list: unknown
  let defaults: Raw = {}
  if (Array.isArray(doc)) list = doc
  else if (isObj(doc)) {
    const top = normalizeKeys(doc)
    list = top.connections
    if (top.defaults != null) {
      if (!isObj(top.defaults)) throw new Error('defaults 应为一组键值')
      defaults = normalizeKeys(top.defaults, CONNECTION_KEYS)
      delete defaults[CONNECTION_KEYS.name[0]]
    }
  }
  if (!Array.isArray(list)) throw new Error('没有找到连接列表：文件顶层应为列表，或在 connections: 下列出连接')
  if (list.length === 0) throw new Error('connections 列表是空的')
  return markDuplicates(
    list.map((item, i) => {
      const c = fromYamlItem(item, defaults)
      if (!c.input.name) c.input.name = `第 ${i + 1} 项`
      return c
    })
  )
}

/** 文件内重名：只保留第一项 */
function markDuplicates(items: ImportCandidate[]): ImportCandidate[] {
  const seen = new Map<string, number>()
  items.forEach((c, i) => {
    const prev = seen.get(c.input.name)
    if (prev !== undefined) c.errors.push(`与文件中第 ${prev + 1} 项重名（${c.input.name}）`)
    else seen.set(c.input.name, i)
  })
  return items
}

// ---------------- Navicat ----------------

/**
 * Navicat 12 及以后版本保存密码的方式：AES-128-CBC，固定密钥和 IV，十六进制大写。
 * 这是 Navicat 自身的公开格式（不是安全加密），导出连接时勾选「导出密码」才会写入。
 * 解不开（Navicat 11 及更早版本的 Blowfish 格式、内容损坏）时返回 null。
 */
export function decryptNavicatPassword(hex: string): string | null {
  if (!hex) return ''
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 32 !== 0) return null
  try {
    const d = createDecipheriv('aes-128-cbc', Buffer.from('libcckeylibcckey'), Buffer.from('libcciv libcciv '))
    const out = Buffer.concat([d.update(Buffer.from(hex, 'hex')), d.final()]).toString('utf8')
    // 补位正确但解出乱码：多半是旧版格式
    return /[\u0000-\u0008\u000e-\u001f�]/.test(out) ? null : out
  } catch {
    return null
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decodeXml = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) =>
    e.startsWith('#x') ? String.fromCodePoint(parseInt(e.slice(2), 16)) : e.startsWith('#') ? String.fromCodePoint(Number(e.slice(1))) : (XML_ENTITIES[e] ?? m)
  )

/** 取出 .ncx 里每个 <Connection …/> 的属性（属性名转成小写） */
function ncxConnections(xml: string): Array<Record<string, string>> {
  if (!/<Connections[\s>]/.test(xml)) throw new Error('不是 Navicat 导出的连接文件（.ncx）：没有找到 <Connections> 节点')
  const out: Array<Record<string, string>> = []
  for (const m of xml.matchAll(/<Connection\s([^>]*?)\/?>/g)) {
    const attrs: Record<string, string> = {}
    for (const a of m[1].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1].toLowerCase()] = decodeXml(a[2] ?? a[3] ?? '')
    out.push(attrs)
  }
  if (out.length === 0) throw new Error('文件里没有连接：请在 Navicat 的「导出连接」里至少勾选一个连接')
  return out
}

/** Navicat 的 ConnType → 本工具的类型；Doris / SelectDB / TiDB 在 Navicat 里按 MySQL 连接，连接后会自动识别实际引擎 */
const NAVICAT_TYPES: Record<string, DbType> = {
  MYSQL: 'mysql',
  MARIADB: 'mysql',
  POSTGRESQL: 'postgres',
  PGSQL: 'postgres',
  SQLITE: 'sqlite',
  REDIS: 'redis'
}

const NAVICAT_TYPE_LABEL: Record<string, string> = {
  ORACLE: 'Oracle',
  SQLSERVER: 'SQL Server',
  MSSQL: 'SQL Server',
  MONGODB: 'MongoDB',
  SNOWFLAKE: 'Snowflake',
  REDSHIFT: 'Redshift'
}

const truthy = (v: string | undefined) => (v ?? '').toLowerCase() === 'true'

/** 解析 Navicat「文件 → 导出连接」得到的 .ncx 文件 */
export function parseNavicatNcx(xml: string): ImportCandidate[] {
  const items = ncxConnections(xml).map((a): ImportCandidate => {
    const errors: string[] = []
    const warnings: string[] = []
    const navType = (a.conntype ?? '').toUpperCase()
    const type = NAVICAT_TYPES[navType]
    const name = a.connectionname?.trim() ?? ''
    if (!type) {
      errors.push(`暂不支持 ${NAVICAT_TYPE_LABEL[navType] ?? (a.conntype || '未知类型')} 连接`)
      return { input: { name: name || '(未命名)', type: 'mysql' }, errors, warnings }
    }
    const secret = (field: string, what: string): string | undefined => {
      const enc = a[field] ?? ''
      if (!enc) return undefined
      const plain = decryptNavicatPassword(enc)
      if (plain === null) {
        warnings.push(`${what}无法解密（可能是 Navicat 11 及更早版本的格式），导入后请在编辑连接时补填`)
        return undefined
      }
      return plain || undefined
    }
    const port = Number(a.port)
    const input: ConnectionInput = {
      name,
      type,
      host: type === 'sqlite' ? undefined : a.host?.trim() || undefined,
      port: type !== 'sqlite' && Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined,
      user: type === 'sqlite' ? undefined : a.username?.trim() || undefined,
      password: type === 'sqlite' ? undefined : secret('password', '密码'),
      database: type === 'sqlite' ? undefined : a.database?.trim() || a.initialdatabase?.trim() || undefined,
      filePath: type === 'sqlite' ? a.databasefilename?.trim() || undefined : undefined,
      ssl: type === 'sqlite' ? undefined : truthy(a.ssl) || undefined,
      readonly: false
    }
    if (type !== 'sqlite' && !input.password && truthy(a.savepassword) && !a.password) warnings.push('文件里没有密码：导出时请勾选「导出密码」，或导入后在编辑连接时补填')
    if (input.ssl && (a.ssl_clientkey || a.ssl_clientcert || a.ssl_cacert)) warnings.push('Navicat 里配置的 SSL 证书文件没有导入，本工具只启用 SSL 加密')
    if (truthy(a.http)) warnings.push('Navicat 的 HTTP 隧道没有导入（本工具不支持），请确认能否直连')
    if (truthy(a.ssh)) {
      const method = (a.ssh_authenmethod ?? '').toUpperCase()
      const authMode: SshAuthMode = method === 'PUBLICKEY' ? 'key' : 'password'
      const sshPort = Number(a.ssh_port)
      input.ssh = {
        enabled: true,
        host: a.ssh_host?.trim() ?? '',
        port: Number.isInteger(sshPort) && sshPort > 0 && sshPort < 65536 ? sshPort : SSH_DEFAULT_PORT,
        user: a.ssh_username?.trim() ?? '',
        authMode,
        privateKeyPath: authMode === 'key' ? a.ssh_privatekey?.trim() || undefined : undefined,
        password: authMode === 'password' ? secret('ssh_password', 'SSH 密码') : undefined,
        passphrase: authMode === 'key' ? secret('ssh_passphrase', 'SSH 私钥口令') : undefined
      }
    }
    checkRequired(input, errors, warnings)
    if (!input.name) input.name = defaultConnectionName(input)
    for (const k of Object.keys(input) as (keyof ConnectionInput)[]) if (input[k] === undefined) delete input[k]
    return { input, errors, warnings }
  })
  return markDuplicates(items)
}

// ---------------- 预览与导入 ----------------

/** 按扩展名或内容判断来源 */
export function detectImportSource(fileName: string, text: string): 'yaml' | 'navicat' {
  if (/\.ncx$/i.test(fileName) || /^\s*(<\?xml[^>]*>\s*)?<Connections[\s>]/.test(text)) return 'navicat'
  return 'yaml'
}

export function parseImportFile(fileName: string, text: string): { source: 'yaml' | 'navicat'; candidates: ImportCandidate[] } {
  const source = detectImportSource(fileName, text.replace(/^﻿/, ''))
  const body = text.replace(/^﻿/, '')
  return { source, candidates: source === 'navicat' ? parseNavicatNcx(body) : parseConnectionsYaml(body) }
}

/** 预览：不含密码明文，只给是否带密码；标出已有的同名连接 */
export function toPreviewItems(candidates: ImportCandidate[], existing: ConnectionInfo[]): ConnectionImportItem[] {
  return candidates.map(({ input: c, errors, warnings }, index) => {
    const mode = redisModeOf(c)
    const target =
      c.type === 'sqlite'
        ? (c.filePath ?? '')
        : c.type === 'redis' && mode === 'cluster'
          ? (c.nodes ?? []).join(', ')
          : c.type === 'redis' && mode === 'sentinel'
            ? `${c.masterName ?? ''} @ ${(c.sentinels ?? []).join(', ')}`
            : `${c.host ?? ''}${c.port ? `:${c.port}` : ''}`
    return {
      index,
      name: c.name,
      type: errors.some((e) => e.startsWith('缺少类型') || e.startsWith('不支持的类型') || e.startsWith('暂不支持')) ? undefined : c.type,
      target,
      user: c.user,
      database: c.database,
      env: c.env,
      readonly: c.readonly,
      ssh: c.ssh?.enabled ? `${c.ssh.user}@${c.ssh.host}${c.ssh.port && c.ssh.port !== SSH_DEFAULT_PORT ? `:${c.ssh.port}` : ''}` : undefined,
      hasPassword: !!c.password,
      errors,
      warnings,
      existingId: existing.find((x) => x.name === c.name)?.id
    }
  })
}

/** 与已有名称不冲突的新名称：「名称 (2)」「名称 (3)」… */
export function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name
  for (let i = 2; ; i++) {
    const n = `${name} (${i})`
    if (!taken.has(n)) return n
  }
}

export interface ImportTarget {
  listConnections(): ConnectionInfo[]
  saveConnection(input: ConnectionInput): ConnectionInfo
}

/**
 * 导入选中的项。同名处理：skip 跳过；overwrite 覆盖已有连接（文件里没写密码时保留原来的密码）；
 * rename 改名后作为新连接导入。返回被覆盖的连接 id，调用方据此断开旧连接。
 */
export function applyConnectionImport(
  store: ImportTarget,
  candidates: ImportCandidate[],
  indexes: number[],
  conflict: ConnectionImportConflict
): ConnectionImportResult & { updatedIds: string[] } {
  const result: ConnectionImportResult & { updatedIds: string[] } = { created: [], updated: [], skipped: [], updatedIds: [] }
  const existing = store.listConnections()
  const taken = new Set(existing.map((c) => c.name))
  for (const i of [...new Set(indexes)].sort((a, b) => a - b)) {
    const cand = candidates[i]
    if (!cand) continue
    if (cand.errors.length) {
      result.skipped.push({ name: cand.input.name, reason: cand.errors[0] })
      continue
    }
    const input: ConnectionInput = structuredClone(cand.input)
    const same = existing.find((c) => c.name === input.name)
    if (same) {
      if (conflict === 'skip') {
        result.skipped.push({ name: input.name, reason: '已有同名连接' })
        continue
      }
      if (conflict === 'overwrite') {
        input.id = same.id
        // 文件里没给密码：保留已保存的（undefined 表示不修改）。SSH 认证方式没变时同样保留
        if (!input.password) input.password = undefined
        if (input.ssh && !input.ssh.password) input.ssh.password = undefined
        if (input.ssh && !input.ssh.passphrase) input.ssh.passphrase = undefined
        if (input.type === 'redis' && !input.sentinelPassword) input.sentinelPassword = undefined
        const saved = store.saveConnection(input)
        result.updated.push(saved.name)
        result.updatedIds.push(saved.id)
        continue
      }
      input.name = uniqueName(input.name, taken)
    }
    // 新连接：没有的密码一律写成空串，不从别处继承
    input.password ??= ''
    const saved = store.saveConnection(input)
    taken.add(saved.name)
    result.created.push(saved.name)
  }
  return result
}

/** 「保存模板」写出的示例文件 */
export const CONNECTIONS_YAML_TEMPLATE = `# AI DB Tools 连接导入文件
# 在应用里「文件 → 导入连接…」选择本文件，预览确认后导入。
# 字段名不区分大小写，下划线写法和驼峰写法都可以（private_key / privateKey）。
# 密码类字段原样读取；含 #、: 或以空格开头时请加引号。导入后密码保存在本机钥匙串加密的配置里。

# 可选：每个连接的默认值（单个连接里写了同名字段则以连接为准，ssh 按字段合并）
defaults:
  env: test            # dev / test / staging / prod（生产环境默认只读）

connections:
  - name: 订单库（测试）
    type: mysql          # mysql / postgres / sqlite / doris / selectdb / elasticsearch / redis
    host: 10.0.0.12
    port: 3306
    user: app
    password: "change-me"
    database: orders     # 可选：默认库

  - name: 报表库（生产）
    type: postgres
    host: pg.internal
    user: report
    password: "change-me"
    database: report
    env: prod
    readonly: true
    color: 红            # 预设色：红 橙 黄 绿 蓝 紫 灰（也可写色值，如 "#e5484d"）
    ssh:                 # 经跳板机连接
      host: jump.example.com
      port: 22
      user: deploy
      auth: key          # password / key / agent
      private_key: ~/.ssh/id_ed25519
      # passphrase: "私钥口令"

  - name: 本地示例
    type: sqlite
    file: ~/data/sample.sqlite

  - name: 日志检索
    type: elasticsearch
    host: es.internal
    port: 9200
    auth_mode: apikey    # basic（用户名密码）或 apikey（密码字段填 API Key）
    password: "api-key"

  - name: 缓存集群
    type: redis
    redis_mode: cluster  # standalone / cluster / sentinel
    nodes: [10.0.1.1:7000, 10.0.1.2:7000]
    password: "change-me"
`
