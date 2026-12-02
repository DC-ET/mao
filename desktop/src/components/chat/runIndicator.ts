import { normalizeMessageRole, type ChatMessage } from '../../types/chat'

export interface RunIndicatorInput {
  /** 会话正在执行（phase 或 sending） */
  running: boolean
  /** 当前有模型流式输出 */
  streaming: boolean
  messages: ChatMessage[]
  /**
   * 主聊天在拉历史或初始化工作区时，不画工具间隙的三点。
   * 流式输出不受这个开关影响：这组点原先画在气泡里，不看历史加载。
   */
  blockIdleIndicator?: boolean
}

/**
 * 唯一的执行中三点。流式输出和工具间隙共用列表底部这一处，
 * 不再在气泡里另画一套（那套画在文件卡片之前，会和底部这套对调位置）。
 * 工具正在跑时不画：工具行自己有状态。流式输出不受这条限制，和原先气泡内的点一致。
 */
export function shouldShowRunIndicator(input: RunIndicatorInput): boolean {
  if (!input.running) return false
  const last = input.messages[input.messages.length - 1]
  const lastIsAssistant = !!last && normalizeMessageRole(last.role ?? '') === 'assistant'
  if (input.streaming) return lastIsAssistant
  if (input.blockIdleIndicator) return false
  if (!lastIsAssistant) return true
  const hasRunningTool = last?.toolCalls?.some(
    tc => tc.status === 'pending' || tc.status === 'running',
  ) ?? false
  return !hasRunningTool
}
