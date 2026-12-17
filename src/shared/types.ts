// 主进程与渲染进程共享的类型定义

export type DbType = 'mysql' | 'postgres' | 'sqlite' | 'doris' | 'selectdb' | 'elasticsearch' | 'redis'

export const DB_TYPES: DbType[] = ['mysql', 'postgres', 'sqlite', 'doris', 'selectdb', 'elasticsearch', 'redis']

export const DB_TYPE_LABEL: Record<DbType, string> = {
  mysql: 'MySQL',
  postgres: 'PostgreSQL',
  sqlite: 'SQLite',
  doris: 'Doris',
  selectdb: 'SelectDB',
  elasticsearch: 'Elasticsearch',
  redis: 'Redis'
}

/**
 * 连接的实际引擎。Doris / SelectDB 走 MySQL 协议，可能被存成 MySQL 类型；
 * 连接后驱动返回的版本文本以实际引擎名开头（如 "SelectDB 4.0.4"），据此修正界面上的类型显示。
 */
export function effectiveDbType(type: DbType, serverVersion?: string): DbType {
  if (type !== 'mysql' || !serverVersion) return type
  if (serverVersion.startsWith(`${DB_TYPE_LABEL.selectdb} `)) return 'selectdb'
  if (serverVersion.startsWith(`${DB_TYPE_LABEL.doris} `)) return 'doris'
  return type
}

export const DEFAULT_PORT: Record<DbType, number | undefined> = {
  mysql: 3306,
  postgres: 5432,
  sqlite: undefined,
  doris: 9030,
  selectdb: 9030,
  elasticsearch: 9200,
  redis: 6379
}

/** SQL 方言：Doris / SelectDB 走 MySQL 协议与语法；Elasticsearch 和 Redis 不是 SQL 数据库 */
export type SqlDialect = 'mysql' | 'postgres' | 'sqlite'

export function sqlDialect(type: DbType): SqlDialect | null {
  switch (type) {
    case 'mysql':
    case 'doris':
    case 'selectdb':
      return 'mysql'
    case 'postgres':
      return 'postgres'
    case 'sqlite':
      return 'sqlite'
    case 'elasticsearch':
    case 'redis':
      return null
  }
}

/** 没有“库”这一层的连接类型：对象树直接列出表/索引 */
export function isSingleDatabase(type: DbType): boolean {
  return type === 'sqlite' || type === 'elasticsearch'
}

/** 单库类型使用的固定库名 */
export const SINGLE_DB_NAME: Partial<Record<DbType, string>> = { sqlite: 'main', elasticsearch: '_cluster' }

// ---------------- 连接的环境标记（生产连接保护） ----------------

export type ConnectionEnv = 'dev' | 'test' | 'staging' | 'prod'

export const CONNECTION_ENVS: ConnectionEnv[] = ['dev', 'test', 'staging', 'prod']

export const ENV_LABEL: Record<ConnectionEnv, string> = { dev: '开发', test: '测试', staging: '预发', prod: '生产' }

/** 连接颜色的预设色板 */
export const CONNECTION_COLORS: { value: string; label: string }[] = [
  { value: '#e5484d', label: '红' },
  { value: '#f76b15', label: '橙' },
  { value: '#e0a800', label: '黄' },
  { value: '#30a46c', label: '绿' },
  { value: '#0a84ff', label: '蓝' },
  { value: '#8e4ec6', label: '紫' },
  { value: '#8b8d98', label: '灰' }
]

/** 未选颜色时按环境给的默认色；生产为红色 */
export const ENV_DEFAULT_COLOR: Record<ConnectionEnv, string> = {
  dev: '#30a46c',
  test: '#0a84ff',
  staging: '#f76b15',
  prod: '#e5484d'
}

/** 连接的显示颜色：用户选的颜色优先，其次按环境的默认色；都没有时返回 undefined */
export function connectionColor(c: { env?: ConnectionEnv; color?: string } | undefined): string | undefined {
  if (!c) return undefined
  return c.color || (c.env ? ENV_DEFAULT_COLOR[c.env] : undefined)
}

// ---------------- SSH 隧道 ----------------

export type SshAuthMode = 'password' | 'key' | 'agent'

export const SSH_DEFAULT_PORT = 22

/** SSH 隧道配置（不含密码和口令）；旧数据没有该字段，视为未启用。SQLite 不适用。 */
export interface SshConfig {
  enabled: boolean
  host: string
  /** 默认 22 */
  port?: number
  user: string
  /** password：密码；key：私钥文件（可带口令）；agent：使用 SSH_AUTH_SOCK 指向的 ssh-agent */
  authMode: SshAuthMode
  privateKeyPath?: string
}

/** 保存/编辑连接时的 SSH 配置。password / passphrase 为 undefined 表示“不修改已保存的值”，空串表示清除。 */
export interface SshInput extends SshConfig {
  password?: string
  passphrase?: string
}

/** 发给渲染进程的 SSH 配置：密码和口令只给是否已保存 */
export interface SshInfo extends SshConfig {
  hasPassword: boolean
  hasPassphrase: boolean
}

/** 连接是否需要走 SSH 隧道 */
export function usesSshTunnel(c: { type: DbType; ssh?: { enabled?: boolean } }): boolean {
  return c.type !== 'sqlite' && !!c.ssh?.enabled
}

// ---------------- Redis 部署模式 ----------------

/** Redis 的部署模式；旧数据没有该字段，视为单机（standalone） */
export type RedisMode = 'standalone' | 'cluster' | 'sentinel'

export const REDIS_MODES: { value: RedisMode; label: string }[] = [
  { value: 'standalone', label: '单机 / 主从' },
  { value: 'cluster', label: 'Cluster' },
  { value: 'sentinel', label: 'Sentinel' }
]

/** 连接的 Redis 部署模式；非 Redis 连接一律视为 standalone */
export function redisModeOf(c: { type: DbType; redisMode?: RedisMode }): RedisMode {
  return c.type === 'redis' && (c.redisMode === 'cluster' || c.redisMode === 'sentinel') ? c.redisMode : 'standalone'
}

/** 不能与 SSH 隧道组合的连接返回原因：Cluster / Sentinel 的节点地址由服务端返回，隧道无法逐一改写 */
export function sshUnsupportedReason(c: { type: DbType; redisMode?: RedisMode; ssh?: { enabled?: boolean } }): string | undefined {
  const mode = redisModeOf(c)
  if (mode === 'standalone' || !c.ssh?.enabled) return undefined
  return `Redis ${mode === 'cluster' ? 'Cluster' : 'Sentinel'} 模式不支持 SSH 隧道：节点地址由服务端返回，隧道无法逐一改写。请取消 SSH 隧道，或改用单机模式直连主节点。`
}

/** 保存/编辑连接时使用。password 为 undefined 表示“不修改已保存的密码”。 */
export interface ConnectionInput {
  id?: string
  name: string
  type: DbType
  host?: string
  port?: number
  user?: string
  password?: string
  database?: string
  filePath?: string
  ssl?: boolean
  /** Elasticsearch：用户名密码（basic）或 API Key（密码字段存放 Key） */
  authMode?: 'basic' | 'apikey'
  /** 环境标记；旧数据没有该字段，视为未设置 */
  env?: ConnectionEnv
  /** 连接颜色（预设色之一）；未设置时按环境给默认色 */
  color?: string
  /** 只读连接：主进程拒绝一切写操作 */
  readonly?: boolean
  /** 经 SSH 跳板机连接；旧数据没有该字段，视为未启用 */
  ssh?: SshInput
  /** Redis 部署模式；旧数据没有该字段，视为 standalone */
  redisMode?: RedisMode
  /** Redis Cluster 的种子节点，每项 `host:port`，至少一个 */
  nodes?: string[]
  /** Redis Sentinel 的哨兵地址，每项 `host:port` */
  sentinels?: string[]
  /** Redis Sentinel 里主节点的名称（sentinel monitor 的名字） */
  masterName?: string
  /** 哨兵的密码：undefined 表示不修改已保存的值，空串表示清除 */
  sentinelPassword?: string
  /** 地址映射（Cluster / Sentinel）：每项 `服务端返回的地址:端口=可达地址:端口` */
  natMap?: string[]
}

// ---------------- 批量导入连接（YAML / Navicat） ----------------

/** 导入来源：自定义 YAML 文件，或 Navicat「导出连接」得到的 .ncx 文件 */
export type ConnectionImportSource = 'yaml' | 'navicat'

/** 导入预览里的一项（不含任何密码明文） */
export interface ConnectionImportItem {
  /** 在文件里的序号（从 0 开始），导入时按它选择 */
  index: number
  name: string
  /** 无法识别类型时为空 */
  type?: DbType
  /** 地址摘要：host:port、SQLite 文件、Cluster 节点或哨兵 */
  target: string
  user?: string
  database?: string
  env?: ConnectionEnv
  readonly?: boolean
  /** SSH 跳板机摘要 user@host:port；未启用时为空 */
  ssh?: string
  hasPassword: boolean
  /** 有错误的项不能导入 */
  errors: string[]
  warnings: string[]
  /** 已有同名连接时为它的 id */
  existingId?: string
}

export interface ConnectionImportPreview {
  /** 主进程登记的文件凭据，导入时只认它 */
  token: string
  source: ConnectionImportSource
  fileName: string
  items: ConnectionImportItem[]
}

/** 与已有连接同名时：跳过、覆盖已有连接，或改名后作为新连接导入 */
export type ConnectionImportConflict = 'skip' | 'overwrite' | 'rename'

export interface ConnectionImportRequest {
  token: string
  indexes: number[]
  conflict: ConnectionImportConflict
}

export interface ConnectionImportResult {
  created: string[]
  updated: string[]
  skipped: Array<{ name: string; reason: string }>
}

// ---------------- 批量导出连接（YAML，可直接用「导入连接」导入） ----------------

export interface ConnectionExportRequest {
  /** 要导出的连接 id；按侧边栏里的顺序写出 */
  ids: string[]
  /** 是否把密码以明文写入文件 */
  includePasswords: boolean
}

export interface ConnectionExportResult {
  path: string
  count: number
}

/** 发给渲染进程的连接信息（不含密码）。 */
export interface ConnectionInfo {
  id: string
  name: string
  type: DbType
  host?: string
  port?: number
  user?: string
  database?: string
  filePath?: string
  ssl?: boolean
  authMode?: 'basic' | 'apikey'
  env?: ConnectionEnv
  color?: string
  readonly?: boolean
  ssh?: SshInfo
  redisMode?: RedisMode
  nodes?: string[]
  sentinels?: string[]
  masterName?: string
  natMap?: string[]
  /** 是否已保存哨兵密码（不发明文） */
  hasSentinelPassword?: boolean
  hasPassword: boolean
}

export type ObjectType = 'table' | 'view'

export interface DbObject {
  name: string
  type: ObjectType
  comment?: string
}

/** 一个表/视图的定位。MySQL 与 SQLite 不使用 schema。 */
export interface TableRef {
  connectionId: string
  database: string
  schema?: string
  table: string
}

export interface ColumnInfo {
  name: string
  dataType: string
  nullable: boolean
  defaultValue: string | null
  isPrimaryKey: boolean
  autoIncrement?: boolean
  comment?: string
  /** MySQL：默认值是表达式（EXTRA 含 DEFAULT_GENERATED，如 CURRENT_TIMESTAMP），否则为字面量 */
  defaultIsExpression?: boolean
  /** MySQL：字符集与排序规则（只有字符串类列有） */
  charset?: string
  collation?: string
  /** MySQL：ON UPDATE 子句（如 CURRENT_TIMESTAMP） */
  onUpdate?: string
  /** MySQL / PostgreSQL：生成列的表达式；stored 为 false 表示 VIRTUAL */
  generated?: { expression: string; stored: boolean }
  /** PostgreSQL：标识列（GENERATED ALWAYS / BY DEFAULT AS IDENTITY） */
  identity?: 'always' | 'by-default'
  /** MySQL：不可见列（8.0.23+） */
  invisible?: boolean
  /** MySQL：空间列的 SRID（8.0.3+） */
  srid?: number
  /** MySQL：EXTRA 里本工具不认识的列属性（结构同步时该列的修改交给人工） */
  unknownAttributes?: string
  /** PostgreSQL：用户自定义类型（枚举、域等，数组取元素类型）所在的 schema 和类型名；内置类型没有 */
  typeSchema?: string
  typeName?: string
}

export interface IndexInfo {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
  /** 索引方法：MySQL 为 BTREE / HASH / FULLTEXT / SPATIAL，PostgreSQL 为 btree / gin 等 */
  method?: string
  /** MySQL：每个键的 SQL 片段（已加引号，含前缀长度、DESC、函数索引的表达式），与 columns 对齐 */
  parts?: string[]
  /** PostgreSQL / SQLite：数据库给出的完整建索引语句（PostgreSQL 为 pg_get_indexdef） */
  definition?: string
  /** PostgreSQL：部分索引的条件 */
  where?: string
  /** 由约束（PostgreSQL 的 UNIQUE / 主键约束，SQLite 的 UNIQUE / 主键）自动建立，删改要走约束 */
  constraint?: boolean
}

export type ForeignKeyAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT'

export interface ForeignKeyInfo {
  name: string
  columns: string[]
  refTable: string
  refColumns: string[]
  /** 被引用表所在的库（MySQL）或 schema（PostgreSQL）；refTableName 为不带限定的表名 */
  refSchema?: string
  refTableName?: string
  onDelete?: ForeignKeyAction
  onUpdate?: ForeignKeyAction
}

/** PostgreSQL 的 CHECK 约束（结构对比建新表时用） */
export interface CheckConstraintInfo {
  name: string
  /** pg_get_constraintdef 的输出，如 CHECK (qty > 0) */
  definition: string
}

export interface TableDetail {
  name: string
  type: ObjectType
  columns: ColumnInfo[]
  indexes: IndexInfo[]
  foreignKeys: ForeignKeyInfo[]
  primaryKey: string[]
  ddl: string
  comment?: string
  /** PostgreSQL：CHECK 约束 */
  checks?: CheckConstraintInfo[]
}

/** 用于 AI 上下文与编辑器自动补全的库结构快照 */
export interface SchemaSnapshot {
  database: string
  tables: Array<{
    schema?: string
    name: string
    type: ObjectType
    comment?: string
    columns: Array<{ name: string; type: string; pk: boolean; nullable: boolean; comment?: string }>
  }>
}

/** 一张表的业务备注（用户自己写的说明，和数据库自带的注释分开保存） */
export interface TableAnnotation {
  /** 表说明 */
  note?: string
  /** 列名 → 说明 */
  columns: Record<string, string>
}

/** 一个库的全部业务备注，键见 annotationKey（PostgreSQL 为 schema.表名，其他为表名） */
export type DatabaseAnnotations = Record<string, TableAnnotation>

/** 单元格值：已在主进程中归一化为可展示的原始类型 */
export type CellValue = string | number | boolean | null

export interface ResultColumn {
  name: string
  type?: string
}

export interface ResultSet {
  columns: ResultColumn[]
  rows: CellValue[][]
  truncated: boolean
  /** Elasticsearch：原始响应 JSON（已格式化），界面可切换查看 */
  raw?: string
}

export interface StatementResult {
  sql: string
  kind: 'rows' | 'ok' | 'error'
  resultSet?: ResultSet
  affectedRows?: number
  durationMs: number
  error?: string
}

export interface ExecuteRequest {
  connectionId: string
  database?: string
  sessionId: string
  sql: string
}

export interface ExecuteResponse {
  results: StatementResult[]
  database?: string
}

export interface TableDataRequest {
  ref: TableRef
  limit: number
  offset: number
  orderBy?: string
  orderDir?: 'ASC' | 'DESC'
  where?: string
}

export interface TableDataResponse {
  resultSet: ResultSet
  /** 可用于定位行的键列；为空表示只读 */
  keyColumns: string[]
  /** 不展示的辅助列（SQLite 的 rowid、ES 单索引时的 _index） */
  hiddenColumns?: string[]
  /** 只读时的原因 */
  readonlyReason?: string
  /** 编辑相关的提示（例如 ES 不支持事务） */
  editNote?: string
  /** 实际执行的查询（SQL 或 ES 请求），显示在状态栏 */
  sql: string
}

export type RowChange =
  | { type: 'update'; key: Record<string, CellValue>; values: Record<string, CellValue> }
  | { type: 'insert'; values: Record<string, CellValue> }
  | { type: 'delete'; key: Record<string, CellValue> }

export interface ApplyChangesRequest {
  ref: TableRef
  changes: RowChange[]
}

export interface HistoryEntry {
  id: string
  connectionId: string
  database?: string
  sql: string
  at: number
  durationMs: number
  ok: boolean
}

// ---------------- SQL 收藏夹 ----------------

/** 一条收藏的查询（保存在本机 snippets.json） */
export interface Snippet {
  id: string
  name: string
  sql: string
  /** 收藏时所在的连接；连接删除后保留 id，但界面不再显示连接名 */
  connectionId?: string
  database?: string
  tags: string[]
  createdAt: number
  updatedAt: number
}

/**
 * 保存收藏：不带 id 为新增（name、sql 必填）；带 id 为按 id 修改这一条，
 * 未传的字段保持原值，connectionId / database 传 null 表示解除绑定。
 */
export interface SnippetInput {
  id?: string
  name?: string
  sql?: string
  connectionId?: string | null
  database?: string | null
  tags?: string[]
}

// ---------------- 设置 ----------------

export type ThemeSetting = 'system' | 'light' | 'dark'
export type EffortSetting = 'low' | 'medium' | 'high'

/** AI 后端：api 用 API Key 直连模型；agent 驱动本机已登录的 agent */
export type AiBackend = 'api' | 'agent'
export type AgentKind = 'claude' | 'codex' | 'agy'

export interface AgentSettings {
  /** 可执行文件路径；留空则自动查找 */
  path: string
  /** 模型；留空使用 agent 自己的默认模型 */
  model: string
  /** 推理强度；留空（旧设置文件里没有这一项时也按空处理）表示不向 agent 传强度参数 */
  effort: string
}

export const AGENT_OPTIONS: { id: AgentKind; label: string; command: string; available: boolean }[] = [
  { id: 'claude', label: 'Claude Code', command: 'claude', available: true },
  { id: 'codex', label: 'Codex', command: 'codex', available: true },
  { id: 'agy', label: 'Antigravity（agy）', command: 'agy', available: true }
]

export interface AgentChoice {
  id: string
  label: string
}

/**
 * 各 agent 接受的推理强度档位（不含「默认」）；为空表示该 agent 不能设置强度，界面不显示这一项。
 * Claude Code：Claude Agent SDK 的 EffortLevel；Codex：codex-cli 的 model_reasoning_effort 里可见模型都支持的档位；
 * Antigravity：ACP 会话配置项 thought_level 的取值（xhigh 只有部分模型提供）。
 */
export const AGENT_EFFORT_OPTIONS: Record<AgentKind, AgentChoice[]> = {
  claude: [
    { id: 'low', label: '低' },
    { id: 'medium', label: '中' },
    { id: 'high', label: '高' },
    { id: 'xhigh', label: '很高' },
    { id: 'max', label: '最高' }
  ],
  codex: [
    { id: 'low', label: '低' },
    { id: 'medium', label: '中' },
    { id: 'high', label: '高' },
    { id: 'xhigh', label: '很高' },
    { id: 'max', label: '最高' }
  ],
  agy: [
    { id: 'low', label: '低' },
    { id: 'medium', label: '中' },
    { id: 'high', label: '高' },
    { id: 'xhigh', label: '很高' }
  ]
}

export interface McpSettingsPublic {
  enabled: boolean
  port: number
}

/** 对外 MCP 服务的运行状态 */
export interface McpStatus {
  enabled: boolean
  running: boolean
  port: number
  url: string
  /** 访问令牌，外部 agent 需放在 Authorization: Bearer 头里 */
  token: string
  error?: string
}

export interface AiSettingsPublic {
  hasApiKey: boolean
  backend: AiBackend
  agentKind: AgentKind
  agents: Record<AgentKind, AgentSettings>
  baseURL: string
  model: string
  proxy: string
  effort: EffortSetting
  /** AI 助手执行只读查询前是否需要用户确认 */
  confirmReadonly: boolean
  /** Agent 上下文：用户写的补充指令，随系统提示发给 AI（类似 AGENTS.md 的内容） */
  instructions: string
  /** Agent 上下文文件（例如 AGENTS.md）的绝对路径；每次对话时读取最新内容 */
  contextFiles: string[]
}

/** Agent 上下文文件的状态（设置页展示用，不含内容） */
export interface ContextFileInfo {
  path: string
  exists: boolean
  /** 文件大小（字节）；不存在时为 0 */
  size: number
  /** 超过单个文件上限、只会发送前一部分 */
  truncated: boolean
  error?: string
}

export interface SettingsPublic {
  ai: AiSettingsPublic
  mcp: McpSettingsPublic
  theme: ThemeSetting
  pageSize: number
  queryRowLimit: number
}

export interface SettingsUpdate {
  ai?: Partial<AiSettingsPublic> & { apiKey?: string | null }
  mcp?: Partial<McpSettingsPublic>
  theme?: ThemeSetting
  pageSize?: number
  queryRowLimit?: number
}

export const MODEL_OPTIONS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5（默认）' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5（更快）' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5（最快）' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2（最强）' }
]

/**
 * 各 agent 的模型候选（内置静态列表）。界面另加「默认（跟随 agent）」和「自定义」两项。
 * Claude Code 与 API 后端用同一批模型 id；Codex 取自本机 codex-cli 的模型目录里可见的模型；
 * Antigravity 取自 `agy acp` 建会话时返回的 availableModels，建过会话后界面改用实际返回的列表。
 */
export const AGENT_MODEL_OPTIONS: Record<AgentKind, AgentChoice[]> = {
  claude: MODEL_OPTIONS.map((m) => ({ id: m.id, label: m.label.replace(/（.*）$/, '') })),
  codex: [
    { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' }
  ],
  agy: [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' }
  ]
}

// ---------------- AI ----------------

/** 每次向 AI 发消息时附带的编辑器上下文 */
export interface AiContext {
  connectionId?: string
  database?: string
  /** 当前查询编辑器里的 SQL */
  editorSql?: string
  /** 编辑器里选中的文本 */
  selection?: string
  /** 最近一次执行错误 */
  lastError?: string
  /** 当前打开的表 */
  focusTable?: { schema?: string; table: string }
}

export interface AiChatRequest {
  conversationId: string
  text: string
  context: AiContext
}

export interface AiInlineRequest {
  requestId: string
  instruction: string
  context: AiContext
  /**
   * 生成业务备注草稿（表结构页的「AI 生成备注」）：给出时忽略编辑器内容，
   * 按这张表的结构和不超过 5 行样例数据输出 JSON，done 事件的 sql 字段即为 JSON 文本
   */
  annotate?: { schema?: string; table: string }
  /**
   * 数据导入向导的 AI 草稿：给出时忽略编辑器内容。发给模型的只有文件列名、不超过 5 行样例（主进程再截断一次）和目标表结构。
   * - mapping：输出 {"文件列": "表字段" | null} 的 JSON；
   * - create-table：输出一条 CREATE TABLE 语句，只放进编辑框由用户确认。
   */
  importAssist?: ImportAssistRequest
  /**
   * AI 生成测试数据（对象树右键表「AI 生成测试数据…」）：给出时忽略编辑器内容，instruction 是补充说明。
   * 主进程查出外键候选值（和勾选时的样例行）后请模型输出 INSERT 语句，done 事件的 sql 字段即为语句文本；
   * 不执行任何写操作。被引用的表为空时不调用模型，直接以 error 事件提示。
   */
  testData?: TestDataRequest
}

export interface TestDataRequest {
  schema?: string
  table: string
  /** 行数，1 到 200（主进程再校验一次） */
  rows: number
  /** 附带目标表和被引用表各最多 5 行样例 */
  useSamples: boolean
}

export interface ImportAssistRequest {
  kind: 'mapping' | 'create-table'
  schema?: string
  table: string
  fileColumns: string[]
  /** 样例行（与 fileColumns 对齐），最多 5 行 */
  samples: (string | null)[][]
  /** create-table：按样例推断的类型，与 fileColumns 对齐 */
  inferredTypes?: string[]
}

export type AiEvent =
  | { conversationId: string; type: 'thinking_delta'; text: string }
  | { conversationId: string; type: 'text_delta'; text: string }
  | { conversationId: string; type: 'block_start'; blockType: 'text' | 'thinking' }
  | {
      conversationId: string
      type: 'tool_start'
      toolUseId: string
      name: string
      input: unknown
      needsApproval: boolean
    }
  | {
      conversationId: string
      type: 'tool_result'
      toolUseId: string
      ok: boolean
      summary: string
      resultSet?: ResultSet
    }
  | { conversationId: string; type: 'done'; stopReason: string | null; usage?: AiUsage }
  | { conversationId: string; type: 'error'; message: string }

export interface AiUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}

// ---------------- AI 对话记录（保存在本机） ----------------

export type ChatPart =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | {
      type: 'tool'
      toolUseId: string
      name: string
      input: Record<string, unknown>
      status: 'awaiting' | 'running' | 'ok' | 'error'
      summary?: string
      resultSet?: ResultSet
    }

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text?: string
  parts: ChatPart[]
  error?: string
  usage?: AiUsage
  done?: boolean
}

/** 历史列表里的一项 */
export interface ConversationMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  /** 标题已由用户手动修改：之后保存时不再用第一条提问覆盖。旧记录没有这个字段 */
  titleEdited?: boolean
}

/** 一段完整的对话记录（界面展示用的内容） */
export interface ConversationRecord extends ConversationMeta {
  messages: ChatMessage[]
}

export interface ConversationSaveInput {
  id: string
  title: string
  messages: ChatMessage[]
}

/** 对话记录全文搜索的一条结果 */
export interface ConversationSearchHit extends ConversationMeta {
  /** 第一处命中的位置：标题、用户提问、助手的文字回答、工具调用里的 SQL */
  matchedIn: 'title' | 'question' | 'answer' | 'sql'
  /** 命中处前后的一小段原文（只命中标题时没有） */
  snippet?: string
}

export type AiInlineEvent =
  | { requestId: string; type: 'delta'; text: string }
  | { requestId: string; type: 'done'; sql: string }
  | { requestId: string; type: 'error'; message: string }

export interface MenuItemSpec {
  id?: string
  label?: string
  type?: 'separator'
  enabled?: boolean
  accelerator?: string
  /** 显示为带勾选状态的菜单项 */
  checked?: boolean
  /** 系统编辑动作（剪切 / 拷贝 / 粘贴 / 全选），由 Electron 作用于当前获得焦点的输入区域 */
  role?: 'cut' | 'copy' | 'paste' | 'selectAll'
}

/** 查看执行计划（查询页「执行计划」按钮） */
export interface ExplainRequest {
  connectionId: string
  database?: string
  /** 要看执行计划的一条语句（不含 EXPLAIN），主进程负责拼 EXPLAIN */
  sql: string
  /** 带 ANALYZE（只支持 PostgreSQL，且只对只读语句开放，会真正执行语句） */
  analyze?: boolean
}

export interface ExplainResponse {
  dialect: SqlDialect
  /** 被解释的语句（已去掉末尾分号） */
  sql: string
  /** 实际执行的 EXPLAIN 语句 */
  explainSql: string
  analyze: boolean
  /** 被解释的语句是否通过只读检查（决定界面是否提供 ANALYZE） */
  readonly: boolean
  /** 原始输出：MySQL / PostgreSQL 为 JSON 文本，SQLite 为 [{id, parent, notused, detail}] 的 JSON */
  raw: string
  durationMs: number
}

// ---------------- 数据导入（CSV / JSON） ----------------

export type ImportFormat = 'csv' | 'json'
export type ImportEncoding = 'utf-8' | 'gbk'
export type ImportErrorMode = 'rollback' | 'skip'

/** 通过主进程的打开文件对话框选中的文件；之后只用 token 指代，界面拿不到也传不了任意路径 */
export interface ImportFileInfo {
  token: string
  name: string
  size: number
}

export interface ImportParseOptions {
  format: ImportFormat
  encoding: ImportEncoding
  /** CSV 分隔符：逗号、分号或制表符 */
  delimiter: ',' | ';' | '\t'
  /** CSV 第一行是否为表头 */
  hasHeader: boolean
}

export interface ImportPreviewRequest extends Partial<ImportParseOptions> {
  token: string
  /** 导入到已有表时给出：预览结果顺带返回这张表是否支持事务（MySQL 按存储引擎判断） */
  target?: TableRef
}

export interface ImportPreview extends ImportParseOptions {
  token: string
  name: string
  size: number
  /** 文件列名（CSV 无表头时为 column_1…；JSON 为预览行里出现过的键） */
  columns: string[]
  /** 前 50 行（值转成文本展示；嵌套对象为 JSON 文本） */
  rows: (string | null)[][]
  /** 每行的起始行号 */
  lines: number[]
  /** 按预览行推断的列类型（新建表用） */
  kinds: Array<'integer' | 'decimal' | 'boolean' | 'date' | 'datetime' | 'text'>
  /** JSON 的布局：对象数组或每行一个对象 */
  jsonLayout?: 'array' | 'ndjson'
  /** 预览是否已读完整个文件 */
  complete: boolean
  /** 目标表的存储引擎（只有 MySQL 有） */
  targetEngine?: string
  /** 目标表是否支持事务；false 时不能「整体回滚」，「跳过出错的行」会逐行写入（存储引擎查不到时也为 false，且没有 targetEngine） */
  targetTransactional?: boolean
}

export interface ImportColumnMapping {
  /** 文件列序号（对应 ImportPreview.columns） */
  source: number
  /** 表字段名 */
  target: string
}

export interface ImportStartRequest {
  token: string
  parse: ImportParseOptions
  /** 预览给出的文件列名（JSON 按这些键取值） */
  fileColumns: string[]
  /** 目标表；导入为新表时是用户填写的表名 */
  target: TableRef
  mapping: ImportColumnMapping[]
  /** 空字符串当作 NULL */
  emptyAsNull: boolean
  /** 出错时整体回滚，还是跳过出错的行（按批提交）；Doris / SelectDB 只支持 skip */
  onError: ImportErrorMode
  /** 每批行数（会按列数自动降到数据库参数个数上限以内） */
  batchSize: number
  /** 导入为新表：用户在编辑框里确认的建表语句（只接受一条 CREATE TABLE） */
  createTableSql?: string
}

export interface ImportRowError {
  /** 文件里的行号（CSV 按物理行，引号内换行的记录用起始行号） */
  line: number
  message: string
}

export interface ImportProgress {
  /** preparing：读取表结构、检查存储引擎、打开写连接（还没有写入）；importing：建表与写入 */
  phase?: 'preparing' | 'importing'
  /** 已读取的数据行数 */
  processed: number
  /** 已写入的行数（整体回滚模式下提交前不算最终结果） */
  inserted: number
  skipped: number
  bytesRead: number
  totalBytes: number
}

export interface ImportResult extends ImportProgress {
  status: 'done' | 'failed' | 'cancelled'
  mode: ImportErrorMode
  /** 前 20 条错误 */
  errors: ImportRowError[]
  message: string
  /** 导入为新表时表是否已创建（失败 / 取消时表保留但没有数据） */
  tableCreated: boolean
  /** 硬取消时正在写入、结果未知的行数（只在「跳过出错的行」模式下出现） */
  unknownRows?: number
  durationMs: number
}

export type ImportEvent =
  | { jobId: string; type: 'progress'; progress: ImportProgress }
  | { jobId: string; type: 'done'; result: ImportResult }

// ---------------- 结构对比 ----------------

/** 读取一侧（某个库 / schema）全部表的结构 */
export interface SchemaLoadRequest {
  /** 界面生成的任务 id：进度事件和取消用 */
  jobId: string
  connectionId: string
  database: string
  /** PostgreSQL 的 schema，默认 public */
  schema?: string
}

export interface SchemaLoadProgress {
  jobId: string
  /** 已读取（含失败）的表数 */
  done: number
  total: number
}

export interface SchemaLoadResult {
  /** 实际引擎（以 MySQL 类型保存的 Doris / SelectDB 会被识别出来） */
  dbType: DbType
  serverVersion: string
  database: string
  schema?: string
  /** 读取成功的表（不含视图） */
  tables: TableDetail[]
  views: string[]
  /** PostgreSQL：schema 里的用户自定义类型名（生成脚本时检查目标里有没有同名类型） */
  types?: string[]
  /** 读取失败的表：单独列出，不让整个对比失败 */
  failures: Array<{ table: string; error: string }>
  /** 被取消：tables 只含取消前读到的部分 */
  cancelled: boolean
}
