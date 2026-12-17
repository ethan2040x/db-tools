import { BrowserWindow, ClipboardItem, Menu, clipboard, dialog, ipcMain, nativeImage, nativeTheme, type MenuItemConstructorOptions } from 'electron'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type {
  AiChatRequest,
  AiInlineRequest,
  ApplyChangesRequest,
  ConnectionImportPreview,
  ConnectionImportRequest,
  ConnectionExportRequest,
  ConnectionExportResult,
  ConnectionInput,
  ConversationSaveInput,
  ExecuteRequest,
  ExplainRequest,
  ImportPreviewRequest,
  ImportStartRequest,
  MenuItemSpec,
  SchemaLoadRequest,
  SettingsUpdate,
  SnippetInput,
  TableAnnotation,
  TableDataRequest,
  TableRef,
  ThemeSetting
} from '@shared/types'
import { SSH_DEFAULT_PORT } from '@shared/types'
import { annotationKey } from '@shared/annotations'
import type { AppStore } from './store'
import type { ConnectionManager } from './db/manager'
import type { AiService } from './ai/service'
import type { ConversationStore } from './ai/history'
import type { McpBridge } from './mcp/bridge'
import type { ImportService } from './db/import'
import type { SchemaLoader } from './db/schemaLoad'
import { previewFile, type ImportFiles } from './db/importSource'
import { errorMessage } from './db/driver'
import { checkBinary } from './binary'
import { inspectContextFiles } from './ai/userContext'
import {
  CONNECTIONS_YAML_TEMPLATE,
  MAX_IMPORT_FILE_BYTES,
  applyConnectionImport,
  parseImportFile,
  toPreviewItems,
  type ImportCandidate
} from './connImport'
import { connectionsToYaml, defaultExportFileName } from './connExport'

interface Deps {
  store: AppStore
  manager: ConnectionManager
  ai: AiService
  conversations: ConversationStore
  mcp: McpBridge
  imports: ImportService
  importFiles: ImportFiles
  schemaLoader: SchemaLoader
}

/** 注册一个 invoke 处理器，统一包装成 {ok, data|error}，避免 Electron 改写错误信息 */
function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) }
    } catch (e) {
      return { ok: false, error: errorMessage(e) }
    }
  })
}

function focusedWindow(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
}

export function registerIpc({ store, manager, ai, conversations, mcp, imports, importFiles, schemaLoader }: Deps): void {
  // 只允许写入用户通过对话框选择过的路径
  const writablePaths = new Set<string>()

  // ---------- 连接 ----------
  handle('connections:list', () => store.listConnections())
  handle('connections:save', async (input: ConnectionInput) => {
    const info = store.saveConnection(input)
    await manager.disconnect(info.id) // 配置变化后重新建立连接
    return info
  })
  handle('connections:remove', async (id: string) => {
    await manager.disconnect(id)
    store.deleteConnection(id)
  })
  handle('connections:test', (input: ConnectionInput) => manager.test(input))
  handle('connections:connect', (id: string) => manager.connect(id))
  handle('connections:disconnect', (id: string) => manager.disconnect(id))
  // 用户在连接对话框里确认后，信任跳板机的新指纹（替换 known_hosts.json 里的记录）
  // 批量导入连接：文件只能经这里的对话框选择；解析结果（含密码明文）只留在主进程，界面拿到的预览不含密码。
  // 同一时间只保留最近一次选择的文件，导入或放弃后立即丢弃
  let pendingImport: { token: string; candidates: ImportCandidate[] } | null = null
  handle('connections:importChoose', async (): Promise<ConnectionImportPreview | null> => {
    const r = await dialog.showOpenDialog(focusedWindow()!, {
      title: '选择要导入的连接文件',
      filters: [
        { name: '连接文件（YAML / Navicat）', extensions: ['yaml', 'yml', 'ncx'] },
        { name: '所有文件', extensions: ['*'] }
      ],
      properties: ['openFile']
    })
    if (r.canceled || !r.filePaths[0]) return null
    const path = r.filePaths[0]
    if ((await stat(path)).size > MAX_IMPORT_FILE_BYTES) throw new Error('文件超过 2 MB，不像是连接配置文件')
    const { source, candidates } = parseImportFile(basename(path), await readFile(path, 'utf8'))
    pendingImport = { token: randomUUID(), candidates }
    return { token: pendingImport.token, source, fileName: basename(path), items: toPreviewItems(candidates, store.listConnections()) }
  })
  handle('connections:importApply', async (req: ConnectionImportRequest) => {
    if (!pendingImport || pendingImport.token !== req?.token) throw new Error('导入文件已失效，请重新选择')
    const conflict = req.conflict === 'overwrite' || req.conflict === 'rename' ? req.conflict : 'skip'
    const indexes = Array.isArray(req.indexes) ? req.indexes.filter((i) => Number.isInteger(i)) : []
    const { candidates } = pendingImport
    pendingImport = null
    const { updatedIds, ...result } = applyConnectionImport(store, candidates, indexes, conflict)
    // 被覆盖的连接配置变了：断开后下次使用时按新配置重连
    await Promise.all(updatedIds.map((id) => manager.disconnect(id).catch(() => undefined)))
    return result
  })
  handle('connections:importDiscard', (token: string) => {
    if (pendingImport?.token === token) pendingImport = null
  })
  handle('connections:saveImportTemplate', async () => {
    const r = await dialog.showSaveDialog(focusedWindow()!, {
      title: '保存连接导入模板',
      defaultPath: 'connections.yaml',
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }]
    })
    if (r.canceled || !r.filePath) return null
    await writeFile(r.filePath, CONNECTIONS_YAML_TEMPLATE, 'utf8')
    return r.filePath
  })
  // 批量导出连接：界面只给 id 和是否含密码，密码明文只在主进程里读出并写进用户选的文件
  handle('connections:export', async (req: ConnectionExportRequest): Promise<ConnectionExportResult | null> => {
    const ids = new Set(Array.isArray(req?.ids) ? req.ids.filter((i) => typeof i === 'string') : [])
    const includePasswords = req?.includePasswords === true
    const configs = store
      .listConnections()
      .filter((c) => ids.has(c.id))
      .map((c) => store.getConnectionConfig(c.id))
    if (configs.length === 0) throw new Error('没有选择要导出的连接')
    const r = await dialog.showSaveDialog(focusedWindow()!, {
      title: `导出 ${configs.length} 个连接`,
      defaultPath: defaultExportFileName(),
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }]
    })
    if (r.canceled || !r.filePath) return null
    // 只有本人可读写；覆盖已有文件时 writeFile 的 mode 不生效，再 chmod 一次
    await writeFile(r.filePath, connectionsToYaml(configs, { includePasswords }), { encoding: 'utf8', mode: 0o600 })
    await chmod(r.filePath, 0o600).catch(() => undefined)
    return { path: r.filePath, count: configs.length }
  })
  handle('connections:trustHostKey', (host: string, port: number | undefined, fingerprint: string) => {
    if (!host?.trim() || !/^SHA256:[A-Za-z0-9+/]+$/.test(fingerprint)) throw new Error('主机或指纹格式不正确')
    store.setHostKey(host.trim(), port || SSH_DEFAULT_PORT, { fingerprint, addedAt: Date.now() })
  })

  // ---------- 元数据与表数据 ----------
  handle('db:databases', (id: string) => manager.listDatabases(id))
  handle('db:schemas', (id: string, db: string) => manager.listSchemas(id, db))
  handle('db:objects', (id: string, db: string, schema?: string) => manager.listObjects(id, db, schema))
  handle('db:describe', (ref: TableRef) => manager.describeTable(ref))
  handle('db:snapshot', (id: string, db: string, force?: boolean) => manager.schemaSnapshot(id, db, force))
  handle('db:defaultDatabase', async (id: string) => {
    await manager.ready(id)
    return manager.defaultDatabase(id)
  })
  handle('db:tableData', (req: TableDataRequest) => manager.tableData(req))
  handle('db:tableCount', (req: TableDataRequest) => manager.tableCount(req))
  handle('db:applyChanges', (req: ApplyChangesRequest) => manager.applyChanges(req))
  handle('db:dropOrTruncate', (ref: TableRef, action: 'drop' | 'truncate', type: 'table' | 'view') =>
    manager.dropOrTruncate(ref, action, type)
  )

  // ---------- 数据导入 ----------
  // 文件只能通过这里的打开对话框选择：主进程登记路径、返回 token，之后的预览和导入只认 token
  handle('import:chooseFile', async () => {
    const r = await dialog.showOpenDialog(focusedWindow()!, {
      title: '选择要导入的文件',
      filters: [
        { name: 'CSV / JSON', extensions: ['csv', 'tsv', 'txt', 'json', 'ndjson', 'jsonl'] },
        { name: '所有文件', extensions: ['*'] }
      ],
      properties: ['openFile']
    })
    if (r.canceled || !r.filePaths[0]) return null
    return importFiles.register(r.filePaths[0])
  })
  handle('import:preview', async (req: ImportPreviewRequest) => {
    const pv = await previewFile(importFiles.resolve(req?.token), req)
    // 导入到已有表：顺带返回这张表是否支持事务（MySQL 按存储引擎），界面据此置灰「整体回滚」；主进程开始导入时还会再校验
    if (req?.target?.connectionId && req.target.table) Object.assign(pv, await imports.targetInfo(req.target).catch(() => ({})))
    return pv
  })
  handle('import:start', (req: ImportStartRequest) => imports.start(req))
  handle('import:cancel', (jobId: string) => imports.cancel(String(jobId ?? '')))

  // ---------- 结构对比（只读取元数据；同步脚本由界面生成，在查询页里由用户确认后执行） ----------
  handle('schemaDiff:load', (req: SchemaLoadRequest) => schemaLoader.load(req))
  handle('schemaDiff:cancel', (jobId: string) => schemaLoader.cancel(String(jobId ?? '')))

  // ---------- 业务备注 ----------
  handle('annotations:get', (id: string, db: string) => store.getAnnotations(id, db))
  handle('annotations:save', (ref: TableRef, annotation: TableAnnotation | null) => {
    const type = store.getConnection(ref.connectionId)?.type
    return store.saveTableAnnotation(ref.connectionId, ref.database, annotationKey(type, ref.schema, ref.table), annotation)
  })

  // ---------- 查询 ----------
  handle('query:execute', async (req: ExecuteRequest) => {
    const started = performance.now()
    const res = await manager.execute(req, store.getSettings().queryRowLimit)
    store.addHistory({
      connectionId: req.connectionId,
      database: res.database ?? req.database,
      sql: req.sql,
      durationMs: Math.round(performance.now() - started),
      ok: !res.results.some((r) => r.kind === 'error')
    })
    return res
  })
  handle('query:cancel', (sessionId: string) => manager.cancel(sessionId))
  handle('query:closeSession', (sessionId: string) => manager.closeSession(sessionId))
  handle('query:explain', (req: ExplainRequest) => manager.explainPlan(req))
  handle('history:list', (id?: string) => store.listHistory(id).slice(0, 200))
  handle('history:clear', () => store.clearHistory())

  // ---------- SQL 收藏夹 ----------
  handle('snippets:list', () => store.listSnippets())
  handle('snippets:save', (input: SnippetInput) => store.saveSnippet(input))
  handle('snippets:remove', (id: string) => store.deleteSnippet(id))

  // ---------- 设置 ----------
  handle('settings:get', () => store.getSettings())
  handle('settings:update', async (u: SettingsUpdate) => {
    const s = store.updateSettings(u)
    if (u.theme) nativeTheme.themeSource = u.theme
    if (u.mcp) await mcp.sync()
    return s
  })

  // ---------- 对外 MCP 服务 ----------
  handle('mcp:status', () => mcp.status())
  handle('mcp:regenerateToken', () => mcp.regenerateToken())

  // ---------- AI ----------
  // chat / inline 是长任务：立即返回，过程通过事件推送
  handle('ai:chat', (req: AiChatRequest) => {
    void ai.chat(req)
  })
  handle('ai:stop', (id: string) => ai.stop(id))
  handle('ai:reset', (id: string) => ai.reset(id))
  // 对话记录只读写本机应用数据目录
  handle('ai:conversations:list', () => conversations.list())
  handle('ai:conversations:load', (id: string) => conversations.load(id))
  handle('ai:conversations:save', (input: ConversationSaveInput) => {
    conversations.save(input)
    return conversations.list()
  })
  handle('ai:conversations:delete', (id: string) => {
    ai.forget(id)
    return conversations.list()
  })
  handle('ai:conversations:search', (query: string) => conversations.search(String(query ?? '')))
  handle('ai:conversations:rename', (id: string, title: string) => {
    conversations.rename(id, String(title ?? ''))
    return conversations.list()
  })
  handle('ai:conversations:clear', () => {
    ai.forgetAll()
    return conversations.list()
  })
  handle('ai:approve', (toolUseId: string, approved: boolean) => ai.approve(toolUseId, approved))
  handle('ai:inline', (req: AiInlineRequest) => {
    void ai.inline(req)
  })
  handle('ai:cancelInline', (id: string) => ai.cancelInline(id))
  handle('ai:agentModels', () => ai.agentModels())
  handle('ai:inspectContextFiles', (paths: string[]) => inspectContextFiles(paths))

  // ---------- 原生界面 ----------
  handle('ui:contextMenu', (items: MenuItemSpec[]) => {
    return new Promise<string | null>((resolve) => {
      let chosen: string | null = null
      const template: MenuItemConstructorOptions[] = items.map((it) =>
        it.type === 'separator'
          ? { type: 'separator' }
          : it.role
            ? { role: it.role, label: it.label, enabled: it.enabled !== false }
            : {
                label: it.label,
                enabled: it.enabled !== false,
                accelerator: it.accelerator,
                ...(typeof it.checked === 'boolean' ? { type: 'checkbox' as const, checked: it.checked } : {}),
                click: () => (chosen = it.id ?? null)
              }
      )
      const menu = Menu.buildFromTemplate(template)
      menu.popup({ window: focusedWindow(), callback: () => setTimeout(() => resolve(chosen), 0) })
    })
  })
  handle('ui:confirm', async (opts: { message: string; detail?: string; okLabel?: string; danger?: boolean }) => {
    const win = focusedWindow()
    const options = {
      type: opts.danger ? ('warning' as const) : ('question' as const),
      buttons: [opts.okLabel ?? '确定', '取消'],
      defaultId: opts.danger ? 1 : 0,
      cancelId: 1,
      message: opts.message,
      detail: opts.detail
    }
    const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    return r.response === 0
  })
  handle('ui:openFile', async (opts: { title?: string; filters?: Electron.FileFilter[]; create?: boolean }) => {
    const win = focusedWindow()
    if (opts.create) {
      const r = await dialog.showSaveDialog(win!, { title: opts.title, filters: opts.filters, defaultPath: 'database.sqlite' })
      return r.canceled ? null : (r.filePath ?? null)
    }
    const r = await dialog.showOpenDialog(win!, { title: opts.title, filters: opts.filters, properties: ['openFile'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  handle('ui:saveFile', async (opts: { defaultName: string; content: string; filters?: Electron.FileFilter[] }) => {
    const r = await dialog.showSaveDialog(focusedWindow()!, { defaultPath: opts.defaultName, filters: opts.filters })
    if (r.canceled || !r.filePath) return null
    await writeFile(r.filePath, opts.content, 'utf8')
    writablePaths.add(r.filePath)
    return r.filePath
  })
  handle('ui:readTextFile', async (opts: { filters?: Electron.FileFilter[] }) => {
    const r = await dialog.showOpenDialog(focusedWindow()!, { filters: opts.filters, properties: ['openFile'] })
    if (r.canceled || !r.filePaths[0]) return null
    const path = r.filePaths[0]
    writablePaths.add(path)
    return { path, content: await readFile(path, 'utf8') }
  })
  handle('ui:writeTextFile', async (path: string, content: string) => {
    if (!writablePaths.has(path)) throw new Error('只能保存到通过对话框打开或另存为的文件')
    await writeFile(path, content, 'utf8')
  })
  handle('ui:copyText', (text: string) => clipboard.writeText(text))
  handle('ui:saveBinaryFile', async (opts: { defaultName: string; data: Uint8Array; filters?: Electron.FileFilter[] }) => {
    const data = checkBinary(opts?.data)
    const r = await dialog.showSaveDialog(focusedWindow()!, { defaultPath: String(opts.defaultName ?? ''), filters: opts.filters })
    if (r.canceled || !r.filePath) return null
    await writeFile(r.filePath, data)
    return r.filePath
  })
  handle('ui:copyImage', async (png: Uint8Array) => {
    const data = checkBinary(png)
    if (nativeImage.createFromBuffer(data).isEmpty()) throw new Error('图片内容无效，无法复制')
    // 当前 Electron 的剪贴板是异步的 W3C 风格接口（没有 writeImage），图片以 image/png 写入
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(data)], { type: 'image/png' }) })])
  })
  handle('ui:setTheme', (theme: ThemeSetting) => {
    nativeTheme.themeSource = theme
  })
}
