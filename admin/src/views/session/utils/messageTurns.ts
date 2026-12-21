import type { ChatMessage } from '../types/chat'

export interface MessageTurn {
  key: string
  user: ChatMessage | null
  systemMessage?: ChatMessage
  assistants: ChatMessage[]
  /**
   * 无 USER 消息的系统触发轮来源；例如子代理结果回传触发。
   * 有该字段时 MessageGroup 用来源条替代「无对应用户消息」。
   */
  triggerLabel?: string
}

const DEFAULT_TRIGGER_LABEL = '子代理结果回传触发'

function isBackgroundSubagentCompletion(message: ChatMessage): boolean {
  const completion = message.metadata?.backgroundSubagentCompletion
  return completion != null && typeof completion === 'object'
}

interface TriggerSourceMetadata {
  type?: unknown
  subagents?: unknown
}

/** 从后台唤醒回复的 triggerSource 元数据生成展示文案，不解析正文。 */
export function triggerLabelOf(message: ChatMessage): string | null {
  const raw = message.metadata?.triggerSource
  if (raw == null || typeof raw !== 'object') return null
  const source = raw as TriggerSourceMetadata
  if (source.type !== 'subagent_result_wakeup') return null
  const names = Array.isArray(source.subagents)
    ? source.subagents
      .map((item) => (item != null && typeof item === 'object'
        ? (item as { name?: unknown }).name
        : null))
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    : []
  if (names.length === 0) return DEFAULT_TRIGGER_LABEL
  return `子代理${names.map((name) => `「${name}」`).join('')}结果回传触发`
}

function startsNewTriggeredTurn(current: MessageTurn | null): boolean {
  if (current == null || current.user != null) return true
  // 连续的子代理完成通知属于同一批结果；一旦该触发轮已有执行输出（工具/正文/最终回复），
  // 下一条完成通知就代表下一轮后台唤醒，必须另起一块。
  return current.assistants.some((message) => !isBackgroundSubagentCompletion(message))
}

/**
 * 管理后台的会话记录分组。
 *
 * 普通对话按 USER 消息切轮；子代理完成会插入无 USER 的 ASSISTANT 通知，随后主代理被唤醒
 * 执行并产生工具调用和最终回复。若仍按 USER 切轮，多轮后台唤醒会全部折叠进上一条用户消息，
 * 所以这里在「子代理完成通知且当前块已有执行输出」处切开，形成独立的触发轮。
 */
export function buildMessageTurns(messages: ChatMessage[]): MessageTurn[] {
  const turns: MessageTurn[] = []
  let currentTurn: MessageTurn | null = null
  let orphanSeq = 0

  for (const message of messages) {
    if (message.role === 'user') {
      currentTurn = { key: `user-${message.id}`, user: message, assistants: [] }
      turns.push(currentTurn)
      continue
    }
    if (message.role === 'system') {
      turns.push({ key: `system-${message.id}`, user: null, systemMessage: message, assistants: [] })
      currentTurn = null
      continue
    }
    if (message.role !== 'assistant') continue

    if (isBackgroundSubagentCompletion(message) && startsNewTriggeredTurn(currentTurn)) {
      currentTurn = {
        key: `triggered-${message.id}`,
        user: null,
        assistants: [],
        triggerLabel: DEFAULT_TRIGGER_LABEL,
      }
      turns.push(currentTurn)
    } else if (currentTurn == null) {
      // 分页截断等情况下没有前序 USER 的助手消息仍要展示，维持原有诊断能力。
      orphanSeq += 1
      currentTurn = { key: `orphan-${orphanSeq}-${message.id}`, user: null, assistants: [] }
      turns.push(currentTurn)
    }

    currentTurn.assistants.push(message)
    const label = triggerLabelOf(message)
    if (label != null) currentTurn.triggerLabel = label
  }

  return turns
}
