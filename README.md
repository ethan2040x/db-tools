# AI DB Tools

AI 驱动的 macOS 数据库管理工具。支持 MySQL、PostgreSQL、SQLite、Apache Doris、SelectDB、Elasticsearch 和 Redis。基础功能对标 Navicat；AI（Claude）负责写 SQL、解释 SQL，并能查询数据库来回答关于数据的问题。

## 功能

**数据库**

- 连接管理：新建、编辑、复制、删除、测试连接。密码用 macOS 钥匙串（`safeStorage`）加密后保存。
- 对象树：连接 → 库 →（PostgreSQL 的 schema）→ 表 / 视图，可按表名筛选。右键菜单提供打开、查看结构、新建查询、清空表和删除表。
- 表数据：分页、点击表头排序、WHERE 筛选、按单元格值筛选。可以直接编辑单元格、新增行、删除行，所有修改在一个事务里提交；任何一条语句影响的行数不是 1，就整体回滚。没有主键的表和视图只读（SQLite 的普通表可通过 rowid 编辑）。
- 表结构：列、索引、外键和 DDL。
- SQL 编辑器：按方言高亮，根据表结构自动补全，可执行选中内容、全部或光标所在语句，多结果集分页签展示，支持格式化、查询历史、取消执行、打开和保存 `.sql` 文件。每个查询页使用独立连接，`USE`、事务、临时表等会话状态在页内保持。
- 安全确认：执行 `DROP`、`TRUNCATE`、`ALTER`，以及不带 WHERE 的 `UPDATE` / `DELETE` 前会弹窗确认。
- 结果导出：CSV（带 BOM，Excel 能正确识别中文）、JSON，也可以复制为 TSV。

**各数据库的差异**

| | 连接方式 | 对象树 | 表格内编辑 | 查询语言 |
|---|---|---|---|---|
| MySQL / PostgreSQL / SQLite | 原生协议 | 库 →（schema）→ 表 / 视图 | 支持，事务提交 | SQL |
| Doris / SelectDB | MySQL 协议（FE 的 query_port，默认 9030） | 库 → 表 / 视图 | 只读（没有多语句事务）；可在编辑器里写 INSERT / UPDATE / DELETE | SQL（MySQL 语法） |
| Elasticsearch | REST API，用户名密码或 API Key，支持 HTTPS | 索引 / 别名与数据流 | 支持（按 `_id` 更新、删除、新增文档；逐条提交，不支持回滚） | Kibana 控制台格式 + ES SQL |
| Redis | 单机 / 主从，密码或 ACL 用户，支持 TLS；暂不支持 Cluster、Sentinel | 库 db0–dbN；键按第一个冒号前的前缀分组（`user:*`），每组当作一张表 | 支持（改 key / ttl / value，新增、删除键；元素超过 100 个的集合不能整体改写；逐条提交，不支持回滚） | Redis 命令，一行一条 |

- **Doris / SelectDB**：表结构页可以看到数据模型（UNIQUE / DUPLICATE / AGGREGATE KEY）、分桶和倒排索引；Unique Key 列视为主键。AI 会收到 Doris 建表要点（数据模型、分桶、无外键等）。
- **Elasticsearch**：
  - 字段来自 mapping（对象字段展开为 `user.city` 这样的路径，nested 字段整体作为一列）；表数据页的筛选框使用 Lucene 查询语法（如 `status:paid AND amount:>100`），对 text 字段排序时会自动改用 `.keyword` 子字段。
  - 查询编辑器支持 Kibana Dev Tools 的写法：第一行写 `GET /orders/_search`，下面写 JSON 请求体，多个请求之间空一行；也可以直接写 `SELECT ... FROM orders`（ES SQL）。`_bulk` / `_msearch` 按 NDJSON 发送，`_cat` 自动返回 JSON。
  - 结果会被整理成表格：ES SQL 结果、命中文档（展开 `_source`）、分桶聚合（含子指标）、`_cat` 列表，并可切换查看原始 JSON。
  - 执行 `DELETE`、`_delete_by_query`、`_update_by_query`、`_close`，或带删除操作的 `_bulk` 前会弹窗确认。

**AI**

- **⌘K 写 SQL**：在编辑器里用中文描述需求，AI 参考当前库的表结构生成 SQL。选中一段 SQL 再按 ⌘K，则按要求改写这段 SQL。生成结果先预览，可以接受、接受并运行或重新生成。
- **AI 助手面板（⌘L）**：多轮对话，自动带上当前连接、库、表结构、编辑器中的 SQL 和最近的报错。AI 可以调用三个工具：
  - `list_tables` / `describe_table`：查看表结构、索引、外键和 DDL；
  - `run_readonly_query`：执行只读查询，用真实数据回答问题、验证 SQL、查看执行计划。查询过程和结果以卡片形式展示在对话里。
  对话记录保存在本机，重启后可以接着聊（API 后端、Claude Code、Codex 会恢复上下文；Antigravity 的上下文在它的进程里，重启后只保留记录，接着聊时从新会话开始）。
- **解释 / 优化 / 修复**：工具栏的“解释”“优化”按钮；执行报错后，结果区有“AI 修复”按钮。
- 回答中的 SQL 代码块带“插入编辑器”“执行”“复制”按钮。
- 表数据页的“AI 分析 / AI 写条件”，以及对象树右键的“AI 解读这张表”。

## 快速开始

```bash
npm install          # 会自动下载 Electron 二进制
npm run dev          # 开发模式启动

# 可选：启动示例数据库
docker compose up -d mysql postgres        # MySQL 13306、PostgreSQL 15432，密码 dbtools，库名 shop
docker compose up -d elasticsearch doris   # ES 19200（elastic / dbtools）、Doris 19030（root，无密码）
npm run sample:seed                         # 给 ES 和 Doris 写入示例数据
npm run sample:sqlite -- ~/Desktop/sample.sqlite   # 生成示例 SQLite 库
```

示例 Doris 镜像在一个容器里运行 FE + BE，约需 2.5GB 内存；Docker Desktop 默认只分配 4GB 时，不要和 Elasticsearch、MySQL 同时运行（compose 文件里已把 BE 内存限制在 1800MB）。

打包成 macOS 应用：

```bash
npm run dist:dir     # 生成 release/mac-arm64/AI DB Tools.app
npm run dist         # 生成 .dmg
```

当前使用 ad-hoc 签名，可以在本机直接运行。分发给其他人需要配置 Apple 开发者证书和公证。

### 配置 AI

打开 设置（⌘,）→ AI，填写 Claude API Key（在 [Claude Console](https://platform.claude.com) 创建）。也可以不填，应用会依次尝试环境变量 `ANTHROPIC_API_KEY` 和 `ant auth login` 的登录凭据。

- 模型默认 `claude-opus-5-5`，可改为 Sonnet / Haiku / Fable，或填写自定义模型名。
- “思考深度”对应 API 的 `effort` 参数（low / medium / high）。
- 网络：没有配置代理时跟随 macOS 系统代理；也可以填写 HTTP 代理（如 `http://127.0.0.1:7890`）或自定义 Base URL。
- 直连官方 API 时会启用服务端拒答回退（`fallbacks: "default"`）：主模型因安全策略拒答时，由 API 自动换用备用模型。使用自定义 Base URL 时不发送这个参数。

**隐私**：使用 AI 时，当前库的表结构、编辑器里的 SQL，以及 AI 只读查询的结果（每次最多 50 行）会发送给 Claude API。

**对话记录只保存在本机**：AI 助手面板的每段对话存成一个 JSON 文件，放在应用数据目录的 `conversations/` 下（macOS 上是 `~/Library/Application Support/AI DB Tools/conversations/`，文件权限 600），不会上传或同步到别处。重启应用后回到上次的对话，面板右上角的“历史对话”可以切换和删除；最多保留 200 段，超出后删掉最久没有更新的。记录里包含提问、回答和只读查询的结果，以明文保存，删除记录即删除对应文件。

## AI 的安全边界

AI 只能读，不能写。写操作只会以 SQL 代码块的形式给出，由你在编辑器里确认后执行（危险语句仍会二次确认）。`run_readonly_query` 有多层防护：

1. **语句检查**（`src/shared/sql.ts` 中的 `checkReadonlySql`）：只允许一条语句；首个关键字限于 SELECT / WITH / SHOW / DESCRIBE / EXPLAIN / VALUES / TABLE；拒绝 `INTO OUTFILE`、PostgreSQL 的 `SELECT INTO`、`FOR UPDATE`，以及 `pg_terminate_backend`、`SLEEP`、`load_extension` 等有副作用的函数。
2. **只读执行环境**：MySQL 用 `START TRANSACTION READ ONLY` 并在结束后 ROLLBACK；PostgreSQL 用 `BEGIN READ ONLY` 加扩展查询协议（一个字符串里只能有一条语句），并设 30 秒 `statement_timeout`；SQLite 使用独立的只读连接并开启 `query_only`。
3. 可在设置中开启“执行只读查询前先征求我的同意”，开启后每条查询都需要点“允许执行”。

Doris / SelectDB 没有只读事务，只读由第 1 层的语句检查保证（同时拦截 `INTO OUTFILE` 导出），并在独立连接上设置 30 秒 `query_timeout`。生产环境建议给 AI 使用的连接配一个只有 SELECT 权限的账号。

Elasticsearch 的只读检查在 `src/shared/es.ts` 的 `checkReadonlyEs`：只允许一个请求；方法为 GET / HEAD，或 POST 到 `_search`、`_count`、`_msearch`、`_sql`、`_field_caps`、`_mget` 等查询接口；ES SQL 只允许 SELECT / SHOW / DESCRIBE。

Redis 的只读检查在 `src/shared/redis.ts` 的 `checkReadonlyRedis`：只允许一条命令，且必须在读取命令白名单里（GET、HGETALL、LRANGE、SMEMBERS、ZRANGE、SCAN、TYPE、TTL、INFO 等）；KEYS、CONFIG、EVAL 和所有写命令都会被拒绝。

## 架构

```
src/
  shared/        主进程与界面共用：类型、IPC 接口、SQL 切分与安全检查
  main/          Electron 主进程
    db/          驱动：mysql2（MySQL、Doris、SelectDB）/ pg / node:sqlite / Elasticsearch REST（无原生依赖），连接与会话管理
    ai/          Claude 客户端、上下文构建、带工具的流式对话循环、⌘K 内联生成
    store.ts     连接、设置、历史（JSON 文件，敏感字段经钥匙串加密）
    ipc.ts       IPC 处理器、原生菜单与对话框
  preload/       contextBridge 暴露 window.api（sandbox + contextIsolation）
  renderer/      React 界面：对象树、标签页、虚拟滚动表格、CodeMirror 编辑器、AI 面板
```

- AI 对话使用 `@anthropic-ai/sdk` 的流式接口和手写的工具循环（需要在执行查询前插入用户确认），开启自适应思考并展示思考摘要。对话历史只追加、不改写，以保证 prompt 缓存和 thinking 块有效。
- 表结构快照缓存 60 秒，执行 DDL 后失效；只在首轮或表结构变化时把结构发给模型。

## 测试

```bash
npm test             # 单元测试 + 驱动集成测试 + AI 循环测试（vitest）
npm run test:e2e     # 端到端：启动真实应用并截图到 e2e/screenshots
npm run typecheck
```

- 驱动集成测试使用 `docker compose` 启动的示例库（已在 MySQL 8.4、PostgreSQL 17、Doris 4.1.5、Elasticsearch 9.5.7 上验证）；哪个库没启动就跳过哪组用例。
- `node e2e/smoke-extra.mjs` 测 Doris 和 Elasticsearch 的界面流程，会按当前在线的服务选择测试内容。
- `node e2e/smoke-redis.mjs` 测 Redis 的界面流程（需要 `docker compose up -d redis`，只使用并会清空 db15）；`tests/redis.test.ts` 的集成用例同样只用 db15。
- AI 测试使用本地模拟的 Messages API（SSE），不消耗真实额度。它覆盖：工具调用、写操作拦截、参数校验、用户确认与拒绝、中途停止、拒答、401、代理转发、无凭据。

## Agent 接入

- 设置 → AI → 接入方式选“本机 Agent”，可用本机已登录的 Claude Code、Codex、Antigravity（agy）代替 API Key，不需要另配 Key。agent 只能通过应用提供的三个只读工具访问数据库。
- 设置 → MCP 服务：开启后，本机其他 agent 可通过 MCP（http://127.0.0.1:7797/mcp，Bearer 令牌）列出连接、查看结构、执行只读查询；设置页提供 claude / codex / agy 的一键配置命令。
- 真实 agent 集成测试默认跳过：DBTOOLS_AGENT_E2E=claude,codex,agy npx vitest run tests/agent.e2e.test.ts（会消耗各自账号额度）。

## 已知限制（MVP）

- 不支持 SSH 隧道、可视化建表/改表（可以让 AI 生成 DDL）、数据导入、ER 图。
- Doris / SelectDB 只浏览 internal catalog；外部 catalog（Hive、Iceberg 等）可以在查询编辑器里用 `SWITCH catalog` 或 `catalog.db.table` 访问。
- Elasticsearch 表数据分页受 `index.max_result_window`（默认 10000）限制。
- MySQL 8 在未开启 SSL 时允许向服务器获取 RSA 公钥（`caching_sha2_password` 在服务器重启后需要）；对网络环境不放心时请开启 SSL。
- SQLite 查询在主进程同步执行，不能中途取消；超大结果集会按设置截断（默认 5000 行）。
- 只构建了 Apple Silicon（arm64）版本，未配置应用图标。
