import type { DeliveryRef } from '@mao/contracts'
import {
  normalizeMessageRole,
  type ChatMessage,
  type FileChange,
  type SendDelivery,
  type ToolCall
} from '../types/chat'

export interface MessageRound {
  userMessage: ChatMessage
  /** 合并前步骤，用于步骤计数与折叠态事件定位。 */
  collapsedSteps: ChatMessage[]
  /** 合并相邻纯工具消息后的展示步骤，播报锚点是合并边界。 */
  displaySteps: ChatMessage[]
  /** 末尾纯工具消息不是最终回复。 */
  finalReply: ChatMessage | null
  stepCount: number
  durationText: string
  fileChanges: FileChange[]
  deliveries: SendDelivery[]
}

export function isToolOnlyMessage(message: ChatMessage): boolean {
  return normalizeMessageRole(message.role) === 'assistant'
    && !message.content?.trim()
    && !message.thinkingContent?.trim()
    && !!message.toolCalls?.length
}

function endsWithToolSegment(message: ChatMessage): boolean {
  if (normalizeMessageRole(message.role) !== 'assistant' || !message.toolCalls?.length) return false
  if (!message.segments?.length) return true
  return message.segments[message.segments.length - 1].type === 'tool'
}

/** 不修改输入；播报锚点两侧都不跨越合并，否则播报会从工具中间掉到整组之后。 */
export function mergeAdjacentToolMessages(
  messages: ChatMessage[],
  preserveMessageIds: ReadonlySet<string> = new Set(),
): ChatMessage[] {
  const result: ChatMessage[] = []

  for (const message of messages) {
    const previous = result[result.length - 1]
    const crossesNoteAnchor = previous != null
      && (preserveMessageIds.has(String(previous.id)) || preserveMessageIds.has(String(message.id)))
    if (!isToolOnlyMessage(message) || !previous || !endsWithToolSegment(previous) || crossesNoteAnchor) {
      result.push(cloneMessage(message))
      continue
    }

    const existingIds = new Set((previous.toolCalls || []).map(toolCall => toolCall.id))
    const appendedToolCalls = (message.toolCalls || []).filter(toolCall => !existingIds.has(toolCall.id))
    previous.toolCalls = [...(previous.toolCalls || []), ...appendedToolCalls.map(toolCall => ({ ...toolCall }))]
    previous.segments = [
      ...(previous.segments || []),
      ...(message.segments || [])
        .filter(segment => segment.type !== 'tool' || !existingIds.has(segment.callId))
        .map(segment => ({ ...segment })),
    ]
    previous.updatedAt = message.updatedAt || message.createdAt
    previous.mergedSourceIds = [...(previous.mergedSourceIds ?? []), String(message.id)]
  }

  return result
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    toolCalls: message.toolCalls?.map(toolCall => ({ ...toolCall })),
    segments: message.segments?.map(segment => ({ ...segment })),
    mergedSourceIds: message.mergedSourceIds ? [...message.mergedSourceIds] : undefined,
    fileChanges: message.fileChanges?.map(fileChange => ({ ...fileChange })),
  }
}

/** admin 的 REST 时间保留后端原始值；无时区按北京时间（UTC+8）解释。 */
function parseDateTime(value: string | undefined): Date | null {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value)
  if (!match) return null
  const [, year, month, day, hour, minute, second = '00', fraction, zone] = match
  const normalizedZone = zone === 'Z'
    ? 'Z'
    : zone?.includes(':')
      ? zone
      : zone ? `${zone.slice(0, 3)}:${zone.slice(3)}` : '+08:00'
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction?.slice(0, 4) || ''}${normalizedZone}`)
  return Number.isNaN(date.getTime()) ? null : date
}

function roundDurationText(user: ChatMessage, steps: ChatMessage[], reply: ChatMessage | null): string {
  if (steps.length === 0) return ''
  const lastMsg = reply || steps[steps.length - 1]
  const start = parseDateTime(user.createdAt)
  const end = parseDateTime(lastMsg.updatedAt || lastMsg.createdAt)
  if (!start || !end) return ''
  const diff = end.getTime() - start.getTime()
  if (diff <= 0) return ''
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return `${seconds}秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${seconds % 60}秒`
  return `${Math.floor(seconds / 3600)}小时${Math.floor((seconds % 3600) / 60)}分钟`
}

const SEND_MEDIA_TOOL_NAMES = new Set(['send_image', 'send_file'])

function parseDeliveryRef(raw: unknown): DeliveryRef | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.type === 'workspace') {
    if (typeof r.sessionId !== 'number' || typeof r.path !== 'string' || r.path === '') return null
    return { type: 'workspace', sessionId: r.sessionId, path: r.path }
  }
  if (r.type === 'send-file') {
    if (typeof r.id !== 'string' || r.id === '') return null
    return { type: 'send-file', id: r.id }
  }
  return null
}

function extractDelivery(call: ToolCall): SendDelivery | null {
  if (!SEND_MEDIA_TOOL_NAMES.has(call.name)) return null
  if (typeof call.result !== 'string' || call.result === '') return null
  try {
    const parsed = JSON.parse(call.result) as Record<string, unknown>
    const delivery = parsed.delivery as Record<string, unknown> | undefined
    if (!delivery || typeof delivery !== 'object') return null
    const url = typeof delivery.url === 'string' && delivery.url !== '' ? delivery.url : null
    const ref = parseDeliveryRef(delivery.ref)
    if (url == null && ref == null) return null
    const sourceBasename = ref != null
      ? (ref.type === 'workspace' ? ref.path.split('/').pop() : null)
      : url?.split('/').pop()
    const filename = typeof parsed.filename === 'string' && parsed.filename.trim() !== ''
      ? parsed.filename
      : typeof delivery.filename === 'string' && delivery.filename.trim() !== ''
        ? delivery.filename
        : sourceBasename || 'attachment'
    return {
      kind: delivery.kind === 'file' ? 'file' : 'image',
      ...(url != null ? { url } : {}),
      ...(ref != null ? { ref } : {}),
      mime: typeof delivery.mime === 'string' ? delivery.mime : undefined,
      bytes: typeof delivery.bytes === 'number' ? delivery.bytes : undefined,
      filename,
    }
  } catch {
    return null
  }
}

/** 按调用顺序收集 send_image / send_file 投递；无结果、解析失败或无定位信息不收。 */
export function collectRoundDeliveries(messages: ChatMessage[]): SendDelivery[] {
  const result: SendDelivery[] = []
  for (const message of messages) {
    for (const call of message.toolCalls || []) {
      const delivery = extractDelivery(call)
      if (delivery) result.push(delivery)
    }
  }
  return result
}

export function buildMessageRounds(
  messages: ChatMessage[],
  sending: boolean,
  preserveMessageIds: ReadonlySet<string> = new Set(),
) {
  const groups: Array<{ user: ChatMessage; assistantMsgs: ChatMessage[] }> = []
  let current = -1
  for (const message of messages) {
    if (normalizeMessageRole(message.role) === 'user') {
      groups.push({ user: message, assistantMsgs: [] })
      current++
    } else if (current >= 0) {
      groups[current].assistantMsgs.push(message)
    }
  }

  const messageRounds: MessageRound[] = groups.map(group => {
    const lastIdx = group.assistantMsgs.length - 1
    const last = lastIdx >= 0 ? group.assistantMsgs[lastIdx] : null
    // 尾部纯工具仍属执行步骤，不能误当最终回复而把播报放到折叠区外。
    const finalReply = last != null && !isToolOnlyMessage(last) ? last : null
    const collapsedSteps = finalReply != null ? group.assistantMsgs.slice(0, lastIdx) : group.assistantMsgs
    const fileChanges = [...collapsedSteps, ...(finalReply ? [finalReply] : [])]
      .flatMap(message => message.fileChanges || [])
    return {
      userMessage: group.user,
      collapsedSteps,
      displaySteps: mergeAdjacentToolMessages(collapsedSteps, preserveMessageIds),
      finalReply,
      stepCount: collapsedSteps.length,
      durationText: roundDurationText(group.user, collapsedSteps, finalReply),
      fileChanges,
      deliveries: collectRoundDeliveries([...collapsedSteps, ...(finalReply ? [finalReply] : [])]),
    }
  })

  const historyRounds = sending ? messageRounds.slice(0, -1) : messageRounds
  const activeRound = sending ? messageRounds[messageRounds.length - 1] ?? null : null
  const activeRoundMsgs = activeRound == null
    ? []
    : mergeAdjacentToolMessages(
      [...activeRound.displaySteps, ...(activeRound.finalReply ? [activeRound.finalReply] : [])],
      preserveMessageIds,
    )

  return { messageRounds, historyRounds, activeRound, activeRoundMsgs }
}
