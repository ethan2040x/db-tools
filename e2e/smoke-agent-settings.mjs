// 端到端验证「agent 的模型与推理强度选择」：node e2e/smoke-agent-settings.mjs（需先 npx electron-vite build；不依赖 docker 示例库）
// Antigravity 用模拟的 ACP 进程（tests/fixtures/fake-acp-agent.mjs）代替，不联网、不调用任何真实模型。
import { _electron as electron } from 'playwright'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'dbtools-e2e-agent-settings-'))
const userData = join(tmp, 'userData')
const acpLog = join(tmp, 'acp.log')
const fakeAgy = join(tmp, 'fake-agy')
writeFileSync(fakeAgy, `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'tests/fixtures/fake-acp-agent.mjs')}" "$@"\n`)
chmodSync(fakeAgy, 0o755)

const errors = []
async function launch() {
  const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DBTOOLS_USER_DATA: userData, FAKE_ACP_LOG: acpLog } })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await win.waitForSelector('.titlebar')
  return { app, win }
}
const step = (s) => console.log('▶', s)
const check = (ok, msg) => {
  if (!ok) throw new Error(msg)
}
const eq = (a, b, msg) => check(JSON.stringify(a) === JSON.stringify(b), `${msg}：实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}`)

const row = (win, label) => win.locator(`.modal .form-row:has(> label:text-is("${label}"))`)
const openSettings = async (win) => {
  await win.click('.titlebar .icon-btn[title^="设置"]')
  await win.waitForSelector('.modal')
}
const save = async (win) => {
  await win.click('.modal-foot button:text("保存")')
  await win.waitForSelector('.modal', { state: 'detached' })
}
const chooseAgent = (win, id) => row(win, 'Agent').locator('select').selectOption(id)
const modelOptions = (win) => win.locator('[data-testid="agent-model-select"] option').evaluateAll((os) => os.map((o) => o.value))
const effortLabels = (win) => win.locator('[data-testid="effort-options"] button').allTextContents()
const effortOn = (win) => win.locator('[data-testid="effort-options"] button.on').allTextContents()

let { app, win } = await launch()
try {
  step('切到「本机 Agent」：Claude Code 的模型候选和强度档位')
  await openSettings(win)
  await win.click('.modal .segmented button:text("本机 Agent")')
  await chooseAgent(win, 'claude')
  eq(await modelOptions(win), ['', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], 'Claude Code 的模型候选')
  eq(await effortLabels(win), ['默认', '低', '中', '高', '很高', '最高'], 'Claude Code 的强度档位')
  eq(await effortOn(win), ['默认'], '没设置过强度时显示「默认」')

  step('切换 agent：选项随之变化')
  await chooseAgent(win, 'codex')
  eq(await modelOptions(win), ['', 'gpt-6-luna', 'gpt-5.6-luna'], 'Codex 的模型候选')
  eq(await effortLabels(win), ['默认', '低', '中', '高', '很高', '最高'], 'Codex 的强度档位')
  await chooseAgent(win, 'agy')
  const agyStatic = await modelOptions(win)
  check(agyStatic.length > 1 && agyStatic[0] === '' && agyStatic.includes('gemini-4-neon-high'), `Antigravity 的内置模型候选不对：${agyStatic}`)
  eq(await effortLabels(win), ['默认', '低', '中', '高', '很高'], 'Antigravity 的强度档位')
  check(await win.locator('.modal .hint:has-text("建过一次会话后")').count(), '还没建过会话时应提示是内置列表')

  step('各 agent 分别设置：Claude 选模型 + 最高；Codex 自定义模型 + 很高；Antigravity 用模拟进程 + 低')
  await chooseAgent(win, 'claude')
  await win.locator('[data-testid="agent-model-select"]').selectOption('claude-sonnet-5-5')
  await win.click('[data-testid="effort-options"] button:text-is("最高")')
  await chooseAgent(win, 'codex')
  await win.check('[data-testid="agent-model-custom"]')
  await win.fill('[data-testid="agent-model-input"]', 'my-org/custom-model-01')
  await win.click('[data-testid="effort-options"] button:text-is("很高")')
  await chooseAgent(win, 'agy')
  await row(win, '可执行文件').locator('input').fill(fakeAgy)
  await win.click('[data-testid="effort-options"] button:text-is("低")')
  await save(win)

  const saved = JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).ai
  eq(saved.agents.claude, { path: '', model: 'claude-sonnet-5-5', effort: 'max' }, '保存后的 Claude Code 设置')
  eq(saved.agents.codex, { path: '', model: 'my-org/custom-model-01', effort: 'xhigh' }, '保存后的 Codex 设置')
  eq(saved.agents.agy, { path: fakeAgy, model: '', effort: 'low' }, '保存后的 Antigravity 设置')
  eq(saved.effort, 'medium', '全局 ai.effort 不受 agent 强度影响')

  step('重启后重开设置：值都还在')
  await app.close()
  ;({ app, win } = await launch())
  await openSettings(win)
  eq(await row(win, '接入方式').locator('.segmented button.on').textContent(), '本机 Agent', '接入方式')
  eq(await row(win, 'Agent').locator('select').inputValue(), 'agy', '当前 agent')
  eq(await effortOn(win), ['低'], 'Antigravity 的强度')
  await chooseAgent(win, 'codex')
  check(await win.isChecked('[data-testid="agent-model-custom"]'), 'Codex 的「自定义」应保持勾选')
  eq(await win.inputValue('[data-testid="agent-model-input"]'), 'my-org/custom-model-01', 'Codex 的自定义模型')
  eq(await effortOn(win), ['很高'], 'Codex 的强度')
  await chooseAgent(win, 'claude')
  eq(await win.locator('[data-testid="agent-model-select"]').inputValue(), 'claude-sonnet-5-5', 'Claude Code 的模型')
  eq(await effortOn(win), ['最高'], 'Claude Code 的强度')

  step('API 后端下思考深度仍是原来的三档')
  await win.click('.modal .segmented button:text("API Key")')
  eq(await effortLabels(win), ['快速', '均衡', '深入'], 'API 后端的思考深度')
  await win.click('.modal-foot button:text("取消")')
  await win.waitForSelector('.modal', { state: 'detached' })

  step('和 Antigravity（模拟进程）建一次会话：模型列表改用它返回的可用模型，强度通过 thought_level 设置')
  if (!(await win.locator('.ai-panel').count())) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', 'toggle-ai'))
    await win.waitForSelector('.ai-panel')
  }
  await win.fill('.ai-input textarea', '你好')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.ai-msg-assistant:has-text("FAKE_REPLY model=fake-model-a thought=low")')
  const reqs = existsSync(acpLog) ? readFileSync(acpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  const setOpt = reqs.find((r) => r.method === 'session/set_config_option')
  eq(setOpt?.params?.configId, 'thought_level', '设置强度用的会话配置项')
  eq(setOpt?.params?.value, 'low', '传给 Antigravity 的强度')
  await openSettings(win)
  await chooseAgent(win, 'agy')
  eq(await modelOptions(win), ['', 'fake-model-a', 'fake-model-b'], '建过会话后 Antigravity 的模型候选')
  check(await win.locator('.modal .hint:has-text("列表来自 Antigravity")').count(), '应提示列表来自 Antigravity')
  await win.locator('[data-testid="agent-model-select"]').selectOption('fake-model-b')
  await save(win)
  eq(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).ai.agents.agy.model, 'fake-model-b', '选中 agent 返回的模型并保存')

  // 三个 agent 都能设置强度（Antigravity 已核实可通过 ACP 的 thought_level 设置），没有需要隐藏强度一项的 agent；
  // 隐藏逻辑（AGENT_EFFORT_OPTIONS 为空时不渲染）由 SettingsDialog 的条件渲染保证
  check(errors.length === 0, `界面报错：${errors.join('\n')}`)
  console.log('✅ agent 的模型与推理强度设置：全部通过')
} finally {
  await app.close()
}
