import { useEffect, useState } from 'react'
import { FilePlus2, RefreshCw, Trash2 } from 'lucide-react'
import type { ContextFileInfo } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'

/** 与主进程 store.ts 的上限保持一致 */
const MAX_INSTRUCTIONS_CHARS = 20_000
const MAX_CONTEXT_FILES = 20

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export interface AgentContextSettingsProps {
  instructions: string
  contextFiles: string[]
  onChange(patch: { instructions?: string; contextFiles?: string[] }): void
}

/** 设置 → 上下文：补充指令 + 上下文文件（例如 AGENTS.md），随每次对话发给 AI */
export function AgentContextSettings({ instructions, contextFiles, onChange }: AgentContextSettingsProps) {
  const [infos, setInfos] = useState<Record<string, ContextFileInfo>>({})
  const [manual, setManual] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)

  const filesKey = contextFiles.join('\u0001')
  useEffect(() => {
    if (contextFiles.length === 0) {
      setInfos({})
      return
    }
    let alive = true
    void api.ai.inspectContextFiles(contextFiles).then(
      (list) => alive && setInfos(Object.fromEntries(list.map((i) => [i.path, i]))),
      () => alive && setInfos({})
    )
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesKey, refreshKey])

  const addPath = (raw: string) => {
    const p = raw.trim()
    if (!p) return false
    if (!p.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(p)) {
      toast('请填写文件的绝对路径', 'error')
      return false
    }
    if (contextFiles.includes(p)) {
      toast('这个文件已经在列表里了', 'info')
      return false
    }
    if (contextFiles.length >= MAX_CONTEXT_FILES) {
      toast(`最多添加 ${MAX_CONTEXT_FILES} 个文件`, 'error')
      return false
    }
    onChange({ contextFiles: [...contextFiles, p] })
    return true
  }

  const choose = async () => {
    try {
      const p = await api.ui.openFile({
        title: '选择上下文文件（例如 AGENTS.md）',
        filters: [
          { name: 'Markdown / 文本', extensions: ['md', 'markdown', 'txt', 'mdc'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      if (p) addPath(p)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  return (
    <>
      <div className="note">
        在这里写给 AI 助手的长期说明，作用类似代码仓库里的 AGENTS.md / CLAUDE.md：项目约定、业务术语、常用表和字段的含义、写 SQL 的偏好等。
        这些内容会附在 AI 助手对话和编辑器 ⌘K 生成的系统提示后面；文件每次对话时重新读取，改了文件后新的对话即可生效（Codex、Antigravity 的进行中会话需新建对话）。
      </div>
      <div className="form-row" style={{ alignItems: 'start' }}>
        <label style={{ paddingTop: 6 }}>补充指令</label>
        <textarea
          className="textarea mono"
          data-testid="agent-instructions"
          style={{ minHeight: 140, resize: 'vertical' }}
          placeholder={'例如：\n- 金额字段单位是分，展示时换算成元\n- orders.status：1 待支付、2 已支付、3 已退款\n- 写 SQL 时表名加库名前缀'}
          maxLength={MAX_INSTRUCTIONS_CHARS}
          value={instructions}
          onChange={(e) => onChange({ instructions: e.target.value })}
        />
        <div className="hint">
          {instructions.length.toLocaleString()} / {MAX_INSTRUCTIONS_CHARS.toLocaleString()} 字
        </div>
      </div>
      <div className="form-row" style={{ alignItems: 'start' }}>
        <label style={{ paddingTop: 6 }}>上下文文件</label>
        <div className="ctx-files">
          {contextFiles.length === 0 && <div className="faint" style={{ fontSize: 12, padding: '5px 0' }}>还没有添加文件</div>}
          {contextFiles.map((p) => {
            const info = infos[p]
            const status = !info
              ? ''
              : info.error
                ? info.error
                : `${formatSize(info.size)}${info.truncated ? '，过长，只发送前一部分' : ''}`
            return (
              <div key={p} className="ctx-file" title={p}>
                <span className="mono path">
                  {p.split(/[\\/]/).pop()}
                  <span className="dir">{p.replace(/[\\/][^\\/]*$/, '') || '/'}</span>
                </span>
                <span className={`status ${info?.error ? 'bad' : ''}`}>{status}</span>
                <button
                  className="icon-btn"
                  title="移除"
                  onClick={() => onChange({ contextFiles: contextFiles.filter((x) => x !== p) })}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )
          })}
          <div className="form-inline">
            <input
              className="input mono"
              style={{ flex: 1 }}
              data-testid="context-file-input"
              placeholder="粘贴文件绝对路径后回车，例如 /path/to/project/AGENTS.md"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && addPath(manual)) setManual('')
              }}
            />
            <button className="btn" onClick={() => void choose()}>
              <FilePlus2 size={13} /> 选择文件
            </button>
            <button className="icon-btn" title="重新检查文件状态" onClick={() => setRefreshKey((k) => k + 1)}>
              <RefreshCw size={13} />
            </button>
          </div>
        </div>
        <div className="hint">按列表顺序发送；单个文件最多 64,000 字，所有上下文合计最多 200,000 字。上下文同样会发送给 AI 服务，不要放密码等敏感信息。</div>
      </div>
    </>
  )
}
