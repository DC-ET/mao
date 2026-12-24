import type { SessionDispatchSnapshot } from '@mao/contracts'

const MAIN_BUSY_PHASES = new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])

/**
 * 主执行是否仍占着执行权。
 * 有调度快照时只看 mainState：相位已经 COMPLETED、收尾还没交还执行权，也算占用。
 * 快照还没到时，才用本地 sending 或活动相位兜底。
 */
export function isMainBusy(input: {
  dispatch?: Pick<SessionDispatchSnapshot, 'mainState'> | null
  sending?: boolean
  phase?: string | null
}): boolean {
  if (input.dispatch) return input.dispatch.mainState !== 'IDLE'
  if (input.sending) return true
  return input.phase != null && MAIN_BUSY_PHASES.has(input.phase)
}

/** 服务端落库消息是纯数字 ID；流式占位是 msg_<时间戳>_assistant。 */
export function isPersistedMessageId(id: string | number | null | undefined): boolean {
  return id != null && /^\d+$/.test(String(id))
}

/**
 * 这条助手回复是否还在生成。
 * 只看本条：流式、思考、未结束工具、临时气泡。
 * 不看会话相位和调度占用——回复写完后，复制栏不必等执行权释放。
 * 非最后一条、非助手消息视为已落定。
 */
export function isReplyLive(input: {
  role?: string | null
  isLast?: boolean
  messageId?: string | number | null
  streaming?: boolean
  thinking?: boolean
  hasRunningTool?: boolean
}): boolean {
  if (input.role !== 'assistant') return false
  if (input.hasRunningTool) return true
  if (!input.isLast) return false
  if (input.streaming || input.thinking) return true
  return !isPersistedMessageId(input.messageId)
}
