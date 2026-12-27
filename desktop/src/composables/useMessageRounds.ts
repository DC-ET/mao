import { ref, computed, type Ref } from 'vue'
import type { DeliveryRef, SubagentResultWakeupTrigger } from '@mao/contracts'
import { normalizeMessageRole, type ChatMessage, type FileChange, type SendDelivery, type ToolCall } from '../types/chat'
import { getBackgroundCompletion } from '../utils/backgroundNotice'
import { getSubagentWakeupTrigger } from '../utils/messageTriggerSource'
import { parseDateTime } from '../utils/datetime'

export interface MessageRound {
  /** 首段沿用 user id；续段以先前答复为锚，不随占位气泡被 REST 替换而变化。 */
  id: string
  showUser: boolean
  userMessage: ChatMessage
  /** 子代理结果回传自动唤醒主代理时的服务端触发来源（仅来自 message.metadata.triggerSource） */
  triggerSource?: SubagentResultWakeupTrigger | null
  /** 段末的独立通知不是答复，也不应被收进答复之前的步骤。 */
  trailingMessages: ChatMessage[]
  collapsedSteps: ChatMessage[]
  displaySteps: ChatMessage[]
  finalReply: ChatMessage | null
  stepCount: number
  durationText: string
  fileChanges: FileChange[]
  deliveries: SendDelivery[]
}

function isToolOnlyMessage(message: ChatMessage): boolean {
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

function mergeAdjacentToolMessages(
  messages: ChatMessage[],
  preserveMessageIds: ReadonlySet<string> = new Set(),
): ChatMessage[] {
  const result: ChatMessage[] = []

  for (const message of messages) {
    const previous = result[result.length - 1]
    // 播报锚点必须是合并边界：否则锚在中间工具轮上的播报只能渲染到整个合并气泡之后，
    // 视觉上从「工具调用中间」掉到「全部工具调用之后」。
    const crossesNoteAnchor = previous != null
      && (preserveMessageIds.has(String(previous.id)) || preserveMessageIds.has(String(message.id)))
    if (!isToolOnlyMessage(message) || !previous || !endsWithToolSegment(previous) || crossesNoteAnchor) {
      result.push({
        ...message,
        toolCalls: message.toolCalls?.map(toolCall => ({ ...toolCall })),
        segments: message.segments?.map(segment => ({ ...segment })),
      })
      continue
    }

    const existingIds = new Set((previous.toolCalls || []).map(toolCall => toolCall.id))
    // 同一次调用可能在 REST 快照与实时气泡里各有一份：两段式落库事务①在工具执行前就落了
    // ASSISTANT 行（尚无 TOOL 结果），历史映射把无结果调用默认标成 success——刷新后正在执行的
    // 工具会一直显示绿勾。快照没有结果时以实时气泡（订阅重放 / tool_call_result 回填）的状态为准。
    const liveById = new Map((message.toolCalls || []).map(toolCall => [toolCall.id, toolCall]))
    previous.toolCalls = (previous.toolCalls || []).map((toolCall) => {
      const live = liveById.get(toolCall.id)
      if (toolCall.result != null || !live) return toolCall
      const liveRunning = live.status === 'running' || live.status === 'pending'
      if (live.result == null && !liveRunning) return toolCall
      return {
        ...toolCall,
        status: live.status,
        result: live.result,
        summary: live.summary ?? toolCall.summary,
        startedAtMs: live.startedAtMs,
        argsStreaming: live.argsStreaming,
        argumentsText: live.argumentsText,
      }
    })
    const appendedToolCalls = (message.toolCalls || []).filter(toolCall => !existingIds.has(toolCall.id))
    previous.toolCalls = [...(previous.toolCalls || []), ...appendedToolCalls]
    previous.segments = [
      ...(previous.segments || []),
      ...(message.segments || []).filter(segment =>
        segment.type !== 'tool' || !existingIds.has(segment.callId)
      ),
    ]
    previous.updatedAt = message.updatedAt || message.createdAt
    // 被折叠掉的 assistant 消息 id 记在存活消息上（仅展示期）：执行进展播报的锚点可能是
    // 其中某一条，历史内联要按它把播报挂到这条存活消息之后（连续纯工具轮正是播报主场景）。
    // 压缩分隔线同理：被折叠消息吸收的工具结果 id 也要上卷，否则边界落在这些 TOOL 行上时画不出来。
    previous.mergedSourceIds = [...(previous.mergedSourceIds ?? []), String(message.id)]
    if (message.absorbedToolMsgIds?.length) {
      previous.absorbedToolMsgIds = [...(previous.absorbedToolMsgIds ?? []), ...message.absorbedToolMsgIds]
    }
  }

  return result
}

/** REST 工具轮是「正文 + 工具」，流式气泡则可在工具之后继续写最终正文。 */
function isCompletedReply(message: ChatMessage, isLastAssistantInTurn: boolean): boolean {
  if (message.interrupted || message.superseded || !message.content?.trim()) return false
  // 正文曾伴随被隐藏的内部工具（task_*/report_issue）时，过滤后只剩正文、末尾是 text，
  // 照常封段会把一个连续任务从中间劈成两个回复块。只有它确实是本回合最后一条助手消息
  // （真正收尾）时才允许当最终答复。
  if (message.hadHiddenToolCalls && !isLastAssistantInTurn) return false
  const last = message.segments?.at(-1)
  if (last) return last.type === 'text' && !!last.content.trim()
  return !message.toolCalls?.length
}

/** 末尾是否有尚未落库、值得展示的回复正文（区分「半段回复」与「工具轮聚合气泡」）。 */
function hasTrailingReplyText(message: ChatMessage): boolean {
  if (!message.content?.trim()) return false
  const last = message.segments?.at(-1)
  if (!last) return true
  return last.type === 'text' && !!last.content.trim()
}

/**
 * 单条消息代表的执行步骤数。
 * 历史 REST 每轮一条 ASSISTANT 消息（无 round，计 1）；实时流式把整次执行合并成一条
 * 气泡，segments 上带 round，按去重后的轮次数计，避免整段执行折叠成「1 个步骤」。
 */
export function stepUnitsOf(message: ChatMessage): number {
  const rounds = new Set<number>()
  for (const segment of message.segments ?? []) {
    const round = Number(segment.round)
    if (Number.isInteger(round) && round > 0) rounds.add(round)
  }
  return rounds.size > 0 ? rounds.size : 1
}

/**
 * 「任务耗时 X」文本：解析失败或区间非正（同秒 / 时钟回拨）返回空，调用方直接不展示。
 * 折叠段切分（ChatRoundList）按段首尾消息重算各段耗时，与整轮口径共用这一个实现。
 */
export function formatElapsedText(first: string | undefined, last: string | undefined): string {
  if (!first || !last) return ''
  const start = parseDateTime(first)
  const end = parseDateTime(last)
  if (!start || !end) return ''
  const diff = end.getTime() - start.getTime()
  if (diff <= 0) return ''
  const s = Math.floor(diff / 1000)
  if (s < 60) return `${s}秒`
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60}秒`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h}小时${m}分钟`
}

interface Execution {
  user: ChatMessage
  previousReplyId: string | null
  steps: ChatMessage[]
  reply: ChatMessage | null
  trailingMessages: ChatMessage[]
}

function buildRound(
  { user, previousReplyId, steps, reply, trailingMessages }: Execution,
  preserveMessageIds: ReadonlySet<string>,
): MessageRound {
  // 缺少段顺序时，带工具的正文不能作为续跑边界；仅在段尾沿用原有正文展示。
  const lastStep = steps.at(-1)
  if (!reply && lastStep?.content?.trim() && !lastStep.segments?.length
    && lastStep.toolCalls?.length && !lastStep.interrupted && !lastStep.superseded) {
    reply = lastStep
    steps.pop()
  }
  const stepCount = steps.reduce((total, step) => total + stepUnitsOf(step), 0)
  let durationText = ''
  if (stepCount > 0) {
    // 续跑从本段首步计时，不能把前次执行和两次之间的等待算进去。
    const first = previousReplyId == null ? user.createdAt : steps[0].createdAt
    // 终点：任务结束时刻（任务进入终态时后端会将最后一条消息的 updatedAt 刷新为结束时间）
    const lastMsg = reply || steps[steps.length - 1]
    durationText = formatElapsedText(first, lastMsg.updatedAt || lastMsg.createdAt)
  }
  const messages = [...steps, ...(reply ? [reply] : []), ...trailingMessages]
  const triggerSource = getSubagentWakeupTrigger(reply)
    ?? steps.map(getSubagentWakeupTrigger).find((item): item is SubagentResultWakeupTrigger => item != null)
    ?? trailingMessages.map(getSubagentWakeupTrigger).find((item): item is SubagentResultWakeupTrigger => item != null)
    ?? null
  return {
    id: previousReplyId == null ? user.id : `${user.id}:after:${previousReplyId}`,
    showUser: previousReplyId == null,
    userMessage: user,
    triggerSource,
    trailingMessages,
    collapsedSteps: steps,
    displaySteps: mergeAdjacentToolMessages(steps, preserveMessageIds),
    finalReply: reply,
    stepCount,
    durationText,
    fileChanges: messages.flatMap(m => m.fileChanges || []),
    deliveries: collectRoundDeliveries(messages),
  }
}

/** 收集目标工具名：统一发送媒体（技术方案 2026-11-18-unified-send-media §7.1）。 */
const SEND_MEDIA_TOOL_NAMES = new Set(['send_image', 'send_file'])

/**
 * 从一轮消息的工具调用里按调用顺序收 send_image / send_file 的投递（D6；2026-11-20 §5.2；
 * 2026-11-24 快照）。结果 JSON 能解析且 delivery 含 url（形态 B，存量）或 ref（workspace 活引用
 * 仅存量 / send-file 快照 id）才收（保存失败无 delivery，不画）；
 * toolCall.result 由实时 tool_call_result 与刷新回放两条路回填，收集逻辑共用。
 */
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

/**
 * 解析 delivery.ref（2026-11-24 send-file 补充）：按 type 分派。
 * - `workspace`：sessionId + path 齐备才认（存量形态 A）；
 * - `send-file`：快照 id（新发送默认形态）。
 * 其余形状一律返回 null（回落 url 形态）。注意：返回 null 会让整条 delivery 被
 * `extractDelivery` 丢弃，所以这里必须认识 `send-file`，否则新快照卡片根本不渲染。
 */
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
    const kind = delivery.kind === 'file' ? 'file' : 'image'
    // filename 回落链：结果级 → delivery 级 → 来源尾段（形态 A 取 ref.path basename）
    const sourceBasename = ref != null
      ? (ref.type === 'workspace' ? ref.path.split('/').pop() : null)
      : url?.split('/').pop()
    const filename = typeof parsed.filename === 'string' && parsed.filename.trim() !== ''
      ? parsed.filename
      : typeof delivery.filename === 'string' && delivery.filename.trim() !== ''
        ? delivery.filename
        : sourceBasename || 'attachment'
    return {
      kind,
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

function isPersistedId(id: string | number | null | undefined): boolean {
  return id != null && /^\d+$/.test(String(id))
}

/** 临时流式气泡还在这一轮里时，不能把它收成历史折叠。 */
function roundHasLiveMessage(round: MessageRound): boolean {
  const messages = [
    ...round.collapsedSteps,
    ...round.trailingMessages,
    ...(round.finalReply ? [round.finalReply] : []),
  ]
  return messages.some(message => !isPersistedId(message.id))
}

export function useMessageRounds(
  messages: Ref<ChatMessage[]>,
  sending: Ref<boolean>,
  preserveMessageIds?: Ref<ReadonlySet<string>>,
  liveTriggerSource?: Ref<SubagentResultWakeupTrigger | null>,
) {
  const roundsExpanded = ref<Record<string, boolean>>({})

  const messageRounds = computed((): MessageRound[] => {
    const msgs = messages.value
    if (msgs.length <= 1) return []

    const rounds: MessageRound[] = []
    const anchors = preserveMessageIds?.value ?? new Set<string>()
    // 每个回合（相邻两条 user 之间）最后一条「真正助手」消息的 id：仅它才可能在带隐藏
    // 工具（task_*/report_issue）时被判为最终答复，避免连续任务被从中间劈开。
    const lastAssistantInTurn = new Set<string>()
    {
      let candidate: ChatMessage | null = null
      for (const m of msgs) {
        const role = normalizeMessageRole(m.role)
        if (role === 'user') {
          if (candidate) lastAssistantInTurn.add(String(candidate.id))
          candidate = null
        } else if (role === 'assistant' && !getBackgroundCompletion(m)) {
          candidate = m
        }
      }
      if (candidate) lastAssistantInTurn.add(String(candidate.id))
    }
    let current: Execution | undefined
    for (const m of msgs) {
      const role = normalizeMessageRole(m.role)
      if (role === 'user') {
        if (current) rounds.push(buildRound(current, anchors))
        current = { user: m, previousReplyId: null, steps: [], reply: null, trailingMessages: [] }
        continue
      }
      if (!current) continue

      // 通知/系统行没有执行语义：在步骤间按原顺序折叠，跟在答复后则原位保留。
      if (role !== 'assistant' || getBackgroundCompletion(m)) {
        current.trailingMessages.push(m)
        continue
      }
      // 已有答复后，下一条普通助手消息（包括实时空占位）才开启续段。
      if (current.reply) {
        rounds.push(buildRound(current, anchors))
        current = { user: current.user, previousReplyId: current.reply.id, steps: [], reply: null, trailingMessages: [] }
      }
      if (current.trailingMessages.length) {
        current.steps.push(...current.trailingMessages)
        current.trailingMessages = []
      }
      if (isCompletedReply(m, lastAssistantInTurn.has(String(m.id)))) {
        current.reply = m
      } else if ((m.toolCalls?.length && (!m.interrupted || !hasTrailingReplyText(m)))
        || (m.hadHiddenToolCalls && !!m.content?.trim())) {
        // 带过隐藏内部工具、过滤后只剩正文的中间消息按步骤折叠，不能当答复劈段。
        // 被中止的工具聚合气泡（末尾不是未落库正文）同样按步骤折叠，不整条平铺。
        current.steps.push(m)
      } else {
        // 流式占位、思考或中断的唯一副本仍可展示，但不能成为分叉切点。
        current.trailingMessages.push(m)
      }
    }
    if (current) rounds.push(buildRound(current, anchors))
    return rounds
  })

  const activeRound = computed(() => {
    if (!sending.value) return null
    const last = messageRounds.value.at(-1)
    if (!last) return null
    // 主代理这一轮的最终回复已经落库，且没有仍在流式的临时气泡：执行过程要折叠。
    // sending 在后台子代理还在跑、显式等待子代理、结果唤醒占位时仍可能为 true，
    // 不能因此把已经写完的主代理过程继续平铺，直到子代理也结束。
    // 本地 msg_<时间戳>_assistant 或答复之后又起了新的流式气泡，仍按执行中展示。
    if (last.finalReply && isPersistedId(last.finalReply.id) && !roundHasLiveMessage(last)) return null
    // 执行期 live 唤醒 trigger 兜底（设计 §3.2-3）：round 自身无持久化 triggerSource（中间
    // 工具轮不写 metadata、最终回复尚未被 REST 接管）时，用 WS 帧下发的会话级 live trigger
    // 在 active round 上显示分隔条；buildRound 已从 reply/steps/trailing 解析出的持久化
    // trigger 始终优先，live 仅在 round.triggerSource 为空时兜底，返回副本不污染 messageRounds。
    const liveTrigger = liveTriggerSource?.value
    if (!last.triggerSource && liveTrigger) {
      return { ...last, triggerSource: liveTrigger }
    }
    return last
  })

  const historyRounds = computed(() => {
    const rounds = messageRounds.value
    return activeRound.value ? rounds.slice(0, -1) : rounds
  })

  const activeRoundMsgs = computed(() => {
    if (!activeRound.value) return [] as ChatMessage[]
    const round = activeRound.value
    return [
      ...round.displaySteps,
      ...(round.finalReply ? [round.finalReply] : []),
      ...round.trailingMessages,
    ]
  })

  function toggleRound(roundId: string) {
    roundsExpanded.value[roundId] = !roundsExpanded.value[roundId]
  }

  return {
    roundsExpanded,
    messageRounds,
    historyRounds,
    activeRound,
    activeRoundMsgs,
    toggleRound,
  }
}

/**
 * 分叉切点只能是该轮助手的最终回复。
 * 点到展开后的中间步骤时，改回这一轮的最终回复；该轮没有最终回复则不能分叉。
 */
export function resolveForkCutPoint(rounds: MessageRound[], messageId: string): string | null {
  const round = rounds.find(candidate =>
    candidate.finalReply?.id === messageId
    || candidate.collapsedSteps.some(step => step.id === messageId)
    || candidate.displaySteps.some(step => step.id === messageId))
  return round?.finalReply?.id ?? null
}

/** 命中落在折叠步骤里时展开那一轮，否则气泡不在 DOM 中，无法滚动和高亮。 */
export function expandRoundContainingMessage(
  rounds: MessageRound[],
  expanded: Record<string, boolean>,
  messageId: string,
): boolean {
  for (const round of rounds) {
    const inSteps = round.collapsedSteps.some((step) => String(step.id) === messageId)
      || round.displaySteps.some((step) => String(step.id) === messageId)
    if (!inSteps) continue
    expanded[round.id] = true
    return true
  }
  return false
}
