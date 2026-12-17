import { create } from 'zustand'
import type { AiContext, ConnectionInfo, ObjectType, SettingsPublic } from '@shared/types'
import { api } from './lib/api'
import { errMsg, toast, uid } from './lib/util'

/** schema-diff：结构对比（不绑定连接，源和目标在页面里选） */
export type TabKind = 'query' | 'table' | 'structure' | 'schema-diff'

export interface Tab {
  id: string
  kind: TabKind
  title: string
  connectionId?: string
  database?: string
  schema?: string
  table?: string
  objectType?: ObjectType
  /** 查询页的初始 SQL */
  initialSql?: string
  /** 打开后立即执行 */
  autoRun?: boolean
  filePath?: string
}

/** 数据导入向导的目标：给出 table 时导入到已有的表，否则导入为新表 */
export interface ImportTarget {
  connectionId: string
  database: string
  schema?: string
  table?: string
}

/** 「AI 生成测试数据」对话框的目标表 */
export interface TestDataDialogTarget {
  connectionId: string
  database: string
  schema?: string
  table: string
}

export interface TreeSelection {
  connectionId?: string
  database?: string
  schema?: string
}

interface AppState {
  connections: ConnectionInfo[]
  /** 已连接的连接 id → 服务器版本 */
  connected: Record<string, string>
  settings: SettingsPublic | null
  tabs: Tab[]
  activeTabId: string | null
  sidebarOpen: boolean
  aiOpen: boolean
  /** AI 助手面板停靠的位置 */
  aiDock: AiDock
  selection: TreeSelection
  connectionDialog: { open: boolean; editing?: ConnectionInfo }
  settingsOpen: boolean
  /** 数据导入向导（null 表示关闭） */
  importDialog: ImportTarget | null
  /** 批量导入连接（YAML / Navicat）对话框 */
  connectionImportOpen: boolean
  /** 批量导出连接对话框：null 表示关闭，ids 为默认勾选的连接（空表示全部） */
  connectionExport: { ids: string[] } | null
  /** AI 生成测试数据对话框（null 表示关闭） */
  testDataDialog: TestDataDialogTarget | null
  /** 侧边栏刷新信号：key → 版本号 */
  treeVersion: Record<string, number>

  init(): Promise<void>
  loadConnections(): Promise<void>
  connect(id: string): Promise<boolean>
  disconnect(id: string): Promise<void>
  setSelection(sel: TreeSelection): void
  openTab(tab: Omit<Tab, 'id'>): string
  openQuery(opts?: { connectionId?: string; database?: string; sql?: string; autoRun?: boolean; title?: string }): string
  closeTab(id: string): Promise<void>
  setActive(id: string): void
  updateTab(id: string, patch: Partial<Tab>): void
  toggleAi(open?: boolean): void
  /** 改变 AI 助手的停靠位置（同时打开面板），选择记在本机 */
  setAiDock(dock: AiDock): void
  toggleSidebar(): void
  openConnectionDialog(editing?: ConnectionInfo): void
  closeConnectionDialog(): void
  setConnectionImportOpen(open: boolean): void
  openConnectionExport(ids?: string[]): void
  closeConnectionExport(): void
  setSettingsOpen(open: boolean): void
  openImportDialog(target: ImportTarget): void
  closeImportDialog(): void
  openTestDataDialog(target: TestDataDialogTarget): void
  closeTestDataDialog(): void
  setSettings(s: SettingsPublic): void
  refreshTree(key: string): void
}

let queryCounter = 0

export type AiDock = 'right' | 'bottom' | 'left'
export const AI_DOCKS: AiDock[] = ['right', 'bottom', 'left']
export const AI_DOCK_LABEL: Record<AiDock, string> = { right: '右侧', bottom: '底部', left: '左侧' }
const AI_DOCK_KEY = 'ui.aiDock'

function readAiDock(): AiDock {
  const v = typeof localStorage === 'undefined' ? null : localStorage.getItem(AI_DOCK_KEY)
  return AI_DOCKS.includes(v as AiDock) ? (v as AiDock) : 'right'
}

export const useApp = create<AppState>()((set, get) => ({
  connections: [],
  connected: {},
  settings: null,
  tabs: [],
  activeTabId: null,
  sidebarOpen: true,
  aiOpen: true,
  aiDock: readAiDock(),
  selection: {},
  connectionDialog: { open: false },
  settingsOpen: false,
  importDialog: null,
  connectionImportOpen: false,
  connectionExport: null,
  testDataDialog: null,
  treeVersion: {},

  async init() {
    const [connections, settings] = await Promise.all([api.connections.list(), api.settings.get()])
    set({ connections, settings })
  },

  async loadConnections() {
    set({ connections: await api.connections.list() })
  },

  async connect(id) {
    if (get().connected[id]) return true
    try {
      const version = await api.connections.connect(id)
      set((s) => ({ connected: { ...s.connected, [id]: version } }))
      return true
    } catch (e) {
      toast(`连接失败：${errMsg(e)}`, 'error')
      return false
    }
  },

  async disconnect(id) {
    await api.connections.disconnect(id)
    set((s) => {
      const connected = { ...s.connected }
      delete connected[id]
      return { connected }
    })
  },

  setSelection(sel) {
    set({ selection: sel })
  },

  openTab(tab) {
    // 同一张表的数据/结构页只开一个
    if (tab.kind !== 'query') {
      const existing = get().tabs.find(
        (t) =>
          t.kind === tab.kind &&
          t.connectionId === tab.connectionId &&
          t.database === tab.database &&
          t.schema === tab.schema &&
          t.table === tab.table
      )
      if (existing) {
        set({ activeTabId: existing.id })
        return existing.id
      }
    }
    const id = uid()
    set((s) => ({ tabs: [...s.tabs, { ...tab, id }], activeTabId: id }))
    return id
  },

  openQuery(opts = {}) {
    const sel = get().selection
    const connectionId = opts.connectionId ?? sel.connectionId ?? get().connections[0]?.id
    const database = opts.connectionId ? opts.database : (opts.database ?? sel.database)
    queryCounter += 1
    return get().openTab({
      kind: 'query',
      title: opts.title ?? `查询 ${queryCounter}`,
      connectionId,
      database,
      initialSql: opts.sql,
      autoRun: opts.autoRun
    })
  },

  async closeTab(id) {
    const { tabs, activeTabId } = get()
    const idx = tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const tab = tabs[idx]
    if (tab.kind === 'query') void api.query.closeSession(id).catch(() => undefined)
    unregisterContext(id)
    const next = tabs.filter((t) => t.id !== id)
    let active = activeTabId
    if (activeTabId === id) active = next[Math.min(idx, next.length - 1)]?.id ?? null
    set({ tabs: next, activeTabId: active })
  },

  setActive(id) {
    set({ activeTabId: id })
  },

  updateTab(id, patch) {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }))
  },

  toggleAi(open) {
    set((s) => ({ aiOpen: open ?? !s.aiOpen }))
  },

  setAiDock(dock) {
    if (!AI_DOCKS.includes(dock)) return
    localStorage.setItem(AI_DOCK_KEY, dock)
    set({ aiDock: dock, aiOpen: true })
  },

  toggleSidebar() {
    set((s) => ({ sidebarOpen: !s.sidebarOpen }))
  },

  openConnectionDialog(editing) {
    set({ connectionDialog: { open: true, editing } })
  },

  closeConnectionDialog() {
    set({ connectionDialog: { open: false } })
  },

  setConnectionImportOpen(open) {
    set({ connectionImportOpen: open })
  },

  openConnectionExport(ids) {
    set({ connectionExport: { ids: ids ?? [] } })
  },

  closeConnectionExport() {
    set({ connectionExport: null })
  },

  setSettingsOpen(open) {
    set({ settingsOpen: open })
  },

  openImportDialog(target) {
    set({ importDialog: target })
  },

  closeImportDialog() {
    set({ importDialog: null })
  },

  openTestDataDialog(target) {
    set({ testDataDialog: target })
  },

  closeTestDataDialog() {
    set({ testDataDialog: null })
  },

  setSettings(settings) {
    set({ settings })
  },

  refreshTree(key) {
    set((s) => ({ treeVersion: { ...s.treeVersion, [key]: (s.treeVersion[key] ?? 0) + 1 } }))
  }
}))

// ---------------- AI 上下文 ----------------

/** 每个标签页注册一个函数，返回它当前能提供给 AI 的上下文（SQL、选中内容、报错等） */
const contextProviders = new Map<string, () => AiContext>()

export function registerContext(tabId: string, fn: () => AiContext): () => void {
  contextProviders.set(tabId, fn)
  return () => {
    if (contextProviders.get(tabId) === fn) contextProviders.delete(tabId)
  }
}

function unregisterContext(tabId: string): void {
  contextProviders.delete(tabId)
}

export function getAiContext(): AiContext {
  const { tabs, activeTabId, selection } = useApp.getState()
  const tab = tabs.find((t) => t.id === activeTabId)
  if (tab) {
    const provided = contextProviders.get(tab.id)?.()
    if (provided) return provided
    if (tab.connectionId) {
      return {
        connectionId: tab.connectionId,
        database: tab.database,
        focusTable: tab.table ? { schema: tab.schema, table: tab.table } : undefined
      }
    }
  }
  return { connectionId: selection.connectionId, database: selection.database }
}

/** 当前活动的查询标签页 id（用于“插入编辑器”） */
export function activeQueryTabId(): string | undefined {
  const { tabs, activeTabId } = useApp.getState()
  const active = tabs.find((t) => t.id === activeTabId)
  if (active?.kind === 'query') return active.id
  return undefined
}
