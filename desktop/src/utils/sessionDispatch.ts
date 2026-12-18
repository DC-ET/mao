import type { SessionDispatchSnapshot } from '@mao/contracts'

type PauseReason = NonNullable<SessionDispatchSnapshot['queuePausedReason']>
export const processingResultsText = '正在处理子代理结果'
const pauseReasons: Record<PauseReason, string> = {
  CHILDREN_ACTIVE: '子代理仍在执行',
  RESULTS_PENDING: '子代理结果待处理',
  WAKE_RESERVED: processingResultsText,
  RECOVERY_REQUIRED: '后台任务中断，请核实已有结果后选择继续或忽略',
  QUEUE_PAUSED: '排队消息已保留，可立即发送或等新一轮正常完成后自动执行',
}

/**
 * 子代理仍在执行、结果未处理、正在消化结果时，排队区不解释原因。
 * 只有需要人工处理，或队列被显式保留时才出横幅。
 */
const silentQueuePauseReasons = new Set<PauseReason>(['CHILDREN_ACTIVE', 'RESULTS_PENDING', 'WAKE_RESERVED'])

/** 暂停只约束旧队列，不代表主执行忙。 */
export function queuePauseText(reason: PauseReason): string {
  if (silentQueuePauseReasons.has(reason)) return ''
  return pauseReasons[reason]
}

/**
 * 主代理终态后是否重拉消息，把单条流式气泡换成可折叠的分步历史。
 * 队列为空就拉。队列里还有消息时，只有主代理已经空闲且队列被暂停（后台子代理、结果未处理等，不会马上自动消费）才拉。
 * 队列即将自动消费时不拉，避免 REST 和刚写入的下一条用户消息竞态。
 */
export function shouldRefetchMessagesAfterTurn(
  queueLength: number,
  snapshot?: SessionDispatchSnapshot | null,
): boolean {
  if (queueLength <= 0) return true
  return snapshot?.mainState === 'IDLE' && snapshot.queuePausedReason != null
}

/** 排队区不展示「等待后台任务及结果处理完成后执行」，与主会话是否空闲无关。 */
export function queuePauseBanner(snapshot?: SessionDispatchSnapshot): string {
  const reason = snapshot?.queuePausedReason
  return reason ? queuePauseText(reason) : ''
}

export function backgroundStatus(snapshot?: SessionDispatchSnapshot): string {
  if (!snapshot || snapshot.mainState !== 'IDLE') return ''
  const { queuePausedReason, unhandledResults, activeChildren } = snapshot
  if (queuePausedReason === 'RECOVERY_REQUIRED' || queuePausedReason === 'WAKE_RESERVED') return pauseReasons[queuePausedReason]
  if (unhandledResults) return `有 ${unhandledResults} 条子代理结果待处理`
  return activeChildren ? `${activeChildren} 个子代理正在后台执行` : ''
}

export function dispatchLabel(snapshot?: SessionDispatchSnapshot): string {
  if (snapshot?.mainState === 'WAITING_SUBAGENTS') return '等待子代理'
  if (snapshot?.queuePausedReason === 'RECOVERY_REQUIRED') return '需人工处理'
  return backgroundStatus(snapshot) ? '后台执行中' : ''
}
