# E02-07 执行计划可视化 + AI 诊断

## 目标

把 EXPLAIN 的结果画成树，标出有问题的节点，并可以一键让 AI 诊断。

## 范围

1. 支持 MySQL（`EXPLAIN FORMAT=JSON`）、PostgreSQL（`EXPLAIN (FORMAT JSON)`，可选 `ANALYZE`）、SQLite（`EXPLAIN QUERY PLAN`）。Doris / SelectDB、Elasticsearch、Redis 不支持，入口置灰并说明。
2. 解析成统一的计划树（纯函数，放 `src/shared/explain.ts`）：节点包含操作类型、表、使用的索引、预估行数、代价、过滤条件，以及原始属性。
3. 问题标记（规则，不依赖 AI）：全表扫描且预估行数较大、using filesort / using temporary、没有用上索引的连接、预估行数与实际行数相差一个数量级以上（有 ANALYZE 时）。
4. 界面：查询页工具栏加「执行计划」按钮，对当前语句（选区优先）执行；结果区出现「执行计划」页签，树状展示，节点按代价占比着色，问题节点有警示标记，点击节点看原始属性；可切换查看原始输出。
5. `EXPLAIN ANALYZE` 会真正执行语句：只对只读语句（`checkReadonly` 通过）提供，写语句不提供该选项。
6. 「AI 诊断」按钮：把 SQL、计划树的文本摘要、涉及表的索引信息发给 AI 面板，请它解释瓶颈并给出改写或加索引的建议。

## 顺带处理（E02-01 复审遗留，都在 `src/shared/sql.ts`）

- `structuralText` 目前把所有带引号的标识符去掉引号再做正则检查，导致 `SELECT "for update" FROM t`、名为 `"into outfile"` 的标识符被误拒。改为只在带引号的标识符后面紧跟 `(` 时才去引号（目的只是识别带引号的函数调用），其余仍替换成占位符。补用例。
- MariaDB 可执行注释只识别了大写的 `/*M!`，改为不区分大小写；补用例。

## 验收

- vitest：三种数据库的计划解析（用真实样例输出做夹具；MySQL / PostgreSQL 的样例从 docker 示例库实际抓取），以及每条问题标记规则；SQLite 的解析用示例库实际执行验证。
- `e2e/smoke-explain.mjs`：对 SQLite 示例库的一条查询看执行计划，树能渲染；点「AI 诊断」后请求体里带有计划内容。
- 通用验收见 `README.md`。
