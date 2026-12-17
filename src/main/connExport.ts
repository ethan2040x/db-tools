// 批量导出连接：把已保存的连接写成「导入连接」认识的 YAML 文件，导出的文件可以直接在本工具（或另一台机器上）导入
import { homedir } from 'node:os'
import { stringify } from 'yaml'
import { SSH_DEFAULT_PORT, redisModeOf, type ConnectionInput } from '@shared/types'

export interface ConnectionExportOptions {
  /** 是否把密码（连接密码、SSH 密码与私钥口令、哨兵密码）以明文写入文件 */
  includePasswords: boolean
  /** 用户主目录：以它开头的文件路径写成 ~/…，换一台机器导入也能用 */
  home?: string
  /** 文件头里的导出时间（测试用） */
  now?: Date
}

/** 主目录下的路径写成 ~/…（导入时会展开回来） */
export function contractHome(p: string, home = homedir()): string {
  if (!home || home === '/') return p
  const h = home.replace(/\/+$/, '')
  return p === h ? '~' : p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p
}

type Out = Record<string, unknown>

/** 一个连接 → YAML 里的一项。字段名与导入模板一致（下划线写法），只写有值的字段 */
export function connectionToYamlItem(c: ConnectionInput, opts: ConnectionExportOptions): Out {
  const home = opts.home ?? homedir()
  const secret = (v: string | undefined) => (opts.includePasswords && v ? v : undefined)
  const o: Out = { name: c.name, type: c.type }
  if (c.type === 'sqlite') {
    if (c.filePath) o.file = contractHome(c.filePath, home)
  } else {
    const mode = redisModeOf(c)
    if (c.type === 'redis' && mode !== 'standalone') o.redis_mode = mode
    if (mode === 'cluster') o.nodes = c.nodes ?? []
    else if (mode === 'sentinel') {
      o.sentinels = c.sentinels ?? []
      o.master_name = c.masterName
    } else {
      o.host = c.host
      o.port = c.port
    }
    o.user = c.user
    if (c.type === 'elasticsearch' && c.authMode) o.auth_mode = c.authMode
    o.password = secret(c.password)
    if (mode === 'sentinel') o.sentinel_password = secret(c.sentinelPassword)
    if (mode !== 'standalone' && c.natMap?.length) o.nat_map = c.natMap
    o.database = c.database
    if (c.ssl) o.ssl = true
  }
  o.env = c.env
  o.color = c.color
  // 导入时生产环境没写 readonly 会默认只读：生产环境的可写连接要显式写 false
  if (c.readonly) o.readonly = true
  else if (c.env === 'prod') o.readonly = false
  if (c.type !== 'sqlite' && c.ssh && (c.ssh.enabled || c.ssh.host)) {
    const s = c.ssh
    const ssh: Out = {}
    // 导入时 ssh 默认启用：只有未启用时才写 enabled
    if (!s.enabled) ssh.enabled = false
    ssh.host = s.host || undefined
    if (s.port && s.port !== SSH_DEFAULT_PORT) ssh.port = s.port
    ssh.user = s.user || undefined
    ssh.auth = s.authMode
    if (s.authMode === 'password') ssh.password = secret(s.password)
    if (s.authMode === 'key') {
      if (s.privateKeyPath) ssh.private_key = contractHome(s.privateKeyPath, home)
      ssh.passphrase = secret(s.passphrase)
    }
    o.ssh = ssh
  }
  return o
}

const pad = (n: number) => String(n).padStart(2, '0')
const stamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`

/** 导出文件的默认文件名：connections-20261216.yaml */
export function defaultExportFileName(d = new Date()): string {
  return `connections-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.yaml`
}

/** 生成导出文件内容：带说明注释的 YAML，格式与「导入连接」的 YAML 文件相同 */
export function connectionsToYaml(configs: ConnectionInput[], opts: ConnectionExportOptions): string {
  const header = [
    '# AI DB Tools 连接导出',
    `# 导出时间：${stamp(opts.now ?? new Date())}，共 ${configs.length} 个连接，${opts.includePasswords ? '包含密码明文，请妥善保管，用完后删除' : '不含密码（导入后在编辑连接时补填）'}`,
    '# 在应用里「文件 → 导入连接…」选择本文件即可导入；字段说明见导入对话框里的「保存模板…」。',
    ''
  ].join('\n')
  // undefined 的字段 stringify 时自动省略；lineWidth: 0 不折行，长密码、长路径原样一行写出
  const body = stringify({ connections: configs.map((c) => connectionToYamlItem(c, opts)) }, { lineWidth: 0, minContentWidth: 0 })
  return `${header}\n${body}`
}
