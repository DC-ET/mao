import type { SessionDispatchSnapshot } from '@mao/contracts'

export const processingResultsText = '正在处理子代理结果'
const recoveryRequiredText = '后台任务中断，请核实已有结果后选择继续或忽略'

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

export function backgroundStatus(snapshot?: SessionDispatchSnapshot): string {
  if (!snapshot || snapshot.mainState !== 'IDLE') return ''
  const { queuePausedReason, unhandledResults, activeChildren } = snapshot
  if (queuePausedReason === 'RECOVERY_REQUIRED') return recoveryRequiredText
  if (queuePausedReason === 'WAKE_RESERVED') return processingResultsText
  if (unhandledResults) return `有 ${unhandledResults} 条子代理结果待处理`
  return activeChildren ? `${activeChildren} 个子代理正在后台执行` : ''
}

export function dispatchLabel(snapshot?: SessionDispatchSnapshot): string {
  if (snapshot?.mainState === 'WAITING_SUBAGENTS') return '等待子代理'
  if (snapshot?.queuePausedReason === 'RECOVERY_REQUIRED') return '需人工处理'
  return backgroundStatus(snapshot) ? '后台执行中' : ''
}
