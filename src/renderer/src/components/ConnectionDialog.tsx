import { useEffect, useState } from 'react'
import { CheckCircle2, FilePlus2, FolderOpen, Loader2, ShieldCheck, XCircle } from 'lucide-react'
import type { ConnectionEnv, ConnectionInput, DbType, RedisMode, SshAuthMode, SshInput } from '@shared/types'
import {
  CONNECTION_COLORS,
  CONNECTION_ENVS,
  DB_TYPES,
  DB_TYPE_LABEL,
  DEFAULT_PORT,
  ENV_DEFAULT_COLOR,
  ENV_LABEL,
  REDIS_MODES,
  SSH_DEFAULT_PORT,
  redisModeOf
} from '@shared/types'

const DEFAULT_USER: Record<DbType, string | undefined> = {
  mysql: 'root',
  postgres: 'postgres',
  sqlite: undefined,
  doris: 'root',
  selectdb: 'admin',
  elasticsearch: 'elastic',
  redis: undefined
}

const HOST_HINT: Partial<Record<DbType, string>> = {
  doris: 'FE 节点地址；端口为 FE 的 MySQL 协议端口（query_port，默认 9030）。',
  selectdb: '实例的 MySQL 协议连接地址与端口（在 SelectDB 控制台的“连接信息”中查看）。',
  redis: '单机实例或主从中主节点的地址。Cluster 和 Sentinel 请在上面的「部署模式」里选择。',
  elasticsearch: '可以只填主机，也可以填完整地址，如 https://xxx.es.example.com（此时端口可留空）。'
}
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'

const EMPTY: ConnectionInput = { name: '', type: 'mysql', host: '127.0.0.1', port: 3306, user: 'root', database: '' }

/** 多行文本 ↔ 每行一项的列表（空行去掉） */
const toLines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

const SSH_EMPTY: SshInput = { enabled: true, host: '', port: SSH_DEFAULT_PORT, user: '', authMode: 'password' }

const SSH_AUTH_MODES: { value: SshAuthMode; label: string }[] = [
  { value: 'password', label: '密码' },
  { value: 'key', label: '私钥' },
  { value: 'agent', label: 'SSH agent' }
]

/** 从“主机指纹变化”的报错里取出跳板机和新指纹，供「信任新指纹」使用 */
function parseHostKeyMismatch(text: string): { host: string; port: number; fingerprint: string } | null {
  const fp = /当前的指纹：(SHA256:[A-Za-z0-9+/]+)/.exec(text)
  const hp = /跳板机：(.+):(\d+)\s*$/m.exec(text)
  return fp && hp ? { host: hp[1], port: Number(hp[2]), fingerprint: fp[1] } : null
}

export function ConnectionDialog() {
  const { open, editing } = useApp((s) => s.connectionDialog)
  const close = useApp((s) => s.closeConnectionDialog)
  const loadConnections = useApp((s) => s.loadConnections)
  const disconnect = useApp((s) => s.disconnect)
  const [form, setForm] = useState<ConnectionInput>(EMPTY)
  const [password, setPassword] = useState('')
  const [sshPassword, setSshPassword] = useState('')
  const [sshPassphrase, setSshPassphrase] = useState('')
  // Redis Cluster / Sentinel：多行输入先按文本保存，提交时再拆成列表
  const [nodesText, setNodesText] = useState('')
  const [sentinelsText, setSentinelsText] = useState('')
  const [natMapText, setNatMapText] = useState('')
  const [sentinelPassword, setSentinelPassword] = useState('')
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const isEdit = !!editing?.id
  useEffect(() => {
    if (!open) return
    setForm(editing ? { ...editing, id: editing.id || undefined } : EMPTY)
    setPassword('')
    setSshPassword('')
    setSshPassphrase('')
    setNodesText(editing?.nodes?.join('\n') ?? '')
    setSentinelsText(editing?.sentinels?.join('\n') ?? '')
    setNatMapText(editing?.natMap?.join('\n') ?? '')
    setSentinelPassword('')
    setResult(null)
  }, [open, editing])

  if (!open) return null

  const set = (patch: Partial<ConnectionInput>) => {
    setForm((f) => ({ ...f, ...patch }))
    setResult(null)
  }

  const setType = (type: DbType) => {
    set({
      type,
      port: DEFAULT_PORT[type],
      user: DEFAULT_USER[type],
      host: type === 'sqlite' ? undefined : form.host || '127.0.0.1',
      authMode: type === 'elasticsearch' ? (form.authMode ?? 'basic') : undefined
    })
  }
  // 选「生产」时默认勾上只读（用户可以再取消）
  const setEnv = (env: ConnectionEnv | undefined) => set(env === 'prod' && form.env !== 'prod' ? { env, readonly: true } : { env })

  const setSsh = (patch: Partial<SshInput>) => set({ ssh: { ...(form.ssh ?? SSH_EMPTY), ...patch } })
  const ssh = form.type !== 'sqlite' && form.ssh?.enabled && !(form.type === 'redis' && redisModeOf(form) !== 'standalone') ? form.ssh : undefined
  const savedSsh = isEdit ? editing?.ssh : undefined

  const isEs = form.type === 'elasticsearch'
  const isRedis = form.type === 'redis'
  const apiKeyMode = isEs && form.authMode === 'apikey'
  const redisMode = redisModeOf(form)
  // Cluster / Sentinel 的节点地址由服务端返回，SSH 隧道无法逐一改写（主进程同样会拒绝）
  const sshBlocked = isRedis && redisMode !== 'standalone'
  const setText = (setter: (v: string) => void) => (v: string) => {
    setter(v)
    setResult(null)
  }
  const defaultName = (): string => {
    if (form.type === 'sqlite') return form.filePath?.split('/').pop() ?? 'SQLite'
    if (isRedis && redisMode === 'cluster') return toLines(nodesText)[0] ?? 'Redis Cluster'
    if (isRedis && redisMode === 'sentinel') return form.masterName?.trim() || 'Redis Sentinel'
    return `${form.host}:${form.port}`
  }

  // 编辑时密码留空表示不修改
  const input = (): ConnectionInput => ({
    id: form.id,
    type: form.type,
    host: form.host,
    port: form.port,
    database: form.database,
    filePath: form.filePath,
    ssl: form.ssl,
    authMode: form.type === 'elasticsearch' ? (form.authMode ?? 'basic') : undefined,
    env: form.env,
    color: form.color,
    readonly: !!form.readonly,
    user: form.type === 'elasticsearch' && form.authMode === 'apikey' ? undefined : form.user,
    name: form.name.trim() || defaultName(),
    password: password ? password : isEdit && editing?.hasPassword ? undefined : '',
    // Redis 部署模式：单机不写 redisMode（与旧数据一致）；只带当前模式用得到的字段。哨兵密码留空表示不修改
    redisMode: isRedis && redisMode !== 'standalone' ? redisMode : undefined,
    nodes: isRedis && redisMode === 'cluster' ? toLines(nodesText) : undefined,
    sentinels: isRedis && redisMode === 'sentinel' ? toLines(sentinelsText) : undefined,
    masterName: isRedis && redisMode === 'sentinel' ? form.masterName?.trim() : undefined,
    sentinelPassword:
      isRedis && redisMode === 'sentinel' ? (sentinelPassword ? sentinelPassword : isEdit && editing?.hasSentinelPassword ? undefined : '') : undefined,
    natMap: sshBlocked ? toLines(natMapText) : undefined,
    // SQLite 不适用；从没配过 SSH 的连接不写这个字段。SSH 密码和口令同样是留空表示不修改
    ssh:
      form.type === 'sqlite' || !form.ssh
        ? undefined
        : {
            // Redis Cluster / Sentinel 不支持隧道：保留填过的跳板机信息，但不启用
            enabled: !!form.ssh.enabled && !sshBlocked,
            host: form.ssh.host,
            port: form.ssh.port,
            user: form.ssh.user,
            authMode: form.ssh.authMode,
            privateKeyPath: form.ssh.privateKeyPath,
            password: sshPassword ? sshPassword : savedSsh?.hasPassword ? undefined : '',
            passphrase: sshPassphrase ? sshPassphrase : savedSsh?.hasPassphrase ? undefined : ''
          }
  })

  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      const v = await api.connections.test(input())
      setResult({ ok: true, text: `连接成功：${v}` })
    } catch (e) {
      setResult({ ok: false, text: errMsg(e) })
    } finally {
      setTesting(false)
    }
  }

  const save = async () => {
    if (form.type === 'sqlite' && !form.filePath) {
      setResult({ ok: false, text: '请选择 SQLite 数据库文件' })
      return
    }
    setSaving(true)
    try {
      const info = await api.connections.save(input())
      if (isEdit) await disconnect(info.id)
      await loadConnections()
      toast(`已保存连接「${info.name}」`, 'success')
      close()
    } catch (e) {
      setResult({ ok: false, text: errMsg(e) })
    } finally {
      setSaving(false)
    }
  }

  const pickKeyFile = async () => {
    const path = await api.ui.openFile({ title: '选择 SSH 私钥文件' })
    if (path) setSsh({ privateKeyPath: path })
  }

  const mismatch = result && !result.ok ? parseHostKeyMismatch(result.text) : null
  const trustHostKey = async () => {
    if (!mismatch) return
    const ok = await api.ui.confirm({
      message: '信任跳板机的新指纹？',
      detail: `跳板机：${mismatch.host}:${mismatch.port}\n新指纹：${mismatch.fingerprint}\n\n请先向管理员核对（可在跳板机上执行 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 查看），确认不是中间人攻击再信任。`,
      okLabel: '信任新指纹',
      danger: true
    })
    if (!ok) return
    try {
      await api.connections.trustHostKey(mismatch.host, mismatch.port, mismatch.fingerprint)
      setResult({ ok: true, text: '已信任新指纹，请重新测试连接。' })
    } catch (e) {
      setResult({ ok: false, text: errMsg(e) })
    }
  }

  const pickFile = async (create: boolean) => {
    const path = await api.ui.openFile({
      title: create ? '新建 SQLite 数据库' : '选择 SQLite 数据库文件',
      create,
      filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db', 'db3'] }, { name: '所有文件', extensions: ['*'] }]
    })
    if (path) set({ filePath: path, name: form.name || (path.split('/').pop() ?? '') })
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal" onKeyDown={(e) => e.key === 'Escape' && close()}>
        <div className="modal-head">{isEdit ? '编辑连接' : '新建连接'}</div>
        <div className="modal-body">
          <div className="form-row">
            <label>类型</label>
            <div className="segmented" style={{ flexWrap: 'wrap' }}>
              {DB_TYPES.map((t) => (
                <button key={t} className={form.type === t ? 'on' : ''} onClick={() => setType(t)} disabled={isEdit && form.type !== t}>
                  {DB_TYPE_LABEL[t]}
                </button>
              ))}
            </div>
          </div>
          <div className="form-row">
            <label>连接名</label>
            <input className="input" autoFocus placeholder="例如：本地开发库" value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </div>
          {form.type === 'sqlite' ? (
            <div className="form-row">
              <label>数据库文件</label>
              <div className="form-inline">
                <input className="input mono" style={{ flex: 1 }} value={form.filePath ?? ''} onChange={(e) => set({ filePath: e.target.value })} placeholder="/path/to/database.sqlite" />
                <button className="icon-btn" title="选择文件" onClick={() => void pickFile(false)}>
                  <FolderOpen size={15} />
                </button>
                <button className="icon-btn" title="新建数据库文件" onClick={() => void pickFile(true)}>
                  <FilePlus2 size={15} />
                </button>
              </div>
            </div>
          ) : (
            <>
              {isRedis && (
                <div className="form-row">
                  <label>部署模式</label>
                  <div className="segmented">
                    {REDIS_MODES.map((m) => (
                      <button key={m.value} className={redisMode === m.value ? 'on' : ''} onClick={() => set({ redisMode: m.value as RedisMode })}>
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {isRedis && redisMode === 'cluster' && (
                <div className="form-row">
                  <label>节点</label>
                  <textarea
                    className="textarea mono"
                    rows={3}
                    spellCheck={false}
                    placeholder={'10.0.0.1:7000\n10.0.0.2:7000'}
                    value={nodesText}
                    onChange={(e) => setText(setNodesText)(e.target.value)}
                  />
                  <div className="hint">填写一个或多个节点（主机:端口，每行一个），其余节点从集群自动发现。Cluster 只有 db0。</div>
                </div>
              )}
              {isRedis && redisMode === 'sentinel' && (
                <>
                  <div className="form-row">
                    <label>哨兵</label>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      spellCheck={false}
                      placeholder={'10.0.0.1:26379\n10.0.0.2:26379'}
                      value={sentinelsText}
                      onChange={(e) => setText(setSentinelsText)(e.target.value)}
                    />
                    <div className="hint">哨兵地址（主机:端口，每行一个，端口默认 26379）。连接时先问哨兵当前的主节点，主从切换后自动连到新主。</div>
                  </div>
                  <div className="form-row">
                    <label>主节点名称</label>
                    <input className="input" placeholder="mymaster" value={form.masterName ?? ''} onChange={(e) => set({ masterName: e.target.value })} />
                  </div>
                  <div className="form-row">
                    <label>哨兵密码</label>
                    <input
                      className="input"
                      type="password"
                      placeholder={isEdit && editing?.hasSentinelPassword ? '已保存（留空则不修改）' : '哨兵没有设置密码时留空'}
                      value={sentinelPassword}
                      onChange={(e) => setText(setSentinelPassword)(e.target.value)}
                    />
                  </div>
                </>
              )}
              {sshBlocked && (
                <div className="form-row">
                  <label>地址映射</label>
                  <textarea
                    className="textarea mono"
                    rows={2}
                    spellCheck={false}
                    placeholder="可选，例如 10.0.1.2:6379=127.0.0.1:17001"
                    value={natMapText}
                    onChange={(e) => setText(setNatMapText)(e.target.value)}
                  />
                  <div className="hint">
                    可选。服务端返回的{redisMode === 'cluster' ? '节点' : '主节点'}地址本机连不上时（云上或容器里常见，返回的是内网地址），每行写一条「内网地址:端口=可达地址:端口」。不填就直接用服务端返回的地址。
                  </div>
                </div>
              )}
              {!sshBlocked && (
              <div className="form-row">
                <label>{isEs ? '地址' : '主机'}</label>
                <div className="form-inline">
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder={isEs ? '127.0.0.1 或 https://…' : ''}
                    value={form.host ?? ''}
                    onChange={(e) => set({ host: e.target.value })}
                  />
                  <span className="muted">端口</span>
                  <input
                    className="input"
                    style={{ width: 80 }}
                    value={form.port ?? ''}
                    onChange={(e) => set({ port: Number(e.target.value.replace(/\D/g, '')) || undefined })}
                  />
                </div>
              </div>
              )}
              {!sshBlocked && HOST_HINT[form.type] && (
                <div className="form-row" style={{ marginTop: -4 }}>
                  <div className="hint" style={{ marginTop: 0 }}>
                    {HOST_HINT[form.type]}
                  </div>
                </div>
              )}
              {isEs && (
                <div className="form-row">
                  <label>认证方式</label>
                  <div className="segmented">
                    <button className={!apiKeyMode ? 'on' : ''} onClick={() => set({ authMode: 'basic' })}>
                      用户名密码
                    </button>
                    <button className={apiKeyMode ? 'on' : ''} onClick={() => set({ authMode: 'apikey' })}>
                      API Key
                    </button>
                  </div>
                </div>
              )}
              {!apiKeyMode && (
                <div className="form-row">
                  <label>用户名</label>
                  <input
                    className="input"
                    placeholder={isEs ? '未开启安全认证时留空' : isRedis ? `可选：Redis 6+ 的 ACL 用户名，一般留空${sshBlocked ? '（用于数据节点）' : ''}` : ''}
                    value={form.user ?? ''}
                    onChange={(e) => set({ user: e.target.value })}
                  />
                </div>
              )}
              <div className="form-row">
                <label>{apiKeyMode ? 'API Key' : '密码'}</label>
                <input
                  className="input"
                  type="password"
                  placeholder={isEdit && editing?.hasPassword ? '已保存（留空则不修改）' : ''}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    setResult(null)
                  }}
                />
                <div className="hint">{apiKeyMode ? '填写 API Key 的 encoded 值。' : ''}密码和 Key 都用 macOS 钥匙串加密后保存在本机。</div>
              </div>
              {!isEs && !(isRedis && redisMode === 'cluster') && (
              <div className="form-row">
                <label>默认数据库</label>
                <input
                  className="input"
                  placeholder={form.type === 'postgres' ? 'postgres' : isRedis ? '库编号，默认 0' : '可选'}
                  value={form.database ?? ''}
                  onChange={(e) => set({ database: e.target.value })}
                />
              </div>
              )}
              <div className="form-row">
                <label>{isEs ? 'HTTPS' : 'SSL'}</label>
                <label className="form-inline" style={{ textAlign: 'left', color: 'var(--fg)' }}>
                  <input type="checkbox" checked={!!form.ssl} onChange={(e) => set({ ssl: e.target.checked })} />{' '}
                  {isEs ? '使用 HTTPS（不校验证书）' : isRedis ? '使用 TLS 连接（不校验证书）' : '使用 SSL 连接（不校验证书）'}
                </label>
              </div>
              <div className="form-row">
                <label>SSH 隧道</label>
                <label className="form-inline" style={{ textAlign: 'left', color: sshBlocked ? 'var(--fg-muted)' : 'var(--fg)' }}>
                  <input type="checkbox" disabled={sshBlocked} checked={!!form.ssh?.enabled && !sshBlocked} onChange={(e) => setSsh({ enabled: e.target.checked })} /> 通过 SSH 跳板机连接
                </label>
                {ssh && <div className="hint">启用后，上面的{isEs ? '地址' : '主机'}和端口按跳板机能访问到的地址填写（如内网地址）。</div>}
                {sshBlocked && (
                  <div className="hint">
                    {redisMode === 'cluster' ? 'Cluster' : 'Sentinel'} 模式不支持 SSH 隧道：节点地址由服务端返回，隧道无法逐一改写。需要经跳板机访问时，请改用「单机 / 主从」模式直连主节点。
                  </div>
                )}
              </div>
              {ssh && (
                <>
                  <div className="form-row">
                    <label>跳板机</label>
                    <div className="form-inline">
                      <input className="input" style={{ flex: 1 }} placeholder="bastion.example.com" value={ssh.host} onChange={(e) => setSsh({ host: e.target.value })} />
                      <span className="muted">端口</span>
                      <input
                        className="input"
                        style={{ width: 80 }}
                        value={ssh.port ?? ''}
                        placeholder={String(SSH_DEFAULT_PORT)}
                        onChange={(e) => setSsh({ port: Number(e.target.value.replace(/\D/g, '')) || undefined })}
                      />
                    </div>
                  </div>
                  <div className="form-row">
                    <label>SSH 用户名</label>
                    <input className="input" value={ssh.user} onChange={(e) => setSsh({ user: e.target.value })} />
                  </div>
                  <div className="form-row">
                    <label>SSH 认证</label>
                    <div className="segmented">
                      {SSH_AUTH_MODES.map((m) => (
                        <button key={m.value} className={ssh.authMode === m.value ? 'on' : ''} onClick={() => setSsh({ authMode: m.value })}>
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {ssh.authMode === 'password' && (
                    <div className="form-row">
                      <label>SSH 密码</label>
                      <input
                        className="input"
                        type="password"
                        placeholder={savedSsh?.hasPassword ? '已保存（留空则不修改）' : ''}
                        value={sshPassword}
                        onChange={(e) => {
                          setSshPassword(e.target.value)
                          setResult(null)
                        }}
                      />
                    </div>
                  )}
                  {ssh.authMode === 'key' && (
                    <>
                      <div className="form-row">
                        <label>私钥文件</label>
                        <div className="form-inline">
                          <input
                            className="input mono"
                            style={{ flex: 1 }}
                            placeholder="~/.ssh/id_ed25519"
                            value={ssh.privateKeyPath ?? ''}
                            onChange={(e) => setSsh({ privateKeyPath: e.target.value })}
                          />
                          <button className="icon-btn" title="选择私钥文件" onClick={() => void pickKeyFile()}>
                            <FolderOpen size={15} />
                          </button>
                        </div>
                      </div>
                      <div className="form-row">
                        <label>私钥口令</label>
                        <input
                          className="input"
                          type="password"
                          placeholder={savedSsh?.hasPassphrase ? '已保存（留空则不修改）' : '私钥没有口令时留空'}
                          value={sshPassphrase}
                          onChange={(e) => {
                            setSshPassphrase(e.target.value)
                            setResult(null)
                          }}
                        />
                      </div>
                    </>
                  )}
                  {ssh.authMode === 'agent' && (
                    <div className="form-row">
                      <label />
                      <div className="hint" style={{ marginTop: 0 }}>
                        使用环境变量 SSH_AUTH_SOCK 指向的 ssh-agent 中已加载的密钥。
                      </div>
                    </div>
                  )}
                  <div className="form-row">
                    <label />
                    <div className="hint" style={{ marginTop: 0 }}>
                      首次连接时记下跳板机的主机指纹，之后指纹变化会拒绝连接。SSH 密码和口令同样加密后保存在本机。
                    </div>
                  </div>
                </>
              )}
            </>
          )}
          <div className="form-row">
            <label>环境</label>
            <div className="segmented">
              <button className={!form.env ? 'on' : ''} onClick={() => setEnv(undefined)}>
                未设置
              </button>
              {CONNECTION_ENVS.map((env) => (
                <button key={env} className={form.env === env ? 'on' : ''} onClick={() => setEnv(env)}>
                  {ENV_LABEL[env]}
                </button>
              ))}
            </div>
          </div>
          <div className="form-row">
            <label>颜色</label>
            <div className="color-swatches">
              <button
                className={`color-swatch auto ${!form.color ? 'on' : ''}`}
                title={form.env ? `按环境自动：${ENV_LABEL[form.env]}` : '不设颜色'}
                onClick={() => set({ color: undefined })}
              >
                {form.env ? <span className="dot" style={{ background: ENV_DEFAULT_COLOR[form.env] }} /> : null} 自动
              </button>
              {CONNECTION_COLORS.map((c) => (
                <button
                  key={c.value}
                  className={`color-swatch ${form.color === c.value ? 'on' : ''}`}
                  style={{ background: c.value }}
                  title={c.label}
                  aria-label={`颜色：${c.label}`}
                  onClick={() => set({ color: c.value })}
                />
              ))}
            </div>
          </div>
          <div className="form-row">
            <label>只读</label>
            <label className="form-inline" style={{ textAlign: 'left', color: 'var(--fg)' }}>
              <input type="checkbox" checked={!!form.readonly} onChange={(e) => set({ readonly: e.target.checked })} /> 只读连接：拒绝执行写语句，表数据不可编辑
            </label>
            <div className="hint">只读是应用层保护，不能替代数据库账号权限；生产库建议同时使用只读账号。</div>
          </div>
        </div>
        <div className="modal-foot">
          <div className="grow">
            {result && (
              <span style={{ display: 'flex', gap: 6, alignItems: 'flex-start', color: result.ok ? 'var(--success)' : 'var(--danger)' }}>
                {result.ok ? <CheckCircle2 size={14} style={{ flexShrink: 0 }} /> : <XCircle size={14} style={{ flexShrink: 0 }} />}
                <span style={{ whiteSpace: 'pre-wrap', userSelect: 'text', minWidth: 0, overflowWrap: 'anywhere' }}>{result.text}</span>
              </span>
            )}
            {mismatch && (
              <button className="btn" style={{ marginTop: 6 }} onClick={() => void trustHostKey()}>
                <ShieldCheck size={13} /> 信任新指纹
              </button>
            )}
          </div>
          <button className="btn" onClick={() => void test()} disabled={testing}>
            {testing && <Loader2 size={13} className="spin" />} 测试连接
          </button>
          <button className="btn" onClick={close}>
            取消
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={saving}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
