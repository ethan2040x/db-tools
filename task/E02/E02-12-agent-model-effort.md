# E02-12 Agent 的模型与推理强度选择

## 目标

接入 agent 时，能从该 agent 支持的模型和推理强度里直接选，而不是手填模型 ID、三个 agent 共用一个三档强度。

## 现状

- 模型：每个 agent 已有 `agents.<kind>.model`，界面是自由文本框，留空用 agent 默认模型。
- 推理强度：全局一个 `ai.effort`（low / medium / high），API 后端和三个 agent 共用。
- Claude Code、Codex 每轮都把模型和强度传给 agent；Antigravity 只传了模型，强度没有传，界面上的「思考深度」对它不生效。

## 范围

1. 数据：
   - `AgentSettings` 新增 `effort: string`，空字符串表示「默认」，即不向 agent 传强度参数。
   - 全局 `ai.effort` 保留，只给 API 后端用。
   - 旧 `settings.json` 没有 `agents.<kind>.effort` 时按空字符串处理，不做迁移。
2. 每个 agent 的可选项（放在 `src/shared/types.ts`，与 `AGENT_OPTIONS` 并列）：
   - 模型候选列表：内置静态列表，另加「默认（跟随 agent）」和「自定义」两项；自定义时仍是文本框。
   - 强度档位：按 agent 各自给出。Claude Code 以 SDK 的 `EffortLevel`（low / medium / high / xhigh / max）为准；Codex 以本机 codex-cli 实际接受的 `model_reasoning_effort` 取值为准，实现时要对照已安装版本核实，不要凭记忆写。
   - 强度是否可设：agent 不支持时该项为空，界面不显示。
3. Antigravity：
   - 模型列表用建会话时返回的 `availableModels` 覆盖静态列表；还没建过会话时显示静态列表。
   - 核实 ACP 是否能设置强度。能就接上；不能就在界面隐藏强度一项，不留无效开关。
4. 后端传参：
   - Claude Code：`effort` 取 `agents.claude.effort`，为空则不传。
   - Codex：`model_reasoning_effort` 取 `agents.codex.effort`，为空则不加这个 `-c` 参数。
5. 界面（设置 → AI，后端选 agent 时）：
   - 模型改为下拉 + 「自定义」，写法参照 API 后端现有的模型选择。
   - 「思考深度」在 agent 后端下改为显示当前 agent 的档位（含「默认」）；API 后端下保持现在的三档。
6. 对话中途改配置的行为（写进 README）：
   - Claude Code、Codex：下一条消息起生效，对话上下文保留。
   - Antigravity：配置一变就从新会话开始，之前的上下文丢失（现有行为，`effort` 要加进判断是否重开的 key）。

## 不做

- 不在对话面板里加模型 / 强度的快捷切换，只在设置里改。
- 不为 Claude Code、Codex 做动态拉取模型列表。

## 顺带处理（E02-09 评审遗留）

- `src/shared/testData.ts` 的 `checkTestDataSql`：括号未闭合或字符串未结束时报错（模型输出被截断的典型形态），不要显示「校验通过」。`src/main/ai/service.ts` 的内联生成在 `stop_reason === 'max_tokens'` 时给出「输出被截断」的提示（测试数据、备注、导入草稿、⌘K 都适用）。补用例。
- `src/renderer/src/components/TestDataDialog.tsx`：流式 delta 的拼接改用函数式更新，避免同一次渲染前连续两个 delta 丢掉前一个。
- `src/main/ai/testData.ts`：外键键值不要截断后加「…」（模型会把它当成真实键值）；超过 200 字符的键值直接跳过。补用例。

## 验收

- vitest：
  - 旧设置（无 `agents.<kind>.effort`）读出来是「默认」，保存后再读一致；
  - Codex 启动参数：强度为空时不含 `model_reasoning_effort`，有值时含且值正确；模型同理；
  - Claude Code 的 options：强度为空时 `effort` 为 `undefined`，有值时原样传入；
  - 每个 agent 的强度档位列表里没有该 agent 不接受的值。
- `e2e/smoke-agent-settings.mjs`：切换 agent 时模型和强度的选项随之变化；选「自定义」能填任意模型 ID；保存后重开设置值还在；不支持强度的 agent 不显示强度一项。
- 通用验收见 `README.md`。
