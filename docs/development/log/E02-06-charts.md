# E02-06 查询结果一键出图

## 目标

查询页结果区和 AI 面板的工具结果卡片可以在表格和图表之间切换（折线 / 柱状 / 饼图，SVG 手写），图表可以导出 PNG、复制到剪贴板；系统提示告诉模型客户端能出图。同时处理 E02-04、E02-05 评审留下的问题。

## 关键决策

- 推断与刻度计算是纯函数，放在 `src/shared/chart.ts`；`ResultChart` 只负责渲染和交互（主控裁决）。
- X 轴选择：时间列 → 第一个文本列 → （没有这两种列且数值列至少两个时）第一列数值列 → 行号。任务卡只写了前两条；后两条是兜底，让 `SELECT status, COUNT(*)`（status 为整数）、`SELECT amount FROM t` 这类结果也能出图。
- 列类型名含 date / time 的列一律当时间列（即使值看起来像数字），不会被当成序列。布尔值当文本。
- 饼图不满足条件（多个序列、类别超过 8 个、有负数、没有正数）时按钮置灰并在提示里写明原因；如果已经选了饼图又改了序列导致不满足，自动退回柱状图并注明。
- 用户改过的配置只对当前这个结果集有效，结果换了就回到自动推断。表格 / 图表的选择是组件状态，不持久化。
- 剪贴板：本项目的 Electron 45 剪贴板改成了 W3C 风格的异步接口，**已经没有 `clipboard.writeImage`**。主进程改用 `clipboard.write([new ClipboardItem({ 'image/png': Blob })])`，写入前先用 `nativeImage.createFromBuffer` 确认是有效图片。这偏离了最初裁决里的 `clipboard.writeImage`，主控核实后已接受。
- 二进制保存新增 `ui:saveBinaryFile`：路径只来自保存对话框，不加入 `writablePaths`（之后不能再写同一路径）；`ui:saveBinaryFile` 和 `ui:copyImage` 只接受非空 `Uint8Array`，且不超过 50 MB。
- 导出 PNG：克隆 SVG，按原元素的计算样式把颜色、字体写到克隆上（CSS 变量在独立图片里不生效），去掉悬停层，再 SVG → Image → canvas，2 倍像素密度，先用 `--bg` 铺底所以不透明。
- 序列色是固定的 8 种中等明度色（蓝、琥珀、绿、红、紫、青、粉、黄绿），浅色和深色背景下都看得清，相邻两色色相差得开；图例和悬停提示都写出序列名和数值，不只靠颜色区分。
- 收藏面板「工具栏横向滚动就关闭」：只在滚动位置和打开时不同才关闭。Playwright（以及可能的聚焦滚动）先把按钮滚进视野，滚动事件在面板挂载后才到，如果收到事件就关，面板会一打开就消失。
- 修复轮（评审 APPROVE 后主控的裁决）：
  - `niceTicks`：最大值和最小值只差浮点误差时（`max - min <= max(|max|, |min|) * 1e-12`）按相等处理；入口检查 `Number.isFinite(max - min)`，跨度溢出时和非有限值一样退回 `[0, 1]`。刻度改成「整数 × 步长再取 12 位有效数字」，不再累加误差，也不受 `toFixed` 小数位上限的影响。
  - 刻度标签：步长小于 1e-6 或数值 ≥ 1e15 时用科学计数法；新增 `formatTicks`，一组标签有重复时依次退到定点全写、逐步加精度的科学计数法，保证相邻刻度可区分（也覆盖了「万 / 亿」缩写在小步长下重复的情况）。
  - 悬停提示框靠近底部时上移，`top` 限制在图表区高度减提示框高度以内（布局后按实际高度调整）。
  - 导出 PNG 前把序列化结果里 XML 不允许的控制字符换成 U+FFFD（纯函数 `xmlSafeText`，放在 `@shared/chart`）。
  - `checkBinary` 抽到 `src/main/binary.ts`，补单元测试。
  - 不做：悬停时整图重渲染的优化、前导零字符串（如 `007`）的识别，记在下方遗留项。
- `tests/chatStore.test.ts` 用变量路径动态导入 `src/renderer/src/chat.ts`：界面代码依赖 DOM 类型（`window`），直接导入会让主进程那套 tsconfig 的类型检查失败。

## 修改内容

- 出图
  - `src/shared/chart.ts`（新）：`toNumber` / `isTemporalValue` / `analyzeColumns` / `inferChartConfig` / `buildChartData` / `niceTicks` / `formatTick` / `sampleLabelIndexes`，以及上限常量（500 行、8 个序列、饼图 8 个类别）。
  - `src/renderer/src/components/ResultChart.tsx`（新）：控制条（类型、X 轴、序列、导出、复制）、折线（缺失点断开，点多时只画孤立点和悬停点）、并列柱状、饼图（侧边或下方图例，带百分比）、悬停提示、`chartPng`。
  - `src/renderer/src/tabs/QueryTab.tsx`：结果区的「表格 / 图表 /（ES）JSON」合并成一组切换。
  - `src/renderer/src/components/AiPanel.tsx`：`ToolCard` 加「表格 / 图表」切换。
  - `src/renderer/src/styles.css`：图表相关样式。
  - `src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`：`ui.saveBinaryFile`、`ui.copyImage`；二进制校验在 `src/main/binary.ts`（修复轮抽出）。
  - `src/main/ai/prompts.ts`：对话系统提示加一条出图说明。
- E02-04 遗留
  - `src/renderer/src/components/QueryLibrary.tsx`：表单里按 Esc 阻止事件继续传到 window，只关表单；工具栏横向滚动时关面板；面板 `maxHeight = min(420, 视口剩余高度)`。
  - `src/main/store.ts` + `src/shared/snippets.ts`：`saveSnippet` 入口先检查参数是对象；新增 `checkSnippetBinding`，`connectionId` / `database` 只能是字符串 / null / undefined，上限 `MAX_SNIPPET_BINDING = 200`；在改任何数据之前校验。
- E02-05 遗留
  - `src/renderer/src/chat.ts`：`clearAll` 接口失败时重新拉取历史列表，再把原错误抛给调用方（设置页照常提示）。
  - `src/main/ai/history.ts`：`snippetAround` 起点落在低位代理上时前移一位、终点前一位是高位代理时后移一位。
  - `src/shared/chatExport.ts`：`markdownFileName` 按码点截断、去掉开头的点；新增 `closeOpenFence`，导出用户提问时补上未闭合的 ``` / ~~~ 围栏。
- 测试与文档
  - `tests/chart.test.ts`（新，修复轮后 25 条）、`tests/binary.test.ts`（新，3 条）、`tests/chatStore.test.ts`（新，3 条），`tests/snippets.test.ts`、`tests/chatExport.test.ts`、`tests/history.test.ts` 补用例。
  - `e2e/smoke-charts.mjs`（新）；`e2e/smoke-snippets.mjs` 补选区收藏、删除原连接后双击打开，以及面板的 Esc、限高、滚动关闭。
  - `README.md`：功能里加「查询结果出图」，测试里加 `smoke-charts.mjs`。

## 验证（命令与结果）

- `npm run typecheck` → 通过
- `npx vitest run` → 14 个文件通过、1 个跳过；241 条通过、1 条跳过（既有）
- `npx electron-vite build` → 成功
- 修复轮后重跑以上四项全部通过；`smoke-charts.mjs` 增加了「靠近底部悬停时提示框不被裁掉」和「类别名含控制字符时仍能导出 PNG」两步
- `node e2e/smoke-charts.mjs` → 通过（另用 `CHARTS_SHOTS=<目录>` 截图人工看过浅色柱状 + 提示、饼图、深色主题、导出的 PNG、AI 面板图表）
- `node e2e/smoke-snippets.mjs` → 通过
- `node e2e/smoke-history.mjs` → 通过（回归：清空、导出 Markdown）

## 风险与遗留项

- `smoke-charts.mjs` 的复制步骤会覆盖本机系统剪贴板。
- 深色主题的导出用 Playwright 的 `emulateMedia` 模拟：Playwright 接管了页面的 `prefers-color-scheme`，在测试里改 `nativeTheme.themeSource` 不起作用。
- 文字宽度是估算的（中日韩字符按一个字号，其余按 0.62 个字号），字体特别宽时图例和轴标签可能略挤。
- 悬停时整张图跟着重渲染（结果有 500 行、8 个序列时会多画一些元素），暂未优化。
- 前导零的字符串（如邮编 `007`）会被识别成数值；不做特殊处理。
- 数据同时含 ±1.7e308 这类极端值时，坐标轴退回 `[0, 1]`，图形会超出绘图区（只保证不出现 NaN）。
- 收藏的 `id` 字段没有类型校验（本卡没要求）；不是字符串时只会找不到记录并报错，不会写坏数据。

## 测试与评审结果（主控补充）

- 流程：轻量流程；两轮实现（首轮 + 一轮修复）。
- 评审（含执行验收命令）：APPROVE。核实了 Electron 45.7.0 没有 `clipboard.writeImage`，改用 `clipboard.write` 的偏离成立。提出 1 个 MEDIUM（浮点误差下刻度退化）和若干 LOW，除两项记为遗留外均在修复轮修掉。
- 修复轮后主控复跑：typecheck 通过；vitest 249 通过、1 个既有跳过；build 成功；`smoke-charts`、`smoke-snippets`、`smoke-history`、`smoke-safety` 通过。
- 未验证：500 行 × 8 序列下悬停的流畅度没有实测；深色主题导出只在 Playwright 的模拟环境里验证；e2e 没有断言 PNG 里确实画出了柱子（只断言了尺寸、背景像素和文件大小）。
