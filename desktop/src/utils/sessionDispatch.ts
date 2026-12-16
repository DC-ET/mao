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

/** 暂停只约束旧队列，不代表主执行忙。 */
export function queuePauseText(reason: PauseReason): string {
  return reason === 'RECOVERY_REQUIRED' || reason === 'QUEUE_PAUSED' ? pauseReasons[reason]
    : `${pauseReasons[reason]}，等待后台任务及结果处理完成后执行`
}

/** 主执行忙时，输入框已经说明消息会排队；后台门槛只在空闲时向排队区解释。 */
export function queuePauseBanner(snapshot?: SessionDispatchSnapshot): string {
  const reason = snapshot?.queuePausedReason
  if (!reason) return ''
  if (snapshot.mainState !== 'IDLE' && reason !== 'RECOVERY_REQUIRED' && reason !== 'QUEUE_PAUSED') return ''
  return queuePauseText(reason)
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
