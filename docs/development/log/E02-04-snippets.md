# E02-04 SQL 收藏夹

## 目标

把常用查询命名保存，随时取用：工具栏「收藏」、历史旁的「收藏」页签（搜索、插入、新页打开、重命名改标签、删除）、历史条目「加入收藏」，收藏存在本机 `snippets.json`。

## 关键决策

- 存储放进 `AppStore`，新文件 `snippets.json`（数组），读写沿用临时文件 + rename、权限 600；没有该文件的旧数据目录照常读取。
- 损坏文件处理与 `annotations.json` 共用新抽出的 `readGuarded(file, check)`：解析失败或顶层结构不对时先改名为 `<文件>.corrupt-<时间戳>` 再从空开始。`readAnnotations` 改为调用它，行为不变。条目级别经 `normalizeStoredSnippet` 规范化：缺 id、名称、SQL或 tags 不是数组的条目丢弃，重复 id 只保留第一条；名称和标签超长时截断，SQL 原样保留（不因手改文件丢数据）。
- 长度上限在 `src/shared/snippets.ts` 导出：名称 100、单个标签 30、最多 10 个标签、SQL 200000。主进程 `saveSnippet` 必经 `checkSnippetName / checkSnippetSql / checkSnippetTags`，超限直接报错（不截断）；界面输入框同样加 `maxLength` 并预先提示。
- 接口 `snippets.list / save / remove`。`save` 不带 id 为新增（name、sql 必填）；带 id 为按 id 修改这一条，未传字段保持原值，`connectionId / database` 传 null 解除绑定。只按 id 修改单条，不用界面传来的整表覆盖；修改时 `updatedAt` 保证单调递增。界面的增删改和列表读取排在同一条 Promise 队列里依次执行。界面的重命名 / 改标签只发 `id + name + tags`。
- 删除连接不动收藏；界面只在原连接仍存在、且与当前查询页连接不同时显示「来自 <连接名>」。双击打开新查询页时，原连接已删除就用当前查询页的连接。
- 搜索 `snippetMatches / filterSnippets` 是 `src/shared/snippets.ts` 的纯函数：不区分大小写，按空白分词，每个词都要命中名称、某个标签或 SQL 之一。
- 界面：原来的历史下拉改为「历史 / 收藏」面板（`components/QueryLibrary.tsx`），用分段按钮切换，记住上次的页签。关闭方式从「鼠标移出」改为「点击外部或 Esc」：面板里有搜索框和编辑表单，鼠标移出就关会丢掉输入。工具栏有 `overflow-x: auto`，会连带裁掉纵向溢出的内容，所以面板改用 `position: fixed`，挂在按钮下方。旧下拉其实也被裁掉，只是没人发现。单击要等 250ms 再插入，好让双击能把它取消。
- 新增和编辑共用 `SnippetDialog`；新增时名称默认取 SQL 第一行非空内容（去掉注释符号，超过 40 字截断）。

## 修改内容

- `src/shared/snippets.ts`（新）：上限常量、校验、`parseTagText`、`normalizeStoredSnippet`、`snippetMatches`、`filterSnippets`、`defaultSnippetName`。
- `src/shared/types.ts`：`Snippet`、`SnippetInput`。
- `src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`：`snippets.list / save / remove`。
- `src/main/store.ts`：`readGuarded`、`snippets.json` 读写，`listSnippets / saveSnippet / deleteSnippet`。
- `src/renderer/src/components/QueryLibrary.tsx`（新）：历史 / 收藏面板、收藏表单、保存队列。
- `src/renderer/src/tabs/QueryTab.tsx`：工具栏「收藏」按钮，历史按钮改为打开新面板。
- `src/renderer/src/styles.css`：面板与表单样式（只用已有变量）。
- `tests/snippets.test.ts`（新）、`e2e/smoke-snippets.mjs`（新）、`README.md`。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 11 个文件通过、1 个跳过；205 个用例通过、1 个跳过（既有）
- `npx electron-vite build` → 成功
- `node e2e/smoke-snippets.mjs` → 通过（设置 `SNIPPETS_SHOTS=<目录>` 可保存截图，已人工看过表单和面板）
- `node e2e/smoke-safety.mjs` → 通过（回归：查询页工具栏）

## 风险与遗留项

- 面板关闭方式由「鼠标移出」改为「点击外部 / Esc」，属于小的交互变化。
- 收藏列表在面板打开时读取，不同查询页之间不实时同步（重新打开面板即刷新）。

## 测试与评审结果（主控补充）

- 流程：轻量流程；一轮实现。
- 评审（含执行验收命令）：APPROVE。typecheck 通过；vitest 205 通过、1 个既有跳过（`tests/snippets.test.ts` 实际 14 个用例，实现回报里写的 16 有误）；build 成功；`e2e/smoke-snippets.mjs`、`smoke-safety`、`smoke-annotations` 通过。
- 遗留的 LOW 项（未修）：
  - 在收藏编辑表单里按 Esc 可能连背后的面板一起关掉；面板位置不跟随工具栏横向滚动，窗口很矮时会超出视口——并入 E02-06（同样改查询页）处理。
  - IPC 传入的 `connectionId` / `database` 为非字符串时被当作解除绑定而不是报错，且没有长度上限——并入 E02-06 处理。
  - 未覆盖的测试：选区路径的收藏、原连接删除后双击打开新页的回退。
