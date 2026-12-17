import type {
  AgentChoice,
  AgentKind,
  AiChatRequest,
  AiEvent,
  AiInlineEvent,
  AiInlineRequest,
  ApplyChangesRequest,
  ConnectionInfo,
  ContextFileInfo,
  ConnectionInput,
  ConversationMeta,
  ConversationRecord,
  ConversationSaveInput,
  ConversationSearchHit,
  DatabaseAnnotations,
  DbObject,
  ExecuteRequest,
  ExecuteResponse,
  ExplainRequest,
  ExplainResponse,
  HistoryEntry,
  ImportEvent,
  ImportFileInfo,
  ImportPreview,
  ImportPreviewRequest,
  ImportStartRequest,
  McpStatus,
  MenuItemSpec,
  ConnectionImportPreview,
  ConnectionImportRequest,
  ConnectionImportResult,
  ConnectionExportRequest,
  ConnectionExportResult,
  SchemaLoadProgress,
  SchemaLoadRequest,
  SchemaLoadResult,
  SchemaSnapshot,
  SettingsPublic,
  SettingsUpdate,
  Snippet,
  SnippetInput,
  TableAnnotation,
  TableDataRequest,
  TableDataResponse,
  TableDetail,
  TableRef
} from './types'

/** 预加载脚本暴露给界面的 API（window.api） */
export interface DbToolsApi {
  connections: {
    list(): Promise<ConnectionInfo[]>
    save(input: ConnectionInput): Promise<ConnectionInfo>
    remove(id: string): Promise<void>
    test(input: ConnectionInput): Promise<string>
    connect(id: string): Promise<string>
    disconnect(id: string): Promise<void>
    /** 信任跳板机的新主机指纹（用户在连接对话框里确认后调用） */
    trustHostKey(host: string, port: number | undefined, fingerprint: string): Promise<void>
    /** 选择 YAML / Navicat .ncx 文件并解析出预览（不含密码）；取消选择返回 null */
    importChoose(): Promise<ConnectionImportPreview | null>
    /** 导入预览里选中的项 */
    importApply(req: ConnectionImportRequest): Promise<ConnectionImportResult>
    /** 放弃导入：主进程丢弃解析结果 */
    importDiscard(token: string): Promise<void>
    /** 保存一份 YAML 模板；取消返回 null */
    saveImportTemplate(): Promise<string | null>
    /** 把选中的连接导出为 YAML 文件（格式与导入相同）；取消保存返回 null */
    exportToFile(req: ConnectionExportRequest): Promise<ConnectionExportResult | null>
  }
  db: {
    databases(connectionId: string): Promise<string[]>
    schemas(connectionId: string, database: string): Promise<string[]>
    objects(connectionId: string, database: string, schema?: string): Promise<DbObject[]>
    describe(ref: TableRef): Promise<TableDetail>
    snapshot(connectionId: string, database: string, force?: boolean): Promise<SchemaSnapshot>
    defaultDatabase(connectionId: string): Promise<string | undefined>
    tableData(req: TableDataRequest): Promise<TableDataResponse>
    tableCount(req: TableDataRequest): Promise<number>
    applyChanges(req: ApplyChangesRequest): Promise<number>
    dropOrTruncate(ref: TableRef, action: 'drop' | 'truncate', objectType: 'table' | 'view'): Promise<void>
  }
  /** 数据导入（CSV / JSON）：文件只能通过主进程的对话框选择，之后用 token 指代 */
  imports: {
    /** 打开文件对话框；取消时返回 null */
    chooseFile(): Promise<ImportFileInfo | null>
    /** 预览前 50 行，并探测编码、格式、分隔符；传入的选项覆盖探测结果 */
    preview(req: ImportPreviewRequest): Promise<ImportPreview>
    /** 检查通过后开始导入，返回任务 id；进度和结果通过 onEvent 推送 */
    start(req: ImportStartRequest): Promise<string>
    cancel(jobId: string): Promise<void>
    onEvent(cb: (e: ImportEvent) => void): () => void
  }
  /** 结构对比：读取一侧（库 / schema）全部表的结构，带并发上限和进度，可以取消；只用只读的元数据接口 */
  schemaDiff: {
    load(req: SchemaLoadRequest): Promise<SchemaLoadResult>
    cancel(jobId: string): Promise<void>
    onProgress(cb: (e: SchemaLoadProgress) => void): () => void
  }
  annotations: {
    /** 一个库的全部业务备注，键见 annotationKey */
    get(connectionId: string, database: string): Promise<DatabaseAnnotations>
    /** 保存一张表的业务备注；内容全空或传 null 时删除。返回保存后的备注 */
    save(ref: TableRef, annotation: TableAnnotation | null): Promise<TableAnnotation | null>
  }
  query: {
    execute(req: ExecuteRequest): Promise<ExecuteResponse>
    cancel(sessionId: string): Promise<void>
    closeSession(sessionId: string): Promise<void>
    /** 执行计划：主进程按数据库类型拼 EXPLAIN，在独立连接上执行，不占用查询会话 */
    explain(req: ExplainRequest): Promise<ExplainResponse>
  }
  history: {
    list(connectionId?: string): Promise<HistoryEntry[]>
    clear(): Promise<void>
  }
  snippets: {
    /** 全部收藏，最近修改的在前 */
    list(): Promise<Snippet[]>
    /** 新增（不带 id）或按 id 修改一条；返回保存后的收藏 */
    save(input: SnippetInput): Promise<Snippet>
    remove(id: string): Promise<void>
  }
  settings: {
    get(): Promise<SettingsPublic>
    update(update: SettingsUpdate): Promise<SettingsPublic>
  }
  mcp: {
    status(): Promise<McpStatus>
    regenerateToken(): Promise<McpStatus>
  }
  ai: {
    chat(req: AiChatRequest): Promise<void>
    stop(conversationId: string): Promise<void>
    /** 结束一个对话占用的进程等资源；保存在本机的记录不受影响 */
    reset(conversationId: string): Promise<void>
    /** 对话记录保存在本机应用数据目录，按最近更新时间倒序 */
    listConversations(): Promise<ConversationMeta[]>
    loadConversation(conversationId: string): Promise<ConversationRecord | null>
    saveConversation(input: ConversationSaveInput): Promise<ConversationMeta[]>
    deleteConversation(conversationId: string): Promise<ConversationMeta[]>
    /** 按标题和消息全文搜索（不区分大小写），最多返回 50 条 */
    searchConversations(query: string): Promise<ConversationSearchHit[]>
    /** 手动修改标题，之后不再被自动标题覆盖 */
    renameConversation(conversationId: string, title: string): Promise<ConversationMeta[]>
    /** 停止所有进行中的对话并删除全部本机记录 */
    clearConversations(): Promise<ConversationMeta[]>
    approve(toolUseId: string, approved: boolean): Promise<void>
    inline(req: AiInlineRequest): Promise<void>
    cancelInline(requestId: string): Promise<void>
    /** 建会话时 agent 实际返回的可用模型（目前只有 Antigravity）；还没建过会话的 agent 不在结果里 */
    agentModels(): Promise<Partial<Record<AgentKind, AgentChoice[]>>>
    /** Agent 上下文文件的状态（是否存在、大小），不返回内容 */
    inspectContextFiles(paths: string[]): Promise<ContextFileInfo[]>
    onEvent(cb: (e: AiEvent) => void): () => void
    onInline(cb: (e: AiInlineEvent) => void): () => void
  }
  ui: {
    contextMenu(items: MenuItemSpec[]): Promise<string | null>
    confirm(opts: { message: string; detail?: string; okLabel?: string; danger?: boolean }): Promise<boolean>
    openFile(opts: { title?: string; filters?: { name: string; extensions: string[] }[]; create?: boolean }): Promise<string | null>
    saveFile(opts: { defaultName: string; content: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>
    readTextFile(opts: { filters?: { name: string; extensions: string[] }[] }): Promise<{ path: string; content: string } | null>
    writeTextFile(path: string, content: string): Promise<void>
    copyText(text: string): Promise<void>
    /** 另存为二进制文件（如图表 PNG）：路径只能来自保存对话框；取消时返回 null */
    saveBinaryFile(opts: { defaultName: string; data: Uint8Array; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>
    /** 把 PNG 图片复制到剪贴板 */
    copyImage(png: Uint8Array): Promise<void>
    onMenu(cb: (command: string) => void): () => void
    setTheme(theme: 'system' | 'light' | 'dark'): Promise<void>
  }
}
