import { useState } from 'react'
import { AlertTriangle, Loader2, XCircle } from 'lucide-react'
import type { ConnectionInfo } from '@shared/types'
import { DB_TYPE_LABEL, ENV_LABEL, SSH_DEFAULT_PORT, redisModeOf } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'

/** 列表里的地址摘要：与导入预览一致 */
function targetOf(c: ConnectionInfo): string {
  const mode = redisModeOf(c)
  if (c.type === 'sqlite') return c.filePath ?? ''
  if (mode === 'cluster') return (c.nodes ?? []).join(', ')
  if (mode === 'sentinel') return `${c.masterName ?? ''} @ ${(c.sentinels ?? []).join(', ')}`
  return `${c.host ?? ''}${c.port ? `:${c.port}` : ''}`
}

/** 连接是否保存了任何密码（连接密码、SSH 密码 / 口令、哨兵密码） */
const hasAnySecret = (c: ConnectionInfo) => c.hasPassword || !!c.hasSentinelPassword || !!c.ssh?.hasPassword || !!c.ssh?.hasPassphrase

/** 批量导出连接：勾选连接，写成 YAML 文件（格式与「导入连接」相同） */
export function ConnectionExportDialog() {
  const target = useApp((s) => s.connectionExport)
  // 关闭时卸载，每次打开都按 target 重新初始化勾选状态
  return target ? <ExportBody initialIds={target.ids} /> : null
}

function ExportBody({ initialIds }: { initialIds: string[] }) {
  const close = useApp((s) => s.closeConnectionExport)
  const connections = useApp((s) => s.connections)
  // 指定了连接（右键菜单）只勾选这些，否则全选
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialIds.length ? initialIds : connections.map((c) => c.id)))
  const [includePasswords, setIncludePasswords] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const chosen = connections.filter((c) => selected.has(c.id))
  const allChecked = connections.length > 0 && chosen.length === connections.length
  const withSecret = chosen.filter(hasAnySecret).length

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const doExport = async () => {
    if (chosen.length === 0) return
    setError(null)
    setBusy(true)
    try {
      const r = await api.connections.exportToFile({ ids: chosen.map((c) => c.id), includePasswords })
      if (!r) return
      toast(`已导出 ${r.count} 个连接到 ${r.path}`, 'success')
      close()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && close()}>
      <div className="modal conn-export-modal" onKeyDown={(e) => e.key === 'Escape' && !busy && close()}>
        <div className="modal-head">导出连接</div>
        <div className="modal-body">
          <div className="muted conn-import-desc">
            把勾选的连接写成一个 YAML 文件（格式与导入文件相同），在本机或另一台机器上用「文件 → 导入连接…」即可导入。SQLite 文件和 SSH 私钥只导出路径，主目录下的路径写成 <span className="mono">~/…</span>。
          </div>
          <div className="import-preview conn-import-table">
            <table>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      checked={allChecked}
                      disabled={connections.length === 0}
                      onChange={() => setSelected(allChecked ? new Set() : new Set(connections.map((c) => c.id)))}
                      title="全选"
                    />
                  </th>
                  <th>名称</th>
                  <th>类型</th>
                  <th>地址</th>
                  <th>用户</th>
                  <th>库</th>
                  <th>环境</th>
                  <th>SSH</th>
                  <th>密码</th>
                </tr>
              </thead>
              <tbody>
                {connections.map((c) => (
                  <tr key={c.id} onClick={() => toggle(c.id)}>
                    <td>
                      <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} onClick={(e) => e.stopPropagation()} />
                    </td>
                    <td title={c.name}>{c.name}</td>
                    <td>{DB_TYPE_LABEL[c.type]}</td>
                    <td title={targetOf(c)}>{targetOf(c) || '—'}</td>
                    <td>{c.type === 'sqlite' ? '' : (c.user ?? '')}</td>
                    <td>{c.type === 'sqlite' ? '' : (c.database ?? '')}</td>
                    <td>
                      {c.env ? ENV_LABEL[c.env] : ''}
                      {c.readonly ? ' · 只读' : ''}
                    </td>
                    <td>{c.ssh?.enabled && c.type !== 'sqlite' ? `${c.ssh.user}@${c.ssh.host}${c.ssh.port && c.ssh.port !== SSH_DEFAULT_PORT ? `:${c.ssh.port}` : ''}` : ''}</td>
                    <td>{hasAnySecret(c) ? '已保存' : '无'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <label className="conn-export-secret">
            <input type="checkbox" className="conn-export-passwords" checked={includePasswords} onChange={(e) => setIncludePasswords(e.target.checked)} />
            包含密码（连接密码、SSH 密码与私钥口令、哨兵密码）
          </label>
          {includePasswords ? (
            <div className="warn-text conn-export-note">
              <AlertTriangle size={12} /> 密码将以明文写入文件{withSecret > 0 && `（选中的连接里有 ${withSecret} 个保存了密码）`}。文件只允许本人读写；请勿提交到代码仓库或发到群里，导入后及时删除。
            </div>
          ) : (
            <div className="muted conn-export-note">不含密码时，导入后在编辑连接里补填；导入时选择「覆盖已有连接」会保留目标机器上已保存的密码。</div>
          )}
          {error && (
            <div className="banner error conn-import-error">
              <XCircle size={14} /> {error}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className="muted">
            已选 {chosen.length} / {connections.length}
          </span>
          <div className="grow" />
          <button className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="btn primary conn-export-apply" onClick={() => void doExport()} disabled={busy || chosen.length === 0}>
            {busy && <Loader2 size={13} className="spin" />} 导出 {chosen.length} 个连接…
          </button>
        </div>
      </div>
    </div>
  )
}
