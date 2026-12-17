import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, FileCode2, FileDown, Loader2, XCircle } from 'lucide-react'
import type { ConnectionImportConflict, ConnectionImportPreview } from '@shared/types'
import { DB_TYPE_LABEL, ENV_LABEL } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'

const CONFLICT_LABEL: Record<ConnectionImportConflict, string> = {
  skip: '跳过，保留已有连接',
  overwrite: '覆盖已有连接（文件里没写的密码保留原值）',
  rename: '改名后作为新连接导入'
}

/** 批量导入连接：YAML 文件或 Navicat 导出的 .ncx 文件，先预览再导入 */
export function ConnectionImportDialog() {
  const open = useApp((s) => s.connectionImportOpen)
  const setOpen = useApp((s) => s.setConnectionImportOpen)
  const loadConnections = useApp((s) => s.loadConnections)
  const [preview, setPreview] = useState<ConnectionImportPreview | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [conflict, setConflict] = useState<ConnectionImportConflict>('skip')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const tokenRef = useRef<string | null>(null)
  tokenRef.current = preview?.token ?? null

  useEffect(() => {
    if (open) return
    setPreview(null)
    setError(null)
    setSelected(new Set())
    setConflict('skip')
  }, [open])

  const close = () => {
    if (tokenRef.current) void api.connections.importDiscard(tokenRef.current)
    setOpen(false)
  }

  const choose = async () => {
    setError(null)
    setBusy(true)
    try {
      const pv = await api.connections.importChoose()
      if (!pv) return
      if (tokenRef.current && tokenRef.current !== pv.token) void api.connections.importDiscard(tokenRef.current)
      setPreview(pv)
      setSelected(new Set(pv.items.filter((i) => i.errors.length === 0).map((i) => i.index)))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const saveTemplate = async () => {
    try {
      const path = await api.connections.saveImportTemplate()
      if (path) toast(`模板已保存到 ${path}`, 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const items = preview?.items ?? []
  const importable = items.filter((i) => i.errors.length === 0)
  const chosen = importable.filter((i) => selected.has(i.index))
  const conflicts = chosen.filter((i) => i.existingId)
  const issues = useMemo(() => items.filter((i) => i.errors.length || i.warnings.length), [items])
  const allChecked = importable.length > 0 && chosen.length === importable.length

  const toggle = (index: number) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(index)) n.delete(index)
      else n.add(index)
      return n
    })

  const apply = async () => {
    if (!preview || chosen.length === 0) return
    setBusy(true)
    try {
      const r = await api.connections.importApply({ token: preview.token, indexes: chosen.map((i) => i.index), conflict })
      tokenRef.current = null
      await loadConnections()
      const parts = [r.created.length && `新增 ${r.created.length} 个`, r.updated.length && `覆盖 ${r.updated.length} 个`, r.skipped.length && `跳过 ${r.skipped.length} 个`].filter(Boolean)
      toast(`导入完成：${parts.join('，') || '没有变化'}`, r.created.length + r.updated.length > 0 ? 'success' : 'info')
      setOpen(false)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && close()}>
      <div className={`modal ${preview ? 'conn-import-modal wide' : 'conn-import-modal'}`} onKeyDown={(e) => e.key === 'Escape' && !busy && close()}>
        <div className="modal-head">导入连接</div>
        <div className="modal-body">
          {!preview ? (
            <>
              <div className="conn-import-sources">
                <div className="conn-import-source">
                  <div className="conn-import-title">
                    <FileCode2 size={15} /> YAML 文件
                  </div>
                  <div className="muted conn-import-desc">
                    在一个 YAML 文件里批量写好连接（类型、地址、账号、库、环境、SSH 跳板机等），一次导入。可以用 <span className="mono">defaults:</span> 给所有连接设置默认值。「导出连接」得到的文件也可以直接在这里导入。
                  </div>
                  <button className="btn ghost conn-import-template" onClick={() => void saveTemplate()}>
                    <FileDown size={13} /> 保存模板…
                  </button>
                </div>
                <div className="conn-import-source">
                  <div className="conn-import-title">
                    <FileCode2 size={15} /> 从 Navicat 迁移
                  </div>
                  <div className="muted conn-import-desc">
                    在 Navicat 中选择「文件 → 导出连接…」，勾选要迁移的连接，并勾选「导出密码」，保存为 <span className="mono">.ncx</span> 文件后在这里选择。
                    支持 MySQL / MariaDB、PostgreSQL、SQLite、Redis 连接及其 SSH 隧道；Doris、SelectDB 用 MySQL 类型导入，连接后会自动识别。
                  </div>
                </div>
              </div>
              {error && (
                <div className="banner error conn-import-error">
                  <XCircle size={14} /> {error}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="conn-import-summary">
                <span className="mono conn-import-file" title={preview.fileName}>
                  {preview.fileName}
                </span>
                <span className="muted">
                  {preview.source === 'navicat' ? 'Navicat 连接' : 'YAML'} · 共 {items.length} 个
                  {items.length - importable.length > 0 && <>，{items.length - importable.length} 个无法导入</>}
                </span>
              </div>
              <div className="import-preview conn-import-table">
                <table>
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          checked={allChecked}
                          disabled={importable.length === 0}
                          onChange={() => setSelected(allChecked ? new Set() : new Set(importable.map((i) => i.index)))}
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
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((i) => (
                      <tr key={i.index} className={i.errors.length ? 'invalid' : ''}>
                        <td>
                          <input type="checkbox" checked={selected.has(i.index)} disabled={i.errors.length > 0} onChange={() => toggle(i.index)} />
                        </td>
                        <td title={i.name}>{i.name}</td>
                        <td>{i.type ? DB_TYPE_LABEL[i.type] : '—'}</td>
                        <td title={i.target}>{i.target || '—'}</td>
                        <td>{i.user ?? ''}</td>
                        <td>{i.database ?? ''}</td>
                        <td>
                          {i.env ? ENV_LABEL[i.env] : ''}
                          {i.readonly ? ' · 只读' : ''}
                        </td>
                        <td title={i.ssh}>{i.ssh ?? ''}</td>
                        <td>{i.hasPassword ? '已包含' : '无'}</td>
                        <td className="conn-import-status" title={[...i.errors, ...i.warnings].join('\n')}>
                          {i.errors.length ? (
                            <span className="error-text">无法导入</span>
                          ) : i.existingId ? (
                            <span className="warn-text">已有同名</span>
                          ) : i.warnings.length ? (
                            <span className="warn-text">有提示</span>
                          ) : (
                            <span className="ok">可导入</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {issues.length > 0 && (
                <div className="conn-import-issues">
                  {issues.flatMap((i) => [
                    ...i.errors.map((m, k) => (
                      <div key={`${i.index}-e${k}`} className="error-text">
                        <XCircle size={12} /> {i.name}：{m}
                      </div>
                    )),
                    ...i.warnings.map((m, k) => (
                      <div key={`${i.index}-w${k}`} className="warn-text">
                        <AlertTriangle size={12} /> {i.name}：{m}
                      </div>
                    ))
                  ])}
                </div>
              )}
              {conflicts.length > 0 && (
                <div className="import-options">
                  <label>{conflicts.length} 个与已有连接同名：</label>
                  <select className="select conn-import-conflict" value={conflict} onChange={(e) => setConflict(e.target.value as ConnectionImportConflict)}>
                    {(Object.keys(CONFLICT_LABEL) as ConnectionImportConflict[]).map((k) => (
                      <option key={k} value={k}>
                        {CONFLICT_LABEL[k]}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {error && (
                <div className="banner error conn-import-error">
                  <XCircle size={14} /> {error}
                </div>
              )}
              <div className="muted import-note">导入后密码用系统钥匙串加密保存在本机；建议导入完成后删除含明文密码的文件。</div>
            </>
          )}
        </div>
        <div className="modal-foot">
          <div className="grow" />
          <button className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          {preview ? (
            <>
              <button className="btn" onClick={() => void choose()} disabled={busy}>
                重新选择文件
              </button>
              <button className="btn primary conn-import-apply" onClick={() => void apply()} disabled={busy || chosen.length === 0}>
                {busy && <Loader2 size={13} className="spin" />} 导入 {chosen.length} 个连接
              </button>
            </>
          ) : (
            <button className="btn primary conn-import-choose" onClick={() => void choose()} disabled={busy}>
              {busy && <Loader2 size={13} className="spin" />} 选择文件（.yaml / .ncx）…
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
