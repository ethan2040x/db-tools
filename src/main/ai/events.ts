import type { AiEvent, AiUsage } from '@shared/types'

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** 向界面推送某个对话的事件（conversationId 由调用方补上） */
export type ChatEmit = (e: DistributiveOmit<AiEvent, 'conversationId'>) => void

/** Agent 后端一轮对话的结果 */
export interface AgentTurnResult {
  /** agent 侧的会话标识，下一轮用它续接上下文 */
  sessionId?: string
  usage?: AiUsage
  stopReason: string | null
}

/** 可以直接展示给用户的 agent 错误 */
export class AgentError extends Error {}
