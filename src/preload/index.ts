import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DbToolsApi } from '@shared/api'
import type { AiEvent, AiInlineEvent, ImportEvent, SchemaLoadProgress } from '@shared/types'

type Envelope = { ok: true; data: unknown } | { ok: false; error: string }

/** 主进程统一返回 {ok, data|error}，这里还原成 Promise 的成功/失败 */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as Envelope
  if (!res.ok) throw new Error(res.error)
  return res.data as T
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: DbToolsApi = {
  connections: {
    list: () => call('connections:list'),
    save: (input) => call('connections:save', input),
    remove: (id) => call('connections:remove', id),
    test: (input) => call('connections:test', input),
    connect: (id) => call('connections:connect', id),
    disconnect: (id) => call('connections:disconnect', id),
    trustHostKey: (host, port, fingerprint) => call('connections:trustHostKey', host, port, fingerprint),
    importChoose: () => call('connections:importChoose'),
    importApply: (req) => call('connections:importApply', req),
    importDiscard: (token) => call('connections:importDiscard', token),
    saveImportTemplate: () => call('connections:saveImportTemplate'),
    exportToFile: (req) => call('connections:export', req)
  },
  db: {
    databases: (id) => call('db:databases', id),
    schemas: (id, db) => call('db:schemas', id, db),
    objects: (id, db, schema) => call('db:objects', id, db, schema),
    describe: (ref) => call('db:describe', ref),
    snapshot: (id, db, force) => call('db:snapshot', id, db, force),
    defaultDatabase: (id) => call('db:defaultDatabase', id),
    tableData: (req) => call('db:tableData', req),
    tableCount: (req) => call('db:tableCount', req),
    applyChanges: (req) => call('db:applyChanges', req),
    dropOrTruncate: (ref, action, type) => call('db:dropOrTruncate', ref, action, type)
  },
  imports: {
    chooseFile: () => call('import:chooseFile'),
    preview: (req) => call('import:preview', req),
    start: (req) => call('import:start', req),
    cancel: (jobId) => call('import:cancel', jobId),
    onEvent: (cb) => subscribe<ImportEvent>('import:event', cb)
  },
  schemaDiff: {
    load: (req) => call('schemaDiff:load', req),
    cancel: (jobId) => call('schemaDiff:cancel', jobId),
    onProgress: (cb) => subscribe<SchemaLoadProgress>('schemaDiff:progress', cb)
  },
  annotations: {
    get: (id, db) => call('annotations:get', id, db),
    save: (ref, annotation) => call('annotations:save', ref, annotation)
  },
  query: {
    execute: (req) => call('query:execute', req),
    cancel: (sessionId) => call('query:cancel', sessionId),
    closeSession: (sessionId) => call('query:closeSession', sessionId),
    explain: (req) => call('query:explain', req)
  },
  history: {
    list: (id) => call('history:list', id),
    clear: () => call('history:clear')
  },
  snippets: {
    list: () => call('snippets:list'),
    save: (input) => call('snippets:save', input),
    remove: (id) => call('snippets:remove', id)
  },
  settings: {
    get: () => call('settings:get'),
    update: (u) => call('settings:update', u)
  },
  mcp: {
    status: () => call('mcp:status'),
    regenerateToken: () => call('mcp:regenerateToken')
  },
  ai: {
    chat: (req) => call('ai:chat', req),
    stop: (id) => call('ai:stop', id),
    reset: (id) => call('ai:reset', id),
    listConversations: () => call('ai:conversations:list'),
    loadConversation: (id) => call('ai:conversations:load', id),
    saveConversation: (input) => call('ai:conversations:save', input),
    deleteConversation: (id) => call('ai:conversations:delete', id),
    searchConversations: (query) => call('ai:conversations:search', query),
    renameConversation: (id, title) => call('ai:conversations:rename', id, title),
    clearConversations: () => call('ai:conversations:clear'),
    approve: (toolUseId, approved) => call('ai:approve', toolUseId, approved),
    inline: (req) => call('ai:inline', req),
    cancelInline: (id) => call('ai:cancelInline', id),
    agentModels: () => call('ai:agentModels'),
    inspectContextFiles: (paths) => call('ai:inspectContextFiles', paths),
    onEvent: (cb) => subscribe<AiEvent>('ai:event', cb),
    onInline: (cb) => subscribe<AiInlineEvent>('ai:inline', cb)
  },
  ui: {
    contextMenu: (items) => call('ui:contextMenu', items),
    confirm: (opts) => call('ui:confirm', opts),
    openFile: (opts) => call('ui:openFile', opts),
    saveFile: (opts) => call('ui:saveFile', opts),
    readTextFile: (opts) => call('ui:readTextFile', opts),
    writeTextFile: (path, content) => call('ui:writeTextFile', path, content),
    copyText: (text) => call('ui:copyText', text),
    saveBinaryFile: (opts) => call('ui:saveBinaryFile', opts),
    copyImage: (png) => call('ui:copyImage', png),
    onMenu: (cb) => subscribe<string>('menu:command', cb),
    setTheme: (theme) => call('ui:setTheme', theme)
  }
}

contextBridge.exposeInMainWorld('api', api)
