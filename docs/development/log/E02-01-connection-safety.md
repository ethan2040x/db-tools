# E02-01 生产连接保护：环境标记、颜色、只读连接

## 目标

连错库时有明显的视觉提醒；生产连接可以设为整体只读，在主进程拦住写操作。

## 关键决策

- 新增三个可选字段 `env` / `color` / `readonly`，只加在 `ConnectionInput` / `ConnectionInfo` 上。`StoredConnection` 由 `ConnectionInput` 派生，字段自动随存储走，`store.ts` 的读写逻辑不变；旧的 connections.json 缺这些字段时就是 `undefined`，视为未设置（有用例覆盖，且读取不会改写文件）。
- 拦截点在 `ConnectionManager`（按预裁决）：
  - `execute`：用 `splitForReadonlyCheck` 按连接类型（SQL 用 `splitStatements`、ES 用 `splitEsRequests`、Redis 用 `splitRedisCommands`）切成逐条语句，再逐条调用驱动自己的 `checkReadonly`（驱动的 `checkReadonly` 本身拒绝多语句，所以必须先切开）。只要有一条不通过，就在打开会话前整体抛错，一条都不执行。
  - `applyChanges` / `dropOrTruncate` 直接抛错。
  - `tableData`：只读连接返回空 `keyColumns`，`readonlyReason` 写明是只读连接（界面原有逻辑据此禁止编辑并显示横幅），`hiddenColumns` 保留，SQLite 的 rowid 仍然隐藏。
  - 只读标记每次都从 `store.getConnection(id)` 读取（新增的只读方法，不涉及存储格式），改完设置马上生效。
- 界面侧的“生产连接写语句确认”用同一套切分加 `checkReadonlyByType`。它调用的就是各驱动 `checkReadonly` 背后的共享函数，没有另写规则。
- 只读连接上不弹确认框：写语句交给主进程拒绝，避免先确认再被拒。
- 非只读的生产连接：原有的危险语句确认框文案带上“生产环境”和连接名，其余非只读语句也补进同一个确认框（每次执行只弹一次）。按“凡是会修改数据的都要确认一次”的要求，表数据页提交修改、对象树清空 / 删除的确认框也带上生产提示。
- **修复轮裁决（主控 L2，2026-12-10）**：首轮发现既有的 `checkReadonlySql` 有绕过写法，主控裁定这属于本卡范围，方案 A 和 B 都做。依据有两条：本卡目标就是拦住只读连接上的写操作；Decision Log 里“AI 只能读”的边界也依赖同一个检查函数。
  - A（第二层，数据库级只读会话）：`Driver.openSession(database, { readonly })`，由 `ConnectionManager` 在只读连接上传入。SQLite 开 `PRAGMA query_only = ON`；MySQL 执行 `SET SESSION TRANSACTION READ ONLY`，之前先 `detectEngine`，识别出 Doris / SelectDB 时跳过；PostgreSQL 设 `SET default_transaction_read_only = on`，`useDatabase` 换新连接时也重新设置。Doris / SelectDB、ES、Redis 不变，只靠语句检查，`Driver.openSession` 的注释和 README 都写明了。`SessionEntry` 记录会话是否只读，只读设置变了旧会话就作废重建；保存连接时 IPC 本来就会 `manager.disconnect`，会关闭全部会话，这条路径成立。修改会话只读状态的 `PRAGMA` / `SET` / `BEGIN` 会被第一层拒绝，用户关不掉第二层。
  - B（收紧 `checkReadonlySql`，AI 路径一并变严格）：新增词法切分 `tokenize`，跳过字符串、带引号的标识符（`"x"`、`` `x` ``、SQLite `[x]`）和 PostgreSQL 的 `$$`，注释已先去掉。在此基础上做三项检查：
    - 写操作关键字扫描：任意位置出现 INSERT / UPDATE / DELETE 就拒绝；MERGE / REPLACE 只在后跟 INTO 时才算。以下情况不算：后面紧跟 `(`（如 MySQL 的 `INSERT()` / `REPLACE()` 函数）、前面是 `.`（如 `t.update`）、前面是 `AS`（PostgreSQL 的关键字别名）。
    - `EXPLAIN [ANALYZE] [(选项)] [FORMAT=…]`：目标语句必须是 SELECT / WITH / VALUES / TABLE；找不到目标语句时放行，例如 MySQL 的 `EXPLAIN 表名`。
    - `WITH`：同一层上的主语句必须是 SELECT / VALUES / TABLE。只在 SELECT / VALUES / TABLE / DML 关键字里找主语句，避免把 PostgreSQL 的 `SEARCH … SET` 子句误当成主语句。
- **第二轮修复（评审 CHANGES_REQUESTED，主控逐条核对后裁决，2026-12-10）**：
  - HIGH-1（PostgreSQL 只读连接的两层保护被同一条语句绕过）：
    - 根因：切分器在标识符中间也把 `$x$` 当成 dollar 引号，不认识 `E'…'` 的反斜杠转义；`PgSession` 用简单协议执行，夹带的 `COMMIT; BEGIN READ WRITE` 让 `default_transaction_read_only` 失效。
    - 修复一（共用词法扫描）：抽出 `scanSpecial`，`splitStatements`、`stripComments`、新的 `structuralText`（替代原 `blankStrings`）和 `tokenize` 四处共用。规则如下：
      - `$tag$` 只在前一个字符不是 `[A-Za-z0-9_$]` 时才算引号开头。
      - PostgreSQL 的 `E'…'` / `e'…'` 支持反斜杠转义，前提是 E 前面不是标识符字符。
      - PostgreSQL 的块注释按嵌套处理；顺带发现旧规则在这里会提前结束注释，同样可以夹带语句。
      - 反引号在 PostgreSQL 里不算引号。
    - 修复二：只读会话的 `PgSession.execute` 一律用扩展协议。
    - 修复三：`checkReadonlySql` 的结构检查兜底，去掉末尾分号后，语句内（字符串、引号标识符、注释之外）再出现 `;` 就拒绝。
    - 加固（裁决之外，自主决定）：只读会话每条语句单独放进 `BEGIN READ ONLY … ROLLBACK`（PostgreSQL）、`SET SESSION TRANSACTION READ ONLY` + `START TRANSACTION READ ONLY … ROLLBACK`（MySQL），或在语句前重开 `PRAGMA query_only`（SQLite）。这样前一条语句里的 COMMIT、读写事务、SET 都带不到下一条，第二层保护不再依赖第一层把事务控制语句拦下。用例里做过反向验证：去掉这段包裹后，“直接在只读会话上执行”的用例会失败。
  - MEDIUM-2（表数据页 WHERE 筛选）：
    - 只读连接上，`ConnectionManager.tableData` / `tableCount` 先用 `buildSelect` 拼出查询和计数语句，再用驱动的 `checkReadonly` 检查，不通过就拒绝。
    - PostgreSQL 的 `selectRows` / `countRows` 对所有连接改用扩展协议。
    - 结论：Elasticsearch 的筛选条件只放进 `POST /索引/_search` 请求体的 `query_string`，Redis 的筛选条件只作为 `SCAN` 的 MATCH 参数（ioredis 按参数数组发送）或在本地按 glob / 子串过滤，都不会变成写操作，不需要检查。
  - MEDIUM-3（MySQL 方言的注释规则）：
    - 语句里出现 `/*!` 或 `/*M!` 可执行注释就拒绝，原因写明“会被服务器当作语句执行”。
    - `--` 只在后面跟空白、控制字符或位于行尾时才算注释。
    - 这两条规则都在共用扫描里，切分、去注释、结构检查一致；优化器提示 `/*+ … */` 照常放行。
  - LOW：
    - `set_config` 加入禁用函数。为此 `structuralText` 把带引号的标识符去掉引号再做正则匹配，`"pg_sleep"(1)`、`` `sleep`(1) `` 这类写法也能被认出来。
    - PostgreSQL 的 `INTO` 不再只在首关键字是 SELECT 时检查：语句中任何位置出现未加引号的 INTO 就拒绝（`AS into` 和 `t.into` 除外；字符串里的 into 已在词法层排除）。
    - MySQL 只读会话：引擎识别查询失败时直接报错（新增 `engineKnown`），不再默认按 MySQL 继续。`SET SESSION TRANSACTION READ ONLY` 失败时给出中文说明：服务器不支持会话级只读，可能是以 MySQL 类型保存的 TiDB / StarRocks 等兼容引擎。
- 预设色板 7 色。环境默认色：开发绿、测试蓝、预发橙、生产红（`#e5484d`）。

## 修改内容

第二轮修复：`src/shared/sql.ts`（共用词法扫描 `scanSpecial`，`structuralText`，可执行注释检查，分号兜底，INTO 检查，`set_config`）；`src/main/db/postgres.ts`（只读会话逐条 `BEGIN READ ONLY … ROLLBACK` 并使用扩展协议；`selectRows` / `countRows` 使用扩展协议）；`src/main/db/mysql.ts`（`engineKnown`；只读会话逐条只读事务；中文报错）；`src/main/db/sqlite.ts`（逐条重开 `query_only`）；`src/main/db/manager.ts`（`assertReadonlyBrowse`）；`tests/safety.test.ts` 新增 11 个用例；README。

修复轮新增：`src/shared/sql.ts`（`checkReadonlySql` 加结构检查）；`src/main/db/driver.ts`（`SessionOptions`、`openSession` 加可选参数）；`src/main/db/sqlite.ts`、`mysql.ts`、`postgres.ts`（只读会话）；`src/main/db/manager.ts`（按只读连接打开只读会话，只读设置变化时重建会话）；`tests/safety.test.ts` 新增 9 个用例；README 的安全边界段落。

首轮：

- `src/shared/types.ts`：`ConnectionEnv`、`CONNECTION_ENVS`、`ENV_LABEL`、`CONNECTION_COLORS`、`ENV_DEFAULT_COLOR`、`connectionColor()`；两个连接类型新增可选字段。
- `src/shared/readonly.ts`（新）：`splitForReadonlyCheck`、`checkReadonlyByType`、`findWriteStatements`、`shortStatement`。
- `src/main/store.ts`：新增 `getConnection(id)`，只读，不改格式。
- `src/main/db/manager.ts`：只读拦截（见上）。
- `src/renderer/src/components/EnvBadge.tsx`（新）：侧边栏的 `EnvBadge`，工具栏的 `ProdBadge`。
- `src/renderer/src/components/ConnectionDialog.tsx`：环境（分段按钮，选生产时自动勾只读）、颜色（自动 + 预设色）、只读复选框及“应用层保护”提示。
- `src/renderer/src/components/Sidebar.tsx`：连接行显示环境徽标、只读锁和左侧色条；只读连接右键的清空 / 删除置灰；生产连接的清空 / 删除确认文案带环境和连接名。
- `src/renderer/src/App.tsx`：标签页顶部 3px 连接色条，标签页 title 带连接名和环境。
- `src/renderer/src/tabs/QueryTab.tsx`：工具栏生产徽标；生产连接的确认逻辑。
- `src/renderer/src/tabs/TableDataTab.tsx`：工具栏生产徽标；生产连接提交前确认。
- `src/renderer/src/styles.css`：追加徽标、色条、色板样式，`.tab` 加 `position: relative`。
- `tests/safety.test.ts`（新）、`e2e/smoke-safety.mjs`（新）、`README.md`。

## 验证（命令与结果）

第二轮修复后重跑（结果见本节末尾）。修复轮后重跑：

- `npm run typecheck` → 通过
- `npx vitest run tests/safety.test.ts` → 21 个用例通过（含 MySQL 13306 / PostgreSQL 15432 实际连接的用例）
- `npx vitest run` → 8 个文件通过、1 个文件跳过；131 个用例通过、1 个跳过（既有）。既有的 `sql.test.ts`、`ai.test.ts`、`mcp.test.ts` 只读检查用例全部通过
- `npx electron-vite build && node e2e/smoke-safety.mjs` → 通过（设置 `SAFETY_SHOTS=<目录>` 可保存截图）

第二轮修复后：

- `npm run typecheck` → 通过
- `npx vitest run tests/safety.test.ts` → 32 个用例通过（含 MySQL / PostgreSQL 实际连库的用例）
- `npx vitest run` → 8 个文件通过、1 个文件跳过；142 个用例通过、1 个跳过（既有）。`sql.test.ts`、`ai.test.ts`、`mcp.test.ts` 和驱动集成测试全部通过
- `npx electron-vite build && node e2e/smoke-safety.mjs` → 通过

## 风险与遗留项

- 两轮评审发现的绕过写法都已修复，并有回归用例。覆盖三层：`checkReadonlySql` 的三种方言；SQLite 上实际执行；MySQL 13306 / PostgreSQL 15432 实际连库，用 CREATE TEMP TABLE 或探测表检查，MySQL 用例结束后会清理探测表。
- 第二层保护只覆盖数据库在只读事务里禁止的操作：MySQL 的临时表和会话变量、PostgreSQL 的 `SET`（会随 ROLLBACK 回退）仍然允许，所以它不是万无一失的。README 已按实际行为描述。
- 写操作关键字扫描是保守规则：未加引号、又恰好叫 insert / update / delete 的列名会被误拒。这在 MySQL、SQLite 和 PostgreSQL 都会发生，PostgreSQL 里这几个是非保留字，可以不加引号。加引号即可。
- MySQL 只读会话要求服务器支持 `SET SESSION TRANSACTION READ ONLY` / `START TRANSACTION READ ONLY`。以 MySQL 类型保存的 TiDB、StarRocks 等兼容引擎可能不支持，此时只读连接的查询页直接报错，并提示改用只读账号。引擎识别查询失败时同样拒绝打开只读会话。
- Doris / SelectDB、Elasticsearch、Redis 的只读连接只有语句检查一层。
- 只读连接上 `USE` / `SET` / `BEGIN` 等会话语句也会被拒，这是 `checkReadonly` 的既有语义。

## 测试与评审结果（主控补充）

- 流程：完整流程，实现升档；共三轮实现（首轮 + 两轮修复）。
- 测试（第二轮修复后复测）：`npm run typecheck` 通过；`npx vitest run` 142 通过、1 个既有跳过；`tests/safety.test.ts` 32 个全过且 MySQL / PostgreSQL 用例实际连库执行；`npx electron-vite build` 成功；`node e2e/smoke-safety.mjs` 通过；示例库无测试残留。
- 评审：首次 CHANGES_REQUESTED（1 HIGH、2 MEDIUM、4 LOW，全部成立并修复）；增量复审 APPROVE。评审在 PostgreSQL 15432 / MySQL 13306 上重跑了全部攻击语句并尝试了新变体，均被拦下；确认“每条语句单独包进只读事务再 ROLLBACK”的加固合适，保留。
- 复审遗留的 LOW 项：
  - README 中“MySQL 临时表仍然允许”不准确，以及 `NO_BACKSLASH_ESCAPES` / `ANSI_QUOTES` 下语句检查可能与服务器理解不一致——主控已直接改 README。
  - `structuralText` 去掉标识符引号后做正则检查，`SELECT "for update" FROM t` 这类写法会被误拒（应只在引号标识符后紧跟 `(` 时去引号）——未修，随后续改动 `src/shared/sql.ts` 的卡（E02-07）一并处理。
  - 只识别大写的 `/*M!`，小写 `/*m!` 未拒绝（只影响 MariaDB）——同上，随 E02-07 处理。
- 未验证：Doris / SelectDB、MariaDB、`standard_conforming_strings=off` 的 PostgreSQL；MySQL 只读会话在 TiDB / StarRocks 上的中文报错。
