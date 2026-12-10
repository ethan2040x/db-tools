// 只读连接与生产连接保护：把编辑器文本切成逐条语句，再用各数据库已有的只读检查逐条判断
import { checkReadonlySql, splitStatements, type ReadonlyCheck } from './sql'
import { checkReadonlyEs, splitEsRequests } from './es'
import { checkReadonlyRedis, splitRedisCommands } from './redis'
import { sqlDialect, type DbType } from './types'

/** 把一段文本切成可单独检查的 SQL 语句 / ES 请求 / Redis 命令 */
export function splitForReadonlyCheck(type: DbType, text: string): string[] {
  if (type === 'elasticsearch') return splitEsRequests(text).map((r) => r.text)
  if (type === 'redis') {
    try {
      return splitRedisCommands(text).map((c) => c.text)
    } catch {
      // 解析失败（如引号不配对）：整体交给只读检查，由它给出原因
      return [text]
    }
  }
  return splitStatements(text, sqlDialect(type) ?? 'mysql').map((s) => s.sql)
}

/** 与各驱动 checkReadonly 相同的判断（界面侧使用；主进程直接调驱动的 checkReadonly） */
export function checkReadonlyByType(type: DbType, text: string): ReadonlyCheck {
  if (type === 'elasticsearch') return checkReadonlyEs(text)
  if (type === 'redis') return checkReadonlyRedis(text)
  return checkReadonlySql(text, sqlDialect(type) ?? 'mysql')
}

export interface WriteStatement {
  sql: string
  reason: string
}

/** 找出不是只读的语句（逐条检查）；check 默认用 checkReadonlyByType */
export function findWriteStatements(
  type: DbType,
  text: string,
  check: (piece: string) => ReadonlyCheck = (piece) => checkReadonlyByType(type, piece)
): WriteStatement[] {
  const out: WriteStatement[] = []
  for (const piece of splitForReadonlyCheck(type, text)) {
    const r = check(piece)
    if (!r.ok) out.push({ sql: piece, reason: r.reason ?? '不是只读语句' })
  }
  return out
}

/** 截断过长的语句，用于提示文案 */
export function shortStatement(sql: string, max = 160): string {
  const s = sql.trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}
