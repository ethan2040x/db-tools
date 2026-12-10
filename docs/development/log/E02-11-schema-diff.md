# E02-11 结构对比与同步

## 目标

对比两个同类型库（MySQL / PostgreSQL / SQLite）的表结构，列出把目标同步成源需要的改动，按勾选生成同步脚本（只生成、不执行），并可请 AI 审阅脚本风险。

## 关键决策

- **读取放主进程**：新增 `SchemaLoader`（`src/main/db/schemaLoad.ts`），一次读完一个库 / schema 的全部表，只调 `listObjects` / `describeTable`（先 `await manager.ready`），并发上限 4，100ms 节流上报进度（`schemaDiff:progress`），按 jobId 取消；单表失败进 `failures`，不影响整体。按 `effectiveDbType` 判断引擎，Doris / SelectDB / ES / Redis 在主进程也拒绝。
- **纯函数拆两个文件**：`src/shared/schema-diff.ts`（规范化规则 + 差异计算 + 默认勾选），`src/shared/schema-sync.ts`（脚本生成 + AI 审阅提问）。规范化规则集中在 `normalizeType` / `normalizeDefault` / `normalizeFkAction` / `indexSignature` / `fkSignature`。
- **补齐 `TableDetail`（全为可选字段，旧调用方不受影响）**：列 `defaultIsExpression`、`charset`、`collation`、`onUpdate`、`generated`、`identity`；索引 `method`、`parts`（MySQL 键片段，含前缀长度 / DESC / 表达式）、`definition`（PG 的 `pg_get_indexdef`、SQLite 的建索引语句）、`where`、`constraint`；外键 `refSchema`、`refTableName`、`onDelete`、`onUpdate`；表 `checks`（PG 的 CHECK，用于建新表）。MySQL 的 STATISTICS 在 8.0.13 前没有 EXPRESSION 列，出错时自动退回不带该列的查询。Doris 路径的查询保持原样。
- **匹配方式**：列、索引、外键按名字匹配；SQLite 外键名字是驱动按序号编的，改按定义匹配。主键单独比较，主键索引不参与索引对比。跨库 / 跨 schema 时，外键引用同库 / 同 schema 的表视为同名表。
- **危险判断**：删表、删列、删视图、可空改非空、字符集变化、生成列变化、改为唯一、主键新增 / 变化，以及「不能确认是放宽」的类型变化（`isWideningType` 只认整数变宽、varchar 变长、decimal 不减位、float→double、字符串→更大文本）。危险项默认不勾选，勾选后语句上方加 `-- 警告：…`。
- **建表**：MySQL 用 `SHOW CREATE TABLE`，去掉 FOREIGN KEY 行与 `AUTO_INCREMENT=N`；PG 按结构拼（`nextval` 默认值换成 serial 类型，标识列、生成列、主键 / 唯一约束 / CHECK、普通索引用改写过表名的 `pg_get_indexdef`、注释）；SQLite 用源 DDL 原文（外键本来就内联）。
- **无法可靠生成的只写注释**：视图创建（定义里可能带源库名）、PG 自增序列与标识列的增减、PG 生成列变化、PG 排他约束、SQLite 的修改列 / 主键 / 外键 / 约束索引 / 不满足 ADD COLUMN 限制的新列 / 3.35 以下的 DROP COLUMN。
- **入口**：侧边栏顶部「新建连接」按钮之后的「结构对比」按钮（保持新建连接是第一个按钮，旧界面流程脚本用 `.sidebar-header .icon-btn` 点它）；新标签页类型 `schema-diff`，只开一个。

### 评审修复轮（主控裁决，逐条）

- **H1 注释注入**：`schema-sync.ts` 的 `commentLines` 成为脚本里写注释的唯一出口——按 `/\r\n|\r|\n/` 拆行，其余控制字符（`\u0000-\u0008`、`\u000b`、`\u000c`、`\u000e-\u001f`、DEL、NEL、U+2028 / U+2029）换成空格；原来直接拼进 `-- …` 的索引名 / 约束名、危险警告、USING 提示、外键提示都改走它。排查了全文件：其余来自数据库的文本只以 `quoteIdent`、`sqlLiteral` 或数据库自己反解析出的定义（类型、默认值、生成列、索引定义、CHECK）进入语句；MySQL 的字符集 / 排序规则 / ON UPDATE 不是普通名字时整项交给人工（`mysqlColumnProblem`）。集成用例在 PG 上用 `E'y\rDROP TABLE …victim; --'` 的列注释复现，并确认：去掉修复时 victim 真的被删，修复后保留。
- **H1 只读检查的存量缺口**：`src/shared/sql.ts` 的 `skipToLineEnd` 按方言区分——postgres 的行注释在 `\r` 或 `\n` 处结束（`scanSpecial` 的两处调用一起生效），mysql / sqlite 仍只认 `\n`（按评审实测，不改）。只收紧：`SELECT 1 --\r, pg_sleep(1)`、`SELECT --\rset_config(…)` 在 postgres 方言下由放行变为拒绝；原有只读检查用例全部通过；集成用例在 15432 上经只读连接的执行路径验证被拒。
- **M1 PG 自定义类型的 schema 限定**：驱动记录用户自定义类型（数组取元素类型）所在的 schema（`ColumnInfo.typeSchema / typeName`），新增只读的 `listTypes`，读取结果带 `types`。比较时用 `replaceSchemaRefs` 去掉类型名、默认值、生成列、索引定义里指向本侧 schema 的限定（跳过字符串和带引号的标识符内部）。生成脚本时由 `PgSchemaMapper` 把源 schema 的限定改写成目标 schema（源是 public 时把不带限定的 `::类型` 也改写）；源 schema 的类型在目标里没有同名类型时，建表 / 加列 / 改列降级为「需要人工确认」并写明缺哪个类型。用例：两个非 public schema（枚举列、枚举数组、部分索引）零差异；同步到第三个 schema 后零差异，`DROP SCHEMA 源 CASCADE` 后目标结构不变；目标缺类型时脚本里不出现源 schema。
- **M2 读取失败的表**：`diffSchemas` 先把任一侧 `failed` 里的表名从两侧都剔除，结果里的 `unavailable` 在界面左侧列为「无法对比」，不可勾选；README 同步。
- **M3 MySQL 表达式转义**：实测 MySQL 8.4 的 GENERATION_EXPRESSION、表达式型 COLUMN_DEFAULT、STATISTICS.EXPRESSION 把整段表达式按字符串规则转义了一遍（`'`→`\'`、`\`→`\\`）。驱动用 `unescapeMysqlExpression` 还原：只有文本里没有「裸」单引号（说明是转义过的）时才逐字符去掉一层反斜杠，`_utf8mb4'…'` 前缀不受影响；没转义的表达式原样返回。比较时再用 `normalizeMysqlExpr` 去掉字符集前缀。四个例子（生成列 `concat(c,'x')`、`json DEFAULT ('[]')`、`DEFAULT (concat('a''b','c'))`、`cast(json_extract(c,'$.k') as char(10))` 函数索引）都有往返用例。
- **M4 老版本兼容**：PG 按 `server_version_num` 拼列查询（`pgColumnsSql`：attidentity 需要 10+、attgenerated 需要 12+，老版本用常量代替）；本卡新增的其余系统表列 / 函数（pg_am、indpred、confdeltype、typelem 等）都早于 PG 10。MySQL 的 COLUMNS 查询照 STATISTICS 的做法，用 `queryWithFieldFallback` 在 `ER_BAD_FIELD_ERROR` 时依次退回（去掉 SRS_ID → 去掉 GENERATION_EXPRESSION）并记住；Doris / SelectDB 仍用原来的基础查询。单元用例覆盖按版本拼查询、报错后退回、其他错误照常抛出。
- **M5 MODIFY COLUMN 带全属性**：驱动读取 INVISIBLE（EXTRA）和 SRS_ID，列定义里写 `SRID n` / `INVISIBLE`，并纳入比较。对照 8.4 的 SHOW CREATE TABLE 逐项核对：unsigned / zerofill（在 COLUMN_TYPE 里）、字符集与排序规则、ON UPDATE（含小数位）、自增、生成列 STORED / VIRTUAL、表达式默认值、注释都已带上；COLUMN_FORMAT / STORAGE 忽略。EXTRA 里有不认识的标记时（`unknownColumnExtra`）该列的修改降级为人工确认。往返用例：各种属性的列只改注释，执行后零差异且目标的 SHOW CREATE TABLE 与源一致（除 AUTO_INCREMENT 计数）。
- **L1**：SPATIAL 索引不带前缀长度（STATISTICS 里的 SUB_PART=32 是内部值）；往返用例覆盖新增 SPATIAL 索引。
- **L2**：MySQL 新增自增列时，如果勾选了这张表的主键改动且新主键以它开头，合成一条 `ADD COLUMN …, [DROP PRIMARY KEY,] ADD PRIMARY KEY (…)`；否则交给人工。主键改动会让仍是自增的列不再是任何索引的第一列时（自增列移出主键），写人工确认注释，不生成必然失败的语句。
- **L3**：新增唯一索引标为危险（「已有重复数据时会失败」），默认不勾选；新增 / 修改外键带提示（`DiffItem.hint`，界面显示，脚本里写成 `-- 注意：…`），不标危险。
- **L4**：界面提示条加上「各项之间不做依赖检查…」。

### 第三轮修复（主控裁决，逐条）

- **M1 MySQL `--` 判定（存量缺口）**：`scanSpecial` 判断 `--` 后面的字符改为 `/[\x00-\x20]/`（MySQL 只认 ASCII 空白和控制字符；JS 的 `\s` 还含 U+2028、NBSP、U+3000、U+FEFF，会把本该执行的内容当注释看漏）。13306 实测：`SELECT 1 --<U+2028>, sleep(0) AS s FROM (SELECT 1 AS \`<U+2028>\`) t` 直接走驱动时 MySQL 确实执行了 sleep（结果有 s 列），修复后经只读连接被拒；去掉修复时该用例失败。
- **`src/shared/sql.ts` 全文件排查结果**（三种方言；只允许「原先放行、现在拒绝」方向，以及危险提示变多的方向）：
  - 改了：① `splitStatements` 里语句的 `trim()` / `trimStart()`、`isOnlyComments` 的 `trim()`、`isDirectivePosition` 的 `trim()` 改为只去 ASCII 空白（`\t \n \v \f \r` 和空格，MySQL my_isspace、PG scan.l、SQLite sqlite3Isspace 都只认这些）：只有 Unicode 空白的片段不再被当成空语句丢掉（`SELECT 1;\u3000` 变成两条语句，被拒），检查的文本与执行的文本一致。② `firstKeyword` 只跳过 ASCII 空白：前面有 Unicode 空白时认不出关键字（数据库也不认），只会多拒绝。③ DELIMITER 指令的参数按 ASCII 空白切分（`[^\x00-\x20]+`），与 mysql 客户端一致。④ `findDangerousStatements` 判断 DELETE / UPDATE 有没有 WHERE 不再用 `\b`：`\b` 按 ASCII 判断词边界，而 MySQL / PostgreSQL 把 `$` 和非 ASCII 字符当标识符的一部分，`DELETE FROM éwhere` 原来会被误认为带 WHERE、不弹确认；改为显式的标识符字符集合，只会让确认变多。
  - 确认不改：`followedByParen` 和 `tokenize` 里的 `\s`（多当成空白只会让带引号的名字更多地被当函数名检查；`tokenize` 的单词只匹配 ASCII，非 ASCII 字符本来就是边界，不会漏认关键字）；`checkReadonlySql` 里 `\binto\s+outfile`、`\b函数名\s*\(`、`\bfor\s+update` 等正则（比数据库宽只会多匹配、多拒绝）；`stripCodeFence` 的 `trim()`（只处理 AI 输出的代码围栏，不是数据库词法）；`IDENT_CHAR` 用于 E 字符串 / 美元引号 / U& 前缀的前一个字符判断，按 ASCII 判断会更多地认成前缀，偏严。每处都在代码里写了依据注释。
- **L1 PG `::类型名` 改写跳过字面量**：`schema-diff.ts` 新增 `rewritePgCode`（跳过单引号字符串含 `E'…'` 反斜杠转义、双引号标识符、美元引号），`replaceSchemaRefs` 和 `PgSchemaMapper.expr` 的 `::类型名` 改写共用它；用例覆盖 `'x ::mood y'`、`$q$::mood$q$`、`"::mood"` 都不被改。
- **L2 MySQL 生成列互转**：普通列 ↔ 生成列、STORED ↔ VIRTUAL 的修改不生成 `MODIFY`（MySQL 报 `ER_UNSUPPORTED_ACTION_ON_GENERATED_COLUMN`），改为「需要人工确认」注释，提示先删列再加列。

### 收尾修复（主控裁决）

- **BOM 退步（第三轮引入）**：SQLite 的词法把 U+FEFF 当空白。第三轮改成只认 ASCII 空白后，以 BOM 开头的 `DELETE` / `DROP` 取不到首关键字，不再弹危险确认；node:sqlite 实测这些语句确实会执行。修复两点：
  - ① `SQL_SPACE_CHARS` 加入 U+FEFF：语句首尾去空白、取首关键字（含左括号之后）时都跳过它，可以连续多个，也可以和 ASCII 空白交错。执行用的是同一份去掉 BOM 的文本，检查与执行仍然一致；对 MySQL / PostgreSQL 来说只是恢复了「粘贴带 BOM 的 SQL 能执行」。MySQL 下 `--` 后面紧跟 BOM 仍然不算注释；语句中间的 BOM 不处理。
  - ② `isOnlyComments` 判断「片段只含空白」时恢复用 JS 的 `trim()`（`\s` 本身含 U+FEFF）：`SELECT 1;<U+3000>`、`;<NBSP>`、`;<BOM>` 不再多切出一条语句。这类片段没有可执行内容，丢掉不会重新打开缺口。有内容的语句首尾若带其他 Unicode 空白（NBSP、U+3000、U+2028 等），仍原样保留交给数据库，此时首关键字取不到，只读检查拒绝。
- 用例：五类 BOM 写法在 sqlite 方言下都有危险提示，并在 node:sqlite 上实测确实删掉了数据或表；三种方言下以 BOM 开头的 `SELECT 1` 能认出首关键字、被放行，切出的语句文本不含 BOM。回退修复后这些用例失败。

## 修改内容

- 新增：`src/shared/schema-diff.ts`、`src/shared/schema-sync.ts`、`src/main/db/schemaLoad.ts`、`src/renderer/src/tabs/SchemaDiffTab.tsx`、`tests/schemaDiff.test.ts`、`tests/schemaDiff.db.test.ts`、`e2e/smoke-schema-diff.mjs`。
- 修改：`src/shared/types.ts`（可选字段与 SchemaLoad 类型）、`src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`、`src/main/index.ts`（接口接线）、`src/main/db/{mysql,postgres,sqlite}.ts`（补元数据）、`src/renderer/src/{App.tsx,store.ts,styles.css}`、`src/renderer/src/components/Sidebar.tsx`、`README.md`。
- 修复轮另改（第三轮还改了 `tests/safety.test.ts`）：`src/shared/sql.ts`（PG 行注释在 `\r` 处结束）、`src/main/db/driver.ts`（`listTypes?`）、`src/main/db/manager.ts`（`listTypes`）、`tests/sql.test.ts`（行注释用例）。
- 没有新增依赖，没有改 `package.json`，没有新增写库调用。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 21 个文件通过、1 个跳过；499 通过、1 跳过（既有）（收尾修复后）
- `npx vitest run tests/schemaDiff.test.ts tests/schemaDiff.db.test.ts` → 57 通过（43 + 14；docker 在线，MySQL / PG 用例实际执行，sd_ 临时库 / schema 已清理）
- `npx electron-vite build` → 成功
- `node e2e/smoke-schema-diff.mjs`、`node e2e/smoke-safety.mjs`、`node e2e/smoke-explain.mjs` → 通过（首轮另回归过 `smoke-testdata.mjs`）
- 回归保护：H1 的集成用例在去掉修复后失败（victim 被删），恢复后通过；第三轮 M1 的 13306 用例在恢复旧的 `\s` 判定后失败（语句被放行），恢复修复后通过

## 风险与遗留项

- 不比较：CHECK 约束（PG 只在建新表时带上）、表引擎 / 表级字符集、列顺序、触发器、分区、序列本身。
- MySQL 字面量按默认 sql_mode 转义反斜杠，服务器开 `NO_BACKSLASH_ESCAPES` 时注释和默认值里的反斜杠会多一个（头部注释已提示）。
- 勾选有依赖的改动时不做联动（例如只勾选新增索引、不勾选它依赖的新列），执行时会报错，由用户自行处理。
- PG `DROP VIEW` 对物化视图会失败（`listObjects` 把物化视图也归为 view）。
- MySQL：FULLTEXT 的 `WITH PARSER`、索引的 INVISIBLE / COMMENT 不读取、不比较（新增这类索引时会丢掉这些属性）；COLUMN_FORMAT / STORAGE / ENGINE_ATTRIBUTE 不处理。
- MySQL 函数索引里 `cast(… as char(n) charset x)` 的字符集取决于建索引时的连接字符集，两侧来源不同时可能报差异（工具自己生成的脚本两侧一致）。
- PG 老版本（10 / 11）的列查询分支只有单元用例，本机没有老版本实例做实测。

## 测试与评审结果（主控补充）

- 流程：轻量流程（评审用高档模型）；四轮实现（首轮 + 三轮修复）。超过三轮上限后，主控裁定继续由原实现 Subagent 做最后一处范围明确的小修（只改 `src/shared/sql.ts` 与测试），而不是标为失败。
- 评审：
  - 首次 CHANGES_REQUESTED：HIGH——脚本注释里的 `\r` 能让 PostgreSQL 执行被「注释掉」的内容（实测删表）；5 个 MEDIUM（PostgreSQL 自定义类型的 schema 限定造成假差异与跨 schema 依赖、读取失败的表被当成目标独有、MySQL 表达式转义、老版本兼容、MODIFY 丢掉 INVISIBLE / SRID）。
  - 主控据此追加修复 `checkReadonlySql` 的存量缺口：postgres 方言行注释应在 `\r` 处结束。
  - 第二次：上述全部确认修掉；另发现存量缺口——MySQL 方言 `--` 后跟 Unicode 空白时被误当注释（13306 实测 sleep 被执行）。
  - 第三次（只复核 sql.ts 增量）：MySQL 缺口确认堵上、无新增放行；但收紧引入退步——SQLite 把 BOM 当空白，前导 BOM 的 DELETE / DROP 不再弹危险确认。
  - 收尾修复后未再派评审：主控复跑全部验收通过，实现方做了反向验证（去掉修复后新用例失败）。
- 最终验证（主控复跑）：typecheck 通过；vitest 499 通过、1 个既有跳过；build 成功；`smoke-schema-diff`、`smoke-safety`、`smoke-explain`、`smoke-import` 通过；示例库无 `sd_` 残留。
- 遗留：
  - 收尾修复（BOM 与纯空白片段）没有经过独立评审，只有用例与主控复跑；
  - PostgreSQL 10 / 11、MySQL 5.6 / 5.7 的兼容分支只有单元测试，没有实例实测；只读连接、SSH 隧道连接上的对比未实测；
  - 不比较：CHECK 约束、表引擎与表级字符集、列顺序、触发器、分区；MySQL 新增列不带 AFTER；FULLTEXT 的 WITH PARSER、索引的 INVISIBLE / COMMENT；
  - PostgreSQL 的 DROP VIEW 对物化视图会失败；勾选项之间不做依赖检查（界面有说明）；不做重命名检测；
  - 脚本不包事务，中途失败时前面的语句已经生效（脚本头部有说明）。
