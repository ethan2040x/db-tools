import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentKind,
  AgentSettings,
  AiBackend,
  ConnectionInfo,
  ConnectionInput,
  EffortSetting,
  HistoryEntry,
  SettingsPublic,
  SettingsUpdate,
  ThemeSetting
} from '@shared/types'

/** 加解密适配器：生产环境用 Electron safeStorage（macOS 钥匙串），测试中可替换 */
export interface SecretCodec {
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

interface StoredConnection extends Omit<ConnectionInput, 'password'> {
  id: string
  passwordEnc?: string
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

export class AppStore {
  private connections: StoredConnection[]
  private settings: StoredSettings
  private history: HistoryEntry[]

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
    const { passwordEnc, ...rest } = c
    return { ...rest, hasPassword: !!passwordEnc }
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
    const { passwordEnc, ...rest } = c
    return { ...rest, password: passwordEnc ? this.codec.decrypt(passwordEnc) : undefined }
  }

  /** 合并输入与已保存的密码（编辑时密码留空表示不修改） */
  resolveInput(input: ConnectionInput): ConnectionInput & { id: string } {
    const id = input.id ?? randomUUID()
    let password = input.password
    if (password === undefined && input.id) {
      const existing = this.connections.find((x) => x.id === input.id)
      if (existing?.passwordEnc) password = this.codec.decrypt(existing.passwordEnc)
    }
    return { ...input, id, password }
  }

  saveConnection(input: ConnectionInput): ConnectionInfo {
    const resolved = this.resolveInput(input)
    const { password, ...rest } = resolved
    const stored: StoredConnection = {
      ...rest,
      passwordEnc: password ? this.codec.encrypt(password) : undefined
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

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)))
}
