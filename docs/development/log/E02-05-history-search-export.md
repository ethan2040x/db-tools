# E02-05 对话记录搜索与导出 Markdown

## 目标

AI 对话记录可以按关键词全文搜索、重命名、导出为 Markdown，并能在设置里一键清空。

## 关键决策

- 全文搜索在主进程 `ConversationStore.search` 做：按最近更新顺序逐个同步读记录文件（最多 200 个，不建索引），只返回命中对话的元信息、命中位置和片段。搜索词上限 200 字符，结果上限 50 条；片段取命中处前后各 40 个字符，空白逐字符换成空格（长度不变）。
- 只匹配界面消息：用户提问、助手的 `text` 部分、工具调用 `input.sql`；思考过程、报错和记录里的 `model` 部分都不匹配、不返回。搜索词按字面匹配（转义正则特殊字符），不区分大小写。
- 每个对话只给一个片段：取消息里的第一处命中；只有标题命中时 `matchedIn: 'title'`、没有片段。界面用文本节点 + `<mark>` 拼接高亮，没有用 `dangerouslySetInnerHTML`。
- 重命名：记录新增可选字段 `titleEdited`，`save` 遇到它时保留原标题；`saveModel` 也透传该字段。重命名不改 `updatedAt`，列表顺序不变；空标题报错；沿用 120 字符上限。旧记录没有该字段，行为不变。
- 导出拼装是纯函数 `src/shared/chatExport.ts`：标题、开始/最后更新时间；「## 提问」「## 回答」分节；工具调用写「#### 工具：中文名（工具名）」+ SQL 代码块（非 SQL 工具写 JSON 参数）+「结果：成功/失败 · 摘要」+ 最多 50 行的表格（超出、执行时截断、无数据行会注明）；单元格转义 `\`、`|`，换行改 `<br>`，`null` 写 `NULL`；代码块按内容里最长的反引号串加长围栏；思考过程默认不导出（`includeThinking` 选项保留给测试/将来）。写文件走 `api.ui.saveFile`。
- 清空：`AiService.forgetAll()` 对内存中每个对话标记 `deleted` 并 `reset`（中止 + 释放 agent/MCP），再 `ConversationStore.clear()` 删除目录下所有合法标识的 `.json` / `.json.tmp`。界面 `clearAll` 先切到新的空对话再调接口，旧对话停止时的事件因对话标识不同被忽略，不会写回。

## 修改内容

- `src/shared/types.ts`：`ConversationMeta.titleEdited?`、`ConversationSearchHit`
- `src/shared/api.ts` / `src/preload/index.ts` / `src/main/ipc.ts`：`searchConversations`、`renameConversation`、`clearConversations`
- `src/main/ai/history.ts`：`search`、`rename`、`clear`，`save`/`saveModel` 保留手动标题
- `src/main/ai/service.ts`：`forgetAll`
- `src/shared/chatExport.ts`（新增）：Markdown 拼装与默认文件名
- `src/renderer/src/chat.ts`：`autoTitle`、`rename`、`clearAll`
- `src/renderer/src/components/AiPanel.tsx`：历史下拉的搜索框与高亮结果、每项的重命名/导出按钮、面板头部「导出当前对话为 Markdown」
- `src/renderer/src/components/SettingsDialog.tsx`：通用页「清空全部对话记录」（`confirm({ danger: true })`）
- `src/renderer/src/styles.css`：搜索框、片段、高亮样式
- 测试：`tests/history.test.ts`（搜索、片段与上限、重命名、清空）、`tests/chatExport.test.ts`（新增）、`tests/ai.test.ts`（`forgetAll` 中止进行中的回答且不写回）
- `e2e/smoke-history.mjs`：搜索并打开更早的对话、重命名后续聊标题不变、导出当前对话并检查文件、设置里清空；删除按钮选择器改为按 title 精确定位
- `README.md`：AI 助手与「对话记录只保存在本机」两段

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 12 个文件通过、1 个跳过；214 通过 / 1 跳过（既有）
- `npx electron-vite build && node e2e/smoke-history.mjs` → 通过

## 风险与遗留项

- 搜索是逐文件同步读，200 个大记录时主进程会短暂阻塞；目前规模可接受，记录量变大后再考虑索引。
- 清空与保存的先后：经评审分析不存在竞态——同一渲染进程的 IPC 按发出顺序处理，`conversations.save()` 是同步的，清空前发出的保存必定先于清空被处理；`clearAll` 同步换掉对话标识后不会再发新的保存；主进程里被中止的回答受 `deleted` 标记保护不会写回。

## 测试与评审结果（主控补充）

- 流程：轻量流程；一轮实现。
- 评审（含执行验收命令）：APPROVE。typecheck 通过；vitest 214 通过、1 个既有跳过（chatExport 4、history 9、ai 18）；build 成功；`e2e/smoke-history.mjs` 通过；回归 `smoke-annotations`、`smoke-snippets` 通过。
- 遗留的 LOW 项（未修，并入 E02-06 处理）：
  - `clearAll` 在接口失败时历史列表已被清空、按钮被禁用，需在失败时重新拉取列表；
  - 搜索片段和导出文件名按 UTF-16 码元截断，可能切在 emoji 代理对中间；文件名没有去掉开头的点；
  - 导出时用户提问原文直接拼进 Markdown，未闭合的代码围栏会吞掉后面的分节。
- 未验证：导出的 Markdown 没有在真实渲染器里看过效果；历史项三个按钮的误触和窄窗口布局只做了代码层面的评审。
