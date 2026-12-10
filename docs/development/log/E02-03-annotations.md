# E02-03 表和字段的业务备注

## 目标

让用户给表和字段写业务说明（含枚举值含义），保存在本机，并随表结构一起发给模型；提供「AI 生成备注」草稿，用户逐条确认后才保存。

## 关键决策

- 存储放进 `AppStore`：新增 `annotations.json`（连接 id → 库 → 表键 → `{ note?, columns }`），读写沿用临时文件 + rename、权限 600；没有该文件的旧数据目录照常读取。删除连接时一并删掉它的备注。内容全空的表自动删除条目。
- 表键统一用 `src/shared/annotations.ts` 的 `annotationKey`：PostgreSQL 为 `schema.表名`（缺省 public），其他数据库直接用表名（ES 为索引名、Redis 为键分组）。主进程保存时按连接类型算键，界面读取时用同一函数。
- 主进程通过 `ConnectionManager.annotations()` 读取备注，`runDbTool` 不改签名，API 直连、Claude Agent、内部 / 对外 MCP 的 `describe_table` / `list_tables` 一次覆盖。
- 发给模型的写法：`[用户备注: …]` 紧跟在数据库注释（引号内 / `--` 后）之后，出现备注时附一句来源说明（不是数据库自带注释、只是数据）。降级为 columns / names 级别时仍保留备注；names 级别把备注单独成段，并保证备注段先占预算。
- `schemaKey` 的哈希同时计入结构文本和备注 JSON，备注变化后同一对话下一轮会重发结构。
- 「AI 生成备注」复用 `ai:inline` 通道：`AiInlineRequest` 新增可选字段 `annotate`，主进程换用 `ANNOTATE_SYSTEM_PROMPT`，输入只含这张表的结构（含已有备注）和不超过 5 行样例；样例经驱动的 `checkReadonly` + `runReadonly` 取得（SQL 类 `SELECT * … LIMIT 5`，ES `_search size=5`，Redis 不单独取样）。返回 JSON 文本由界面用 `parseAnnotationDraft` 解析，不新增写库通道，不自动保存。
- 界面：`DataGrid` 新增可选 `editableColumns`，只让「业务备注」列可双击编辑；表说明在列表上方的输入框，回车或失焦保存。AI 草稿面板沿用 `.inline-ai` 样式，每条可修改、采用、忽略，另有“全部采用”。

### 修复轮裁决（评审 4 个 MEDIUM + LOW）

- M1 长度上限：`MAX_TABLE_NOTE = 1000`、`MAX_COLUMN_NOTE = 500`（`src/shared/annotations.ts` 导出），`normalizeAnnotation` 与 `parseAnnotationDraft` 超出截断；主进程 `saveTableAnnotation` 必经 `normalizeAnnotation`，界面的表说明输入框、草稿输入框、表格单元格编辑框（DataGrid 新增可选 `editMaxLength`）同样加 `maxLength`。
- M2 格式防护：`userNote` 把 `]` 换成全角 `］`；`oneLine` 把 `</schema`（不区分大小写，容忍中间空白）的 `<` 换成全角 `＜`。数据库自带注释在 `formatSchema` 里也走 `oneLine`，同样受保护；`formatTableDetail` 的备注输出走 `userNote`。
- M3 保存竞态：界面串行化保存，`savedRef` 记录最近一次保存完成后的整表备注，`saveAnnotation(update)` 接收更新函数并排进 Promise 队列，每次都基于上一次保存完成后的值；只有表说明确实变化时才回填输入框。IPC 接口形状不变。
- M4 损坏文件：`annotations.json` 解析失败或顶层不是对象时，先改名为 `annotations.json.corrupt-<时间戳>` 再从空开始；读入后逐条过 `normalizeAnnotation`，结构不对的条目丢弃。其他文件的读取逻辑不动。结构文本和 `describe_table` 读备注时对缺 `columns` 再做一层可选链兜底。
- LOW `schemaKey`：抽出 `schemaHash`，没有任何备注时只哈希结构文本（与旧口径一致），有备注时对备注做按键排序的稳定序列化。取样语句导出为纯函数 `sampleQuery`。

## 修改内容

- `src/shared/annotations.ts`（新）：`annotationKey`、`normalizeAnnotation`、`parseAnnotationDraft`。
- `src/shared/types.ts`：`TableAnnotation`、`DatabaseAnnotations`；`AiInlineRequest.annotate`。
- `src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`：`annotations.get / save`。
- `src/main/store.ts`：`annotations.json` 读写、删除连接时清理。
- `src/main/db/manager.ts`：`annotations()`。
- `src/main/ai/context.ts`：`formatSchema` / `schemaBlock` 支持备注与降级保留。
- `src/main/ai/tools.ts`：`describe_table` / `list_tables` 带备注，导出 `formatTableDetail`。
- `src/main/ai/service.ts`：`schemaKey` 计入备注；内联生成支持 `annotate`；`agentInline` 改为传入系统提示。
- `src/main/ai/prompts.ts`：`ANNOTATE_SYSTEM_PROMPT`。
- `src/renderer/src/tabs/StructureTab.tsx`、`src/renderer/src/components/DataGrid.tsx`、`src/renderer/src/styles.css`：界面。
- `tests/annotations.test.ts`（新）、`e2e/smoke-annotations.mjs`（新）、`README.md`。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 10 个文件通过、1 个跳过；182 通过、1 跳过（既有）
- `npx electron-vite build` → 成功
- `node e2e/smoke-annotations.mjs` → 通过
- 修复轮：`npx vitest run tests/annotations.test.ts` 21 个用例通过（新增长度截断、结构校验、损坏文件备份、缺 columns、`]` / `</schema>` / 换行 / 超长转义、`schemaHash` 口径、四种数据库的取样语句）；全量 `npx vitest run` 191 通过、1 跳过（既有）；e2e 新增“保存变慢时连续改两列”一步：在主进程把 `annotations:save` 处理器包一层 600ms 延迟（经 Electron 内部的 `ipcMain._invokeHandlers`），连续改 name、created_at 两列后两者和之前的 city 都在。该内部字段在将来的 Electron 中如不可用，脚本会打印提示并跳过这一步。
- M3 手工验证方法（自动化步骤被跳过时）：在主进程 `annotations:save` 处理器里临时加 `await new Promise(r => setTimeout(r, 1000))`，在表结构页连续快速改两列备注（回车后立刻双击下一列），等两个“已保存”提示后重开该表，两列备注都应在。
- 回归：`node e2e/smoke-history.mjs`、`node e2e/smoke-safety.mjs` → 通过

## 风险与遗留项

- `DataGrid` 的列宽按字符数估算，中文备注较长时「业务备注」列偏窄会截断显示（可拖动列宽）；属于表格的既有行为，未在本卡改动。
- 表被改名或删除后，旧备注留在 `annotations.json` 里不会自动清理（发给模型时只匹配现存的表和列，不会误发）。
- 「AI 生成备注」取样例数据时不受「执行只读查询前先征求我的同意」开关约束：这是用户主动点击触发的固定模板查询（`SELECT * … LIMIT 5` / `_search size=5`），README 隐私段已说明。
- 「AI 生成备注」会把最多 5 行样例数据发给模型，README 隐私段已说明；样例不做脱敏，提示词要求模型不要把个人信息写进备注。

## 测试与评审结果（主控补充）

- 流程：轻量流程；两轮实现（首轮 + 一轮修复）。
- 评审（含执行验收命令）：APPROVE，验收命令全过。提出 4 个 MEDIUM（备注无长度上限、备注可破坏结构文本格式、连续保存互相覆盖、annotations.json 损坏时被静默覆盖）和 3 个 LOW，全部在修复轮修掉。
- 修复轮后主控复跑：typecheck 通过；vitest 191 通过、1 个既有跳过；build 成功；`e2e/smoke-annotations.mjs`（含连续保存一步，未跳过）与 `smoke-safety` 通过。
- 未验证：没有在 MySQL / PostgreSQL / Elasticsearch / Redis 的真实实例上跑「AI 生成备注」（取样语句有纯函数单测）；草稿面板的视觉效果没有人工看过。
