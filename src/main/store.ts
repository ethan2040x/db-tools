import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentKind,
  AgentSettings,
  AiBackend,
  ConnectionInfo,
  ConnectionInput,
  DatabaseAnnotations,
  EffortSetting,
  HistoryEntry,
  SettingsPublic,
  SettingsUpdate,
  SshConfig,
  SshInput,
  TableAnnotation,
  ThemeSetting
} from '@shared/types'
import { normalizeAnnotation } from '@shared/annotations'

/** 加解密适配器：生产环境用 Electron safeStorage（macOS 钥匙串），测试中可替换 */
export interface SecretCodec {
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

interface StoredSsh extends SshConfig {
  passwordEnc?: string
  passphraseEnc?: string
}

interface StoredConnection extends Omit<ConnectionInput, 'password' | 'ssh'> {
  id: string
  passwordEnc?: string
  /** SSH 隧道；密码和私钥口令是两个独立的密文字段 */
  ssh?: StoredSsh
}

/** 已确认的 SSH 主机指纹（known_hosts.json），键为 `host:port` */
export interface KnownHostRecord {
  fingerprint: string
  keyType?: string
  addedAt: number
}

/** SSH 主机指纹的读写接口（AppStore 实现；测试中可替换） */
export interface HostKeyStore {
  getHostKey(host: string, port: number): KnownHostRecord | undefined
  setHostKey(host: string, port: number, record: KnownHostRecord): void
}

export function hostKeyId(host: string, port: number): string {
  return `${host.trim().toLowerCase()}:${port}`
}

interface StoredSettings {
  ai: {
    apiKeyEnc?: string
    baseURL: string
    model: string
    proxy: string
    effort: EffortSetting
    confirmReadonly: boolean
    backend: AiBackend
    agentKind: AgentKind
    agents: Record<AgentKind, AgentSettings>
  }
  mcp: {
    enabled: boolean
    port: number
    tokenEnc?: string
  }
  theme: ThemeSetting
  pageSize: number
  queryRowLimit: number
}

const DEFAULT_SETTINGS: StoredSettings = {
  ai: {
    baseURL: '',
    model: 'claude-opus-5-5',
    proxy: '',
    effort: 'medium',
    confirmReadonly: false,
    backend: 'api',
    agentKind: 'claude',
    agents: {
      claude: { path: '', model: '' },
      codex: { path: '', model: '' },
      agy: { path: '', model: '' }
    }
  },
  mcp: { enabled: false, port: 7797 },
  theme: 'system',
  pageSize: 200,
  queryRowLimit: 5000
}

const MAX_HISTORY = 500

/** annotations.json：连接 id → 库 → 表（见 annotationKey）→ 备注 */
type StoredAnnotations = Record<string, Record<string, DatabaseAnnotations>>

export class AppStore implements HostKeyStore {
  private connections: StoredConnection[]
  private settings: StoredSettings
  private history: HistoryEntry[]
  private knownHosts: Record<string, KnownHostRecord>
  private annotations: StoredAnnotations

  constructor(
    private readonly dir: string,
    private readonly codec: SecretCodec
  ) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.connections = this.read<StoredConnection[]>('connections.json', [])
    const s = this.read<Partial<StoredSettings>>('settings.json', {})
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...s,
      ai: { ...DEFAULT_SETTINGS.ai, ...(s.ai ?? {}), agents: mergeAgents(DEFAULT_SETTINGS.ai.agents, s.ai?.agents) },
      mcp: { ...DEFAULT_SETTINGS.mcp, ...(s.mcp ?? {}) }
    }
    this.history = this.read<HistoryEntry[]>('history.json', [])
    this.knownHosts = this.read<Record<string, KnownHostRecord>>('known_hosts.json', {})
    this.annotations = this.readAnnotations()
  }

  /**
   * 读 annotations.json：解析失败时先把原文件改名备份（annotations.json.corrupt-<时间戳>）再从空开始，
   * 不静默覆盖用户写的内容；读入后逐条规范化，结构不对的条目丢弃。
   */
  private readAnnotations(): StoredAnnotations {
    const p = join(this.dir, 'annotations.json')
    if (!existsSync(p)) return {}
    let data: unknown
    try {
      data = JSON.parse(readFileSync(p, 'utf8'))
    } catch {
      data = undefined
    }
    if (!isPlainObject(data)) {
      try {
        renameSync(p, `${p}.corrupt-${Date.now()}`)
      } catch {
        // 备份失败也不影响启动；之后保存时会覆盖
      }
      return {}
    }
    const out: StoredAnnotations = {}
    for (const [connId, byDb] of Object.entries(data)) {
      if (!isPlainObject(byDb)) continue
      for (const [db, tables] of Object.entries(byDb)) {
        if (!isPlainObject(tables)) continue
        for (const [key, raw] of Object.entries(tables)) {
          const ann = normalizeAnnotation(raw)
          if (ann && key) ((out[connId] ??= {})[db] ??= {})[key] = ann
        }
      }
    }
    return out
  }

  private read<T>(file: string, fallback: T): T {
    const p = join(this.dir, file)
    if (!existsSync(p)) return fallback
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as T
    } catch {
      return fallback
    }
  }

  private write(file: string, data: unknown): void {
    const p = join(this.dir, file)
    const tmp = p + '.tmp'
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, p)
  }

  // ---------- 连接 ----------

  listConnections(): ConnectionInfo[] {
    return this.connections.map((c) => this.toInfo(c))
  }

  private toInfo(c: StoredConnection): ConnectionInfo {
    const { passwordEnc, ssh, ...rest } = c
    const info: ConnectionInfo = { ...rest, hasPassword: !!passwordEnc }
    if (ssh) {
      const { passwordEnc: sshPasswordEnc, passphraseEnc, ...sshRest } = ssh
      info.ssh = { ...sshRest, hasPassword: !!sshPasswordEnc, hasPassphrase: !!passphraseEnc }
    }
    return info
  }

  /** 不含密码的连接信息；不存在时返回 undefined */
  getConnection(id: string): ConnectionInfo | undefined {
    const c = this.connections.find((x) => x.id === id)
    return c ? this.toInfo(c) : undefined
  }

  /** 返回带明文密码的完整配置，仅供主进程建立连接使用 */
  getConnectionConfig(id: string): ConnectionInput & { id: string } {
    const c = this.connections.find((x) => x.id === id)
    if (!c) throw new Error('连接不存在或已被删除')
    const { passwordEnc, ssh, ...rest } = c
    const cfg: ConnectionInput & { id: string } = { ...rest, password: passwordEnc ? this.codec.decrypt(passwordEnc) : undefined }
    if (ssh) {
      const { passwordEnc: sshPasswordEnc, passphraseEnc, ...sshRest } = ssh
      cfg.ssh = {
        ...sshRest,
        password: sshPasswordEnc ? this.codec.decrypt(sshPasswordEnc) : undefined,
        passphrase: passphraseEnc ? this.codec.decrypt(passphraseEnc) : undefined
      }
    }
    return cfg
  }

  /** 合并输入与已保存的密码、SSH 密码和口令（编辑时留空表示不修改） */
  resolveInput(input: ConnectionInput): ConnectionInput & { id: string } {
    const id = input.id ?? randomUUID()
    const existing = input.id ? this.connections.find((x) => x.id === input.id) : undefined
    let password = input.password
    if (password === undefined && existing?.passwordEnc) password = this.codec.decrypt(existing.passwordEnc)
    const resolved: ConnectionInput & { id: string } = { ...input, id, password }
    if (input.ssh) resolved.ssh = this.resolveSsh(input.ssh, existing?.ssh)
    return resolved
  }

  private resolveSsh(input: SshInput, existing: StoredSsh | undefined): SshInput {
    // 只取已知字段：界面传回的 hasPassword 等多余字段不进存储
    const ssh: SshInput = {
      enabled: !!input.enabled,
      host: (input.host ?? '').trim(),
      port: input.port || undefined,
      user: (input.user ?? '').trim(),
      authMode: input.authMode,
      privateKeyPath: input.privateKeyPath?.trim() || undefined,
      password: input.password,
      passphrase: input.passphrase
    }
    if (ssh.password === undefined && existing?.passwordEnc) ssh.password = this.codec.decrypt(existing.passwordEnc)
    if (ssh.passphrase === undefined && existing?.passphraseEnc) ssh.passphrase = this.codec.decrypt(existing.passphraseEnc)
    // 只保留当前认证方式用得到的密文：换了认证方式后旧的密码 / 口令不再留在本机
    if (ssh.authMode !== 'password') ssh.password = undefined
    if (ssh.authMode !== 'key') {
      ssh.passphrase = undefined
      ssh.privateKeyPath = undefined
    }
    return ssh
  }

  saveConnection(input: ConnectionInput): ConnectionInfo {
    const resolved = this.resolveInput(input)
    const { password, ssh, ...rest } = resolved
    const stored: StoredConnection = {
      ...rest,
      passwordEnc: password ? this.codec.encrypt(password) : undefined
    }
    if (ssh) {
      const { password: sshPassword, passphrase, ...sshRest } = ssh
      stored.ssh = {
        ...sshRest,
        passwordEnc: sshPassword ? this.codec.encrypt(sshPassword) : undefined,
        passphraseEnc: passphrase ? this.codec.encrypt(passphrase) : undefined
      }
    }
    const idx = this.connections.findIndex((x) => x.id === stored.id)
    if (idx >= 0) this.connections[idx] = stored
    else this.connections.push(stored)
    this.write('connections.json', this.connections)
    return this.toInfo(stored)
  }

  deleteConnection(id: string): void {
    this.connections = this.connections.filter((x) => x.id !== id)
    this.write('connections.json', this.connections)
    // 连接删掉后它的业务备注也一起清掉
    if (this.annotations[id]) {
      delete this.annotations[id]
      this.write('annotations.json', this.annotations)
    }
  }

  // ---------- 业务备注 ----------

  /** 一个库的全部备注（返回副本） */
  getAnnotations(connectionId: string, database: string): DatabaseAnnotations {
    const db = this.annotations[connectionId]?.[database]
    return db ? structuredClone(db) : {}
  }

  /** 保存一张表的备注；内容全空（或传 null）时删除这张表的备注。返回保存后的备注 */
  saveTableAnnotation(connectionId: string, database: string, key: string, input: TableAnnotation | null): TableAnnotation | null {
    if (!this.connections.some((c) => c.id === connectionId)) throw new Error('连接不存在或已被删除')
    if (!key) throw new Error('缺少表名')
    const ann = normalizeAnnotation(input)
    const byDb = (this.annotations[connectionId] ??= {})
    const tables = (byDb[database] ??= {})
    if (ann) tables[key] = ann
    else delete tables[key]
    if (Object.keys(tables).length === 0) delete byDb[database]
    if (Object.keys(byDb).length === 0) delete this.annotations[connectionId]
    this.write('annotations.json', this.annotations)
    return ann ? structuredClone(ann) : null
  }

  // ---------- SSH 主机指纹 ----------

  getHostKey(host: string, port: number): KnownHostRecord | undefined {
    return this.knownHosts[hostKeyId(host, port)]
  }

  /** 记下（或在用户确认后替换）一台 SSH 主机的指纹 */
  setHostKey(host: string, port: number, record: KnownHostRecord): void {
    this.knownHosts[hostKeyId(host, port)] = record
    this.write('known_hosts.json', this.knownHosts)
  }

  // ---------- 设置 ----------

  getSettings(): SettingsPublic {
    const { apiKeyEnc, ...ai } = this.settings.ai
    return {
      ai: { ...ai, hasApiKey: !!apiKeyEnc },
      mcp: { enabled: this.settings.mcp.enabled, port: this.settings.mcp.port },
      theme: this.settings.theme,
      pageSize: this.settings.pageSize,
      queryRowLimit: this.settings.queryRowLimit
    }
  }

  getApiKey(): string | undefined {
    const enc = this.settings.ai.apiKeyEnc
    return enc ? this.codec.decrypt(enc) : undefined
  }

  getAiConfig(): StoredSettings['ai'] & { apiKey?: string } {
    return { ...this.settings.ai, apiKey: this.getApiKey() }
  }

  updateSettings(update: SettingsUpdate): SettingsPublic {
    if (update.ai) {
      const { apiKey, hasApiKey: _ignored, agents, ...rest } = update.ai
      this.settings.ai = { ...this.settings.ai, ...rest, agents: mergeAgents(this.settings.ai.agents, agents) }
      if (apiKey === null || apiKey === '') delete this.settings.ai.apiKeyEnc
      else if (typeof apiKey === 'string') this.settings.ai.apiKeyEnc = this.codec.encrypt(apiKey.trim())
    }
    if (update.mcp) {
      if (typeof update.mcp.enabled === 'boolean') this.settings.mcp.enabled = update.mcp.enabled
      if (update.mcp.port) this.settings.mcp.port = clamp(update.mcp.port, 1024, 65535)
    }
    if (update.theme) this.settings.theme = update.theme
    if (update.pageSize) this.settings.pageSize = clamp(update.pageSize, 10, 5000)
    if (update.queryRowLimit) this.settings.queryRowLimit = clamp(update.queryRowLimit, 100, 100000)
    this.write('settings.json', this.settings)
    return this.getSettings()
  }

  /** 对外 MCP 服务的访问令牌；首次使用或 regenerate 时生成并加密保存 */
  getMcpToken(regenerate = false): string {
    const enc = this.settings.mcp.tokenEnc
    if (enc && !regenerate) return this.codec.decrypt(enc)
    const token = randomBytes(24).toString('base64url')
    this.settings.mcp.tokenEnc = this.codec.encrypt(token)
    this.write('settings.json', this.settings)
    return token
  }

  // ---------- 历史 ----------

  addHistory(entry: Omit<HistoryEntry, 'id' | 'at'>): void {
    this.history.unshift({ ...entry, id: randomUUID(), at: Date.now() })
    if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY
    this.write('history.json', this.history)
  }

  listHistory(connectionId?: string): HistoryEntry[] {
    return connectionId ? this.history.filter((h) => h.connectionId === connectionId) : this.history
  }

  clearHistory(): void {
    this.history = []
    this.write('history.json', this.history)
  }
}

function mergeAgents(
  base: Record<AgentKind, AgentSettings>,
  patch?: Partial<Record<AgentKind, Partial<AgentSettings>>>
): Record<AgentKind, AgentSettings> {
  const out = { ...base }
  for (const kind of Object.keys(base) as AgentKind[]) out[kind] = { ...base[kind], ...(patch?.[kind] ?? {}) }
  return out
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)))
}
