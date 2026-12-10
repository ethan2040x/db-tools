import { z } from 'zod'
import type { ResultSet, TableAnnotation, TableDetail } from '@shared/types'
import { annotationKey } from '@shared/annotations'
import type { ConnectionManager } from '../db/manager'
import { errorMessage } from '../db/driver'
import { formatSchema, resultForModel, USER_NOTE_HINT, userNote } from './context'

// 数据库工具的唯一实现：API 直连、Claude Agent、对外 MCP 服务、ACP agent 都走这里，
// 保证只读校验、行数上限和返回格式在所有接入方式下一致。

export const DB_TOOL_NAMES = ['list_tables', 'describe_table', 'run_readonly_query'] as const
export type DbToolName = (typeof DB_TOOL_NAMES)[number]

export function isDbToolName(name: string): name is DbToolName {
  return (DB_TOOL_NAMES as readonly string[]).includes(name)
}

/** AI 只读查询在界面上最多展示的行数（交给模型的最多 50 行） */
export const UI_RESULT_ROWS = 200

export const DB_TOOL_DESCRIPTIONS: Record<DbToolName, string> = {
  list_tables:
    '列出一个数据库里的全部表和视图及其列（Elasticsearch 为全部索引及字段，Redis 为按键名前缀划分的键分组）。当需要查看当前数据库以外的其他库，或 <schema> 中的结构被省略、需要刷新时调用。',
  describe_table:
    '查看一张表或视图的完整结构：列类型、可空、默认值、注释、主键、索引、外键和建表 DDL（Elasticsearch 为索引的 mapping 与 settings；Redis 传键分组如 user:*，返回键数量、类型分布、hash 字段和示例键）。在编写依赖具体列定义的查询、分析索引与性能、或确认外键关系之前调用。',
  run_readonly_query:
    '在当前连接上执行一条只读查询，返回最多 50 行结果。用于回答关于数据的问题、查看样例数据和取值分布、验证你写的查询能否正确运行、查看执行计划。SQL 数据库：只允许 SELECT、WITH、SHOW、DESCRIBE、EXPLAIN，在只读环境中执行。Elasticsearch：可以是 ES SQL（SELECT ...），也可以是控制台格式的只读请求（第一行如 GET /索引/_search，换行后是 JSON 请求体；只允许 GET，或 POST 到 _search、_count、_sql 等查询接口），结果会附带原始 JSON。Redis：一条读取命令（GET、MGET、HGETALL、LRANGE、SMEMBERS、ZRANGE、XRANGE、SCAN、TYPE、TTL、EXISTS、DBSIZE、INFO 等），不允许 KEYS 和任何写命令。一次只能执行一条语句；超过 30 秒会被中止。'
}

const PARAM = {
  database: '数据库名；省略时使用当前数据库',
  table: '表名（不含库名）',
  schema: 'PostgreSQL 的 schema，默认 public；MySQL/SQLite 忽略',
  sql: '要执行的一条只读查询：SQL（使用当前连接的方言），Elasticsearch 控制台格式请求 / ES SQL，或一条 Redis 读取命令',
  purpose: '用一句话说明为什么要执行这条查询（会展示给用户）'
}

/** Messages API 用的 JSON Schema 定义 */
export const DB_TOOL_JSON_SCHEMAS: Record<DbToolName, { type: 'object'; properties: Record<string, unknown>; required: string[] }> = {
  list_tables: {
    type: 'object',
    properties: { database: { type: 'string', description: PARAM.database } },
    required: []
  },
  describe_table: {
    type: 'object',
    properties: {
      table: { type: 'string', description: PARAM.table },
      schema: { type: 'string', description: PARAM.schema },
      database: { type: 'string', description: PARAM.database }
    },
    required: ['table']
  },
  run_readonly_query: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: PARAM.sql },
      purpose: { type: 'string', description: PARAM.purpose },
      database: { type: 'string', description: PARAM.database }
    },
    required: ['sql', 'purpose']
  }
}

/** Agent SDK / MCP 服务用的 Zod 参数定义 */
export const DB_TOOL_SHAPES = {
  list_tables: { database: z.string().optional().describe(PARAM.database) },
  describe_table: {
    table: z.string().min(1).describe(PARAM.table),
    schema: z.string().optional().describe(PARAM.schema),
    database: z.string().optional().describe(PARAM.database)
  },
  run_readonly_query: {
    sql: z.string().min(1).describe(PARAM.sql),
    purpose: z.string().optional().describe(PARAM.purpose),
    database: z.string().optional().describe(PARAM.database)
  }
} satisfies Record<DbToolName, z.ZodRawShape>

// 执行时的校验比对外声明的更宽容：模型偶尔会给可选参数传 null
const ListTablesInput = z.object({ database: z.string().nullish() })
const DescribeTableInput = z.object({
  table: z.string().min(1),
  schema: z.string().nullish(),
  database: z.string().nullish()
})
const RunQueryInput = z.object({
  sql: z.string().min(1),
  purpose: z.string().nullish(),
  database: z.string().nullish()
})

/** 工具作用的连接与默认数据库 */
export interface ToolTarget {
  connectionId?: string
  database?: string
}

export interface ToolOutcome {
  ok: boolean
  /** 交给模型的文本 */
  text: string
  /** 展示在界面上的一行摘要 */
  summary: string
  resultSet?: ResultSet
}

export interface ToolRunOptions {
  /** 只读校验通过后、真正执行查询前征求用户同意；返回 false 表示拒绝 */
  approve?: (query: { sql: string; purpose?: string }) => Promise<boolean>
}

export class ToolError extends Error {}

const NO_CONNECTION = '当前没有选中数据库连接，无法访问数据库。请让用户先在左侧选择一个连接。'
const DENIED = '用户拒绝执行这条查询。请不要重复尝试同一查询，可以直接给出 SQL 让用户自己决定是否执行。'

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input)
  if (!r.success) {
    throw new ToolError(JSON.stringify({ INVALID_JSON: JSON.stringify(input), issues: r.error.issues.map((i) => i.message) }))
  }
  return r.data
}

/**
 * 只读校验（不执行）。返回拒绝原因；参数不合法或没有连接时返回 null，交给 runDbTool 报错。
 * 供需要在执行前单独弹确认框的接入方式使用，避免让用户确认一条注定会被拒绝的语句。
 */
export async function readonlyRejection(manager: ConnectionManager, target: ToolTarget, input: unknown): Promise<string | null> {
  const parsed = RunQueryInput.safeParse(input)
  if (!parsed.success || !target.connectionId) return null
  try {
    // 走 SSH 隧道的连接要先建好隧道才能拿到驱动
    const check = (await manager.ready(target.connectionId)).checkReadonly(parsed.data.sql)
    return check.ok ? null : `已拒绝执行：${check.reason}`
  } catch {
    return null
  }
}

/** 执行一个数据库工具。不会抛异常：失败时返回 ok=false 和给模型看的错误文本 */
export async function runDbTool(
  manager: ConnectionManager,
  name: string,
  input: unknown,
  target: ToolTarget,
  opts: ToolRunOptions = {}
): Promise<ToolOutcome> {
  try {
    if (!target.connectionId) throw new ToolError(NO_CONNECTION)
    const connectionId = target.connectionId
    // 走 SSH 隧道的连接先建好隧道，之后的同步调用（defaultDatabase 等）才可用
    const driver = await manager.ready(connectionId)
    const dialect = driver.type
    const currentDb = target.database || manager.defaultDatabase(connectionId) || ''

    switch (name) {
      case 'list_tables': {
        const args = parseInput(ListTablesInput, input)
        const database = args.database || currentDb
        const snap = await manager.schemaSnapshot(connectionId, database, true)
        const { text, annotated } = formatSchema(snap, dialect, manager.annotations(connectionId, database))
        return {
          ok: true,
          text: text ? (annotated ? `${text}\n${USER_NOTE_HINT}` : text) : '（该库没有表）',
          summary: `${database}：${snap.tables.length} 张表/视图`
        }
      }
      case 'describe_table': {
        const args = parseInput(DescribeTableInput, input)
        const database = args.database || currentDb
        const schema = dialect === 'postgres' ? args.schema || 'public' : undefined
        const detail = await manager.describeTable({ connectionId, database, schema, table: args.table })
        const ann = manager.annotations(connectionId, database)[annotationKey(dialect, schema, args.table)]
        return {
          ok: true,
          text: formatTableDetail(detail, ann),
          summary: `${detail.columns.length} 列，${detail.indexes.length} 个索引`
        }
      }
      case 'run_readonly_query': {
        const args = parseInput(RunQueryInput, input)
        const check = driver.checkReadonly(args.sql)
        if (!check.ok) throw new ToolError(`已拒绝执行：${check.reason}`)
        if (opts.approve && !(await opts.approve({ sql: args.sql, purpose: args.purpose ?? undefined }))) throw new ToolError(DENIED)
        const started = performance.now()
        const rs = await driver.runReadonly(args.database || currentDb, args.sql, UI_RESULT_ROWS)
        const ms = Math.round(performance.now() - started)
        return {
          ok: true,
          text: resultForModel(rs),
          summary: `${rs.rows.length}${rs.truncated ? '+' : ''} 行 · ${ms} ms`,
          resultSet: rs
        }
      }
      default:
        throw new ToolError(`未知工具 ${name}`)
    }
  } catch (e) {
    const msg = e instanceof ToolError ? e.message : errorMessage(e)
    return { ok: false, text: msg, summary: msg }
  }
}

export const QUERY_DENIED_MESSAGE = DENIED

/** describe_table 的返回文本；有用户备注时紧跟在数据库注释后面，并标明来源 */
export function formatTableDetail(d: TableDetail, ann?: TableAnnotation): string {
  const lines: string[] = [`${d.type === 'view' ? '视图' : '表'} ${d.name}${d.comment ? `（${d.comment}）` : ''}${ann?.note ? ` ${userNote(ann.note)}` : ''}`, '列:']
  for (const c of d.columns) {
    const flags = [
      c.isPrimaryKey ? 'PK' : '',
      c.nullable ? 'NULL' : 'NOT NULL',
      c.autoIncrement ? '自增' : '',
      c.defaultValue !== null ? `DEFAULT ${c.defaultValue}` : ''
    ].filter(Boolean)
    const cn = ann?.columns?.[c.name]
    lines.push(`- ${c.name} ${c.dataType} ${flags.join(' ')}${c.comment ? ` -- ${c.comment}` : ''}${cn ? ` ${userNote(cn)}` : ''}`)
  }
  if (d.indexes.length) {
    lines.push('索引:')
    for (const i of d.indexes) lines.push(`- ${i.name} (${i.columns.join(', ')})${i.primary ? ' 主键' : i.unique ? ' 唯一' : ''}`)
  }
  if (d.foreignKeys.length) {
    lines.push('外键:')
    for (const f of d.foreignKeys) lines.push(`- ${f.name}: (${f.columns.join(', ')}) -> ${f.refTable}(${f.refColumns.join(', ')})`)
  }
  const ddl = d.ddl.length > 6000 ? d.ddl.slice(0, 6000) + '\n…（已截断）' : d.ddl
  lines.push('DDL:', ddl)
  if (ann?.note || d.columns.some((c) => ann?.columns?.[c.name])) lines.push(USER_NOTE_HINT)
  return lines.join('\n')
}
