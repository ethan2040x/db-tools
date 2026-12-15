import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { FileCode2, GitCompareArrows, PanelLeft, Plus, Settings, Sparkles, Table2, TableProperties, X, Database, Wand2, MessageSquareText } from 'lucide-react'
import { api } from './lib/api'
import { commands, errMsg, onToasts, toast, type Toast } from './lib/util'
import { ENV_LABEL, connectionColor } from '@shared/types'
import { useApp, type Tab } from './store'
import { useChat } from './chat'
import { Sidebar } from './components/Sidebar'
import { AiPanel } from './components/AiPanel'
import { ConnectionDialog } from './components/ConnectionDialog'
import { ConnectionImportDialog } from './components/ConnectionImportDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { ImportDialog } from './components/ImportDialog'
import { TestDataDialog } from './components/TestDataDialog'
import { QueryTab } from './tabs/QueryTab'
import { TableDataTab } from './tabs/TableDataTab'
import { StructureTab } from './tabs/StructureTab'
import { SchemaDiffTab } from './tabs/SchemaDiffTab'

function readStoredSize(key: string | undefined, fallback: number): number {
  if (!key) return fallback
  const v = Number(localStorage.getItem(key))
  return Number.isFinite(v) && v > 0 ? v : fallback
}

/**
 * 拖拽调整宽度。max 可以是函数（按当前布局动态计算上限）；传了 storageKey 时记住上次的宽度。
 */
function useDrag(initial: number, min: number, max: number | (() => number), direction: 1 | -1, storageKey?: string) {
  const [size, setSize] = useState(() => readStoredSize(storageKey, initial))
  const start = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startSize = size
    const limit = typeof max === 'function' ? max() : max
    let last = startSize
    const move = (ev: MouseEvent) => {
      last = Math.max(min, Math.min(Math.max(min, limit), startSize + direction * (ev.clientX - startX)))
      setSize(last)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.cursor = ''
      document.body.classList.remove('dragging')
      if (storageKey) localStorage.setItem(storageKey, String(Math.round(last)))
    }
    document.body.style.cursor = 'col-resize'
    // 拖动时禁止选中文字，也避免 iframe / 编辑器吞掉鼠标事件
    document.body.classList.add('dragging')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const reset = () => {
    setSize(initial)
    if (storageKey) localStorage.removeItem(storageKey)
  }
  return [size, start, reset] as const
}

function TabIcon({ tab }: { tab: Tab }) {
  if (tab.kind === 'query') return <FileCode2 size={13} color="var(--accent)" />
  if (tab.kind === 'structure') return <TableProperties size={13} color="var(--fg-muted)" />
  if (tab.kind === 'schema-diff') return <GitCompareArrows size={13} color="var(--accent)" />
  return <Table2 size={13} color="var(--success)" />
}

function TabBar() {
  const tabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  const setActive = useApp((s) => s.setActive)
  const closeTab = useApp((s) => s.closeTab)
  const openQuery = useApp((s) => s.openQuery)
  const connections = useApp((s) => s.connections)
  return (
    <div className="tabbar">
      {tabs.map((t) => {
        const conn = connections.find((c) => c.id === t.connectionId)
        const color = connectionColor(conn)
        return (
          <div
            key={t.id}
            className={`tab ${t.id === activeTabId ? 'active' : ''}`}
            onMouseDown={(e) => e.button === 0 && setActive(t.id)}
            onAuxClick={(e) => e.button === 1 && void closeTab(t.id)}
            title={[t.title, conn?.name, conn?.env ? ENV_LABEL[conn.env] : undefined, t.database, t.filePath].filter(Boolean).join(' · ')}
          >
            {/* 连接颜色：标签页顶部的细色条 */}
            {color && <span className="tab-color" style={{ background: color }} />}
            <TabIcon tab={t} />
            <span className="tab-title">{t.title}</span>
            <span
              className="close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                void closeTab(t.id)
              }}
            >
              <X size={12} />
            </span>
          </div>
        )
      })}
      <button className="icon-btn" style={{ alignSelf: 'center', marginLeft: 4 }} title="新建查询 (⌘T)" onClick={() => openQuery()}>
        <Plus size={15} />
      </button>
    </div>
  )
}

function Welcome() {
  const connections = useApp((s) => s.connections)
  const openConnectionDialog = useApp((s) => s.openConnectionDialog)
  const openQuery = useApp((s) => s.openQuery)
  const toggleAi = useApp((s) => s.toggleAi)
  return (
    <div className="welcome">
      <h1>
        <Database size={26} color="var(--accent)" /> AI DB Tools
      </h1>
      <div className="muted">AI 驱动的数据库管理工具 · MySQL · PostgreSQL · SQLite · Doris · SelectDB · Elasticsearch · Redis</div>
      <div className="cards">
        <button className="card" onClick={() => openConnectionDialog()}>
          <span className="card-title">
            <Plus size={15} /> 新建连接
          </span>
          <span className="card-desc">连接 MySQL、PostgreSQL、Doris、SelectDB、Elasticsearch、Redis，或打开 SQLite 文件。</span>
        </button>
        <button className="card" onClick={() => openQuery()} disabled={connections.length === 0}>
          <span className="card-title">
            <Wand2 size={15} color="var(--ai)" /> AI 写 SQL
          </span>
          <span className="card-desc">在查询编辑器里按 ⌘K，用中文描述需求，AI 根据表结构生成 SQL。</span>
        </button>
        <button className="card" onClick={() => toggleAi(true)}>
          <span className="card-title">
            <MessageSquareText size={15} color="var(--ai)" /> 问数据
          </span>
          <span className="card-desc">在右侧 AI 助手直接提问，AI 会查询数据库并给出结论和 SQL。</span>
        </button>
      </div>
      <div className="shortcut-list">
        <span className="kbd">⌘N</span>
        <span>新建连接</span>
        <span className="kbd">⌘T</span>
        <span>新建查询</span>
        <span className="kbd">⌘↩</span>
        <span>运行（选中内容或全部）</span>
        <span className="kbd">⇧⌘↩</span>
        <span>运行选中内容或光标所在语句</span>
        <span className="kbd">⌘K</span>
        <span>AI 生成 / 改写 SQL</span>
        <span className="kbd">⇧⌘E</span>
        <span>AI 解释 SQL</span>
        <span className="kbd">⌘L</span>
        <span>显示 / 隐藏 AI 助手</span>
      </div>
    </div>
  )
}

function Toasts() {
  const [items, setItems] = useState<Toast[]>([])
  useEffect(() => onToasts(setItems), [])
  return (
    <div className="toast-wrap">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  )
}

export function App() {
  const tabs = useApp((s) => s.tabs)
  const activeTabId = useApp((s) => s.activeTabId)
  const sidebarOpen = useApp((s) => s.sidebarOpen)
  const aiOpen = useApp((s) => s.aiOpen)
  const [sidebarW, startSidebarDrag] = useDrag(264, 180, 480, 1)
  const workspaceRef = useRef<HTMLDivElement>(null)
  // AI 助手面板宽度不设固定上限：最多可以拉到占满整个工作区（左侧编辑区可被压到 0）
  const [aiW, startAiDrag, resetAiW] = useDrag(400, 280, () => (workspaceRef.current?.clientWidth ?? window.innerWidth) - 5, -1, 'ui.aiPanelWidth')

  useEffect(() => {
    useApp
      .getState()
      .init()
      .catch((e) => toast(errMsg(e), 'error'))
    const offAi = api.ai.onEvent((e) => useChat.getState().handle(e))
    useChat
      .getState()
      .init()
      .catch((e) => toast(`读取对话记录失败：${errMsg(e)}`, 'error'))
    const offMenu = api.ui.onMenu((cmd) => {
      const s = useApp.getState()
      switch (cmd) {
        case 'new-connection':
          return s.openConnectionDialog()
        case 'import-connections':
          return s.setConnectionImportOpen(true)
        case 'new-query':
          return void s.openQuery()
        case 'settings':
          return s.setSettingsOpen(true)
        case 'toggle-ai':
          return s.toggleAi()
        case 'toggle-sidebar':
          return s.toggleSidebar()
        case 'close-tab':
          if (s.activeTabId) void s.closeTab(s.activeTabId)
          return
        case 'open-sql':
          return void api.ui.readTextFile({ filters: [{ name: 'SQL', extensions: ['sql', 'txt'] }] }).then((f) => {
            if (!f) return
            const id = s.openQuery({ sql: f.content, title: f.path.split('/').pop() })
            s.updateTab(id, { filePath: f.path })
          })
        default: {
          // 其余命令交给当前活动的查询页；没有查询页时，AI 命令打开一个
          const active = s.tabs.find((t) => t.id === s.activeTabId)
          if (active?.kind !== 'query' && cmd === 'ai-inline') {
            s.openQuery()
            setTimeout(() => commands.emit(cmd), 100)
            return
          }
          commands.emit(cmd)
        }
      }
    })
    return () => {
      offAi()
      offMenu()
    }
  }, [])

  return (
    <div className="app">
      {sidebarOpen && (
        <>
          <div style={{ width: sidebarW, display: 'flex', flexShrink: 0 }}>
            <Sidebar />
          </div>
          <div className="splitter-v" onMouseDown={startSidebarDrag} />
        </>
      )}
      <div className="main">
        <div className={`titlebar ${sidebarOpen ? '' : 'no-sidebar'}`}>
          <button className={`icon-btn ${sidebarOpen ? '' : 'active'}`} title="侧边栏 (⌘\)" onClick={() => useApp.getState().toggleSidebar()}>
            <PanelLeft size={16} />
          </button>
          <span className="title">AI DB Tools</span>
          <span className="spacer" />
          <button className="btn" onClick={() => useApp.getState().openQuery()} title="新建查询 (⌘T)">
            <FileCode2 size={13} /> 新建查询
          </button>
          <button className={`btn ${aiOpen ? 'ai' : ''}`} onClick={() => useApp.getState().toggleAi()} title="AI 助手 (⌘L)">
            <Sparkles size={13} /> AI 助手
          </button>
          <button className="icon-btn" title="设置 (⌘,)" onClick={() => useApp.getState().setSettingsOpen(true)}>
            <Settings size={16} />
          </button>
        </div>
        <div className="workspace" ref={workspaceRef}>
          <div className="center">
            {tabs.length > 0 && <TabBar />}
            {tabs.length === 0 && <Welcome />}
            {tabs.map((t) => (
              <div key={t.id} className={`tab-body ${t.id === activeTabId ? '' : 'hidden'}`}>
                {t.kind === 'query' && <QueryTab tab={t} active={t.id === activeTabId} />}
                {t.kind === 'table' && <TableDataTab tab={t} />}
                {t.kind === 'structure' && <StructureTab tab={t} />}
                {t.kind === 'schema-diff' && <SchemaDiffTab />}
              </div>
            ))}
          </div>
          {aiOpen && (
            <>
              <div className="splitter-v" onMouseDown={startAiDrag} onDoubleClick={resetAiW} title="拖动调整宽度，双击恢复默认" />
              <div style={{ width: aiW, minWidth: 280, display: 'flex', flexShrink: 1 }}>
                <AiPanel />
              </div>
            </>
          )}
        </div>
      </div>
      <ConnectionDialog />
      <ConnectionImportDialog />
      <SettingsDialog />
      <ImportDialog />
      <TestDataDialog />
      <Toasts />
    </div>
  )
}
