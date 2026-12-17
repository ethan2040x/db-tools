import { BrowserWindow, Menu, app, dialog, nativeTheme, safeStorage, shell, type MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import { AppStore, type SecretCodec } from './store'
import { ConnectionManager } from './db/manager'
import { AiService } from './ai/service'
import { ConversationStore } from './ai/history'
import { registerIpc } from './ipc'
import { McpBridge } from './mcp/bridge'
import { ImportService } from './db/import'
import { ImportFiles } from './db/importSource'
import { SchemaLoader } from './db/schemaLoad'

// 端到端测试时使用独立的数据目录，避免污染真实配置
if (process.env.DBTOOLS_USER_DATA) app.setPath('userData', process.env.DBTOOLS_USER_DATA)

/** 用 macOS 钥匙串（safeStorage）加密密码和 API Key */
const codec: SecretCodec = {
  encrypt: (plain) =>
    safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(plain).toString('base64') : 'raw:' + Buffer.from(plain).toString('base64'),
  decrypt: (cipher) => {
    if (cipher.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(cipher.slice(4), 'base64'))
    if (cipher.startsWith('raw:')) return Buffer.from(cipher.slice(4), 'base64').toString()
    return cipher
  }
}

let mainWindow: BrowserWindow | null = null
let manager: ConnectionManager | null = null
let mcp: McpBridge | null = null
let aiService: AiService | null = null
let imports: ImportService | null = null

function send(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload)
  }
}

function command(id: string): () => void {
  return () => send('menu:command', id)
}

function buildMenu(): void {
  const isDev = !app.isPackaged
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: `关于 ${app.name}` },
        { type: 'separator' },
        { label: '设置…', accelerator: 'Cmd+,', click: command('settings') },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${app.name}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${app.name}` }
      ]
    },
    {
      label: '文件',
      submenu: [
        { label: '新建连接…', accelerator: 'Cmd+N', click: command('new-connection') },
        { label: '导入连接…', click: command('import-connections') },
        { label: '导出连接…', click: command('export-connections') },
        { label: '新建查询', accelerator: 'Cmd+T', click: command('new-query') },
        { type: 'separator' },
        { label: '打开 SQL 文件…', accelerator: 'Cmd+O', click: command('open-sql') },
        { label: '保存 SQL', accelerator: 'Cmd+S', click: command('save-sql') },
        { label: '另存为…', accelerator: 'Shift+Cmd+S', click: command('save-sql-as') },
        { type: 'separator' },
        { label: '关闭标签页', accelerator: 'Cmd+W', click: command('close-tab') },
        { role: 'close', label: '关闭窗口', accelerator: 'Shift+Cmd+W' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '查询',
      submenu: [
        { label: '运行选中内容或全部', accelerator: 'Cmd+Enter', click: command('run') },
        { label: '运行选中内容或当前语句', accelerator: 'Shift+Cmd+Enter', click: command('run-current') },
        { label: '运行全部', click: command('run-all') },
        { label: '停止', accelerator: 'Cmd+.', click: command('stop') },
        { type: 'separator' },
        { label: '格式化 SQL', accelerator: 'Shift+Alt+F', click: command('format') },
        { type: 'separator' },
        { label: 'AI 生成 / 改写 SQL', accelerator: 'Cmd+K', click: command('ai-inline') },
        { label: 'AI 解释 SQL', accelerator: 'Shift+Cmd+E', click: command('ai-explain') },
        { label: 'AI 优化 SQL', click: command('ai-optimize') }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: 'AI 助手', accelerator: 'Cmd+L', click: command('toggle-ai') },
        {
          label: 'AI 助手位置',
          submenu: [
            { label: '右侧', click: command('ai-dock-right') },
            { label: '底部', click: command('ai-dock-bottom') },
            { label: '左侧', click: command('ai-dock-left') }
          ]
        },
        { label: '侧边栏', accelerator: 'Cmd+\\', click: command('toggle-sidebar') },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏' },
        ...(isDev ? ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[]) : [])
      ]
    },
    { role: 'windowMenu', label: '窗口' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'AI DB Tools',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => (mainWindow = null))
  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow?.webContents.getURL()) e.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

/** 外部 agent 通过 MCP 服务执行只读查询前的确认框 */
async function confirmExternalQuery(q: { sql: string; purpose?: string; connectionName: string }): Promise<boolean> {
  const sql = q.sql.length > 1500 ? q.sql.slice(0, 1500) + '\n…' : q.sql
  const options = {
    type: 'question' as const,
    buttons: ['允许', '拒绝'],
    defaultId: 0,
    cancelId: 1,
    message: `外部 agent 请求在「${q.connectionName}」上执行只读查询`,
    detail: `${q.purpose ? q.purpose + '\n\n' : ''}${sql}`
  }
  const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options)
  return r.response === 0
}

app.whenReady().then(() => {
  app.setName('AI DB Tools')
  const store = new AppStore(app.getPath('userData'), codec)
  nativeTheme.themeSource = store.getSettings().theme
  manager = new ConnectionManager(store)
  const conversations = new ConversationStore(join(app.getPath('userData'), 'conversations'))
  const ai = new AiService({
    getConfig: () => store.getAiConfig(),
    manager,
    connectionName: (id) => store.listConnections().find((c) => c.id === id)?.name,
    emit: (e) => send('ai:event', e),
    emitInline: (e) => send('ai:inline', e),
    agentWorkdir: join(app.getPath('userData'), 'agent-workspace'),
    history: conversations
  })
  aiService = ai
  mcp = new McpBridge({
    manager,
    listConnections: () => store.listConnections(),
    getSettings: () => store.getSettings().mcp,
    getToken: (regenerate) => store.getMcpToken(regenerate),
    confirmReadonly: () => store.getSettings().ai.confirmReadonly,
    confirm: confirmExternalQuery
  })
  void mcp.sync()
  const importFiles = new ImportFiles()
  imports = new ImportService({ manager, files: importFiles, emit: (e) => send('import:event', e) })
  const schemaLoader = new SchemaLoader({ manager, emit: (e) => send('schemaDiff:progress', e) })
  registerIpc({ store, manager, ai, conversations, mcp, imports, importFiles, schemaLoader })
  buildMenu()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

let quitting = false
app.on('before-quit', (e) => {
  if (quitting || !manager) return
  e.preventDefault()
  quitting = true
  // 先中止进行中的导入（整体回滚模式回滚未提交的数据），再断开连接
  const m = manager
  void (imports?.abortAll() ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => Promise.allSettled([m.closeAll(), mcp?.stop(), aiService?.dispose()]))
    .finally(() => app.quit())
})
