import type { SessionDispatchSnapshot } from '@mao/contracts'
import { processingResultsText } from '../../utils/sessionDispatch'
import { getToolDisplayName } from '../../utils/toolDisplay'
import type { ChatMessage } from '../../types/chat'

export interface RunIndicatorInput {
  /** 会话正在执行（phase 或 sending） */
  running: boolean
  dispatch?: SessionDispatchSnapshot
  /**
   * 主聊天在拉历史或初始化工作区时隐藏：这两种场景自带整块 loading，
   * 底部再画一条会重复。
   */
  blockIdleIndicator?: boolean
  /** 当前有模型正文流式输出 */
  streaming?: boolean
  /** 当前处于模型思考阶段（thinking 增量） */
  thinking?: boolean
  messages?: ChatMessage[]
  /** 待审批数量，> 0 时状态显示「等待你审批」 */
  pendingApprovals?: number
  /** 待回答提问数量，> 0 时状态显示「等待你回答」 */
  pendingQuestions?: number
  /** 正在压缩历史上下文（compaction_start ~ compaction_end），状态行显示「正在整理上下文」 */
  compacting?: boolean
  /**
   * 会话相位。主执行仍占用、但相位已经终态时，表示回复已结束、执行权还在收尾。
   */
  phase?: string | null
}

/**
 * 执行期间的常驻状态行：running 期间始终渲染（容器固定高度），
 * 不再随「流式 / 工具执行 / 间隙」切换显隐 —— 反复挂载卸载会让列表底部
 * 高度来回变化，吸底跟随下整屏内容跟着上下跳动。
 */
export function shouldShowRunIndicator(input: RunIndicatorInput): boolean {
  const running = input.dispatch ? input.dispatch.mainState !== 'IDLE' : input.running
  return running && !input.blockIdleIndicator
}

export type RunIndicatorKind =
  | 'waiting-answer'
  | 'waiting-approval'
  | 'compacting'
  | 'tool'
  | 'streaming'
  | 'thinking'
  | 'finishing'
  | 'waiting-model'

const KIND_TEXT: Record<Exclude<RunIndicatorKind, 'tool'>, string> = {
  'waiting-answer': '等待你回答…',
  'waiting-approval': '等待你审批…',
  compacting: '正在整理上下文…',
  streaming: '正在回复…',
  thinking: '正在思考…',
  finishing: '正在结束本轮…',
  'waiting-model': '正在等待模型响应…',
}

const TERMINAL_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'])

export interface RunIndicatorStatus {
  kind: RunIndicatorKind
  text: string
}

export type RunIndicatorTone = 'gray' | 'warn'

/**
 * 色彩语义：执行全程（思考/工具/等待模型/回复/等待回答/等待审批）一律中性灰，
 * 安静不抢戏；橙色只留给重试异常 —— 等待态用警示色会把「机器在忙」渲染成「出事了」。
 */
export function runIndicatorTone(_kind: RunIndicatorKind, retrying: boolean): RunIndicatorTone {
  return retrying ? 'warn' : 'gray'
}

/**
 * 状态文案派生，优先级：需要用户动作 > 上下文压缩 > 工具执行 > 模型输出 > 收尾 > 等待模型。
 * 压缩期间模型尚未被调用，不能落到兜底「等待模型响应」；但也不该压过需要用户动作的强状态。
 * 与工具行自带的转圈错开：这里表达的是「整体心跳」，工具跑时点名到具体工具。
 * 相位已终态而执行权未释放时，不再说「等待模型响应」。
 */
export function runIndicatorStatus(input: RunIndicatorInput): RunIndicatorStatus {
  if ((input.pendingQuestions ?? 0) > 0) {
    return { kind: 'waiting-answer', text: KIND_TEXT['waiting-answer'] }
  }
  if ((input.pendingApprovals ?? 0) > 0) {
    return { kind: 'waiting-approval', text: KIND_TEXT['waiting-approval'] }
  }
  if (input.compacting) {
    return { kind: 'compacting', text: KIND_TEXT.compacting }
  }
  const tool = lastActiveTool(input.messages)
  if (input.dispatch?.mainState === 'WAITING_SUBAGENTS' || tool?.name === 'wait_subagents') {
    const count = input.dispatch?.activeChildren
    return { kind: 'tool', text: count ? `正在等待 ${count} 个子代理完成` : '正在等待子代理完成' }
  }
  if (tool) return { kind: 'tool', text: `正在${getToolDisplayName(tool.name, tool.input)}…` }
  if (input.streaming) return { kind: 'streaming', text: KIND_TEXT.streaming }
  if (input.thinking) return { kind: 'thinking', text: KIND_TEXT.thinking }
  if (input.dispatch?.mainState === 'RUNNING' && input.dispatch.queuePausedReason === 'WAKE_RESERVED') {
    return { kind: 'tool', text: processingResultsText }
  }
  if (input.phase != null && TERMINAL_PHASES.has(input.phase)) {
    return { kind: 'finishing', text: KIND_TEXT.finishing }
  }
  return { kind: 'waiting-model', text: KIND_TEXT['waiting-model'] }
}

/** 最后一条消息里正在跑的工具调用（取最后一个），没有则 null */
function lastActiveTool(messages?: ChatMessage[]): { name: string; input?: Record<string, unknown> } | null {
  const last = messages?.[messages.length - 1]
  const active = last?.toolCalls?.filter(tc =>
    (tc.status === 'pending' || tc.status === 'running')
    && !(tc.name === 'ask_user_questions' && tc.status === 'running' && tc.result == null)) ?? []
  const item = active[active.length - 1]
  return item ? { name: item.name, input: item.input } : null
}

/**
 * 剥掉状态文案自带的结尾「…」：省略号由 RunIndicator 末尾的溶解动效点承担，
 * 正文里再留一份静态省略号就成了两套省略号。`title` 仍用原文。
 */
export function stripTrailingEllipsis(text: string): string {
  return text.replace(/…+$/, '')
}
