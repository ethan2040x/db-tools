import { Lock, ShieldAlert } from 'lucide-react'
import type { ConnectionInfo } from '@shared/types'
import { ENV_LABEL, connectionColor } from '@shared/types'

/** 侧边栏连接行上的小徽标：环境名（带连接颜色）+ 只读锁 */
export function EnvBadge({ conn }: { conn: ConnectionInfo }) {
  const color = connectionColor(conn)
  if (!conn.env && !conn.readonly) return null
  return (
    <span className="env-badge-wrap">
      {conn.env && (
        <span className="env-badge" style={{ background: color }} title={`环境：${ENV_LABEL[conn.env]}`}>
          {ENV_LABEL[conn.env]}
        </span>
      )}
      {conn.readonly && (
        <span className="env-readonly" title="只读连接：不允许执行写操作">
          <Lock size={11} />
        </span>
      )}
    </span>
  )
}

/** 查询页 / 表数据页工具栏上的醒目徽标：只在生产连接上显示 */
export function ProdBadge({ conn }: { conn: ConnectionInfo | undefined }) {
  if (conn?.env !== 'prod') return null
  return (
    <span
      className="prod-badge"
      style={{ background: connectionColor(conn) }}
      title={conn.readonly ? `「${conn.name}」是生产环境的只读连接，写操作会被拒绝` : `「${conn.name}」是生产环境，修改数据前会再次确认`}
    >
      <ShieldAlert size={13} />
      {conn.readonly ? '生产 · 只读' : '生产'}
    </span>
  )
}
