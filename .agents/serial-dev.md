# serial-dev 项目配置

## 仓库

- 工作区根目录是 Git 仓库，单仓：`.`
- 主分支：`main`

## 任务与进度

- 任务卡：`task/<Epic>/<Task ID>*.md`
- 任务索引（状态来源）：`task/<Epic>/README.md` 中的「状态」列
- 状态取值：未开始 / 进行中 / 已完成 / 有遗留 / 阻塞 / 失败
- 进度快照：`process.md` 顶部「当前快照」
- 快照写回格式：卡启动时在顶部插入「进行中」记录，结束时改写为最终状态

## 规则与文档

- 项目规则：`.agents/serial-dev.md` 本文件「项目约定」一节、`README.md`
- Decision Log：`docs/adr/decision-log.md`
- 开发日志目录：`docs/development/log/`

## 项目约定（所有角色必读）

- 所有面向用户的文字、代码注释、提交信息、回报一律用中文；代码标识符、命令、报错原文保持原样。
- 技术栈：Electron + electron-vite + React + zustand + TypeScript；主进程在 `src/main`，界面在 `src/renderer/src`，共享类型在 `src/shared`。
- 新增一个主进程能力的固定路径：`src/shared/types.ts`（类型）→ `src/shared/api.ts`（`DbToolsApi`）→ `src/preload/index.ts` → `src/main/ipc.ts`（`handle(...)`）→ 界面通过 `src/renderer/src/lib/api.ts` 的 `api` 调用。
- 本机持久化统一放在应用数据目录：小配置走 `src/main/store.ts` 的 `AppStore`（JSON 文件，临时文件 + rename，权限 600）；密码类用 `SecretCodec` 加密，绝不把明文密码发给界面。
- AI 只能读、不能写：任何由 AI 产生的写操作只能以 SQL 文本交给用户确认后执行，不得新增让模型直接写库的通道。
- 界面沿用 `src/renderer/src/styles.css` 里已有的类名和 CSS 变量（`.btn`、`.icon-btn`、`.modal`、`.form-row`、`--ai` 等），不引入 UI 组件库；图标用 `lucide-react`。
- 不新增依赖，除非任务卡写明允许。
- 测试：单元测试用 vitest（`tests/*.test.ts`）；界面流程用 Playwright 驱动真实 Electron 的脚本（参照 `e2e/smoke-history.mjs`：独立的 `DBTOOLS_USER_DATA`、本地模拟 Messages API、SQLite 示例库 `scripts/make-sample-sqlite.mjs`，不依赖 docker）。
- 功能完成后同步更新 `README.md` 对应段落。

## 共享闸门

- `src/main/store.ts` 中已保存数据的格式（connections.json / settings.json）：只能做向后兼容的新增字段
- `package.json` / `package-lock.json`（依赖变更）

以下文件多张卡都会改，但不算闸门，改动时只追加、不重排即可：`src/shared/types.ts`、`src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`。

## 验证

- 类型检查：`npm run typecheck`
- 单元与集成测试：`npx vitest run`（docker 示例库 MySQL 13306 / PostgreSQL 15432 / ES 19200 / Redis 16379 已在本机运行；Doris 未运行，相关用例会自动跳过）
- 构建：`npx electron-vite build`
- 界面流程：`node e2e/<脚本>.mjs`（需先构建）；`e2e/smoke.mjs` 等依赖 docker 的旧脚本只在任务卡要求时运行
- 已知存量：`tests/agent.e2e.test.ts` 有 1 个默认跳过的用例

## 并行（worktree）

- 允许并行：否

## 提交

- 每张卡验收并写回后做一次本地提交，只含本卡文件，不 push
- 提交信息：中文，前缀 `feat(E02-NN):`，末尾附 `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`
