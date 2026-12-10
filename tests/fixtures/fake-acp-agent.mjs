// 模拟的 ACP agent（代替 agy acp），只用于测试：不联网、不调用任何模型。
// 环境变量：
//   FAKE_ACP_LOG          收到的每个请求按行追加写入这个文件（JSON）
//   FAKE_ACP_NO_THOUGHT=1 会话配置项里不提供 thought_level（模拟不支持设置强度的 agent）
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const LEVELS = ['low', 'medium', 'high']
const MODELS = [
  { modelId: 'fake-model-a', name: 'Fake Model A' },
  { modelId: 'fake-model-b', name: 'Fake Model B' }
]
let model = MODELS[0].modelId
let thought = 'high'

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const configOptions = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
  ...(process.env.FAKE_ACP_NO_THOUGHT
    ? []
    : [{ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: thought, options: LEVELS.map((v) => ({ value: v, name: v })) }])
]

createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.method === undefined) return
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ method: m.method, params: m.params }) + '\n')
  const p = m.params ?? {}
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, agentInfo: { name: 'fake', version: '0' } } })
    case 'session/new':
      return send({ id: m.id, result: { sessionId: 'fake-session', models: { availableModels: MODELS, currentModelId: model }, configOptions: configOptions() } })
    case 'session/set_model':
      if (!MODELS.some((x) => x.modelId === p.modelId)) return send({ id: m.id, error: { code: -32602, message: `unknown model ${p.modelId}` } })
      model = p.modelId
      return send({ id: m.id, result: {} })
    case 'session/set_config_option': {
      const opt = configOptions().find((o) => o.id === p.configId)
      if (!opt || !opt.options.some((o) => o.value === p.value)) {
        return send({ id: m.id, error: { code: -32602, message: `Thinking level "${p.value}" is not offered` } })
      }
      if (p.configId === 'thought_level') thought = p.value
      return send({ id: m.id, result: { configOptions: configOptions() } })
    }
    case 'session/prompt':
      send({
        method: 'session/update',
        params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FAKE_REPLY model=${model} thought=${thought}` } } }
      })
      return send({ id: m.id, result: { stopReason: 'end_turn' } })
    case 'session/cancel':
      return
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'not supported' } })
  }
})
