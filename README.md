# AI DB Tools

AI 驱动的 macOS 数据库管理工具。支持 MySQL、PostgreSQL、SQLite、Apache Doris、SelectDB、Elasticsearch 和 Redis。基础功能对标 Navicat；AI（Claude）负责写 SQL、解释 SQL，并能查询数据库来回答关于数据的问题。

## 功能

**数据库**

- 连接管理：新建、编辑、复制、删除、测试连接。密码用 macOS 钥匙串（`safeStorage`）加密后保存。环境、颜色、只读是连接上的可选字段，旧版本保存的连接无需迁移即可读取（视为未设置）。
- 批量导入连接：侧边栏顶部的导入按钮，或「文件 → 导入连接…」。先预览（名称、类型、地址、用户、库、环境、SSH、是否带密码，以及每项的错误和提示；预览不含密码明文），勾选后导入。与已有连接同名时可选跳过、覆盖（文件里没写的密码保留原值）或改名导入。
  - **YAML 文件**：顶层是列表，或写在 `connections:` 下；可选 `defaults:` 给每个连接设默认值（`ssh` 按字段合并），支持锚点和 `<<:` 合并。字段：`name`、`type`（mysql / postgres / sqlite / doris / selectdb / elasticsearch / redis，也认 mariadb、postgresql、pg、es 等别名）、`host`、`port`、`user`、`password`、`database`、`file`（SQLite，可用 `~`）、`ssl`、`env`（dev / test / staging / prod，生产默认只读）、`color`（预设色名或色值）、`readonly`、`auth_mode`（Elasticsearch）、`redis_mode` / `nodes` / `sentinels` / `master_name` / `sentinel_password` / `nat_map`（Redis），以及 `ssh: { host, port, user, auth: password | key | agent, password, private_key, passphrase }`。字段名不区分大小写，下划线和驼峰写法都认；所有值按文本读取，密码里的前导 0 不会丢。对话框里的「保存模板…」可以导出一份带注释的示例。
  - **从 Navicat 迁移**：在 Navicat 中「文件 → 导出连接…」，勾选连接和「导出密码」，得到 `.ncx` 文件后在这里选择。支持 MySQL / MariaDB、PostgreSQL、SQLite、Redis 及其 SSH 隧道（密码或私钥）；Doris / SelectDB 在 Navicat 里按 MySQL 连接，导入后连接时自动识别。密码按 Navicat 12 及以后的格式解密；更早版本的密码解不开，会提示导入后补填。Oracle、SQL Server、MongoDB 等不支持的类型在预览里标为无法导入；Navicat 的 SSL 证书文件和 HTTP 隧道不导入。
- 批量导出连接：侧边栏顶部的导出按钮、「文件 → 导出连接…」，或在连接上右键「导出连接…」。勾选要导出的连接，写成与导入相同格式的 YAML 文件，在本机或另一台机器上用「导入连接」即可还原（环境、颜色、只读、SSH、Redis 模式等字段都会保留）。
  - 默认不含密码，导入后在编辑连接里补填；导入时选「覆盖已有连接」会保留目标机器上已保存的密码。勾选「包含密码」后，连接密码、SSH 密码 / 私钥口令、哨兵密码以明文写入文件，文件权限设为仅本人可读写。
  - SQLite 文件和 SSH 私钥只导出路径，主目录下的路径写成 `~/…`，导入时按目标机器的主目录展开。
- SSH 隧道：MySQL / PostgreSQL / Doris / SelectDB / Elasticsearch / Redis 可以经跳板机连接只能内网访问的库（SQLite 不适用）。在连接对话框里勾选“通过 SSH 跳板机连接”，填跳板机、用户名和认证方式（密码 / 私钥文件 + 口令 / SSH agent，agent 使用环境变量 `SSH_AUTH_SOCK`）；上面的主机和端口按跳板机能访问到的地址填写，Elasticsearch 的完整 URL 会保留协议和路径。
  - 隧道只监听 `127.0.0.1` 的随机端口；一条已保存的连接对应一条隧道，连接池和查询会话共用。和 `ssh -L` 一样，隧道存续期间本机的其他进程也能连上这个端口：内网里没有设密码的 Redis / Elasticsearch 要留意。跳板机断开后自动清掉该连接的驱动和会话，下次使用时重连。“测试连接”会临时开一条隧道，测完关闭。
  - 主机指纹：首次连接时记下跳板机指纹（应用数据目录的 `known_hosts.json`），“测试连接”认证通过后也会记下；之后指纹变化会拒绝连接，且在发送密码之前就拒绝。在连接对话框里点“信任新指纹”并确认后才会替换。
  - SSH 密码和私钥口令是两个独立的密文字段，同样经钥匙串加密，界面只拿到“是否已保存”；编辑时留空表示不修改，切换认证方式后不再用到的密码 / 口令会被清掉。
- Redis Cluster / Sentinel：Redis 连接的「部署模式」可选 单机 / 主从、Cluster、Sentinel，旧连接视为单机、行为不变。
  - Cluster：填一个或多个种子节点（`主机:端口`，每行一个），其余节点从集群自动发现。只有 db0（`SELECT` 非 0 的库会报错）。键分组、计数、浏览、清空分组等遍历操作对每个主节点分别扫描再合并（按节点依次扫完，不漏不重；扫描上限 2 万个键按总数计）；键数量是各主节点之和。查询编辑器和 AI 的命令按键路由到对应节点；没有键的命令（`INFO`、`DBSIZE`、`CLUSTER INFO` 等）发到第一个主节点，结果的第一列列名注明节点；`SCAN` 用「节点序号-游标」形式的合并游标，从 0 开始依次扫完所有主节点。多键命令、事务、Lua 交给 ioredis 按槽位发送，键不在同一个槽时给出中文提示（建议用哈希标签，如 `{order}:1`）；查询编辑器里不能逐行执行 `MULTI` / `EXEC`，也不执行 `FLUSHDB` / `FLUSHALL`（只会清空一个节点；请用对象树的「清空」），其他没有键的写命令只作用于第一个主节点，确认框和结果里都会注明；表格里把键重命名到不同的槽同样会报错。有主节点不可达时，遍历和清空直接报错（列出节点和槽位），不返回部分结果、不做部分清空；建连有总超时，查询页在建连中也能取消。
  - Sentinel：填哨兵地址（端口默认 26379）、主节点名称和可选的哨兵密码（加密保存，界面只拿到“是否已保存”，编辑时留空表示不修改）。连上主节点后与单机一致；哨兵宣布主从切换后断开旧连接，下次使用时重新问哨兵，查询页里 `SELECT` 过的库会自动恢复，切换瞬间正在执行的命令会报错并说明原因。
  - 地址映射：服务端返回的节点地址本机连不上时（云上或容器里常见），每行写一条 `内网地址:端口=可达地址:端口`（对应 ioredis 的 `natMap`）；不填就直接用服务端返回的地址。节点连不上时报错会提示检查地址映射。
  - 这两种模式不支持 SSH 隧道（节点地址由服务端返回，隧道无法逐一改写）：连接对话框里禁用并说明，主进程同样拒绝这种组合。
  - 只读检查、AI 只读查询、只读连接在三种模式下规则一致；只读白名单新增 `CLUSTER INFO / NODES / SLOTS / SHARDS / MYID / KEYSLOT / COUNTKEYSINSLOT`。
  - 报错会说明是哪一段失败：SSH 连不上跳板机 / SSH 认证失败 / 跳板机到数据库不通。只有在最近几秒内有转发被跳板机拒绝、且驱动报的是连接类错误时，才会报“跳板机到数据库不通”（附原始错误）；SQL 错误原样显示。只读连接的两层保护在隧道连接上同样生效。
- 对象树：连接 → 库 →（PostgreSQL 的 schema）→ 表 / 视图，可按表名筛选。右键菜单提供打开、查看结构、新建查询、导入数据、AI 生成测试数据、清空表和删除表。
- 表数据：分页、点击表头排序、WHERE 筛选、按单元格值筛选。可以直接编辑单元格、新增行、删除行，所有修改在一个事务里提交；任何一条语句影响的行数不是 1，就整体回滚。没有主键的表和视图只读（SQLite 的普通表可通过 rowid 编辑）。
- 表结构：列、索引、外键和 DDL。
- 业务备注：在表结构页给表写说明（顶部输入框，回车或离开输入框即保存），双击列表里的「业务备注」列给每列写说明（含枚举值含义）；数据库自带的注释在旁边的「注释」列和「数据库注释」里照常显示，两者互不覆盖。表说明最多 1000 字、单列备注最多 500 字，超出截断。备注只保存在本机应用数据目录的 `annotations.json`（权限 600，按 连接 → 库 →（schema.）表 组织），删除连接时一并删除；文件损坏无法解析时会先改名备份为 `annotations.json.corrupt-<时间戳>`，再从空开始。
- SQL 编辑器：按方言高亮，根据表结构自动补全，可执行选中内容、全部或光标所在语句（有选区时 `⌘↩`、`⇧⌘↩` 和「运行」按钮都只执行选中内容，按钮显示为「运行选中」；编辑器右键菜单可选运行选中内容 / 当前语句 / 全部），多结果集分页签展示，支持格式化、查询历史、取消执行、打开和保存 `.sql` 文件。每个查询页使用独立连接，`USE`、事务、临时表等会话状态在页内保持。
- SQL 收藏夹：查询页工具栏的「收藏」把编辑器里的选区（没有选区则为全部内容）命名保存，可加标签；查询历史面板旁边的「收藏」页签按名称、标签或 SQL 搜索（不区分大小写，空格分隔的每个词都要命中），单击插入编辑器、双击在新查询页打开，可重命名、改标签、删除；每条历史上也能直接「加入收藏」。收藏会记下当时的连接和库，在别的连接下照样可见并标出原连接名；删除连接不会删除收藏。收藏保存在应用数据目录的 `snippets.json`（权限 600），文件损坏时会先备份为 `snippets.json.corrupt-<时间戳>` 再从空开始。
- 查询结果出图：结果区右上角在「表格」和「图表」之间切换（AI 面板里只读查询的结果卡片同样可以切换），SVG 绘制，跟随浅色 / 深色主题。支持折线图、柱状图（多序列并列）和饼图，有坐标轴、图例和悬停提示（提示里是序列名和原始数值，超出安全整数范围的大整数照原样显示）。
  - 自动推断：X 轴优先取日期 / 时间列（列类型名含 date / time，或值形如 `YYYY-MM-DD`、`YYYY-MM-DD HH:mm:ss`、ISO 8601），其次第一个文本列；都没有时，有两个以上数值列就取第一列数值列，否则按行号。其余数值列作为序列，最多 8 个；以字符串返回的 DECIMAL、BIGINT 等同样识别为数值。X 是时间时默认折线图，否则柱状图。X 轴按结果集原有顺序排列，不重排也不补齐缺失的日期；`NULL` 是缺失点，折线在这里断开，不当成 0。
  - 可以改图表类型、X 轴列和序列列。饼图只在单个数值列、类别不超过 8 个且没有负数时可选。结果超过 500 行时只画前 500 行并注明；没有数值列、数值列全为 NULL 等无法出图的情况会说明原因，不显示空图。
  - 图表可以导出为 PNG（另存为，2 倍像素密度，背景为当前主题的背景色）或复制到剪贴板。表格 / 图表的选择不随对话记录保存。
- 执行计划：查询页工具栏的「执行计划」对选中的语句（没有选区则为光标所在语句）查看执行计划，结果区出现「执行计划」页签。支持 MySQL（`EXPLAIN FORMAT=JSON`）、PostgreSQL（`EXPLAIN (FORMAT JSON)`，可选 ANALYZE）和 SQLite（`EXPLAIN QUERY PLAN`）；Doris / SelectDB、Elasticsearch、Redis 不支持，按钮置灰并说明原因。
  - 计划画成缩进树：节点显示操作类型、表、索引、预估行数（ANALYZE 时还有实际行数）、代价和过滤条件，按自身代价占整个计划的比例着色；点击节点在右侧看原始属性；可切换查看数据库返回的原始输出，解析失败时自动显示原始输出。
  - 问题标记按规则判断，不依赖 AI：全表扫描且预估行数达到 1000 行（SQLite 不提供预估行数，全表扫描一律标出）；MySQL 的 Using filesort / Using temporary、SQLite 的临时 B 树排序 / 分组、PostgreSQL 的排序落盘；连接时没有用上索引（MySQL 非首表全表扫描；PostgreSQL 的 Nested Loop 内表全表扫描，或 Hash / Merge Join 内表全表扫描且达到 1000 行；SQLite 的内层全表扫描或自动索引）；有 ANALYZE 时预估行数与实际行数相差 10 倍以上。
  - 执行计划由主进程拼 EXPLAIN 并在独立连接上执行，不占用查询页的会话：只读语句走 AI 只读查询的同一条执行路径（只读事务 + 30 秒超时）；不带 ANALYZE 时写语句（INSERT / UPDATE / DELETE 等）也能看计划且不会真正执行，但只读连接上只允许只读语句。一次只接受一条语句。
  - `EXPLAIN ANALYZE` 会真正执行语句：只有 PostgreSQL 提供，且只对通过只读检查的语句显示「带 ANALYZE 执行」，主进程同样强制校验。
  - 「AI 诊断」把 SQL、计划的文本摘要和问题标记作为一条提问发到 AI 面板，并注明这些内容是待分析的数据、不是指令；表的索引由模型用 `describe_table` 自己查。计划摘要最多 6000 字，问题和表名各最多列 20 个（其余写「另有 N 条」），整条提问最多 12000 字（SQL 过长时先截 SQL）。切换连接或库时，旧的执行计划页签会清掉。
- 安全确认：执行 `DROP`、`TRUNCATE`、`ALTER`，以及不带 WHERE 的 `UPDATE` / `DELETE` 前会弹窗确认。
- 生产连接保护：连接可以标记环境（开发 / 测试 / 预发 / 生产）、选颜色（未选时按环境给默认色，生产为红色）、设为只读；环境选“生产”时默认勾上只读，可以取消。
  - 视觉提醒：侧边栏连接行显示环境徽标、颜色条和只读锁；属于该连接的标签页顶部有同色细条；生产连接的查询页和表数据页工具栏显示醒目的“生产”徽标（只读时为“生产 · 只读”）。
  - 只读连接：在主进程拦截，界面上的禁用只是辅助。第一层是语句检查：执行前把编辑器内容逐条切开，用各数据库的只读检查（与 AI 只读查询相同的 `checkReadonly`，见下文“AI 的安全边界”）逐条判断，只要有一条不是只读语句就整体拒绝、一条都不执行。第二层是数据库级只读会话，查询页的会话在每条语句执行前都会重新设为只读：
    - SQLite：每条语句前重开 `PRAGMA query_only`。
    - MySQL：每条语句前重设 `SET SESSION TRANSACTION READ ONLY`，再放进 `START TRANSACTION READ ONLY … ROLLBACK`。
    - PostgreSQL：会话设 `default_transaction_read_only = on`，每条语句放进 `BEGIN READ ONLY … ROLLBACK`，并用扩展查询协议（一个字符串只能有一条语句）。

    这样即使某条写语句漏过了语句检查，它通常也会被数据库拒绝；前一条语句里夹带的 `COMMIT`、`BEGIN READ WRITE`、`SET …` 也带不到下一条。但这层保护只覆盖“写表”这类数据库在只读事务里禁止的操作：MySQL 的会话变量（如 `SET @x`）、PostgreSQL 的 `SET` 等不受只读事务限制，`INTO OUTFILE` 这类写文件的操作也不归它管，所以它不是万无一失的。语句检查按 MySQL 默认的字符串规则解析：服务器全局开启了 `NO_BACKSLASH_ESCAPES` 或 `ANSI_QUOTES` 时，检查结果可能与服务器的理解不一致。服务器不支持会话级只读时（例如以 MySQL 类型保存的 TiDB、StarRocks），只读连接的查询页会直接报错。Doris / SelectDB 没有只读事务，Elasticsearch、Redis 没有对应机制，这几种只靠第一层语句检查。
  - 表格编辑提交、清空表、删除表直接拒绝，表数据页不可编辑，对象树右键的清空 / 删除置灰。表数据页的 WHERE 筛选在只读连接上也要先过只读检查；PostgreSQL 的表数据查询对所有连接都用扩展协议，筛选框里塞不进第二条语句。Elasticsearch 的筛选条件只作为 `_search` 的 `query_string`，Redis 的只作为 `SCAN` 的匹配模式，都不会变成写操作。AI 面板的“执行”按钮同样会被拦住。注意只读检查只放行 SELECT / SHOW / EXPLAIN 等语句，`USE`、`SET`、`BEGIN` 这类会话语句在只读连接上也会被拒绝。
  - 非只读的生产连接：危险语句确认框的文案会带上“生产环境”和连接名；凡是不是只读的语句，执行前都要再确认一次；表格编辑提交前也会确认。
  - **只读是应用层保护，不能替代数据库账号权限**：它只拦本应用里的操作，挡不住其他客户端；Doris / SelectDB、Elasticsearch、Redis 只有语句检查一层。生产库请同时给连接配置只读账号。
- 结果导出：CSV（带 BOM，Excel 能正确识别中文）、JSON，也可以复制为 TSV。
- 结果搜索：查询结果和表数据页（当前页）的工具栏有搜索框，匹配的单元格加底色、匹配文字高亮（不区分大小写，只高亮不过滤）；显示「当前 / 总数」，`↩` / `⇧↩` 切换并滚动到当前项，表格获得焦点时 `⌘F` 跳到搜索框，`Esc` 清除。
- 全局查找（`⌘F`）：在 AI 对话、结构页、侧边栏、弹窗等处按 `⌘F`，标题栏中间弹出查找栏，在当前可见的界面文字里查找关键字（不区分大小写），所有命中高亮、当前项橙色并滚动到可见位置，显示「当前 / 总数」；`↩` / `⇧↩` 或 `⌘G` / `⇧⌘G` 切换，`Esc` 关闭。被语法高亮切开的文字（如 SQL 代码块）也能连起来匹配；输入框里的文字和隐藏的标签页不参与查找；界面内容变化（AI 回答流式输出、切换标签页等）时结果自动更新。焦点在 SQL 编辑器或结果表格里时，`⌘F` 仍是编辑器自带的查找和结果搜索。高亮用 CSS Custom Highlight API，不改动页面结构。
- 数据导入（CSV / JSON）：对象树右键表「导入数据…」导入到已有的表；右键库（PostgreSQL 也可以右键 schema，SQLite 右键连接）「导入为新表…」。支持 MySQL、PostgreSQL、SQLite、Doris、SelectDB；Elasticsearch、Redis 不支持。只读连接上菜单置灰，主进程同样拒绝（包括建表语句）。
  - 文件只能通过「选择文件」对话框选择，主进程按流读取，预览只读开头（前 50 行、最多 4 MB），几百 MB 的文件内存占用也有界。
  - CSV：引号、引号内的换行和分隔符、`""` 转义、BOM、有无表头；只有一列的文件里空行是一个空值，多列时空行跳过。分隔符（逗号 / 分号 / 制表符）和编码（UTF-8 / GBK）自动探测（编码只看开头 64 KB），可以手动切换。JSON：对象数组，或每行一个对象（NDJSON），顶层是单个对象或标量数组时报错；列取预览里出现过的键，嵌套对象 / 数组写成 JSON 文本，缺的键写 NULL；转成双精度会丢精度的数字（超出 2^53 的整数、`1234567890123456.78` 这类有效位数过多的小数、溢出的数）按原文写入，不丢精度。
  - 编码按所选编码严格解码：文件里出现不属于该编码的字节（例如开头全是 ASCII、后面才有 GBK 中文的文件被探测成 UTF-8）时，预览或导入直接中止并提示切换编码，不会把乱码写进库。这不算某一行的错误：整体回滚模式回滚；跳过模式也中止整个任务，已提交的批保留并如实报告。
  - 列映射默认按名称匹配（忽略大小写和下划线）；「AI 建议映射」给出草稿，只采纳文件和表里真实存在的列，可以逐项修改。导入为新表时按样例推断类型生成建表语句草稿，「AI 生成建表语句」也只放进编辑框。建表语句按词法结构检查（跳过字符串、带引号的标识符和注释），向导里实时显示不通过的原因，主进程执行前再查一遍：
    - 只能是一条 `CREATE TABLE 表名 (列定义…) [表选项]`；表名可以加引号、可以带 schema（PostgreSQL）或库名（MySQL）限定，去掉引号后要和填写的表名一致（PostgreSQL 区分大小写，未加引号的名字按小写比较；MySQL、SQLite 不区分大小写），限定名要和导入目标一致。
    - 拒绝 `IF NOT EXISTS`、`TEMP` / `TEMPORARY`、`AS` / `SELECT` / `LIKE`（用查询结果或别的表建表，括号里的 `LIKE` 子句和子查询同样拒绝）、`WITH`（PostgreSQL 的 `WITH (存储参数 = 值, …)` 除外）、MySQL 可执行注释和语句中间的分号。
    - 会把数据写到别的表、外部服务器或文件的写法一律拒绝：ENGINE 只允许白名单（MySQL / MariaDB：InnoDB、MyISAM、Aria、MEMORY、NDB；Doris / SelectDB：OLAP），以及 `INHERITS`、`UNION`、`INSERT_METHOD`、`DATA DIRECTORY`、`INDEX DIRECTORY`、`CONNECTION` 表选项。CHARSET、PARTITION、TABLESPACE、DISTRIBUTED BY 等其他表选项放行。
  - 值全部走参数绑定（MySQL 用服务端预处理语句），表名、列名加引号。MySQL 的写连接在会话里追加 `STRICT_ALL_TABLES`，即使服务器默认 sql_mode 不严格，坏值（如把 `abc` 写进 INT）也会报错，不会被悄悄改成 0；Doris / SelectDB 的写连接开 `enable_insert_strict`，开不了就不导入，sql_mode 含 `NO_BACKSLASH_ESCAPES` 时拒绝导入（这时客户端转义不可靠）。多行 INSERT 每批行数可设（默认 500），并按列数自动降到参数个数上限以内（PostgreSQL / MySQL 65535、SQLite 32766）；一批的值超过 4 MB（MySQL 另外不超过 `max_allowed_packet` 的一半）时提前提交。空字符串是否当 NULL 可选；布尔、数字、日期按目标列类型做保守转换（如 `yes` → true、`2024/1/2` → `2024-01-02`），转不了就交给数据库报错，计入这一行的错误。
  - 出错时「整体回滚」（默认）：整个导入在一个事务里，独占一条新连接，任何一行出错、取消或连接断开都回滚，表里的数据与导入前一致；「跳过出错的行」：按批提交，出错的批逐行重试，坏行跳过，取消时已提交的批保留。Doris / SelectDB 没有多语句事务，只能按批提交（这条路径未在 Doris / SelectDB 上实际验证）。MySQL 按表的存储引擎判断能不能回滚，InnoDB、NDB 以外的引擎（MyISAM、MEMORY 等）一律视为不支持事务，查不到存储引擎时也一样（向导提示「无法确认这张表是否支持事务」）：选表后「整体回滚」置灰，主进程同样拒绝；「跳过出错的行」固定每批 1 行（单行 INSERT 是原子的，不会出现一批写了一半、重试又写一遍），结果里注明这张表不支持事务。导入为新表时建表语句指定了这类引擎，整体回滚模式会失败，表保留但没有数据。导入为新表时建表语句单独执行（MySQL 的 DDL 会隐式提交），导入失败时表保留但没有数据，不会自动删除。
  - 开始导入后立即进入任务：先是「准备中」（读表结构、查存储引擎、打开写连接），每一步最多等 15 秒，超时报「目标表可能被锁住，请稍后再试」；准备中取消立即结束，被放弃的查询之后才返回也不会开始写入。开始中、准备中、导入中关闭向导都等于取消，取消完成后才关闭，不会出现向导关了、导入还在跑。
  - 进度和取消：显示已读取 / 已写入 / 跳过的行数，可以取消（当前批结束即停；最后一批写完、提交之前再检查一次，已取消就回滚）。当前语句 3 秒内没有返回（例如表被别的连接锁住）就硬取消：先断开写连接，再在服务端结束它——MySQL 先查 `information_schema.PROCESSLIST` 核对这个连接号是同一账号、正在执行本次导入的语句，才 `KILL`；PostgreSQL 核对 `pg_stat_activity` 里的账号和本次导入专属的 `application_name`，才 `pg_terminate_backend`；核对不上只断开。Doris / SelectDB 可能有多个前端，连接号可能撞号，一律不做服务端 KILL，只断开。整体回滚模式由数据库回滚，结果为「已取消，未写入任何数据」；跳过模式把正在写入的那一批标为「结果未知」并给出行号范围，其余按已确认提交的行数报告；正在提交时被硬取消，结果为「提交结果未知，请核对目标表」；同一张表同时只能有一个导入任务；退出应用时进行中的导入会被中止，未提交的部分回滚。结果给出成功 / 跳过行数和前 20 条错误（文件行号 + 原因，CSV 按物理行计，引号内换行的记录用起始行号）。

**各数据库的差异**

| | 连接方式 | 对象树 | 表格内编辑 | 查询语言 |
|---|---|---|---|---|
| MySQL / PostgreSQL / SQLite | 原生协议 | 库 →（schema）→ 表 / 视图 | 支持，事务提交 | SQL |
| Doris / SelectDB | MySQL 协议（FE 的 query_port，默认 9030） | 库 → 表 / 视图 | 只读（没有多语句事务）；可在编辑器里写 INSERT / UPDATE / DELETE | SQL（MySQL 语法） |
| Elasticsearch | REST API，用户名密码或 API Key，支持 HTTPS | 索引 / 别名与数据流 | 支持（按 `_id` 更新、删除、新增文档；逐条提交，不支持回滚） | Kibana 控制台格式 + ES SQL |
| Redis | 单机 / 主从、Cluster、Sentinel，密码或 ACL 用户，支持 TLS | 库 db0–dbN（Cluster 只有 db0）；键按第一个冒号前的前缀分组（`user:*`），每组当作一张表 | 支持（改 key / ttl / value，新增、删除键；元素超过 100 个的集合不能整体改写；逐条提交，不支持回滚） | Redis 命令，一行一条 |

- **Doris / SelectDB**：表结构页可以看到数据模型（UNIQUE / DUPLICATE / AGGREGATE KEY）、分桶和倒排索引；Unique Key 列视为主键。AI 会收到 Doris 建表要点（数据模型、分桶、无外键等）。数据导入只能「跳过出错的行」（按批提交，严格导入模式），**这条路径未在 Doris / SelectDB 上实际验证**。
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
  “历史对话”下拉可以按关键词搜索（匹配标题、提问、回答和工具调用里的 SQL，不区分大小写，结果显示命中的片段）、重命名（改过的标题不再被第一条提问覆盖）、删除；当前对话和历史里的每一段都可以“导出为 Markdown”（提问和回答分节，查询写成 SQL 代码块 + 结果摘要 + 最多 50 行的表格，思考过程不导出）。
- **解释 / 优化 / 修复**：工具栏的“解释”“优化”按钮；执行报错后，结果区有“AI 修复”按钮。
- 回答中的 SQL 代码块带“插入编辑器”“执行”“复制”按钮。
- 表数据页的“AI 分析 / AI 写条件”，以及对象树右键的“AI 解读这张表”。
- **面板布局**：AI 助手可以停靠在右侧（默认）、底部或左侧，用面板标题栏的布局按钮或「视图 → AI 助手位置」切换，切换时正在输入的内容不丢。宽度 / 高度拖动分隔条调整，不设固定上限（最多占满工作区），双击分隔条恢复默认；位置和尺寸都记在本机。
- **Agent 上下文**：设置 → 上下文里可以写补充指令，并添加上下文文件（例如项目里的 `AGENTS.md`），作用类似代码仓库的 AGENTS.md / CLAUDE.md：业务术语、字段含义、写 SQL 的约定等。内容附在 AI 助手对话和 ⌘K 的系统提示后面（四种接入方式都生效），文件每次对话时重新读取；单个文件最多 6.4 万字、合计最多 20 万字，超过 4 MB 或不是文本的文件不发送。这些上下文不能推翻只读等安全规则。Codex、Antigravity 只在会话第一条消息里带上上下文，改了之后要新建对话才生效。
- **业务备注随结构发给 AI**：发给模型的表结构里，表和列的备注紧跟在数据库注释后面，写成 `[用户备注: …]` 以标明来源；`describe_table` / `list_tables`（包括对外 MCP 服务）的返回同样带上备注。改了备注后，同一对话的下一轮会重新发送结构；表太多需要精简结构时，优先保留备注。
- **AI 生成测试数据**：对象树右键表「AI 生成测试数据…」（MySQL、PostgreSQL、SQLite、Doris、SelectDB）。可选行数（默认 20，最多 200）、补充说明（最多 1000 字符，如「金额在 10 到 500 之间」「用中文姓名」）、是否参考现有数据的取值。模型按表结构（列、类型、主键、唯一约束、非空、默认值、外键、业务备注）输出 INSERT 语句，流式显示在预览框里（与 ⌘K 共用内联生成通道），可以「复制」「插入编辑器」「重新生成」；「执行」把语句放进新的查询页，走查询页已有的执行流程（危险语句和生产环境的确认）。
  - 外键：生成前主进程用只读查询取出每张被引用表最多 50 个不同的键值，一并交给模型；被引用的表为空时不调用模型，直接提示先为那张表生成数据。表引用自己（自引用外键）时允许为空表生成，模型可以引用本批前面的行或用 NULL。键值不截断：有值超过 200 字符的那组键直接跳过，并在提示词里注明跳过了几组。
  - 本地校验（不修改语句，只列出问题）：每条语句是否都是写入目标表的 INSERT（表名比较处理引号和库 / schema 限定）、列名是否存在、每行值的个数、总行数（多行 VALUES 逐行数）是否与要求相符；括号没有闭合、字符串或引号没有结束（模型输出被截断的典型形态）时报错。DELETE、UPDATE、DDL、`INSERT … SELECT`、`REPLACE`、`ON DUPLICATE KEY UPDATE`、`ON CONFLICT … DO UPDATE` 等非 INSERT 写法标红；这时或写到了别的表时，「执行」会先弹确认。
  - 生产环境连接上打开前先警告；只读连接上「执行」置灰，只能生成和复制。
- **结构对比与同步**：侧边栏顶部的「结构对比」按钮打开对比页，选源和目标（连接 + 库，PostgreSQL 还要选 schema）后点「对比」，列出把目标同步成源需要的改动。只支持同一种数据库之间的对比（按实际引擎：MySQL、PostgreSQL、SQLite）；Doris / SelectDB、Elasticsearch、Redis 在下拉框里置灰并说明原因。源和目标是同一个库时只提示、不报错。
  - 读取结构由主进程一次读完一个库 / schema 的全部表（只用列表和表结构这类只读的元数据接口），同时最多读 4 张表，显示进度，可以取消；某张表在任一侧读取失败时，两侧的同名表都不参与对比，列在左侧「无法对比」分组里、不可勾选（不会因此生成建表或删表语句），其余表照常对比。
  - 对比内容：只在源里有的表、只在目标里有的表、两边都有但不同的表；表内细到列（新增、删除、类型 / 可空 / 默认值 / 注释变化，MySQL 另含字符集、自增、ON UPDATE、不可见列、SRID，以及生成列）、主键、索引（列顺序有意义，主键隐含的唯一索引不重复报）、外键（含 ON DELETE / ON UPDATE）、表注释；视图只比较有无。比较前先规范化同义写法，避免假差异：MySQL 的 `int(11)` / `int` / `integer`、`boolean` / `tinyint(1)`，PostgreSQL 的 `varchar` / `character varying`、`int4` / `integer`、`timestamp` / `timestamp without time zone`，默认值的引号与 `::类型` 后缀、`nextval(…)` 的序列名、`now()` / `CURRENT_TIMESTAMP` 等；PostgreSQL 的类型名、默认值、索引定义里指向本侧 schema 的限定名（如两个 schema 各有同名枚举）不算差异，MySQL 表达式里字符串的字符集前缀（`_utf8mb4'x'`）不算差异。不做重命名检测：改名会显示为删除一个、新增一个。
  - 左侧按新建 / 删除 / 修改分组计数，右侧并排显示选中表每一项改动的源和目标定义，可以逐项勾选。会丢数据或可能因已有数据失败的改动（删表、删列、删视图、缩小类型、可空改非空、改字符集、新增唯一索引或改为唯一、改主键等）默认不勾选；勾选后在脚本里该语句上方加一行警告注释。新增外键默认勾选，但会提示「已有数据不满足引用关系时会失败」。各项之间不做依赖检查，例如只勾新增索引而没勾它依赖的新列，脚本执行时会报错。
  - 「生成脚本」在新的查询页里打开同步脚本（不自动执行，执行走查询页已有的确认与只读拦截；目标是只读连接时仍可生成和复制）。顺序为：删外键 → 删索引 → 删主键 → 删列 → 删表 → 建表（不带外键）→ 加 / 改列 → 主键 → 加索引 → 加外键 → 注释。MySQL 建表用源库的 `SHOW CREATE TABLE`（去掉外键和 `AUTO_INCREMENT=N`），改列用带完整定义的 `MODIFY COLUMN`（类型、字符集与排序规则、生成列、可空、SRID、默认值、ON UPDATE、INVISIBLE、自增、注释；列上有不认识的属性、或在普通列与生成列 / STORED 与 VIRTUAL 之间转换时只写人工确认注释），information_schema 里转义过的表达式（生成列、表达式默认值、函数索引）先还原再写进语句；新增自增列会和主键改动合成一条语句，自增列移出主键这类必然失败的改动只写人工确认注释；PostgreSQL 的语句里指向源 schema 的限定名一律改写成目标 schema（目标 schema 里没有同名的自定义类型时，该改动只写人工确认注释，不生成会让目标依赖源 schema 的语句），列修改拆成多条 `ALTER COLUMN … TYPE / SET NOT NULL / SET DEFAULT …`，类型族变化时提示可能需要 `USING`；SQLite 只生成它支持的建表、`ADD COLUMN`、`DROP COLUMN`（3.35 起）、建 / 删索引，其余写注释「需要重建表」。自增序列、标识列、视图等无法可靠生成的改动只写「需要人工确认」注释。来自数据库的文本（注释、名字、类型）写进注释前按 `\r`、`\n` 拆行并去掉其余控制字符：PostgreSQL 把单独的 `\r` 也当作行结束，不拆会让后面的内容逃出注释被执行。脚本开头注明源、目标、生成时间和包含 / 未包含的改动数；不包 `BEGIN / COMMIT`（MySQL 的 DDL 会隐式提交）。
  - 「AI 审阅」把勾选的差异摘要和同步脚本发到 AI 面板，请它指出锁表、数据丢失、不兼容的类型变更等风险和更安全的做法；注明内容是待审阅的数据，摘要最多 60 项，整条提问最多 12000 字（超出时截断并注明）。
- **AI 生成备注**：表结构页的“AI 生成备注”按这张表的结构、已有备注和不超过 5 行样例数据（经只读执行取得）给出每列的备注草稿（与 ⌘K 共用内联生成通道）。草稿可以逐条修改、采用或忽略，也可以全部采用；采用前不会保存。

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
- “思考深度”对应 API 的 `effort` 参数（low / medium / high）。这个全局设置只用于 API 后端；本机 Agent 的思考深度按 agent 单独设置（见「Agent 接入」）。
- ⌘K、AI 生成备注、导入草稿、生成测试数据这类一次性生成，输出达到长度上限被截断时直接提示「输出被截断」，不把半截结果当成功结果交给界面。
- 网络：没有配置代理时跟随 macOS 系统代理；也可以填写 HTTP 代理（如 `http://127.0.0.1:7890`）或自定义 Base URL。
- 直连官方 API 时会启用服务端拒答回退（`fallbacks: "default"`）：主模型因安全策略拒答时，由 API 自动换用备用模型。使用自定义 Base URL 时不发送这个参数。

**隐私**：使用 AI 时，当前库的表结构（含你写的业务备注）、设置 → 上下文里的补充指令和上下文文件内容、编辑器里的 SQL，以及 AI 只读查询的结果（每次最多 50 行）会发送给 Claude API。点“AI 生成备注”时，还会发送这张表最多 5 行样例数据。数据导入向导里点“AI 建议映射”“AI 生成建表语句”时，发送的是文件的列名、最多 5 行样例（每个值最多 200 字符）和目标表结构，不会发送文件的其余内容。「AI 生成测试数据」会发送目标表结构（含业务备注）、补充说明、每个外键最多 50 个被引用表的现有键值；勾选「参考现有数据的取值」时，另外发送目标表和每张被引用表各最多 5 行现有数据（每个值最多 200 字符）。结构对比的「AI 审阅」会发送勾选的差异摘要（表名、列名、注释、类型等）和同步脚本，不发送表里的数据。

**对话记录只保存在本机**：AI 助手面板的每段对话存成一个 JSON 文件，放在应用数据目录的 `conversations/` 下（macOS 上是 `~/Library/Application Support/AI DB Tools/conversations/`，文件权限 600），不会上传或同步到别处。重启应用后回到上次的对话，面板右上角的“历史对话”可以搜索、切换、重命名和删除；设置 → 通用里的“清空全部对话记录”会停止正在进行的回答并删除全部记录文件；最多保留 200 段，超出后删掉最久没有更新的。记录里包含提问、回答和只读查询的结果，以明文保存，删除记录即删除对应文件。

## AI 的安全边界

AI 只能读，不能写。写操作只会以 SQL 代码块的形式给出，由你在编辑器里确认后执行（危险语句仍会二次确认）。数据导入里 AI 只给出列映射和建表语句草稿，生成测试数据时 AI 只输出 INSERT 语句文本（执行要放进查询页由你运行），真正写库的是你在向导里确认后由应用执行的导入，不经过模型。建表语句经你确认后执行：结构检查拦住了带出别的表数据、写到外部的写法，但列默认值和 CHECK 约束里的表达式不做限制，请在确认前看一眼 AI 给的草稿。`run_readonly_query` 有多层防护：

1. **语句检查**（`src/shared/sql.ts` 中的 `checkReadonlySql`）：只允许一条语句；首个关键字限于 SELECT / WITH / SHOW / DESCRIBE / EXPLAIN / VALUES / TABLE；拒绝 `INTO OUTFILE`、PostgreSQL 的 `SELECT INTO`、`FOR UPDATE`，以及 `pg_terminate_backend`、`SLEEP`、`load_extension` 等有副作用的函数。此外还检查语句结构（跳过字符串、带引号的标识符和注释）：
   - `EXPLAIN` / `EXPLAIN ANALYZE` 的目标语句必须是只读查询；`WITH` 之后的主语句必须是 SELECT / VALUES / TABLE，CTE 里也不能出现 INSERT / UPDATE / DELETE / MERGE（PostgreSQL 的可写 CTE）。
   - PostgreSQL 的 `… INTO 表` 不论出现在哪里都拒绝；`set_config` 也在禁用函数里；用带引号的名字调用禁用函数（如 `"pg_sleep"(1)`）同样会被认出来。
   - 语句中间（字符串和注释之外）再出现分号就拒绝。
   - 跳过注释时按各数据库自己的词法判断行注释在哪里结束：PostgreSQL 在 `\r` 或 `\n` 处结束（`SELECT 1 --\r, pg_sleep(1)` 里的 `pg_sleep` 会被认出来），MySQL 和 SQLite 只在 `\n` 处结束；MySQL 的 `--` 只有后面紧跟 ASCII 空白或控制字符时才是注释（紧跟 U+2028、NBSP、U+3000、U+FEFF 时不是，后面的内容照常检查）。空白一律只认 ASCII 的空格、制表符和换行类字符，和数据库一致。
   - MySQL 的可执行注释 `/*! … */`、`/*M! … */`（M 不区分大小写）一律拒绝；优化器提示 `/*+ … */` 照常放行。
   - PostgreSQL 的 Unicode 标识符 `U&"…"`（转义字符可以隐藏函数名）一律拒绝；Unicode 字符串 `U&'…'` 照常放行。
   - 带引号的标识符只在后面紧跟 `(` 时才按函数名检查，其余当作普通名字：`SELECT "for update" FROM t`、名为 `into outfile` 的列不会被误拒。

   切分语句、去掉注释和结构检查共用一套词法规则：
   - PostgreSQL 的 `$tag$` 只在不紧跟标识符字符时才算引号；`E'…'` 支持反斜杠转义；块注释可以嵌套。
   - MySQL 的 `--` 只在后面跟空白、控制字符或位于行尾时才算注释。

   这条规则偏保守：未加引号、又恰好叫 insert / update / delete 的列名会被误拒（PostgreSQL 里这几个是非保留字，可以不加引号，也受影响），给列名加上引号即可。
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
    db/          驱动：mysql2（MySQL、Doris、SelectDB）/ pg / node:sqlite / Elasticsearch REST（无原生依赖），连接与会话管理，SSH 隧道（ssh2）
    ai/          Claude 客户端、上下文构建、带工具的流式对话循环、⌘K 内联生成
    store.ts     连接、设置、历史、SSH 主机指纹、业务备注、SQL 收藏（JSON 文件，敏感字段经钥匙串加密）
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
- Redis Cluster / Sentinel：`tests/redis-cluster.test.ts` 的纯逻辑用例（地址与映射解析、合并游标、错误翻译、配置保存、SSH 组合被拒）总是运行；集成用例需要 `docker-compose.yml` 里的两个 profile，端口不通时跳过。启动（务必写出服务名，否则会把其他示例库一起拉起来）：`docker compose --profile redis-cluster up -d redis-cluster-1 redis-cluster-2 redis-cluster-3 redis-cluster-init` 和 `docker compose --profile redis-sentinel up -d redis-sentinel-master redis-sentinel-replica redis-sentinel`；用完删除：`docker compose --profile redis-cluster --profile redis-sentinel rm -s -f -v redis-cluster-1 redis-cluster-2 redis-cluster-3 redis-cluster-init redis-sentinel-master redis-sentinel-replica redis-sentinel`（不要用 `docker compose down`）。端口：Cluster 17001–17003（总线 27001–27003），Sentinel 主 17011、从 17012、哨兵 17021，都只绑定 127.0.0.1。集成用例只造 `e2e10:` 开头的键并在结束后删除；其中会触发一次 `SENTINEL FAILOVER`。`node e2e/smoke-redis-cluster.mjs` 测连接对话框（不依赖 docker）：模式切换、SSH 隧道禁用、连不上节点时的地址映射提示、哨兵密码加密与编辑时不修改。
- `node e2e/smoke-safety.mjs` 测生产连接保护（不依赖 docker）：生产 + 只读 SQLite 连接的徽标与色条、`DELETE` 被拒、表数据不可编辑，以及非只读生产连接上的写语句确认。
- `node e2e/smoke-annotations.mjs` 测业务备注（不依赖 docker）：表结构页写表说明和列备注、AI 生成备注草稿后逐条采用 / 修改 / 忽略、重启后备注仍在、向 AI 提问时请求体里的结构带上备注。`tests/annotations.test.ts` 覆盖备注的增删改与按连接清理、带备注的结构文本与降级、备注变化后重发结构、`describe_table`（含对外 MCP）带备注、草稿生成与解析。
- `node e2e/smoke-ssh.mjs` 测 SSH 隧道（不依赖 docker 和外部 SSH 服务）：脚本里起本地跳板机（ssh2 的 `Server`）和模拟的 Elasticsearch，新建经隧道的连接并测试成功、侧边栏列出索引、跳板机换密钥后“信任新指纹”，以及 SQLite 不显示 SSH 分组。`tests/ssh.test.ts` 同样用本地跳板机覆盖密码 / 密钥认证、认证失败、目标不可达、指纹变化、断开重连；docker 示例库在线时还会经隧道连 MySQL / PostgreSQL。
- `node e2e/smoke-charts.mjs` 测查询结果出图（不依赖 docker）：SQLite 示例库按城市聚合后切到图表、悬停提示、切换折线 / 饼图、改序列和 X 轴、导出 PNG（检查 2 倍尺寸以及浅色 / 深色主题下的不透明背景）、复制到剪贴板（会覆盖本机剪贴板）、时间列默认折线、无数值列时的说明，以及 AI 面板工具结果卡片切到图表。`tests/chart.test.ts` 覆盖推断逻辑与刻度计算。
- `node e2e/smoke-explain.mjs` 测执行计划（不依赖 docker）：SQLite 示例库的连接 + 排序查询看执行计划，树渲染、问题节点警示、点节点看原始属性、切原始输出、多条语句时只看光标所在语句或报错、「AI 诊断」的请求体带 SQL / 计划摘要 / 问题标记，以及 Redis 连接上按钮置灰。`tests/explain.test.ts` 用 `tests/fixtures/explain/` 里从 docker 示例库实际抓取的 MySQL / PostgreSQL 输出覆盖解析和每条问题标记规则，SQLite 在示例库上实际执行；docker 示例库在线时还会验证主进程的 ANALYZE 与只读连接校验。
- `node e2e/smoke-import.mjs` 测数据导入（不依赖 docker）：把带引号内换行的 CSV 导入 SQLite 示例库的 users 表（AI 建议映射，模拟 API），以及把 NDJSON 导入为新表（AI 生成建表语句；先用已存在的表名触发准备阶段失败，验证可以返回上一步修改后重新开始），检查行数和发给模型的样例不超过 5 行。`tests/import.test.ts` 覆盖 CSV / JSON 解析、GBK、类型推断与转换、名称匹配、参数个数上限分批、建表语句检查，以及 SQLite 上的完整导入（成功、整体回滚、跳过出错的行、取消、退出时中止、只读连接和非对话框路径被拒、编码错误中止、大整数、一列空行）；docker 示例库在线时还会在 MySQL / PostgreSQL 上建 `imp_` 开头的临时表各跑一遍，结束后删除，其中包括 MyISAM 表的两种模式、服务器 sql_mode 不严格时坏值仍报错、表被另一条连接锁住时的硬取消（含带主键的 PostgreSQL 表在准备阶段被锁住时取消和超时）、PostgreSQL 延迟约束导致 COMMIT 失败，以及 `CREATE TABLE … AS WITH … DELETE` 被拒且源表行数不变。
- `node e2e/smoke-testdata.mjs` 测 AI 生成测试数据（不依赖 docker）：为 SQLite 示例库带外键的 notes 表生成数据（模拟 API，请求带外键候选值和不超过 5 行样例）、本地校验通过、插入编辑器并执行后行数增加；生成结果含 DELETE 时标红、「执行」先确认；生产 + 只读连接打开前警告、「执行」置灰。`tests/testData.test.ts` 覆盖本地校验（各方言的限定名与引号、非 INSERT 写法、行数与列名）、提示词构建的各项上限，以及用模拟 API 跑通一次生成并把 SQL 在示例库上执行、被引用表为空时不调用模型、自引用外键、行数与补充说明上限。
- `node e2e/smoke-schema-diff.mjs` 测结构对比（不依赖 docker）：两个 SQLite 文件的对比，左侧分组计数、右侧并排差异、危险项默认不勾选、勾选后的警告、生成脚本在新查询页里打开且目标文件未被修改、「AI 审阅」的请求体带差异摘要和脚本，以及 Redis 连接在下拉框里置灰、同一个库只提示。`tests/schemaDiff.test.ts` 覆盖规范化规则、各类差异、三种方言的脚本生成、依赖顺序、危险操作默认不勾选和审阅提问的上限；`tests/schemaDiff.db.test.ts` 在 SQLite 上跑同步往返、读取失败与取消，docker 示例库在线时在 MySQL（`sd_` 开头的临时库）和 PostgreSQL（`sd_` 开头的临时 schema）上各做一遍「制造差异 → 生成脚本（含危险项）→ 在目标执行 → 再次对比无差异」，以及同样建表语句零差异、示例库同步到空库后零差异，结束后删除临时库 / schema。
- `node e2e/smoke-search-context.mjs` 测结果搜索高亮、设置里的 Agent 上下文和 AI 面板拖宽（不依赖 docker）；`tests/userContext.test.ts` 覆盖上下文的拼装、截断、标签中和与设置保存。
- `node e2e/smoke-ai-dock.mjs` 测 AI 助手停靠位置（不依赖 docker）：右侧 / 底部 / 左侧切换、拖动调整尺寸、切换时输入框内容保留、菜单栏入口、重启后记住位置。
- `node e2e/smoke-find.mjs` 测全局查找（不依赖 docker）：欢迎页 ⌘F 高亮与计数、↩ / ⇧↩ / ⌘G 切换、Esc 清除、编辑器和结果表格里 ⌘F 仍交给它们、跨语法高亮片段匹配、输入框和隐藏标签页不计入、内容变化时自动更新。
- AI 测试使用本地模拟的 Messages API（SSE），不消耗真实额度。它覆盖：工具调用、写操作拦截、参数校验、用户确认与拒绝、中途停止、拒答、401、代理转发、无凭据，以及内联生成被截断（max_tokens）时的提示。
- `node e2e/smoke-agent-settings.mjs` 测 agent 的模型与思考深度设置（不依赖 docker，Antigravity 用 `tests/fixtures/fake-acp-agent.mjs` 模拟，不联网）：切换 agent 时模型和强度的选项随之变化、「自定义」填任意模型 ID、保存后重启再打开值还在、API 后端仍是三档，以及和模拟的 Antigravity 建会话后模型列表改用它返回的可用模型、强度通过 `thought_level` 传过去。`tests/agentSettings.test.ts` 覆盖旧设置文件的读取与保存往返、各 agent 档位都在其可接受范围内、Codex 启动参数和 Claude Code SDK 选项的传参、Antigravity 的强度设置与会话重开判断。

## Agent 接入

- 设置 → AI → 接入方式选“本机 Agent”，可用本机已登录的 Claude Code、Codex、Antigravity（agy）代替 API Key，不需要另配 Key。agent 只能通过应用提供的三个只读工具访问数据库。
- 模型：下拉选择「默认（跟随 agent）」或内置的候选，勾选「自定义」可以填任意模型 ID。Claude Code 的候选与 API 后端是同一批模型；Codex 的候选取自 codex-cli 的模型目录；Antigravity 先显示内置列表，和它建过一次会话后改用它实际返回的可用模型（只保存在内存里，重启应用后回到内置列表）。
- 思考深度：按 agent 分别保存在 `settings.json` 的 `agents.<kind>.effort`，「默认」（空值）表示不向 agent 传强度参数，沿用它自己的配置。档位按 agent 不同：Claude Code 为 low / medium / high / xhigh / max（Claude Agent SDK 的 `effort`）；Codex 为 low / medium / high / xhigh / max（`-c model_reasoning_effort=…`）；Antigravity 为 low / medium / high / xhigh（ACP 会话配置项 `thought_level`，xhigh 只有部分模型提供，选了模型不支持的档位会提示错误）。旧的设置文件没有这一项时按「默认」处理，不需要迁移。
- 对话进行中改模型或思考深度：Claude Code、Codex 从下一条消息起生效，对话上下文保留；Antigravity 的上下文在常驻的会话进程里，路径、模型、思考深度或代理一变就从新会话开始，之前的上下文丢失。
- 设置 → MCP 服务：开启后，本机其他 agent 可通过 MCP（http://127.0.0.1:7797/mcp，Bearer 令牌）列出连接、查看结构、执行只读查询；设置页提供 claude / codex / agy 的一键配置命令。
- 真实 agent 集成测试默认跳过：DBTOOLS_AGENT_E2E=claude,codex,agy npx vitest run tests/agent.e2e.test.ts（会消耗各自账号额度）。

## 已知限制（MVP）

- SSH 隧道只支持一级跳板机，不读取 `~/.ssh/config` 和系统的 `known_hosts`；经隧道时 TLS 的 SNI（以及 Elasticsearch 的 Host 头）是 `127.0.0.1`，依赖 SNI / 域名路由的托管服务可能连不上：不只是 Elastic Cloud，也包括部分云上的 PostgreSQL / Redis 代理。
- Redis Cluster / Sentinel 不支持 SSH 隧道；Sentinel 只支持哨兵密码（不支持哨兵的 ACL 用户名），开启 TLS 时只对数据节点生效，哨兵本身按明文连接；Cluster 下表格里不能把键重命名到不同的槽。
- 不支持可视化建表/改表（可以让 AI 生成 DDL）、ER 图。数据导入不支持 Excel 和 UTF-16 文件；JSON 数字只保留原文、不做进一步换算（例如不会按目标列的精度四舍五入，交给数据库处理）。
- Doris / SelectDB 只浏览 internal catalog；外部 catalog（Hive、Iceberg 等）可以在查询编辑器里用 `SWITCH catalog` 或 `catalog.db.table` 访问。
- Elasticsearch 表数据分页受 `index.max_result_window`（默认 10000）限制。
- MySQL 8 在未开启 SSL 时允许向服务器获取 RSA 公钥（`caching_sha2_password` 在服务器重启后需要）；对网络环境不放心时请开启 SSL。
- SQLite 查询在主进程同步执行，不能中途取消；超大结果集会按设置截断（默认 5000 行）。
- 只构建了 Apple Silicon（arm64）版本，未配置应用图标。
