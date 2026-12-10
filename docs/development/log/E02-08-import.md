# E02-08 数据导入（CSV / JSON，AI 列映射）

## 目标

把 CSV / JSON 文件导入到已有的表，或据此新建一张表。支持 MySQL、PostgreSQL、SQLite、Doris / SelectDB；只读连接不允许导入；AI 只给映射和建表语句草稿。

## 关键决策

主控预裁决（照做）：

1. **写入通道**：用户在向导里确认后由应用执行，不经过模型。新增独立模块 `src/main/db/import.ts`（`ImportService`），先 `await manager.ready()` 再取驱动。只读连接在 `ImportService.start` 入口用 `ConnectionManager.assertWritable` 拒绝；这个方法原来是私有的，现在改为公开，表数据编辑、清空 / 删除也用它。「导入为新表」的建表语句在同一个入口被拒。界面置灰只是辅助。
2. **事务边界**：
   - 整体回滚：整个导入一个事务，独占一条连接。
   - 跳过出错的行：按批提交，见下面的「具体选择」。
   - 导入为新表：先单独执行建表语句，失败时不自动 DROP，结果里写明「表已创建但没有数据」。
   - Doris / SelectDB：只能按批提交。界面不提供「整体回滚」并说明原因；主进程收到 rollback 模式时同样拒绝。
3. **SQL 生成**：表名、列名用 `quoteIdent`，值全部走参数绑定。多行 VALUES 每批的行数受参数个数上限约束（PostgreSQL 65535、SQLite 32766、MySQL 65535），由 `effectiveBatchRows` 按列数降到上限以内。
4. **建表语句**：表名取用户填写的字段，主进程不从语句里解析表名去拼别的 SQL。检查方式在修复轮改成按结构校验，见下文 M3。
5. **文件访问**：`ImportFiles` 在主进程登记打开文件对话框（`import:chooseFile`）返回的路径，交给界面一个随机 token。预览和导入只接受 token，传原始路径或未知 token 都会被拒。文件按流读取（256 KB 一块），预览最多读 50 行、4 MB。单条记录或单个 JSON 元素超过 1000 万字符就报错，内存占用因此有上限。
6. **取消与进度**：每个任务有 id，进度通过 `import:event` 推送（与 `ai:event` 同样经 `send`），每批推一次，两次之间至少隔 150 ms。`import:cancel` 按 id 取消，当前批结束即停。退出应用时 `before-quit` 先调用 `imports.abortAll()`（最多等 15 秒回滚），再断开连接。同一张表同时只允许一个任务，按 连接 + 库 + schema + 小写表名 判断。
7. **类型转换**（`convertValue`）：
   - JSON 里缺失的键和 null 一律写 NULL；空字符串是否当 NULL 由选项决定；嵌套对象 / 数组序列化成 JSON 文本。
   - 布尔列：识别 true/false/1/0/yes/no/t/f/on/off。PostgreSQL 绑定成布尔值，MySQL / SQLite 绑定成 1 / 0。
   - 数值列：只去掉首尾空白。
   - 日期列：去掉首尾空白，并把 `2024/1/2` 改成 `2024-01-02`。
   - 转不了的值原样交给数据库报错。JSON 里的布尔值写入数值列时转成文本 `'true'`，交给数据库报错；不按 MySQL 的习惯当成 1，避免悄悄改值。
8. **AI**：复用 `ai:inline`，仿照 `annotate` 新增 `importAssist` 分支（`kind: 'mapping' | 'create-table'`）。主进程 `buildImportText` 对样例再截一次：最多 5 行、每个值 200 字符、最多 500 列，不依赖界面传来的数量是否正确。映射时还附上目标表结构（`formatTableDetail`），不读表里的数据。返回的映射由 `acceptAiMapping` 处理，只采纳文件和表里都真实存在的列，同一个表字段只采纳第一次。建表语句只放进编辑框。
9. **错误报告**：结果带成功 / 跳过行数和前 20 条错误（行号 + 原因）。CSV 行号按物理行计，引号内换行的记录用起始行号，跨块的 CRLF 也只算一行。JSON 数组用元素起始行号，NDJSON 用所在行号。

本卡自己做的具体选择：

- **跳过模式的提交方式：选“逐批独立事务”，不用 SAVEPOINT。** 每批是一条多行 INSERT，在自动提交下执行，单条语句本身是原子的。这一批失败时，逐行重试（每行同样自动提交），坏行跳过。因为外面没有事务，PostgreSQL 出错后不存在“事务已中止”的问题。
- **整体回滚模式也用 SAVEPOINT**：每批前设 `SAVEPOINT dbtools_import_batch`，成功后 RELEASE。失败时 `ROLLBACK TO SAVEPOINT`，再在同一事务里逐行重试，找出第一条出错的行，报出它的行号，然后整体 ROLLBACK。这样整体回滚模式也能告诉用户是第几行出的错。
- **连接断开的判断**：`WriteConnection.isConnectionError` 判断是连接断开还是数据错误。MySQL 看 `err.fatal`；PostgreSQL 看错误有没有 `severity`，服务端返回的错误都带这个字段；SQLite 看连接是否还开着。连接断开时立即中止，不再逐行重试。
- **独占写连接**：驱动接口新增可选方法 `openWriter(database)`，每次新建一条连接，不从连接池借，也不占用查询会话。
  - SQLite：新开一个 `DatabaseSync`，缓存预处理语句；它是同步执行的，导入方在批与批之间 `setImmediate` 让出事件循环。
  - PostgreSQL：`newClient` 建新连接，带参数的语句走扩展协议。
  - MySQL：`createConnection` 建新连接，用 `execute`（服务端预处理）绑定参数，不用 `query` 的客户端转义。
  - Doris / SelectDB：不确定是否支持服务端预处理，退回 mysql2 的 `query` 客户端转义；mysql2 的占位符替换不跳过反引号，所以这时表名、列名里有 `?` 直接报错。MySQL 类型的连接识别不出引擎时，和只读会话一样拒绝开始。
- **批大小的另一道限制**：一批值的总字节数超过 4 MB 就提前提交这一批（修复轮改为按字节计，见 L3）。
- **导入为新表的列对应**：映射的目标就是文件列名。建表后在新表里先找完全同名的列，找不到再按归一化名称（忽略大小写和下划线）匹配；仍然找不到就报错，结果里写明表已建、没有数据。开始前还会确认这张表还不存在，表名一致性由 M3 的结构检查保证。万一建表后仍然找不到这张表，就报“语句建出的表需要自行清理”。
- **CSV 的列数检查**：列数和表头（无表头时为预览得到的列数）不一致的行算这一行出错，按模式回滚或跳过，不补 NULL、也不截断。
- **JSON 的列**：取预览前 50 行里出现过的键，之后才出现的新键不导入（README 已写明）。
- **编码探测**：用 `TextDecoder('utf-8', { fatal: true })` 解码文件开头 64 KB，失败就判为 GBK。已确认 Electron 45 主进程（Node 24.23）和 Node 26 里 `new TextDecoder('gbk')` 都可用，没有新增依赖。探测只是默认值，真正的读取在修复轮改成严格解码，见 M2。
- 生产环境的非只读连接，开始导入前按 E02-01 的约定再确认一次。

修复轮裁决（评审 CHANGES_REQUESTED：1 HIGH、5 MEDIUM、5 LOW，主控逐条核对后全部成立，2026-12-10）：

- **H1 非事务表**（评审在 MyISAM 上实测：整体回滚模式报“没有写入”，实际写了 2 行；跳过模式统计和行号错）：
  - 新增 `Driver.tableEngine?`（只有 MySQL 实现，查 `information_schema.TABLES.ENGINE`；Doris / SelectDB 返回 null）和 `isTransactionalEngine` 白名单（InnoDB、ndbcluster / ndb，不区分大小写，其余一律视为不支持事务）。
  - 已有表在导入前检查（第三轮起挪到任务的准备阶段）：整体回滚模式直接拒绝并说明原因；跳过模式允许，但强制每批 1 行（单行 INSERT 是原子的，不会出现一批写了一部分、逐行重试又写一遍），结果末尾注明“存储引擎是 X，不支持事务，已逐行写入”。
  - 导入为新表在执行建表语句后检查：整体回滚模式失败，表保留但没有数据；跳过模式同样逐行写入。
  - 预览请求可带 `target`，IPC 顺带调用 `ImportService.targetInfo` 返回 `targetEngine` / `targetTransactional`；向导据此把「整体回滚」置灰并说明，主进程的校验为准。
- **M1 sql_mode**：MySQL 写连接建好后执行 `SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode,''), 'STRICT_ALL_TABLES')`。Doris / SelectDB 执行 `SET enable_insert_strict = true`，失败就报错中止；再读 `@@sql_mode`，含 `NO_BACKSLASH_ESCAPES` 时拒绝导入。用例用 `vi.spyOn(mysql, 'createConnection')` 在写连接建好时先把会话 sql_mode 清空，模拟服务器默认不严格，`abc` 写进 INT NOT NULL 仍然报 `Incorrect integer value`。
- **M2 编码**：`readRawRecords` 改用 `fatal: true` 的解码器（UTF-8 和 GBK 都是），解码失败抛 `EncodingError`，提示“文件里有非 UTF-8 字节，可能是 GBK，请切换编码”。它不是某一行的错误：
  - 整体回滚模式按出错回滚；
  - 跳过模式中止整个任务，已提交的批保留并如实报告；
  - 预览遇到 `EncodingError` 也直接报错，不再当作“后面的结构错误”吞掉。
  因为一次读 256 KB，评审那种前 67 KB 是 ASCII 的文件在预览时就会被拦下；更靠后的坏字节在导入时中止。
- **M3 建表语句**：`checkCreateTableSql(sql, dialect, target)` 改为按词法结构校验，复用 `src/shared/sql.ts` 的 `tokenize`。为此把它导出，并在词法单元上加了 `raw`（原文，未转大写），原有调用方不受影响。规则：
  - 先用 `splitStatements` 确认只有一条语句，用 `hasExecutableComment` 拒绝可执行注释，用 `hasInnerSemicolon` 拒绝语句内分号。
  - `CREATE` 后紧跟 `TABLE`（TEMP / TEMPORARY 给专门的原因）。
  - 不能有 `IF`。
  - 表名是标识符（word 或带引号的标识符，字符串不算），最多两段。去引号后与填写的表名精确相等：PostgreSQL 未加引号的名字按小写比较。限定名要等于目标 schema / 库名，SQLite 只允许 `main`。
  - 表名后必须紧跟列定义的左括号。
  - 任意位置的 `SELECT`、`LIKE` 都拒绝，包括括号内列定义里的 `LIKE` 子句和子查询。
  - 列定义之后，顶层的 `AS` / `TABLE` / `VALUES` / `IGNORE` / `REPLACE` / `WITH` 拒绝；列定义内的 `AS`（生成列）和 `WITH`（如 `EXCLUDE … WITH =`）放行。
  - `CONNECTION` 和 `ENGINE[=]FEDERATED` 拒绝，其余表选项放行（第三轮改为 ENGINE 白名单，见第三轮 M3）。

  向导里同样调用它，实时显示原因并禁用“下一步”。评审那条 PostgreSQL 语句有用例，实际连库确认 `users` 行数不变。
- **M4 大整数**：已确认 Electron 45 主进程（V8 15.6，用 `ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron -e` 实测）和 vitest 用的 Node 26（V8 14.6）都支持 `JSON.parse` reviver 的第三个参数 `context.source`。
  - `parseJsonRecord` 在模块加载时用 `9007199254740993` 探测一次是否支持：支持就用 reviver，把不是安全整数的整数字面量替换成原文；不支持就用 `quoteBigIntLiterals` 在解析前按词法改写（跳过字符串内部）。
  - 用例同时跑两种实现，断言结果一致，并断言当前运行时 `JSON_SOURCE_SUPPORTED` 为 true。
  - 导入和预览都改用它。用例覆盖：SQLite 文本列，以及 MySQL `BIGINT UNSIGNED` 原样写入 `12345678901234567891`。
- **M5 硬取消**：
  - 所有写连接上的语句都经 `runGuarded` 执行：任务取消后，当前语句最多再等 `HARD_CANCEL_MS`（3 秒）；仍未返回就调用 `WriteConnection.destroy()`，以 `HardCancel` 结束。之后的语句（包括 ROLLBACK）立即失败，也不再 close。
  - `destroy`：MySQL 经驱动连接池发 `KILL <threadId>` 并销毁套接字；PostgreSQL 经连接池调用 `pg_terminate_backend(pid)` 并销毁套接字；SQLite 直接关闭。只断开套接字时，服务端在锁上等待的语句会在锁释放后继续执行，跳过模式下会真的写进去，所以加了服务端终止。
  - 整体回滚模式结果为「已取消，未写入任何数据」。
  - 跳过模式记录在飞的行（`inflight`）：`unknownRows` 和行号范围单独说明“结果未知”，其余按已确认提交的行数报告。
  - 任务照常进入终态并释放表的互斥。
  - 用例：MySQL 用另一条连接 `LOCK TABLES … WRITE`（跳过模式），PostgreSQL 用 `LOCK TABLE … IN ACCESS EXCLUSIVE MODE`（整体回滚模式）。都在 `imp_` 临时表上：取消后 6 秒内结束，解锁后行数为 0，可以再次导入。
- **L1**：`inTx` 改为在 COMMIT / ROLLBACK 成功之后才置 false。COMMIT 失败按出错处理，消息带“提交时出错”。整体回滚模式下只要没有成功提交，`inserted` 一律为 0。用例：PostgreSQL 的 `DEFERRABLE INITIALLY DEFERRED` 外键。
- **L2**：`isPgConnectionError` 增加两条：severity 为 FATAL / PANIC，或 SQLSTATE 以 08、57P 开头，也算连接错误。
- **L3**：批大小上限改为按 `Buffer.byteLength` 计字节（`MAX_BATCH_BYTES` 4 MB）。MySQL 写连接读取 `@@max_allowed_packet`，取它的一半作为 `maxBatchBytes`，与常量取较小值。
- **L4**：预览时 JSON 解析不出任何键（顶层是单个多行对象、标量数组等），报“JSON 应为对象数组，或每行一个对象”；导入时非对象的元素也带这句说明。
- **L5**：`CsvParser` 新增 `keepBlankLines`，导入读取时打开。读取方按列数决定空行怎么处理：只有一列时空行是一个空值（不再静默跳过）；多列时，以及表头之前的空行，照旧跳过。直接调用 `parseCsv` 的默认行为不变。

第三轮修复裁决（增量复审 CHANGES_REQUESTED，上轮 11 条里 10 条确认修掉，2026-12-10）：

- **M1 准备阶段可取消**（评审实测：带主键 / 索引的 PostgreSQL 表被 ACCESS EXCLUSIVE 锁住时，`start` 里的 `describeTable`（内部调 `pg_get_indexdef`）一直阻塞，任务 id 还没返回，取消无从谈起；锁释放后在没有界面的情况下写完 300 行）：
  - `ImportService.start` 改成同步函数，只做不碰数据库的检查：路径令牌、只读连接、连接类型（新增 `ConnectionManager.connectionType`，只读已保存的配置）、参数形状、建表语句的语法检查（按保存的连接类型选 ENGINE 白名单）、Doris 类型拒绝整体回滚、同表互斥。检查完立即创建任务并返回 id。
  - `manager.ready`、查表是否存在、`describeTable`、打开写连接、识别实际引擎后再查一次建表语句、查存储引擎，都挪进任务的「准备」阶段。每一步经 `prep()` 执行：
    - 一收到取消立即以 `PrepareCancelled` 结束，不再等这一步，任务进入 cancelled（「还没有开始写入」）。
    - 每一步有超时 `PREPARE_TIMEOUT_MS`（15 秒，测试可覆盖），超时报「目标表可能被锁住，请稍后再试」。
    - 被放弃的写连接晚到时由 `onLate` 关闭；每个 await 之后、进入写入阶段之前再检查一次 `signal.aborted`，保证之后绝不开始写入。

    没有改用 PostgreSQL 的 `lock_timeout`：`describeTable` 走的是驱动的连接池，按查询设置不方便，用带超时的包装。
  - 进度事件新增 `phase: 'preparing' | 'importing'`。准备阶段的失败报「无法开始导入：…，没有写入任何数据」。进度节流改为阶段切换的强制推送不计入间隔，否则第一批的进度会被吞掉。
  - 界面：开始中、准备中、导入中关闭（按钮、点背景、Esc）都等于取消。
    - 关闭按钮显示「取消并关闭 / 正在取消…」。
    - 开始中关闭的，拿到 id 后立即 cancel；任务出结果后才关闭对话框。
    - 准备中显示「准备中（读取表结构、检查存储引擎、打开写连接）」。
  - 用例（实际连 PostgreSQL 15432）：
    - 带主键的表被 `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` 持锁时开始导入：`start` 在 200 ms 内返回，最后一个进度事件是 preparing；取消后 3 秒内 cancelled；锁释放后再等 1.5 秒，行数仍为 0。
    - 同样持锁、把超时调成 1 秒：结果为失败，提示目标表可能被锁住，行数为 0。
- **M2 服务端 KILL 的核对**：
  - Doris / SelectDB 一律不做服务端 KILL，只断开套接字（跳过模式的在飞批照常报「结果未知」）。
  - MySQL：写连接建立时记下登录用户名（`SUBSTRING_INDEX(USER(), '@', 1)`）。硬取消时先断开套接字，再用连接池查 `information_schema.PROCESSLIST WHERE ID = ?`，由纯函数 `mysqlKillAllowed` 判断三点：连接号存在、USER 一致、INFO 以本次导入发出的语句开头。这些语句开头由任务维护在 `infoPrefixes` 里：`INSERT INTO <目标表限定名>`、`START TRANSACTION`、SAVEPOINT / RELEASE / ROLLBACK / COMMIT、建表语句开头。三点都对上才 `KILL`，INFO 为空也不 KILL。已实测确认：被表锁挡住的服务端预处理 INSERT，在 PROCESSLIST 里显示为 `` INSERT INTO `shop`.`表` (…) VALUES (…) ``，可以对上。
  - PostgreSQL：写连接建立后 `SET application_name = 'dbtools-import-<16 位随机十六进制>'`，并记下 `session_user`。硬取消时查 `pg_stat_activity`，由纯函数 `pgTerminateAllowed` 核对 pid、账号、application_name 三项都一致，才 `pg_terminate_backend`。
  - `WriteConnection.destroy` 改为返回 Promise。硬取消要等服务端终止完成（最多 2 秒，`DESTROY_WAIT_MS`）才报告 cancelled。原因：全量运行时观察到 KILL 晚于“锁释放”到达，被挡住的批在锁释放后写了进去。同时，硬取消触发后，这条语句自己的成功或报错（例如“连接被断开”）一律不再采用，避免把取消误报成失败。硬取消最长耗时因此是 3 + 2 秒。
  - 用例：两个核对函数用伪造的行做正反单测（连接号、用户、INFO 不对，INFO 为空，用户为空，application_name 不对）；MySQL 和 PostgreSQL 的硬取消集成用例在核对通过的前提下，锁释放后行数仍为 0。
- **M3 外部数据路径**：
  - ENGINE 改为白名单：MySQL / MariaDB 是 InnoDB、MyISAM、Aria、MEMORY、ndbcluster、ndb；Doris / SelectDB 是 OLAP。`CreateTableTarget.engineFamily` 决定用哪一组：`start` 按保存的连接类型（doris / selectdb → doris，mysql → 两组的并集，因为可能实际是 Doris）；准备阶段识别出实际引擎后，再按确切的一组查一次。
  - 新增拒绝的表选项：`INHERITS`、`UNION`、`INSERT_METHOD`、`DATA DIRECTORY`、`INDEX DIRECTORY`、`CONNECTION`。列定义之后任何深度出现都拒绝，PARTITION 子句里的 `DATA DIRECTORY` 也包括在内。
  - 用例覆盖评审列出的四种写法和白名单正例：
    - PostgreSQL `INHERITS (orders)`；
    - MySQL `ENGINE=MERGE UNION=… INSERT_METHOD=LAST`；
    - Doris `ENGINE=MYSQL / ODBC / JDBC PROPERTIES(…)`；
    - MariaDB `ENGINE=CONNECT … FILE_NAME=`。
- **L1**：最后一批写完、发 COMMIT 之前再检查一次 `signal.aborted`，已取消就走取消分支回滚。COMMIT 执行中触发硬取消时，结果为「已取消，但提交结果未知……请核对目标表」：`unknownRows` 为事务里的行数，`inserted` 仍为 0，不再报「未写入任何数据」。没有单独的用例，这个时机在测试里很难稳定复现；代码路径与硬取消共用。
- **L2**：规则从“超出安全整数的整数”改为“任何数字字面量，转成双精度再转回文本后数值上不等价就保留原文”。等价判断用 `numberRoundTrips`：把两边都化成「符号 + 去掉首尾 0 的有效数字 + 小数点位置」再比较，溢出（Infinity）也算不等价。reviver（`context.source`）和词法改写两种实现用同一个判断。用例覆盖：`1234567890123456.78`、超长小数、`1e400`、超出 2^53 的整数，两种实现结果相同；SQLite 文本列和 MySQL `DECIMAL(20,2)` 原样写入 `1234567890123456.78`。
- **L3**：
  - PostgreSQL 列定义之后的 `WITH (名字[.名字] = 值, …)` 放行：值只能是单个词、数字（可带负号）或字符串，由 `storageParamsEnd` 逐个词法单元检查；`WITH OIDS`、`WITH (fillfactor)`、值里有括号或子查询的，以及 MySQL 里的 WITH，仍然拒绝。
  - MySQL 和 SQLite 的表名、限定名比较不区分大小写。PostgreSQL 仍区分大小写，未加引号的名字折成小写后比较。
- **L4**：`targetInfo` 对 MySQL（识别后不是 Doris）查不到引擎时返回 `{ targetTransactional: false }`，不带 `targetEngine`；查询失败或超时也按查不到处理。向导据此把「整体回滚」置灰，并说明「无法确认这张表是否支持事务（查不到存储引擎）」。主进程准备阶段同样按不支持事务处理，整体回滚模式的报错文案也区分“引擎是 X”和“查不到引擎”。用例：MySQL 视图的 ENGINE 为 NULL，返回 `{ targetTransactional: false }`。
- **L5**：README「AI 的安全边界」补一句：建表语句经用户确认后执行，列默认值和 CHECK 约束里的表达式不做限制，请在确认前看一眼 AI 给的草稿。

`src/shared/sql.ts` 本轮没有改动，`checkReadonlySql` 判定不变：上一轮只给词法单元加了 `raw` 字段并导出 `tokenize`，`sql.test.ts`、`safety.test.ts` 全部通过。

## 修改内容

- 新增：
  - `src/shared/csv.ts`：流式 CSV 解析和分隔符探测。
  - `src/shared/jsonRecords.ts`：JSON 数组 / NDJSON 的流式切分。
  - `src/shared/importing.ts`：名称匹配、AI 映射采纳、样例截断、类型推断与转换、建表草稿、批大小、INSERT 生成、建表语句检查。
  - `src/main/db/importSource.ts`：token 登记、编码 / 格式探测、流式读取、预览。
  - `src/main/db/import.ts`：`ImportService`。
  - `src/renderer/src/components/ImportDialog.tsx`：三步向导。
  - `tests/import.test.ts`（首轮 46 个用例，修复轮后 71 个）、`e2e/smoke-import.mjs`。
- 修改：
  - `src/main/db/driver.ts`：`WriteConnection`、`Driver.openWriter?`。
  - `src/main/db/sqlite.ts`、`mysql.ts`、`postgres.ts`：实现 `openWriter`。
  - `src/main/db/manager.ts`：`assertWritable` 改为公开，新增 `invalidateSnapshot`。
  - `src/shared/types.ts`：导入相关类型和 `AiInlineRequest.importAssist`，只追加。
  - `src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`：`imports.*` 和 `import:event`。
  - `src/main/index.ts`：创建 `ImportService`，退出时先中止导入。
  - `src/main/ai/service.ts`、`prompts.ts`：`importAssist` 分支和两个系统提示词。
  - `src/renderer/src/store.ts`、`App.tsx`：向导状态。
  - `src/renderer/src/components/Sidebar.tsx`：右键菜单新增入口。
    - 表：「导入数据…」。
    - 库、PostgreSQL 的 schema、SQLite 连接：「导入为新表…」。
    - 只读连接上置灰。
  - `src/renderer/src/styles.css`：追加 `.import-*` 样式。
  - `README.md`：功能、隐私、安全边界、测试、已知限制几段。

修复轮改动：
- `src/main/db/import.ts`：存储引擎检查、硬取消、按字节分批、COMMIT 失败处理、`targetInfo`。
- `src/main/db/importSource.ts`：严格解码 `EncodingError`、空行、`parseJsonRecord`、JSON 形状报错。
- `src/main/db/driver.ts`：`WriteConnection.destroy` / `maxBatchBytes`、`Driver.tableEngine?`。
- `src/main/db/mysql.ts`：严格 sql_mode、Doris 严格导入与 `NO_BACKSLASH_ESCAPES` 检查、`max_allowed_packet`、KILL、`tableEngine`。
- `src/main/db/postgres.ts`：`destroy`（`pg_terminate_backend`），导出 `isPgConnectionError`。
- `src/main/db/sqlite.ts`：`destroy`。
- `src/main/ipc.ts`：预览顺带返回 `targetInfo`。
- `src/shared/importing.ts`：结构化 `checkCreateTableSql`、`isTransactionalEngine`、`MAX_BATCH_BYTES`。
- `src/shared/sql.ts`：导出 `tokenize` / `SqlToken`，加 `raw` 字段。
- `src/shared/jsonRecords.ts`：`parseJsonRecord` / `quoteBigIntLiterals`。
- `src/shared/csv.ts`：`keepBlankLines`。
- `src/shared/types.ts`：只追加 `ImportPreviewRequest.target`、`ImportPreview.targetEngine/targetTransactional`、`ImportResult.unknownRows`。
- `src/main/ai/prompts.ts`：建表提示词补充不要写的子句。
- `src/renderer/src/components/ImportDialog.tsx`：非事务表置灰、建表语句实时校验。
- `tests/import.test.ts`、`README.md`。

第三轮改动：
- `src/main/db/import.ts`：`start` 改为同步，新增准备阶段与 `prep()`，`PREPARE_TIMEOUT_MS`，硬取消等服务端终止、忽略语句自身结果，COMMIT 前检查取消，COMMIT 中硬取消的提示，`targetInfo` 对查不到引擎返回不支持事务，进度阶段。
- `src/main/db/manager.ts`：`connectionType`。
- `src/main/db/driver.ts`：`destroy` 返回 Promise、带 `infoPrefixes`。
- `src/main/db/mysql.ts`：`mysqlKillAllowed`、记录登录用户、Doris 不 KILL、KILL 前核对 PROCESSLIST。
- `src/main/db/postgres.ts`：专属 `application_name`、`pgTerminateAllowed`、终止前核对。
- `src/main/db/sqlite.ts`：`destroy` 返回 Promise。
- `src/shared/importing.ts`：ENGINE 白名单、拒绝的表选项、`WITH (存储参数)`、大小写比较。
- `src/shared/jsonRecords.ts`：`numberRoundTrips`，数字精度规则。
- `src/shared/types.ts`：只追加 `ImportProgress.phase`。
- `src/renderer/src/components/ImportDialog.tsx`：关闭即取消、准备中状态、查不到引擎的提示。
- `tests/import.test.ts`（81 个用例）、`README.md`。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run tests/import.test.ts` → 46 个用例通过；MySQL 13306 / PostgreSQL 15432 在线，用例实际连库执行（每个 10–35 ms）
- `npx vitest run` → 17 个文件通过、1 个跳过；345 个用例通过、1 个跳过（既有）
- `npx electron-vite build` → 成功
- `node e2e/smoke-import.mjs` → 通过（设 `IMPORT_SHOTS=<目录>` 可保存截图；人工看过预览、映射、结果、建表四张截图）
- `node e2e/smoke-annotations.mjs` → 通过（`ai:inline` 共用通道没有回归）
- 示例库残留检查：MySQL `shop`、PostgreSQL `shop` 都没有 `imp%` 表

修复轮后：
- `npm run typecheck` → 通过
- `npx vitest run tests/import.test.ts` → 71 个用例通过（MySQL / PostgreSQL 在线，硬取消、MyISAM、严格模式、延迟约束等用例实际连库执行）
- `npx vitest run` → 17 个文件通过、1 个跳过；370 个用例通过、1 个跳过（既有）
- `npx electron-vite build` → 成功
- `node e2e/smoke-import.mjs` → 通过
- 示例库：两边都没有 `imp%` 表，`users` 都是 200 行；MySQL `SHOW PROCESSLIST`、PostgreSQL `pg_stat_activity` 里没有遗留的导入连接

第三轮后：
- `npm run typecheck` → 通过
- `npx vitest run tests/import.test.ts` → 81 个用例通过；连跑 3 次都通过（锁和计时相关用例没有出现抖动）
- `npx vitest run` → 17 个文件通过、1 个跳过；380 个用例通过、1 个跳过（既有）
- `npx electron-vite build` → 成功
- `node e2e/smoke-import.mjs` → 通过
- 示例库：两边都没有 `imp%` 表，`users` 都是 200 行；PostgreSQL 没有 `dbtools-import-%` 的遗留连接，MySQL 没有遗留的 INSERT 线程

## 风险与遗留项

- **Doris / SelectDB 未实测**：本机没有运行 Doris。客户端转义、按批提交、拒绝整体回滚这几条路径只做了代码审读，没有连库验证。
- **非事务表**：已按存储引擎处理（H1）。白名单之外的引擎（包括未来的事务型引擎）都按不支持事务处理，偏保守。
- **数字精度**：转成双精度会丢精度的数字（整数和小数）都保留原文（第三轮 L2），不按目标列的精度换算，交给数据库处理。
- **硬取消的边界**：
  - 跳过模式下，硬取消那一批的结果仍可能是“已写入”（服务端在收到 KILL 前已经执行完），所以只能报“结果未知”。
  - 核对不上（例如经 ProxySQL 查到的是别的后端）时只断开套接字：被锁挡住的语句可能在锁释放后继续执行，结果里同样是“结果未知”。
  - Doris / SelectDB 只断开、不 KILL。
  - SQLite 同步执行，没有硬取消。
  - COMMIT 中硬取消的路径没有专门的用例。
- **准备阶段被放弃的查询**：取消或超时后，挂住的只读查询仍占着驱动连接池里的一条连接，直到锁释放后返回；结果被丢弃，不会写入。
- **编码探测仍只看开头 64 KB**：探测错了会在预览或导入时以编码错误中止，不会写入乱码，但需要用户手动切换编码。
- **SQLite 写锁**：导入时写连接会长时间持有事务，同一文件上的其他写操作（表格编辑等）可能等待 5 秒后报 `SQLITE_BUSY`。
- **新表的列名要与文件列名一致**：如果 AI 或用户在建表语句里改了列名，导入会失败，表保留但没有数据。这时可以对新表用「导入数据…」重新映射。

## 测试与评审结果（主控补充）

- 流程：完整流程，实现升档；三轮实现（首轮 + 两轮修复，已到循环上限）。
- 测试：首轮由测试 Subagent 执行全部验收命令通过（vitest 345 通过）；两轮修复后主控各复跑一次，最终：typecheck 通过；vitest 380 通过、1 个既有跳过（`tests/import.test.ts` 81 个）；build 成功；`smoke-import`、`smoke-safety`、`smoke-annotations` 通过；示例库无残留。
- 评审：首次 CHANGES_REQUESTED（1 HIGH：非事务表上结果误报且悄悄改值；5 MEDIUM；5 LOW），第二次 CHANGES_REQUESTED（3 MEDIUM：准备阶段卡住时无法取消、KILL 可能误杀、建表语句仍可把数据写到别处），第三次 APPROVE。每轮评审都在 docker 的 MySQL / PostgreSQL 上实测。
- 遗留（评审判定可接受）：
  - Doris / SelectDB 的全部导入路径只经过代码审读，未在实例上验证；
  - COMMIT 进行中被硬取消的分支没有专门用例；
  - 准备阶段取消后，挂住的只读查询会占用驱动连接池的一个连接直到锁释放；
  - KILL 核对不上时只断开连接，被挡住的那一批可能在锁释放后执行，结果报「结果未知」；
  - KILL 核对的前缀里含 COMMIT / ROLLBACK 等通用语句，多前端部署下理论上有极低的误匹配概率；
  - 准备阶段失败后向导不能返回上一步修改，只能关掉重来（并入 E02-09 处理）；建表后读表结构超时时的提示不准确。
