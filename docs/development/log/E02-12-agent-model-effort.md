# E02-12 Agent 的模型与推理强度选择

## 目标

接入本机 agent 时，模型从该 agent 的候选里直接选（另有「默认」「自定义」），推理强度按 agent 单独配置；顺带处理 E02-09 评审遗留的三项。

## 关键决策

- 数据：`AgentSettings` 新增 `effort: string`，空字符串表示不向 agent 传强度参数；默认设置里三个 agent 都是 `''`。旧 `settings.json` 没有这一项时由 `mergeAgents` 用默认值补齐，不迁移。全局 `ai.effort` 保留，只给 API 后端用（Claude Code、Codex 不再读它）。
- 候选项放在 `src/shared/types.ts`：`AGENT_MODEL_OPTIONS`、`AGENT_EFFORT_OPTIONS`（与 `AGENT_OPTIONS` 并列，`AGENT_MODEL_OPTIONS` 放在 `MODEL_OPTIONS` 之后以便复用它）。
- Antigravity 能设置强度：ACP 建会话返回的 `configOptions` 里有 `category: "thought_level"` 的选项，用 `session/set_config_option` 设置（先 `set_model` 再设强度，因为 agy 的模型 id 带强度后缀，以单独设置的强度为准）。所以三个 agent 都显示强度一项；界面仍保留「档位列表为空就不显示」的分支。
- Antigravity 的动态模型列表只保存在主进程内存里（`AiService.agentModels()`，新增 IPC `ai:agentModels`），对话或内联生成建过一次 ACP 会话后，设置页改用它返回的 `availableModels`；重启应用后回到内置列表。没有写进 settings.json，避免改动共享闸门的格式。
- 会话重开签名 `acpKeyOf(cfg)` 显式包含路径、模型、强度和代理。
- 内联生成 `stop_reason === 'max_tokens'`（只改 API 后端的内联路径）：抛出「输出被截断：…」走现有的 `error` 事件。四个使用方（⌘K、AI 生成备注、导入草稿、测试数据）都已处理 `error` 事件并显示消息，不需要改事件类型；已经流式显示的半截文本仍留在各自的预览里。
- 测试数据本地校验：在 `src/shared/sql.ts` 新增 `endsInsideQuote`（在文本后补 `\n;` 再用同一个 `scanSpecial` 扫描，看最后一个字符串 / 引号标识符 / 块注释是否吞掉了补上的内容），复用现有词法规则，覆盖 MySQL 反斜杠转义、PostgreSQL `$$`；括号按每条语句的 `(` / `)` 计数。
- 外键键值：不再截断加「…」，有值超过 200 字符的整组跳过，并在提示词里注明跳过了几组、不要使用。

## 候选项的本机核实

| agent | 本机版本 | 强度档位 | 核实方式 | 模型候选 | 核实方式 |
| --- | --- | --- | --- | --- | --- |
| Claude Code | claude-agent-sdk 0.3.337 | low / medium / high / xhigh / max | `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`：`export declare type EffortLevel = 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'`，`Options.effort?: EffortLevel`；用例里用 `Record<EffortLevel, true>` 让 SDK 类型变化时编译失败 | `MODEL_OPTIONS` 的同一批 id | 直接复用 `MODEL_OPTIONS` |
| Codex | codex-cli 0.169.0（`~/.local/bin/codex`） | low / medium / high / xhigh / max | `codex exec --help`（确认 `-c key=value` 按 TOML 解析）；codex 二进制里 serde 枚举字符串为 `none minimal low medium high xhigh max ultra persistent`；本机模型目录缓存 `~/.codex/models_cache.json` 里两个可见模型（`visibility: list`）的 `supported_reasoning_levels` 都是 low…max。取「CLI 接受 ∩ 可见模型都支持」 | gpt-6-luna、gpt-5.6-luna | 同一个 `models_cache.json` 里 `visibility: list` 的模型（缓存的 `client_version` 是 略新于已安装版本的版本（缓存会随 codex 刷新），略新于已安装的 0.169.0） |
| Antigravity | agy 1.5.28（`~/.gemini/bin/agy`） | low / medium / high / xhigh | `agy --help`（CLI 有 `--effort none\|low\|medium\|high\|xhigh\|max`，但 `agy acp --help` 没有）；在临时目录里启动 `agy acp --sandbox`，只发 `initialize`、`session/new`、`session/set_config_option`、`session/set_model`（没有发 `session/prompt`，没有对话）：`thought_level` 的选项是 low / medium / high / xhigh；换成 Claude Opus 5.5 后只有 low / medium / high，设 xhigh 返回 `Thinking level "xhigh" is not offered for model "Claude Opus 5.5"`；设不存在的值返回 -32602 | 5 个内置（gemini-4-neon-high、gemini-4-carbon-medium、gemini-4-hydrogen-medium、claude-opus-5-5-medium、claude-sonnet-5-5-medium），建会话后改用实际返回的列表 | 同一次 `session/new` 返回的 `models.availableModels`（共 20 个） |

Codex 的 `none` / `minimal` / `ultra` / `persistent` 虽然 CLI 能解析，但可见模型的目录里没有，所以不列出。

## 修改内容

- `src/shared/types.ts`：`AgentSettings.effort`、`AgentChoice`、`AGENT_EFFORT_OPTIONS`、`AGENT_MODEL_OPTIONS`。
- `src/shared/api.ts` / `src/preload/index.ts` / `src/main/ipc.ts`：`ai.agentModels()`。
- `src/main/store.ts`：默认设置加 `effort: ''`。
- `src/main/ai/agent-claude.ts`：`baseOptions` 导出，`effort` 取 `agents.claude.effort`，空则 `undefined`。
- `src/main/ai/agent-codex.ts`：抽出并导出 `codexArgs`，强度为空不加 `model_reasoning_effort`。
- `src/main/ai/agent-acp.ts`：`AcpLaunch.effort`、`availableModels`，按 `thought_level` 配置项设置强度。
- `src/main/ai/service.ts`：`acpKeyOf`、`startAcp`（记录动态模型）、`agentModels()`、内联生成 `max_tokens` 提示。
- `src/renderer/src/components/SettingsDialog.tsx`：agent 模型改为下拉 + 「自定义」；思考深度在 agent 后端下显示当前 agent 的档位（含「默认」），API 后端保持三档。
- `src/renderer/src/components/TestDataDialog.tsx`：内联事件改用函数式更新。
- `src/shared/sql.ts`（`endsInsideQuote`）、`src/shared/testData.ts`（截断检查）、`src/main/ai/testData.ts`（外键键值整组跳过）。
- 测试：新增 `tests/agentSettings.test.ts`、`tests/fixtures/fake-acp-agent.mjs`（模拟 ACP agent，不联网）、`e2e/smoke-agent-settings.mjs`；`tests/ai.test.ts`、`tests/testData.test.ts` 补用例；四个测试文件里的 `agents` 字面量补 `effort`（`tests/agent.e2e.test.ts` 设为 `'low'`，保持原来用全局 low 的意图）。
- `README.md`：配置 AI、AI 生成测试数据、测试、Agent 接入几段。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 22 个文件通过、1 个跳过；516 通过、1 跳过（既有的 agent.e2e）
- `npx electron-vite build` → 成功
- `node e2e/smoke-agent-settings.mjs` → 通过
- 回归：`node e2e/smoke-testdata.mjs`、`node e2e/smoke-history.mjs`、`node e2e/smoke-annotations.mjs`、`node e2e/smoke-import.mjs` → 均通过

## 风险与遗留项

- 三个 agent 都能设置强度，任务卡验收里「不支持强度的 agent 不显示强度一项」没有实际对象可在界面上验证；隐藏逻辑只是代码里的条件渲染，ACP 侧「agent 不提供 thought_level」时的报错有用例覆盖。
- 模型和档位是按本机当前安装的版本核实的：Codex 的模型目录会随账号和版本变化，Antigravity 的模型 id 带强度后缀、xhigh 只有部分模型提供，以后升级后可能需要更新静态列表。
- Antigravity 的动态模型列表只在内存里，重启应用后要再建一次会话才会出现。
- Antigravity 选了当前模型不提供的档位（例如 Claude Opus 5.5 + xhigh）时，发消息才会报错（错误里带 agy 的原文），设置页不会提前拦截。

## 测试与评审结果（主控补充）

- 流程：轻量流程；一轮实现。
- 评审（含执行验收命令）：APPROVE。typecheck 通过；vitest 516 通过、1 个既有跳过（agentSettings 13、testData 17、ai 23）；build 成功；`smoke-agent-settings`、`smoke-testdata`、`smoke-history`、`smoke-annotations`、`smoke-import` 通过。评审确认 `src/shared/sql.ts` 本卡只新增了导出函数 `endsInsideQuote`，已有的只读检查函数没有改动；Codex 参数逐项独立传给 `spawn`，没有注入风险。
- 遗留的 LOW 项（未修）：主进程不校验 `agents.<kind>.effort` 的类型与取值（与既有的 model、path 字段同一模式，手工改坏 settings.json 时会报 `trim is not a function`）；Antigravity 首次就填错模型时动态模型列表不会被记录；某个外键的全部键值都超过 200 字符时提示词里是空列表而没有额外提示。
- 未验证：没有对任何 agent 发起真实对话，「模型确实按所选强度运行」只在协议和启动参数层面验证；Antigravity 的 `thought_level` 由实现方在本机核实，评审没有重跑；Codex 的 `max` 档位依据二进制里的枚举和模型目录缓存，没有实际调用。
