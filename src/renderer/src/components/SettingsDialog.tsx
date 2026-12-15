import { useEffect, useState } from 'react'
import type { AgentChoice, AgentKind, AiBackend, EffortSetting, McpStatus, SettingsPublic, ThemeSetting } from '@shared/types'
import { AGENT_EFFORT_OPTIONS, AGENT_MODEL_OPTIONS, AGENT_OPTIONS, MODEL_OPTIONS } from '@shared/types'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'
import { useChat } from '../chat'
import { AgentContextSettings } from './AgentContextSettings'

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen)
  const setOpen = useApp((s) => s.setSettingsOpen)
  const settings = useApp((s) => s.settings)
  const setSettings = useApp((s) => s.setSettings)
  const [tab, setTab] = useState<'ai' | 'context' | 'mcp' | 'general'>('ai')
  const [draft, setDraft] = useState<SettingsPublic | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [customModel, setCustomModel] = useState(false)
  // agent 的模型是否用自定义输入框（按 agent 分别记）；当前值不在候选里时总是用输入框
  const [customAgentModel, setCustomAgentModel] = useState<Partial<Record<AgentKind, boolean>>>({})
  const [dynamicModels, setDynamicModels] = useState<Partial<Record<AgentKind, AgentChoice[]>>>({})
  const [mcp, setMcp] = useState<McpStatus | null>(null)

  useEffect(() => {
    if (open && settings) {
      setDraft(structuredClone(settings))
      setApiKey('')
      setClearKey(false)
      setCustomModel(!MODEL_OPTIONS.some((m) => m.id === settings.ai.model))
      setCustomAgentModel({})
      void api.ai.agentModels().then(setDynamicModels, () => setDynamicModels({}))
      void api.mcp.status().then(setMcp, () => setMcp(null))
    }
  }, [open, settings])

  if (!open || !draft) return null
  const ai = draft.ai
  const setAi = (patch: Partial<SettingsPublic['ai']>) => setDraft({ ...draft, ai: { ...ai, ...patch } })
  const agent = AGENT_OPTIONS.find((a) => a.id === ai.agentKind) ?? AGENT_OPTIONS[0]
  const agentCfg = ai.agents[agent.id]
  const setAgent = (patch: Partial<typeof agentCfg>) => setAi({ agents: { ...ai.agents, [agent.id]: { ...agentCfg, ...patch } } })
  const agentModels = dynamicModels[agent.id]?.length ? dynamicModels[agent.id]! : AGENT_MODEL_OPTIONS[agent.id]
  const agentModelCustom = !!customAgentModel[agent.id] || (!!agentCfg.model && !agentModels.some((m) => m.id === agentCfg.model))
  const agentEfforts = AGENT_EFFORT_OPTIONS[agent.id]
  const copy = (text: string) => void api.ui.copyText(text).then(() => toast('已复制', 'success'))

  const save = async () => {
    try {
      const next = await api.settings.update({
        ai: {
          baseURL: ai.baseURL.trim(),
          model: ai.model.trim() || 'claude-opus-5-5',
          proxy: ai.proxy.trim(),
          effort: ai.effort,
          confirmReadonly: ai.confirmReadonly,
          instructions: ai.instructions,
          contextFiles: ai.contextFiles,
          backend: ai.backend,
          agentKind: ai.agentKind,
          agents: ai.agents,
          ...(clearKey ? { apiKey: null } : apiKey.trim() ? { apiKey: apiKey.trim() } : {})
        },
        mcp: { enabled: draft.mcp.enabled, port: draft.mcp.port },
        theme: draft.theme,
        pageSize: draft.pageSize,
        queryRowLimit: draft.queryRowLimit
      })
      setSettings(next)
      // MCP 服务启动失败（例如端口被占用）时留在设置页显示原因
      const status = await api.mcp.status().catch(() => null)
      setMcp(status)
      if (status?.error) {
        setTab('mcp')
        toast(`设置已保存，但 MCP 服务未能启动：${status.error}`, 'error')
        return
      }
      setOpen(false)
      toast('设置已保存', 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="modal" style={{ width: 580 }} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
        <div className="modal-head" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          设置
          <div className="segmented">
            <button className={tab === 'ai' ? 'on' : ''} onClick={() => setTab('ai')}>
              AI
            </button>
            <button className={tab === 'context' ? 'on' : ''} onClick={() => setTab('context')}>
              上下文
            </button>
            <button className={tab === 'mcp' ? 'on' : ''} onClick={() => setTab('mcp')}>
              MCP 服务
            </button>
            <button className={tab === 'general' ? 'on' : ''} onClick={() => setTab('general')}>
              通用
            </button>
          </div>
        </div>
        <div className="modal-body">
          {tab === 'ai' ? (
            <>
              <div className="form-row">
                <label>接入方式</label>
                <div className="segmented">
                  {(
                    [
                      ['api', 'API Key'],
                      ['agent', '本机 Agent']
                    ] as [AiBackend, string][]
                  ).map(([v, label]) => (
                    <button key={v} className={ai.backend === v ? 'on' : ''} onClick={() => setAi({ backend: v })}>
                      {label}
                    </button>
                  ))}
                </div>
                <div className="hint">
                  {ai.backend === 'api'
                    ? '用 API Key 直接调用 Claude API，按用量计费。'
                    : '驱动本机已安装并登录的 agent，使用它自己的账号和额度，不需要 API Key。数据库只能通过本应用提供的只读工具访问。'}
                </div>
              </div>
              {ai.backend === 'agent' && (
                <>
                  <div className="form-row">
                    <label>Agent</label>
                    <select className="select" value={agent.id} onChange={(e) => setAi({ agentKind: e.target.value as AgentKind })}>
                      {AGENT_OPTIONS.map((a) => (
                        <option key={a.id} value={a.id} disabled={!a.available}>
                          {a.label}
                          {a.available ? '' : '（即将支持）'}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-row">
                    <label>可执行文件</label>
                    <input
                      className="input mono"
                      placeholder={`留空自动查找 ${agent.command}`}
                      value={agentCfg.path}
                      onChange={(e) => setAgent({ path: e.target.value })}
                    />
                    <div className="hint">
                      需要先在终端里安装并登录 {agent.label}（运行一次 {agent.command} 完成登录）。自动查找不到时在这里填写绝对路径。
                      {agent.id === 'claude'
                        ? 'Claude Code 的内置工具（命令、文件、联网）已全部关闭。'
                        : `${agent.label} 的内置工具无法完全关闭：它在只读沙箱和一个空目录里运行，需要授权的操作一律拒绝。`}
                    </div>
                  </div>
                  <div className="form-row">
                    <label>模型</label>
                    <div className="form-inline">
                      {agentModelCustom ? (
                        <input
                          className="input mono"
                          style={{ flex: 1 }}
                          data-testid="agent-model-input"
                          placeholder={`填写模型 ID，留空使用 ${agent.label} 的默认模型`}
                          value={agentCfg.model}
                          onChange={(e) => setAgent({ model: e.target.value })}
                        />
                      ) : (
                        <select
                          className="select"
                          style={{ flex: 1 }}
                          data-testid="agent-model-select"
                          value={agentCfg.model}
                          onChange={(e) => setAgent({ model: e.target.value })}
                        >
                          <option value="">默认（跟随 agent）</option>
                          {agentModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label === m.id ? m.id : `${m.label}（${m.id}）`}
                            </option>
                          ))}
                        </select>
                      )}
                      <label className="form-inline muted" style={{ fontSize: 12 }}>
                        <input
                          type="checkbox"
                          data-testid="agent-model-custom"
                          checked={agentModelCustom}
                          onChange={(e) => {
                            setCustomAgentModel({ ...customAgentModel, [agent.id]: e.target.checked })
                            // 退出自定义时，不在候选里的值回到「默认」
                            if (!e.target.checked && !agentModels.some((m) => m.id === agentCfg.model)) setAgent({ model: '' })
                          }}
                        />{' '}
                        自定义
                      </label>
                    </div>
                    {agent.id === 'agy' && (
                      <div className="hint">
                        {dynamicModels.agy?.length ? '列表来自 Antigravity 最近一次建会话时返回的可用模型。' : '内置列表；和 Antigravity 建过一次会话后，这里改为它实际提供的模型。'}
                      </div>
                    )}
                  </div>
                </>
              )}
              {ai.backend === 'api' && (
                <>
              <div className="form-row">
                <label>Claude API Key</label>
                <div className="form-inline">
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    type="password"
                    placeholder={ai.hasApiKey && !clearKey ? '已保存（留空则不修改）' : 'sk-ant-…'}
                    value={apiKey}
                    disabled={clearKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                  {ai.hasApiKey && (
                    <label className="form-inline muted" style={{ fontSize: 12 }}>
                      <input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} /> 清除
                    </label>
                  )}
                </div>
                <div className="hint">
                  在 Claude Console（platform.claude.com）创建 API Key。Key 用 macOS 钥匙串加密保存在本机。也可以不填，改用环境变量 ANTHROPIC_API_KEY 或 `ant auth login` 的登录凭据。
                </div>
              </div>
              <div className="form-row">
                <label>模型</label>
                <div className="form-inline">
                  {customModel ? (
                    <input className="input mono" style={{ flex: 1 }} value={ai.model} onChange={(e) => setAi({ model: e.target.value })} />
                  ) : (
                    <select className="select" style={{ flex: 1 }} value={ai.model} onChange={(e) => setAi({ model: e.target.value })}>
                      {MODEL_OPTIONS.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <label className="form-inline muted" style={{ fontSize: 12 }}>
                    <input type="checkbox" checked={customModel} onChange={(e) => setCustomModel(e.target.checked)} /> 自定义
                  </label>
                </div>
              </div>
              <div className="form-row">
                <label>Base URL</label>
                <input
                  className="input mono"
                  placeholder="留空使用官方 https://api.anthropic.com"
                  value={ai.baseURL}
                  onChange={(e) => setAi({ baseURL: e.target.value })}
                />
              </div>
                </>
              )}
              {ai.backend === 'api' ? (
                <div className="form-row">
                  <label>思考深度</label>
                  <div className="segmented" data-testid="effort-options">
                    {(
                      [
                        ['low', '快速'],
                        ['medium', '均衡'],
                        ['high', '深入']
                      ] as [EffortSetting, string][]
                    ).map(([v, label]) => (
                      <button key={v} className={ai.effort === v ? 'on' : ''} onClick={() => setAi({ effort: v })}>
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="hint">越深入回答越仔细，但更慢、消耗的 token 更多。</div>
                </div>
              ) : (
                // agent 不支持设置强度时整项不显示，不留无效开关
                agentEfforts.length > 0 && (
                  <div className="form-row">
                    <label>思考深度</label>
                    <div className="segmented" data-testid="effort-options">
                      {[{ id: '', label: '默认' }, ...agentEfforts].map((o) => (
                        <button key={o.id || 'default'} data-effort={o.id} className={agentCfg.effort === o.id ? 'on' : ''} onClick={() => setAgent({ effort: o.id })}>
                          {o.label}
                        </button>
                      ))}
                    </div>
                    <div className="hint">
                      「默认」不向 {agent.label} 传强度参数，沿用它自己的配置。越高回答越仔细，但更慢、消耗的额度更多。
                      {agent.id === 'agy'
                        ? '对话进行中修改模型或思考深度后，Antigravity 会从新会话开始，之前的上下文不再保留。'
                        : '对话进行中修改后，从下一条消息起生效，对话上下文保留。'}
                    </div>
                  </div>
                )
              )}
              <div className="form-row">
                <label>HTTP 代理</label>
                <input
                  className="input mono"
                  placeholder="例如 http://127.0.0.1:7890，留空则跟随系统代理"
                  value={ai.proxy}
                  onChange={(e) => setAi({ proxy: e.target.value })}
                />
              </div>
              <div className="form-row">
                <label>只读查询</label>
                <label className="form-inline" style={{ textAlign: 'left', color: 'var(--fg)' }}>
                  <input type="checkbox" checked={ai.confirmReadonly} onChange={(e) => setAi({ confirmReadonly: e.target.checked })} />
                  AI 执行只读查询前先征求我的同意
                </label>
              </div>
              <div className="note">
                隐私说明：使用 AI 功能时，当前库的表结构、编辑器中的 SQL，以及 AI 执行只读查询得到的结果（每次最多 50 行）会发送给
                {ai.backend === 'api' ? ' Anthropic 的 Claude API' : ` ${agent.label} 所使用的模型服务`}。AI 只能在只读事务中执行查询，不会修改你的数据；写操作只会以 SQL 的形式交给你确认后执行。
              </div>
            </>
          ) : tab === 'context' ? (
            <AgentContextSettings instructions={ai.instructions ?? ''} contextFiles={ai.contextFiles ?? []} onChange={(patch) => setAi(patch)} />
          ) : tab === 'mcp' ? (
            <>
              <div className="form-row">
                <label>MCP 服务</label>
                <label className="form-inline" style={{ textAlign: 'left', color: 'var(--fg)' }}>
                  <input
                    type="checkbox"
                    checked={draft.mcp.enabled}
                    onChange={(e) => setDraft({ ...draft, mcp: { ...draft.mcp, enabled: e.target.checked } })}
                  />
                  允许本机的其他 agent 通过 MCP 使用本应用的数据库连接
                </label>
                <div className="hint">
                  开启后，Claude Code、Codex、Antigravity 等 agent 可以列出你保存的连接、查看表结构、执行只读查询。服务只监听本机（127.0.0.1），需要访问令牌；写操作一律拒绝。
                  {ai.confirmReadonly ? '已开启“只读查询前先征求同意”，外部 agent 每次查询都会弹出确认框。' : ''}
                </div>
              </div>
              <div className="form-row">
                <label>端口</label>
                <input
                  className="input"
                  style={{ width: 120 }}
                  value={draft.mcp.port}
                  onChange={(e) => setDraft({ ...draft, mcp: { ...draft.mcp, port: Number(e.target.value.replace(/\D/g, '')) || 0 } })}
                />
              </div>
              <div className="form-row">
                <label>状态</label>
                <div style={{ textAlign: 'left' }}>
                  {mcp?.error ? (
                    <span style={{ color: 'var(--danger, #d33)' }}>未启动：{mcp.error}</span>
                  ) : mcp?.running ? (
                    <span>
                      运行中 · <span className="mono">{mcp.url}</span>
                    </span>
                  ) : (
                    <span className="muted">未开启</span>
                  )}
                  {(draft.mcp.enabled !== (mcp?.enabled ?? false) || (mcp?.enabled && draft.mcp.port !== mcp.port)) && (
                    <span className="muted">（保存后生效）</span>
                  )}
                </div>
              </div>
              {mcp?.running && (
                <>
                  {(
                    [
                      ['Claude Code', `claude mcp add --transport http db-tools ${mcp.url} --header "Authorization: Bearer ${mcp.token}"`],
                      ['Codex', `export DBTOOLS_MCP_TOKEN=${mcp.token}\ncodex mcp add db-tools --url ${mcp.url} --bearer-token-env-var DBTOOLS_MCP_TOKEN`],
                      ['Antigravity', `agy mcp add --header "Authorization: Bearer ${mcp.token}" db-tools ${mcp.url}`]
                    ] as [string, string][]
                  ).map(([name, cmd]) => (
                    <div className="form-row" key={name}>
                      <label>{name}</label>
                      <div className="form-inline" style={{ alignItems: 'flex-start' }}>
                        <pre className="mono" style={{ flex: 1, margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', textAlign: 'left', userSelect: 'text' }}>
                          {cmd}
                        </pre>
                        <button className="btn" onClick={() => copy(cmd)}>
                          复制
                        </button>
                      </div>
                    </div>
                  ))}
                  <div className="form-row">
                    <label>访问令牌</label>
                    <div className="form-inline">
                      <button className="btn" onClick={() => copy(mcp.token)}>
                        复制令牌
                      </button>
                      <button
                        className="btn"
                        onClick={async () => {
                          try {
                            setMcp(await api.mcp.regenerateToken())
                            toast('已重新生成令牌，之前配置过的 agent 需要更新', 'success')
                          } catch (e) {
                            toast(errMsg(e), 'error')
                          }
                        }}
                      >
                        重新生成
                      </button>
                    </div>
                    <div className="hint">在终端执行上面的命令即可把本应用接入对应的 agent。Codex 从环境变量读取令牌，需要把 export 那一行加入 shell 配置。</div>
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <div className="form-row">
                <label>外观</label>
                <div className="segmented">
                  {(
                    [
                      ['system', '跟随系统'],
                      ['light', '浅色'],
                      ['dark', '深色']
                    ] as [ThemeSetting, string][]
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      className={draft.theme === v ? 'on' : ''}
                      onClick={() => {
                        setDraft({ ...draft, theme: v })
                        void api.ui.setTheme(v)
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="form-row">
                <label>表数据每页行数</label>
                <input
                  className="input"
                  style={{ width: 120 }}
                  value={draft.pageSize}
                  onChange={(e) => setDraft({ ...draft, pageSize: Number(e.target.value.replace(/\D/g, '')) || 0 })}
                />
              </div>
              <div className="form-row">
                <label>查询结果上限</label>
                <input
                  className="input"
                  style={{ width: 120 }}
                  value={draft.queryRowLimit}
                  onChange={(e) => setDraft({ ...draft, queryRowLimit: Number(e.target.value.replace(/\D/g, '')) || 0 })}
                />
                <div className="hint">SQL 编辑器中单个结果集最多显示的行数，超出部分会被截断。</div>
              </div>
              <div className="form-row">
                <label>查询历史</label>
                <div>
                  <button
                    className="btn"
                    onClick={async () => {
                      await api.history.clear()
                      toast('已清空查询历史', 'success')
                    }}
                  >
                    清空历史
                  </button>
                </div>
              </div>
              <div className="form-row">
                <label>AI 对话记录</label>
                <div>
                  <button
                    className="btn danger"
                    onClick={async () => {
                      const ok = await api.ui.confirm({
                        message: '清空全部 AI 对话记录？',
                        detail: '正在进行的回答会被停止，保存在本机的全部对话记录都会被删除，无法恢复。',
                        okLabel: '全部清空',
                        danger: true
                      })
                      if (!ok) return
                      try {
                        await useChat.getState().clearAll()
                        toast('已清空全部对话记录', 'success')
                      } catch (e) {
                        toast(errMsg(e), 'error')
                      }
                    }}
                  >
                    清空全部对话记录
                  </button>
                </div>
                <div className="hint">对话记录只保存在本机应用数据目录。</div>
              </div>
            </>
          )}
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button
            className="btn"
            onClick={() => {
              if (settings) void api.ui.setTheme(settings.theme)
              setOpen(false)
            }}
          >
            取消
          </button>
          <button className="btn primary" onClick={() => void save()}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
