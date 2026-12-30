import { computed, ref } from 'vue'
import type { ChatMessage, TodoItem, ContextWindowInfo, CompactionEvent, LiveBackgroundNotice, ProgressNote, QueueMessage, FileChange, PendingQuestion, FeishuInboundQueueItem, QueueRunningChannel } from '../../types/chat'
import { appendTextDelta, appendThinkingDelta as appendThinkingDeltaUtil, appendToolCallStart as appendToolCallStartUtil, discardAbortedStreamTail, sameMessageSender } from '../../utils/chatMessage'
import { elapsedBaseMs } from '../../utils/elapsed'
import { stripImageUrlLines } from '../../utils/imageUrlAnnotation'
import { nowDateTime, parseDateTime } from '../../utils/datetime'
import { toRelativeWorkspacePath } from '../../utils/workspace-path'
import { getBackgroundCompletion } from '../../utils/backgroundNotice'
import type { SubagentResultWakeupTrigger, ToolApprovalMarkMode } from '@mao/contracts'
import type { TaskPhase } from './types'
import type { LlmRetryInfo } from './types'

/** 服务端落库消息 id 为纯数字；本地临时/乐观 id 为 msg_* / side_user_* / subagent-user-* 等。 */
export function isPersistedMessageId(id: string | number | null | undefined): boolean {
  return id != null && id !== '' && /^\d+$/.test(String(id))
}

/**
 * 本地临时/乐观消息 id 前缀（与 store 内 isOptimisticUserId 同口径，另含 assistant 占位）。
 * 真实未落库气泡一定是这些前缀；不能仅凭「非纯数字」判定——历史/测试 fixture 常用
 * 'a1'、'u1' 等非数字字符串代表已落库消息，宽泛取反会把它们误判成临时气泡。
 */
const LOCAL_TEMP_ID_PREFIXES = ['msg_', 'side_user_', 'subagent-user-']

export function isLocalTemporaryMessageId(id: string | number | null | undefined): boolean {
  if (isPersistedMessageId(id)) return false
  const value = String(id ?? '')
  return LOCAL_TEMP_ID_PREFIXES.some(prefix => value.startsWith(prefix))
}

/**
 * 消息列表尾部是否仍挂着一条「活的」临时 assistant 气泡（未落库、未被中断/顶掉）。
 *
 * 这是唤醒回复已经由实时流呈现、但持久化回复（assistant_message_saved / REST 历史）
 * 尚未接管的本地特征：末尾 assistant 是本地临时 id，且没有被标 interrupted/superseded
 * （失败/取消的唯一副本不算活气泡，不应触发 COMPLETED 接管拉取）。
 */
export function hasLiveAssistantBubbleAtTail(messages: ChatMessage[]): boolean {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant') return false
  if (last.interrupted === true || last.superseded === true) return false
  return isLocalTemporaryMessageId(last.id)
}

/** live 唤醒 trigger 的会话归属记录：executionId 用于按执行归属切换/清理。 */
export interface SessionWakeupTriggerRecord {
  executionId: string
  trigger: SubagentResultWakeupTrigger
}

/**
 * 气泡末尾是否有可见的回复正文（中断气泡是未落库的唯一副本时才值得单独展示）。
 * 末尾是工具 / 思考段或根本没有正文时，气泡只是已落库工具轮的实时聚合。
 */
function hasTrailingReplyText(message: ChatMessage): boolean {
  if (!message.content?.trim()) return false
  const last = message.segments?.at(-1)
  if (!last) return true
  return last.type === 'text' && !!last.content.trim()
}

/** REST 以最早一条 USER 为分页边界。落库 id 单调递增，不受客户端时钟偏差影响。 */
function beforeFetchedWindow(user: ChatMessage, first: ChatMessage): boolean {
  if (/^\d+$/.test(user.id) && /^\d+$/.test(first.id)) return BigInt(user.id) < BigInt(first.id)
  // 仅无 id 的 user_message_saved 回显是 msg_<时间戳>_user。
  // 本端 msg_<UUID>_user、边路及子代理的在途提问不能靠时间判旧。
  if (!/^msg_\d+_user$/.test(user.id)) return false
  const localAt = parseDateTime(user.createdAt)
  const startAt = parseDateTime(first.createdAt)
  return localAt != null && startAt != null && localAt < startAt
}

/**
 * 被中止轮次的助手气泡：服务端从不落库流中途取消的文本，这条气泡是已流出内容的
 * 唯一副本（有内容或有已终结的工具调用才算；空气泡没有保留价值）。
 *
 * superseded（被新执行顶掉）不算：那部分内容服务端没落库、但新执行会从最后落库
 * 点重新产出，REST 历史是权威版本。保留它会被追加到最终回复之后，遮住真正的回复。
 */
function isInterruptedAssistant(message: ChatMessage): boolean {
  return message.role === 'assistant'
    && message.interrupted === true
    && message.superseded !== true
    && (message.content !== '' || (message.toolCalls?.length ?? 0) > 0)
}

/**
 * 中断气泡是否是「同一轮已落库回复」的本地回显。
 *
 * 停止点击与服务端落库/完成广播竞态时（用户在看到回复完整产出后立刻点停止），
 * 这一轮其实已持久化：REST 里该用户消息之后的助手消息正是这条回复的完整版本，
 * 气泡只是它的本地流式副本。两条都保留会在对话区显示重复回复，此时以 REST 版本
 * 为准。正常中止轮次服务端不落库，找不到同轮助手消息，气泡仍是唯一副本。
 *
 * 两个边界必须卡死：
 *  - 只认同一轮：从该用户消息向后扫到**下一条 user 消息即止**，绝不拿下一轮已
 *    落库的回复和本轮中断气泡比内容（工具轮落库 content 为空、空 content 互相
 *    相等即误判，把「服务端不落库的唯一副本」当回显删掉）。
 *  - 比遍同轮全部助手消息：一轮可落库多条（工具轮先落空 content 的工具调用消息、
 *    再落最终文本消息），中断气泡可能是其中任意一条的本地副本，只比第一条会让
 *    携带最终文本的气泡漏过、与 REST 版重复展示。同轮已落库即 REST 持有完整轮次，
 *    气泡无论如何都冗余，任一条内容（含图片）完全相等即可判回显。
 */
function echoesPersistedReply(local: ChatMessage[], index: number, fetched: ChatMessage[]): boolean {
  const message = local[index]!;
  for (let j = index - 1; j >= 0; j--) {
    if (local[j]!.role !== 'user') continue;
    const userPos = fetched.findIndex(m => String(m.id) === String(local[j]!.id));
    if (userPos < 0) return false;
    for (let k = userPos + 1; k < fetched.length; k++) {
      // 进入下一轮：该轮回复不属于本条气泡的同轮回显
      if (fetched[k]!.role === 'user') break;
      if (fetched[k]!.role !== 'assistant') continue;
      if (fetched[k]!.content === message.content
        && JSON.stringify(fetched[k]!.images ?? []) === JSON.stringify(message.images ?? [])) {
        return true;
      }
    }
    return false;
  }
  return false;
}

/**
 * 本轮已落库的工具轮是流式气泡的前缀快照。
 * 流式气泡按整次执行累积正文和工具；每个工具轮另落一条 ASSISTANT，正文只是该轮片段。
 * 执行中重拉历史（preserve）会把这些快照和气泡接在同一轮里，同一段话和同一批工具各画一遍。
 * 快照正文被气泡包含、工具 id 也全在气泡上，才算这份快照，可以拿掉。
 * 工具有缺、正文对不上、或是后台子代理完成通知，都留着。
 */
function snapshotCoveredByLiveBubble(snapshot: ChatMessage, live: ChatMessage): boolean {
  if (snapshot.role !== 'assistant' || getBackgroundCompletion(snapshot)) return false
  const tools = snapshot.toolCalls ?? []
  // 续跑没有新的 user 边界。仅正文相同不能证明是同一轮快照，
  // 否则新答复引用旧结论时会误删已完成的答复。至少要匹配一项工具调用。
  if (!tools.length) return false
  const liveIds = new Set((live.toolCalls ?? []).map(tool => tool.id).filter(id => id !== ''))
  if (tools.some(tool => tool.id === '' || !liveIds.has(tool.id))) return false
  const text = snapshot.content.trim()
  if (!text) return true
  if (!live.content.includes(text)) return false
  const images = snapshot.images ?? []
  if (images.length === 0) return true
  const liveImages = new Set(live.images ?? [])
  return images.every(image => liveImages.has(image))
}

/**
 * 去掉本轮提问和流式气泡之间、已被气泡覆盖的落库快照。
 * 没有本轮用户消息时不动：分不清上一轮，避免把更早的回复删掉。
 * 返回原数组表示没有变化。
 */
function withoutCoveredLiveSnapshots(list: ChatMessage[], liveId: string): { messages: ChatMessage[]; droppedIds: string[] } {
  const liveIndex = list.findIndex(message => String(message.id) === liveId)
  if (liveIndex < 0) return { messages: list, droppedIds: [] }
  let userBefore = -1
  for (let i = liveIndex - 1; i >= 0; i--) {
    if (list[i]!.role === 'user') { userBefore = i; break }
  }
  if (userBefore < 0) return { messages: list, droppedIds: [] }
  const live = list[liveIndex]!
  const droppedIds: string[] = []
  const messages = list.filter((message, index) => {
    if (index <= userBefore || index >= liveIndex) return true
    if (!snapshotCoveredByLiveBubble(message, live)) return true
    droppedIds.push(String(message.id))
    return false
  })
  return droppedIds.length > 0 ? { messages, droppedIds } : { messages: list, droppedIds: [] }
}

/**
 * 派发该后台子代理的工具调用所在消息的下标（找不到返回 -1）。
 *
 * `spawn_subagent` / `subagent_followup` 的 result JSON 带 `child_session_id`，与完成通知
 * metadata 里的 `childSessionId` 是同一个值；后端 persistCompletionNotice 就是把通知落在
 * 这条消息之后（background-subagent-manager.ts）。取最后一条匹配：追问复用同一
 * child_session_id，通知属于最近一次派发。
 */
function findSpawnCallIndex(list: ChatMessage[], childSessionId: number): number {
  for (let i = list.length - 1; i >= 0; i--) {
    for (const call of list[i]!.toolCalls ?? []) {
      if (call.name !== 'spawn_subagent' && call.name !== 'subagent_followup') continue
      if (typeof call.result !== 'string' || call.result === '') continue
      try {
        const parsed = JSON.parse(call.result) as Record<string, unknown>
        if (Number(parsed.child_session_id) === childSessionId) return i
      } catch {
        // 结果被截断/不是 JSON：这条调用认不出子会话，继续往前找
      }
    }
  }
  return -1
}

/**
 * 会话运行态缓存：消息、todo、活动、上下文窗口、压缩、流式、审批、队列、文件变更、待回答、执行错误。
 * 按领域拆出，由 session store 主文件组装并导出。
 */
export function createMessageRuntimeModule(ctx: {
  getActiveSessionId: () => string | null
  syncSideTaskPendingCount: (sessionId: string, field: 'pendingApprovalCount' | 'pendingQuestionCount', count: number) => void
  syncSessionPendingCount: (sessionId: string, field: 'pendingApprovalCount' | 'pendingQuestionCount', count: number) => void
}) {
  const { getActiveSessionId, syncSideTaskPendingCount, syncSessionPendingCount } = ctx

  /** 实时待处理计数回写：边路任务缓存 + 会话实体自身字段（主会话 Tab / 卡片角标读该字段）。 */
  function syncPendingCount(
    sessionId: string,
    field: 'pendingApprovalCount' | 'pendingQuestionCount',
    count: number,
  ) {
    syncSideTaskPendingCount(sessionId, field, count)
    syncSessionPendingCount(sessionId, field, count)
  }

  // Multi-session message cache — keyed by sessionId
  const sessionMessages = ref<Map<string, ChatMessage[]>>(new Map())
  const sessionTodos = ref<Map<string, TodoItem[]>>(new Map())
  const sessionActivities = ref<Map<string, any[]>>(new Map())
  const sessionContextWindow = ref<Map<string, ContextWindowInfo>>(new Map())
  const sessionCompactionEvents = ref<Map<string, CompactionEvent[]>>(new Map())
  /**
   * 执行进展播报（2026-11-30 §3.5.2）：按会话 → note id → 播报。实时事件与 REST 首屏
   * 天然按 id 去重；落库失败的播报 id 为空，用 round+锚点合成键（它不会出现在 REST 里，
   * 不会与任何历史条目撞键）。
   */
  const sessionProgressNotes = ref<Map<string, Map<string, ProgressNote>>>(new Map())
  /** 本端 WS 事件已收到的播报 key：用于跨 REST 快照保留实时条目，避免请求竞态闪丢。 */
  const sessionWsProgressNoteKeys = ref<Map<string, Set<string>>>(new Map())
  /**
   * 仅收录 WS 实时事件 origin 的播报 key。REST 历史可能返回最近 200 条，而消息首屏只加载
   * 最近 5 轮；若把「锚点不在当前消息窗口」当成实时特征，旧执行的高轮次播报会被新执行
   * 气泡接管并垫底。历史播报只能由 ChatRoundList 按 anchorMsgId 内联，不能进入 live 集合。
   */
  const sessionLiveProgressNoteKeys = ref<Map<string, Set<string>>>(new Map())
  /**
   * 实时播报驻留标记（§3.5.2 D1）：true = 该会话还有没被 REST 历史接管的实时播报，
   * 实时气泡节点可以越过 message_end 继续显示（否则执行一结束就空窗到下次刷新）。
   */
  const sessionProgressNoteLive = ref<Map<string, boolean>>(new Map())
  /** 每条实时播报固定绑定一个宿主气泡；REST 刷新不得改绑，空值也不得通配。 */
  const sessionProgressNoteHostIds = ref<Map<string, Map<string, string>>>(new Map())
  const sessionCompacting = ref<Map<string, boolean>>(new Map())
  const sessionThinking = ref<Map<string, boolean>>(new Map())
  const sessionStreaming = ref<Map<string, boolean>>(new Map())
  const streamingAssistantMessageIds = new Map<string, string>()
  /** 当前执行的助手气泡 id：message_end 后保留，供即发即忘的迟到播报绑定原气泡。 */
  const sessionExecutionHostId = new Map<string, string>()
  /** 当前执行的流式轮次：只用于给实时 segment 打标，供进展播报插回触发轮。 */
  const sessionLiveRound = new Map<string, number>()
  /**
   * message_end 已收尾的流式气泡：message_end 先于终态帧到达并会删掉
   * streamingAssistantMessageIds，取消帧（CANCELLED/FAILED）晚到时靠这里找回气泡补
   * interrupted 标记。正常 COMPLETED 终态清掉；新执行 / 重拉覆盖同样清理。
   */
  const finishedStreamingAssistantMessageIds = new Map<string, string>()
  /**
   * 会话级 live 唤醒 trigger（子代理结果唤醒主代理），key 统一 String(sessionId)。
   * 仅存执行期 WS 帧（session_status RUNNING / session_snapshot）下发的实时来源，
   * 与持久化 message.metadata.triggerSource 互补；按 executionId 做归属切换，
   * 终态 / 会话删除 / reset 时清理。ref 整体替换以保证 computed 跟随。
   */
  const sessionWakeupTriggers = ref<Map<string, SessionWakeupTriggerRecord>>(new Map())
  /**
   * 已被取消、且没有未落库尾部正文的工具聚合气泡。取消后新执行接管（新的
   * executionId 触发 discardStaleStreamingBubble）时据此补 superseded，让 REST
   * 重拉整条替换；用户停止后普通续发不触发接管，气泡按唯一副本保留。
   */
  const pendingSupersedeBubbleIds = new Map<string, string>()
  /**
   * 最后已完成轮次（2026-12-07）：round_end 在该轮 ASSISTANT+TOOL 落库完成后才由后端
   * 发出，因此它是「通知落库顺序」的前端信号——后台子代理完成通知卡片的实时内联位置
   * 取登记时刻的该值。气泡收尾（message_end / 中断）时保留，供迟到通知定位；
   * 消息列表整体替换/清空时清除，新一轮 round_start(1) 重置（崩溃恢复轮次从 1 重计）。
   */
  const sessionLastCompletedRound = new Map<string, number>()
  const sessionLlmRetry = ref<Map<string, LlmRetryInfo>>(new Map())
  const sessionPendingApprovals = ref<Map<string, number>>(new Map())
  const sessionQueueMessages = ref<Map<string, QueueMessage[]>>(new Map())
  /** 飞书入站排队项（与本地 message_queue 并排展示，互不影响消费语义）。 */
  const sessionInboundQueue = ref<Map<string, FeishuInboundQueueItem[]>>(new Map())
  /** 会话上一轮执行是否失败（决定排队面板的滞留提示条）。 */
  const sessionLastRunFailed = ref<Map<string, boolean>>(new Map())
  /** 当前执行来源（飞书 / 本地 / 无），用于两组队列的「下一组」标注。 */
  const sessionRunningChannel = ref<Map<string, QueueRunningChannel>>(new Map())
  const sessionFileChanges = ref<Map<string, FileChange[]>>(new Map())
  /** 工作区 → 相对路径 → 实时变更修订号。只在 appendFileChange 时递增。 */
  const fileQuoteRevisions = ref<Map<string, Map<string, number>>>(new Map())
  const sessionPendingQuestions = ref<Map<string, PendingQuestion[]>>(new Map())
  /**
   * 已通过 WS 回答/取消/终态清理的 requestId（每会话最多保留 200 个）。
   * 历史页 REST 响应可能早于取消事件拍到旧 pending，回填时据此跳过，避免已答问题复活。
   */
  const resolvedAskQuestionIds = new Map<string, Set<string>>()
  const sessionExecutionErrors = ref<Map<string, string>>(new Map())
  const sessionMessageHasMore = ref<Map<string, boolean>>(new Map())
  const sessionMessageLoadingOlder = ref<Map<string, boolean>>(new Map())
  const sessionMessageNextBeforeId = ref<Map<string, string | null>>(new Map())
  /** 搜索定位窗口之后还有更新的轮次。游标是已加载窗口最后一条用户消息。 */
  const sessionMessageHasNewer = ref<Map<string, boolean>>(new Map())
  const sessionMessageLoadingNewer = ref<Map<string, boolean>>(new Map())
  const sessionMessageNextAfterId = ref<Map<string, string | null>>(new Map())
  /** 搜索定位到历史窗口时为 true：这段时间不把实时流式消息接到窗口尾部。 */
  const historyAnchored = ref<Set<string>>(new Set())
  const historyAnchorEpoch = ref<Map<string, number>>(new Map())
  // Phase cache for sessions not in the main list (e.g. side tasks)
  const sessionPhases = ref<Map<string, TaskPhase>>(new Map())

  /**
   * 暂存的落库通知（后台子代理完成卡片等），按会话排队。
   *
   * 后端把流式事件广播给该用户的所有连接（不按 subscribe 过滤），一个「已经跑起来、
   * 但本端没打开过」的会话，本地列表在 REST 历史到达前可能只有流式占位气泡，
   * 还没有启动本轮的用户消息。那种情况下通知没有锚点：按「插在流式气泡之前」的
   * 旧规则会落到 index 0，卡片整批串到时间线最前面，用户的问题反而被挤到回复下面
   * （useMessageRounds 还会把首个 user 之前的助手消息整批丢掉）。
   * 先在这里暂存，等用户消息或 REST 历史落地后按锚点补插。
   */
  const pendingNoticeMessages = ref<Map<string, ChatMessage[]>>(new Map())

  /**
   * 实时后台子代理完成通知条目（2026-12-07），按会话 → messageId → 条目。
   *
   * 通知本身是服务端落库的独立 assistant 消息，但执行期间整轮运行渲染成一条流式气泡，
   * 独立消息只能插在气泡之后（贴底），与刷新后按落库顺序看到的中间位置不一致。
   * 通知经 insertPersistedAssistantMessage 实时插入时，若存在宿主流式气泡则同时登记
   * 条目：由气泡按 anchorRound 内联渲染卡片，独立消息行在时间线上被抑制；宿主气泡被
   * REST 逐轮消息接管（终态/刷新）后条目收回，通知行按库内原位渲染，视觉位置重合。
   */
  const sessionLiveBackgroundNotices = ref<Map<string, Map<string, LiveBackgroundNotice>>>(new Map())

  const activeMessages = computed(() =>
    sessionMessages.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeTodos = computed(() =>
    sessionTodos.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeActivities = computed(() =>
    sessionActivities.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeContextWindow = computed(() =>
    sessionContextWindow.value.get(getActiveSessionId() ?? '') ?? null
  )

  const activeCompactionEvents = computed(() =>
    sessionCompactionEvents.value.get(getActiveSessionId() ?? '') ?? []
  )

  /** 当前会话全部播报（id 升序）：历史内联节点按 anchorMsgId 取用。 */
  const activeProgressNotes = computed(() => {
    const notes = sessionProgressNotes.value.get(getActiveSessionId() ?? '')
    if (notes == null || notes.size === 0) return []
    return [...notes.values()].sort((a, b) => Number(a.id) - Number(b.id))
  })

  /** 锚点消息已进入当前历史窗口：该播报应由 ChatRoundList 的历史节点接管。 */
  function isProgressNoteClaimedByHistory(sessionId: string, note: ProgressNote): boolean {
    if (note.anchorMsgId == null) return false
    const loadedIds = new Set(getMessages(sessionId).map(m => String(m.id)))
    return loadedIds.has(String(note.anchorMsgId))
  }

  /** 历史窗口扩大或刷新后，把已被锚点认领的实时播报从 live 集合收回。 */
  function pruneClaimedLiveProgressNotes(sessionId: string): void {
    const sid = String(sessionId)
    // 实时通知条目同场清理：所有「消息列表被整体/局部替换」的时机都会走到这里，
    // 宿主气泡已不在列表（终态 REST 接管）的条目在此收回，通知行按库内原位渲染。
    pruneDetachedLiveBackgroundNotices(sid)
    const liveKeys = sessionLiveProgressNoteKeys.value.get(sid)
    if (liveKeys == null || liveKeys.size === 0) return
    const notes = sessionProgressNotes.value.get(sid)
    const next = new Set<string>()
    for (const key of liveKeys) {
      const note = notes?.get(key)
      if (note != null && !isProgressNoteClaimedByHistory(sid, note)) next.add(key)
    }
    if (next.size === liveKeys.size) return
    sessionLiveProgressNoteKeys.value.set(sid, next)
    sessionProgressNoteLive.value.set(sid, next.size > 0)
    const hosts = sessionProgressNoteHostIds.value.get(sid)
    if (hosts != null) {
      const nextHosts = new Map<string, string>()
      for (const key of next) {
        const hostId = hosts.get(key)
        if (hostId != null) nextHosts.set(key, hostId)
      }
      if (nextHosts.size === 0) sessionProgressNoteHostIds.value.delete(sid)
      else sessionProgressNoteHostIds.value.set(sid, nextHosts)
    }
  }

  /**
   * 拿掉本轮里已被流式气泡覆盖的落库快照。
   * 这些快照若是播报锚点，历史通道会把实时播报收回；快照一旦删除，锚点不在列表里，
   * 要把仍由本端收到的播报放回实时气泡，否则这段说明会跟着快照一起消失。
   */
  function omitCoveredLiveSnapshots(sessionId: string, liveId: string) {
    const sid = String(sessionId)
    const list = getMessages(sid)
    const { messages, droppedIds } = withoutCoveredLiveSnapshots(list, liveId)
    if (droppedIds.length === 0) return
    sessionMessages.value.set(sid, messages)
    restoreLiveNotesForDroppedAnchors(sid, droppedIds, liveId)
  }

  function restoreLiveNotesForDroppedAnchors(sessionId: string, droppedIds: string[], hostFallback?: string) {
    if (droppedIds.length === 0) return
    const sid = String(sessionId)
    const notes = sessionProgressNotes.value.get(sid)
    if (notes == null || notes.size === 0) return
    const dropped = new Set(droppedIds)
    const liveKeys = new Set(sessionLiveProgressNoteKeys.value.get(sid) ?? [])
    const hosts = new Map(sessionProgressNoteHostIds.value.get(sid) ?? [])
    const fallback = hostFallback ?? sessionExecutionHostId.get(sid)
    let changed = false
    for (const [key, note] of notes) {
      if (note.anchorMsgId == null || !dropped.has(String(note.anchorMsgId))) continue
      if (liveKeys.has(key)) continue
      // 快照刚被删掉，锚点不可能再被历史接管；不管这条播报来自 WS 还是 REST 快照，
      // 都要由当前流式气泡接管，否则它会跟着锚点一起从界面上消失。
      const hostId = hosts.get(key) ?? fallback
      if (hostId == null) continue
      liveKeys.add(key)
      hosts.set(key, hostId)
      changed = true
    }
    if (!changed) return
    sessionLiveProgressNoteKeys.value.set(sid, liveKeys)
    sessionProgressNoteHostIds.value.set(sid, hosts)
    sessionProgressNoteLive.value.set(sid, true)
  }

  /**
   * 取「最新且未被历史通道认领」的一条实时播报（实时气泡节点用）。
   * 只遍历 WS origin 的 live 集合；REST 历史里锚点不在最近 5 轮窗口的旧播报仍是历史数据，
   * 不能因为「当前页面看不到锚点」就被新执行气泡接管。
   */
  function pickLiveProgressNote(sessionId: string): ProgressNote | null {
    const notes = sessionProgressNotes.value.get(sessionId)
    const liveKeys = sessionLiveProgressNoteKeys.value.get(sessionId)
    if (notes == null || liveKeys == null || liveKeys.size === 0) return null
    const hosts = sessionProgressNoteHostIds.value.get(sessionId)
    const ordered = [...notes.values()]
      .filter(note => liveKeys.has(progressNoteKey(note)) && hosts?.has(progressNoteKey(note)) === true)
      .sort((a, b) => Number(b.id) - Number(a.id))
    for (const note of ordered) {
      if (!isProgressNoteClaimedByHistory(sessionId, note)) return note
    }
    return null
  }

  const activeLiveProgressNote = computed(() =>
    pickLiveProgressNote(getActiveSessionId() ?? '')
  )

  /**
   * 当前仍由实时气泡接管、未被历史通道认领的全部播报（按 id 升序）。
   * 只取最新一条会让上一条播报在“下一条播报 / 同轮正文”出现时当场消失，
   * 历史刷新前用户会看到一段空窗；实时阶段应把所有未认领条目都留在触发轮位置。
   */
  function pickLiveProgressNotes(sessionId: string): ProgressNote[] {
    const notes = sessionProgressNotes.value.get(sessionId)
    const liveKeys = sessionLiveProgressNoteKeys.value.get(sessionId)
    if (notes == null || liveKeys == null || liveKeys.size === 0) return []
    const hosts = sessionProgressNoteHostIds.value.get(sessionId)
    return [...notes.values()]
      .filter(note => liveKeys.has(progressNoteKey(note)) && hosts?.has(progressNoteKey(note)) === true)
      .filter(note => !isProgressNoteClaimedByHistory(sessionId, note))
      .sort((a, b) => Number(a.id) - Number(b.id))
  }

  const activeCompacting = computed(() =>
    sessionCompacting.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeThinking = computed(() =>
    sessionThinking.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeStreaming = computed(() =>
    sessionStreaming.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeLlmRetry = computed(() =>
    sessionLlmRetry.value.get(getActiveSessionId() ?? '') ?? null
  )

  const activeQueueMessages = computed(() =>
    sessionQueueMessages.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeInboundQueue = computed(() =>
    sessionInboundQueue.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeLastRunFailed = computed(() =>
    sessionLastRunFailed.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeRunningChannel = computed<QueueRunningChannel>(() =>
    sessionRunningChannel.value.get(getActiveSessionId() ?? '') ?? null
  )

  const activeFileChanges = computed(() =>
    sessionFileChanges.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activePendingQuestions = computed(() =>
    sessionPendingQuestions.value.get(getActiveSessionId() ?? '') ?? []
  )

  const activeExecutionError = computed(() =>
    sessionExecutionErrors.value.get(getActiveSessionId() ?? '') ?? null
  )

  const activeMessageHasMore = computed(() =>
    sessionMessageHasMore.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeMessageLoadingOlder = computed(() =>
    sessionMessageLoadingOlder.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeMessageNextBeforeId = computed(() =>
    sessionMessageNextBeforeId.value.get(getActiveSessionId() ?? '') ?? null
  )

  const activeMessageHasNewer = computed(() =>
    sessionMessageHasNewer.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeMessageLoadingNewer = computed(() =>
    sessionMessageLoadingNewer.value.get(getActiveSessionId() ?? '') ?? false
  )

  const activeMessageNextAfterId = computed(() =>
    sessionMessageNextAfterId.value.get(getActiveSessionId() ?? '') ?? null
  )

  // --- Message cache actions ---

  /** ensureStreamingAssistantMessage 生成的本地流式占位气泡 id（占位 key → 真实 sid 迁移时据此重新注册）。 */
  const STREAMING_PLACEHOLDER_ID = /^msg_\d+_assistant$/

  function setMessages(sessionId: string, messages: ChatMessage[]) {
    const sid = String(sessionId)
    finishedStreamingAssistantMessageIds.delete(sid)
    pendingSupersedeBubbleIds.delete(sid)
    // 整体替换/占位迁移/编辑回滚/历史定位：流式运行态重置，live trigger 归属一并清，
    // 避免旧执行的唤醒来源残留到被替换的消息上下文（常规 REST 接管走 applyFetchedMessages，
    // 不在此清，trigger 保留到终态/持久 metadata 接管）。
    setWakeupTrigger(sid, null)
    sessionMessages.value.set(sid, messages)
    pruneClaimedLiveProgressNotes(sid)
    // 边路任务首发时占位 key（tabId）下挂着流式占位气泡；side_session_created 后用
    // setMessages(newId, [...tempMsgs]) + clearMessages(placeholderKey) 整体迁移，两个 action
    // 都会删注册。末条是本地流式占位气泡时把注册改记到新 key，否则首个 content_delta
    // 认不出尾部气泡会新建一个，同一轮回复被劈成「空白气泡 + 新气泡」。中断气泡已终结，不重新注册。
    const last = messages[messages.length - 1]
    if (last && last.role === 'assistant' && !last.interrupted && STREAMING_PLACEHOLDER_ID.test(String(last.id))) {
      streamingAssistantMessageIds.set(sid, String(last.id))
      sessionExecutionHostId.set(sid, String(last.id))
    } else {
      streamingAssistantMessageIds.delete(sid)
      sessionExecutionHostId.delete(sid)
      sessionLiveRound.delete(sid)
      sessionLastCompletedRound.delete(sid)
    }
    // 占位 key → 真实 sid 迁移时，用户消息随消息一起到位，暂存的通知可以补插了
    flushPendingNotices(sid)
  }

  /**
   * REST 历史覆盖缓存时，保留缓存里「REST 未覆盖」的消息。
   * REST 默认带 roundLimit（只回最近 N 轮，hasMore=true 表示还有更早的历史），
   * 而本地缓存可能已通过分页加载了更多轮次。此时若直接用 REST 结果整体替换，
   * 已加载的更早轮次会被丢弃，消息区内容塌陷、滚动位置被浏览器钳制，
   * 表现为发送消息后对话区跳到顶部且不再自动跟随。
   *
   * 保留规则（从尾部向前）：
   *  - 队列自动消费刚写入的用户消息（还没出现在 REST 响应里）
   *  - 正在流式输出的助手气泡
   *  - 被 REST 回显替换掉的乐观用户消息（按内容匹配，不重复上屏）
   * 遇到第一条 REST 已有的消息就停：其后是 REST 覆盖范围，交由 REST 结果。
   */
  function applyFetchedMessages(
    sessionId: string,
    messages: ChatMessage[],
    options?: { preserveStreamingAssistant?: boolean },
  ) {
    const sid = String(sessionId)
    const local = getMessages(sid)
    const localIds = new Set(local.map(m => String(m.id)))
    const fetchedIds = new Set(messages.map(m => String(m.id)))
    const newlyFetchedUsers = messages.filter(m => m.role === 'user' && !localIds.has(String(m.id)))
    // 本地已加载、但 REST 本次未返回的更早轮次：保留在头部。
    // REST 默认带 roundLimit（只回最近 N 轮，hasMore=true 表示还有更早历史），
    // 本地可能已通过分页加载更多轮次；此处只保留「第一条 REST 已有消息」之前的本地消息，
    // 之后的本地消息属于尾部（队列消费 / 流式气泡 / 待替换乐观消息），交给下方逻辑处理。
    let firstFetchedIndex = -1
    for (let i = 0; i < local.length; i++) {
      if (fetchedIds.has(String(local[i].id))) { firstFetchedIndex = i; break }
    }
    // 仅剔除「乐观用户消息被 REST 回显替换」；内容相同不足以判定同一条，
    // 否则分页加载过的重复指令历史会被静默删掉。与 tail 分支保持同一判定。
    const earlier = firstFetchedIndex > 0
      ? local.slice(0, firstFetchedIndex).filter(m => !(m.role === 'user'
        && isOptimisticUserId(String(m.id))
        && newlyFetchedUsers.some(fetched => isOptimisticEchoOf(fetched, m))))
      : []
    // 缓存与本页没有共同 id 时，倒序扫描不会在分页边界停下，不能把旧提问当作新增消息。
    // 普通旧轮次由向上分页补回；有中断气泡的旧轮次要连同提问保留在页首。
    const windowStart = firstFetchedIndex < 0 ? messages.find(m => m.role === 'user') : undefined
    const tail: ChatMessage[] = []
    let lastFetchedIndex = -1
    let tailAfterRound = 0
    for (let i = local.length - 1; i >= 0; i--) {
      const message = local[i]
      if (fetchedIds.has(String(message.id))) { lastFetchedIndex = i; break }
      if (windowStart && message.role === 'user' && beforeFetchedWindow(message, windowStart)) {
        // 倒序扫描时，本轮需保留的中断回复等已在 tail 开头，连同提问移到页首。
        const kept = tail.splice(0, tail.length - tailAfterRound)
        if (kept.length) earlier.unshift(message, ...kept)
        continue
      }
      const isStreamingAssistant = message.role === 'assistant'
        && streamingAssistantMessageIds.get(sid) === String(message.id)
      const isReplacedOptimisticUser = message.role === 'user'
        && isOptimisticUserId(String(message.id))
        && newlyFetchedUsers.some(fetched => isOptimisticEchoOf(fetched, message))
      // 中断气泡默认保留（已流出内容的唯一副本）；但同轮已落库时它只是本地回显，
      // 保留会显示重复回复（停止点击与服务端落库/完成广播的竞态）
      const isInterruptedEcho = isInterruptedAssistant(message) && echoesPersistedReply(local, i, messages);
      if (!isReplacedOptimisticUser
        && (message.role !== 'assistant' || (options?.preserveStreamingAssistant && isStreamingAssistant)
          || (isInterruptedAssistant(message) && !isInterruptedEcho))) {
        tail.unshift(message)
      }
      if (message.role === 'user') tailAfterRound = tail.length
    }
    // 被中止轮次服务端不落库，带中断标记的助手气泡是已流出内容的唯一副本。尾部规则只覆盖
    // 「最后一条已落库消息」之后的范围；落在两条已落库消息之间的中断气泡（下一轮完成后再
    // 重拉就会出现）会被 REST 覆盖范围吞掉，按原相对位置插回：插到它之后第一条已落库
    // 消息的 REST 版本之前。升序处理，同锚点的多条保持原有先后。
    const fetched = [...messages]
    for (let i = Math.max(firstFetchedIndex, 0); i < lastFetchedIndex; i++) {
      const message = local[i]
      if (fetchedIds.has(String(message.id)) || !isInterruptedAssistant(message)) continue
      // 同轮已落库的回显不插回（否则与 REST 的完整回复重复显示）
      if (echoesPersistedReply(local, i, fetched)) continue
      let anchor = -1
      for (let j = i + 1; j < local.length; j++) {
        if (!fetchedIds.has(String(local[j].id))) continue
        anchor = fetched.findIndex(m => String(m.id) === String(local[j].id))
        break
      }
      fetched.splice(anchor < 0 ? fetched.length : anchor, 0, message)
    }
    const prevStreamingId = streamingAssistantMessageIds.get(sid)
    const merged = [...earlier, ...fetched, ...tail]
    // 先拿掉本轮快照再认领播报：锚点消息若留在列表里，实时播报会让位给一条即将被去掉的快照。
    const reconciled = prevStreamingId && tail.some(m => String(m.id) === prevStreamingId)
      ? withoutCoveredLiveSnapshots(merged, prevStreamingId)
      : { messages: merged, droppedIds: [] as string[] }
    const nextMessages = reconciled.messages
    sessionMessages.value.set(sid, nextMessages.length > 0 ? nextMessages : messages)
    restoreLiveNotesForDroppedAnchors(sid, reconciled.droppedIds, prevStreamingId ?? undefined)
    pruneClaimedLiveProgressNotes(sid)
    if (prevStreamingId && tail.some(m => String(m.id) === prevStreamingId)) {
      streamingAssistantMessageIds.set(sid, prevStreamingId)
      sessionExecutionHostId.set(sid, prevStreamingId)
    } else {
      streamingAssistantMessageIds.delete(sid)
      finishedStreamingAssistantMessageIds.delete(sid)
      pendingSupersedeBubbleIds.delete(sid)
      sessionExecutionHostId.delete(sid)
      sessionLiveRound.delete(sid)
      sessionLastCompletedRound.delete(sid)
    }
    // REST 历史带回本轮用户消息：暂存的通知在这里拿到锚点
    flushPendingNotices(sid)
  }

  function prependMessages(sessionId: string, messages: ChatMessage[]) {
    const sid = String(sessionId)
    const existing = getMessages(sid)
    const existingIds = new Set(existing.map(m => String(m.id)))
    const older = messages.filter(m => !existingIds.has(String(m.id)))
    sessionMessages.value.set(sid, [...older, ...existing])
    pruneClaimedLiveProgressNotes(sid)
    flushPendingNotices(sid)
  }

  function appendMessages(sessionId: string, messages: ChatMessage[]) {
    const sid = String(sessionId)
    const existing = getMessages(sid)
    const existingIds = new Set(existing.map(m => String(m.id)))
    const newer = messages.filter(m => !existingIds.has(String(m.id)))
    if (newer.length === 0) return
    sessionMessages.value.set(sid, [...existing, ...newer])
    pruneClaimedLiveProgressNotes(sid)
    flushPendingNotices(sid)
  }

  function setMessagePageState(sessionId: string, hasMore: boolean, nextBeforeId: string | null) {
    const sid = String(sessionId)
    sessionMessageHasMore.value.set(sid, hasMore)
    sessionMessageNextBeforeId.value.set(sid, nextBeforeId)
  }

  function setMessageNewerState(sessionId: string, hasNewer: boolean, nextAfterId: string | null) {
    const sid = String(sessionId)
    sessionMessageHasNewer.value.set(sid, hasNewer)
    sessionMessageNextAfterId.value.set(sid, nextAfterId)
  }

  function setLoadingOlderMessages(sessionId: string, loading: boolean) {
    sessionMessageLoadingOlder.value.set(String(sessionId), loading)
  }

  function setLoadingNewerMessages(sessionId: string, loading: boolean) {
    sessionMessageLoadingNewer.value.set(String(sessionId), loading)
  }

  function getMessageHasMore(sessionId: string): boolean {
    return sessionMessageHasMore.value.get(String(sessionId)) ?? false
  }

  function getMessageLoadingOlder(sessionId: string): boolean {
    return sessionMessageLoadingOlder.value.get(String(sessionId)) ?? false
  }

  function getMessageNextBeforeId(sessionId: string): string | null {
    return sessionMessageNextBeforeId.value.get(String(sessionId)) ?? null
  }

  function getMessageHasNewer(sessionId: string): boolean {
    return sessionMessageHasNewer.value.get(String(sessionId)) ?? false
  }

  function getMessageLoadingNewer(sessionId: string): boolean {
    return sessionMessageLoadingNewer.value.get(String(sessionId)) ?? false
  }

  function getMessageNextAfterId(sessionId: string): string | null {
    return sessionMessageNextAfterId.value.get(String(sessionId)) ?? null
  }

  function clearMessagePageState(sessionId: string) {
    const sid = String(sessionId)
    sessionMessageHasMore.value.delete(sid)
    sessionMessageLoadingOlder.value.delete(sid)
    sessionMessageNextBeforeId.value.delete(sid)
    sessionMessageHasNewer.value.delete(sid)
    sessionMessageLoadingNewer.value.delete(sid)
    sessionMessageNextAfterId.value.delete(sid)
  }

  function isHistoryAnchored(sessionId: string): boolean {
    return historyAnchored.value.has(String(sessionId))
  }

  function historyAnchorEpochOf(sessionId: string): number {
    return historyAnchorEpoch.value.get(String(sessionId)) ?? 0
  }

  function setHistoryAnchored(sessionId: string, anchored: boolean) {
    const sid = String(sessionId)
    if (historyAnchored.value.has(sid) === anchored) return
    const next = new Set(historyAnchored.value)
    if (anchored) {
      next.add(sid)
      const epochs = new Map(historyAnchorEpoch.value)
      epochs.set(sid, (epochs.get(sid) ?? 0) + 1)
      historyAnchorEpoch.value = epochs
    } else {
      next.delete(sid)
    }
    historyAnchored.value = next
  }

  /**
   * 追加用户消息。
   *
   * options.beforeLiveStream：远端回显专用（user_message_saved 里无本端乐观消息可匹配的
   * 分支）。后端广播不按 subscribe 过滤，这条消息在本端可能先由流式 delta 建出了本轮气泡，
   * 追加会把提问排到回复下面；插到气泡之前，还能让随后的 ensureStreamingAssistantMessage
   * 认出尾部就是本轮气泡、继续往里追加，而不是另起一个空气泡。
   * 本端发送链路（先加乐观消息、后建气泡）不能用这个选项：那时尾部的 tracked 气泡属于
   * 上一轮，插到它前面会让两轮回复并进同一条气泡。
   */
  function addUserMessage(sessionId: string, msg: ChatMessage, options?: { beforeLiveStream?: boolean }) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    const list = getMessages(sid)
    const msgId = String(msg.id)
    if (list.some(m => String(m.id) === msgId)) return
    let next = [...list, msg]
    if (options?.beforeLiveStream) {
      const liveId = streamingAssistantMessageIds.get(sid)
      const tailIndex = list.length - 1
      if (liveId != null && tailIndex >= 0 && String(list[tailIndex].id) === liveId) {
        next = [...list]
        next.splice(tailIndex, 0, msg)
      }
    }
    sessionMessages.value.set(sid, next)
    // 用户消息就是通知的锚点：之前暂存的卡片到这里才能定位
    flushPendingNotices(sid)
  }

  function addAssistantMessage(sessionId: string, msg: ChatMessage) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    const list = getMessages(sid)
    sessionMessages.value.set(sid, [...list, msg])
    pruneClaimedLiveProgressNotes(sid)
  }

  /**
   * 插入非流式的助手消息（后台子代理完成通知等由服务端直接落库的消息）。
   *
   * 没有派发锚点时插在本轮流式气泡之前：通知不属于这一轮正在写的正文，不该沉到输出下面。
   * 派发锚点落在流式气泡自身上时，通知会排到该气泡之后；ensureStreamingAssistantMessage
   * 仍复用这条已登记的气泡，不会因此再新建一条，把同一次工具调用画两遍。
   *
   * 这正是后台子代理在主会话执行中完成时的真实时序：通知插入时主线还在流式输出。
   *
   * 插入位置按优先级取：
   *  1. 派发该子代理的 spawn_subagent / subagent_followup 消息之后——与服务端落库顺序
   *     一致（见 findSpawnCallIndex）。子代理在后台跑，主线往往已推进到后面几条消息，
   *     只按气泡插会让卡片漂到时间线顶部。
   *  2. 本轮提问之后、流式气泡之前。
   *  3. 都没有锚点（列表里还没有本轮提问）时暂存，等用户消息/历史落地后补插。
   * 绝不能插到列表里最后一条 user 消息之前：广播不按 subscribe 过滤，进行中会话被
   * 打开/刷新时本地可能只有流式气泡，那时插就等于把卡片顶到时间线最前面，
   * useMessageRounds 还会把首个 user 之前的助手消息整批丢掉（卡片直接消失）。
   */
  function insertPersistedAssistantMessage(sessionId: string, msg: ChatMessage) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    const list = getMessages(sid)
    const msgId = String(msg.id)
    // REST 历史已带回该通知时不再插（WS 广播与 fetch 两条路径都会到）
    if (list.some(m => String(m.id) === msgId)) return

    let lastUserIndex = -1
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.role === 'user') { lastUserIndex = i; break }
    }
    if (lastUserIndex < 0) {
      const pending = pendingNoticeMessages.value.get(sid) ?? []
      if (!pending.some(m => String(m.id) === msgId)) {
        pendingNoticeMessages.value.set(sid, [...pending, msg])
      }
      return
    }

    // 后台子代理完成通知优先按「派发它的那条工具调用」定位，和服务端落库顺序对齐。
    // 追问（subagent_followup）复用同一 child_session_id，findSpawnCallIndex 取最后一条匹配。
    // 卡片最终位置由「收集结果的 wait/check 行」决定（登记条目 + 渲染期规则），独立行
    // 只是 REST 接管前的占位副本，位置不影响观感——有宿主气泡即登记内联条目。
    const childSessionId = getBackgroundCompletion(msg)?.childSessionId
    const spawnIndex = childSessionId != null ? findSpawnCallIndex(list, childSessionId) : -1
    if (spawnIndex >= 0) {
      const next = [...list]
      next.splice(Math.max(spawnIndex + 1, lastUserIndex + 1), 0, msg)
      sessionMessages.value.set(sid, next)
      registerLiveBackgroundNotice(sid, msg)
      pruneClaimedLiveProgressNotes(sid)
      return
    }

    const liveId = streamingAssistantMessageIds.get(sid)
    const streamTailIndex = list.length - 1
    const hasStreamTail = liveId != null
      && streamTailIndex >= 0
      && String(list[streamTailIndex].id) === liveId
    // 流式气泡排在本轮提问之前（用户消息迟到的竞态残留）时，退到提问之后，
    // 保证通知永远不属于「首个 user 之前」的那批消息。
    const insertIndex = hasStreamTail
      ? Math.max(streamTailIndex, lastUserIndex + 1)
      : list.length
    const next = [...list]
    next.splice(insertIndex, 0, msg)
    sessionMessages.value.set(sid, next)
    registerLiveBackgroundNotice(sid, msg)
    pruneClaimedLiveProgressNotes(sid)
  }

  /**
   * 用户消息/REST 历史落地后，把暂存的通知按锚点补插进列表。
   *
   * options.allowTailAppend：本轮提问本端始终没见过（进行中会话被打开、跑完都没等到
   * 用户消息落地）时的兜底。此时锚点永远不出现，继续暂存等于卡片一直不显示，退化为
   * 直接追加；顺序不理想，但后续重拉历史会按服务端顺序归位。
   */
  function flushPendingNotices(sessionId: string, options?: { allowTailAppend?: boolean }) {
    const sid = String(sessionId)
    const pending = pendingNoticeMessages.value.get(sid)
    if (pending == null || pending.length === 0) return
    pendingNoticeMessages.value.delete(sid)
    if (options?.allowTailAppend
      && !(getMessages(sid)).some(m => m.role === 'user')) {
      const list = getMessages(sid)
      const known = new Set(list.map(m => String(m.id)))
      const fresh = pending.filter(m => !known.has(String(m.id)))
      if (fresh.length > 0) sessionMessages.value.set(sid, [...list, ...fresh])
      return
    }
    // 仍然没有锚点时会重新暂存，等下一次落地
    for (const msg of pending) {
      insertPersistedAssistantMessage(sid, msg)
    }
  }

  /**
   * 通知实时插入成功后登记内联条目（2026-12-07）：执行期间整轮运行渲染成一条流式气泡，
   * 独立通知消息只能插在气泡之后贴底，与刷新后按落库顺序的中间位置不一致。登记后由
   * 宿主气泡按 anchorRound 内联渲染卡片，独立消息行在时间线上被抑制（ChatRoundList）。
   *
   * anchorRound 取登记时刻的「最后已完成轮次」——round_end 在该轮落库完成后才发出，
   * 与服务端把通知追加在最后已落库轮之后的顺序一致；登记时冻结，不随后续轮次回填。
   * 宿主优先当前流式气泡，message_end 后沿用 sessionExecutionHostId（与实时播报同款）；
   * 没有宿主（会话空闲）时不登记，独立消息按库序追加本身就是正确位置。
   */
  function registerLiveBackgroundNotice(sessionId: string, msg: ChatMessage): void {
    const sid = String(sessionId)
    const meta = getBackgroundCompletion(msg)
    if (meta == null) return
    const hostId = streamingAssistantMessageIds.get(sid) ?? sessionExecutionHostId.get(sid) ?? null
    if (hostId == null) return
    const lastCompleted = sessionLastCompletedRound.get(sid)
    const liveRound = sessionLiveRound.get(sid) ?? 0
    const anchorRound = lastCompleted ?? (liveRound > 0 ? liveRound - 1 : 0)
    const notices = sessionLiveBackgroundNotices.value.get(sid) ?? new Map<string, LiveBackgroundNotice>()
    notices.set(String(msg.id), {
      messageId: String(msg.id),
      content: msg.content,
      meta,
      hostBubbleId: hostId,
      anchorRound,
    })
    sessionLiveBackgroundNotices.value.set(sid, notices)
  }

  /**
   * 收回宿主气泡已不在消息列表里的内联条目：终态/刷新后气泡被 REST 逐轮消息整体接管，
   * 通知行按库内原位渲染（与内联位置视觉重合），条目完成使命即收回。判定用「宿主是否
   * 存活」而非「消息是否已认领」——执行中 preserve 重拉会把通知行挪到气泡之前（快照被
   * 摘、通知被保留），此时仍须由内联节点接管，否则卡片位置回退。
   */
  function pruneDetachedLiveBackgroundNotices(sessionId: string): void {
    const sid = String(sessionId)
    const notices = sessionLiveBackgroundNotices.value.get(sid)
    if (notices == null || notices.size === 0) return
    const list = getMessages(sid)
    const knownIds = new Set(list.map(m => String(m.id)))
    const next = new Map<string, LiveBackgroundNotice>()
    for (const [key, entry] of notices) {
      if (knownIds.has(entry.hostBubbleId)) next.set(key, entry)
    }
    if (next.size === notices.size) return
    if (next.size === 0) sessionLiveBackgroundNotices.value.delete(sid)
    else sessionLiveBackgroundNotices.value.set(sid, next)
  }

  /** 该气泡上要内联渲染的全部实时通知条目（anchorRound 升序）。 */
  function getLiveBackgroundNotices(sessionId: string, hostMessageId: string | null | undefined): LiveBackgroundNotice[] {
    const sid = String(sessionId)
    const notices = sessionLiveBackgroundNotices.value.get(sid)
    if (notices == null || notices.size === 0) return []
    const result: LiveBackgroundNotice[] = []
    for (const entry of notices.values()) {
      if (hostMessageId != null && entry.hostBubbleId === String(hostMessageId)) result.push(entry)
    }
    return result.sort((a, b) => a.anchorRound - b.anchorRound)
  }

  /**
   * 时间线抑制集合：条目宿主气泡仍存活时，对应通知的独立消息行由内联节点代表，
   * 不在时间线上重复渲染。宿主已死的条目不进集合——宁可让独立消息行照常渲染，
   * 也不能让卡片既不在气泡内、又被抑制消失。
   */
  function getLiveNoticeClaimedMessageIds(sessionId: string): Set<string> {
    const sid = String(sessionId)
    const notices = sessionLiveBackgroundNotices.value.get(sid)
    if (notices == null || notices.size === 0) return new Set()
    const list = getMessages(sid)
    const knownIds = new Set(list.map(m => String(m.id)))
    const claimed = new Set<string>()
    for (const [key, entry] of notices) {
      if (knownIds.has(entry.hostBubbleId)) claimed.add(key)
    }
    return claimed
  }

  function clearLiveBackgroundNotices(sessionId: string): void {
    sessionLiveBackgroundNotices.value.delete(String(sessionId))
  }

  function ensureStreamingAssistantMessage(sessionId: string): ChatMessage {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) {
      return {
        id: `anchored_${sid}`,
        role: 'assistant',
        content: '',
        createdAt: nowDateTime(),
        toolCalls: [],
        segments: [],
      }
    }
    const list = getMessages(sid)
    // 登记的气泡不一定还在最后一条。派发和等待在同一条气泡里时，完成通知按派发位置
    // 插到它后面。只认尾部会新建一条空气泡，切回会话时订阅重放的 tool_call_start
    // 落到新气泡上，同一次调用出现两份，直到刷新。后面有新的用户消息才是新一轮。
    const liveId = streamingAssistantMessageIds.get(sid)
    if (liveId) {
      const liveIndex = list.findIndex(m => String(m.id) === liveId)
      const existing = liveIndex >= 0 ? list[liveIndex] : undefined
      const hasUserAfter = liveIndex >= 0 && list.slice(liveIndex + 1).some(m => m.role === 'user')
      if (existing?.role === 'assistant' && !existing.interrupted && !hasUserAfter) {
        if (!existing.toolCalls) existing.toolCalls = []
        if (!existing.segments) existing.segments = []
        finishedStreamingAssistantMessageIds.delete(sid)
        pendingSupersedeBubbleIds.delete(sid)
        sessionExecutionHostId.set(sid, String(existing.id))
        // 设置页往返会重拉历史并把工具轮快照接回这条气泡前面。正文已经在气泡里，快照再画一遍。
        omitCoveredLiveSnapshots(sid, String(existing.id))
        return existing
      }
    }

    const msg: ChatMessage = {
      id: `msg_${Date.now()}_assistant`,
      role: 'assistant',
      content: '',
      createdAt: nowDateTime(),
      toolCalls: [],
      segments: []
    }
    finishedStreamingAssistantMessageIds.delete(sid)
    pendingSupersedeBubbleIds.delete(sid)
    streamingAssistantMessageIds.set(sid, String(msg.id))
    sessionExecutionHostId.set(sid, String(msg.id))
    sessionMessages.value.set(sid, [...list, msg])
    return msg
  }

  /**
   * fetchMessages 用 REST 历史覆盖缓存后，把覆盖前仍在 running 的工具调用合并回去，
   * 避免切换进行中任务时丢失工具右侧转圈状态。
   */
  function getMessages(sessionId: string): ChatMessage[] {
    return sessionMessages.value.get(String(sessionId)) ?? []
  }

  /** 发送失败回滚：移除尾部空 assistant 占位气泡（无内容且无工具调用），并清理其流式登记。 */
  function removeTrailingEmptyAssistant(sessionId: string) {
    const sid = String(sessionId)
    const list = sessionMessages.value.get(sid)
    if (!list || list.length === 0) return
    const lastMsg = list[list.length - 1]
    if (lastMsg?.role !== 'assistant' || lastMsg.content || (lastMsg.toolCalls?.length)) return
    list.pop()
    if (streamingAssistantMessageIds.get(sid) === String(lastMsg.id)) {
      streamingAssistantMessageIds.delete(sid)
      sessionExecutionHostId.delete(sid)
      sessionLiveRound.delete(sid)
      sessionLastCompletedRound.delete(sid)
      finishedStreamingAssistantMessageIds.delete(sid)
      pendingSupersedeBubbleIds.delete(sid)
    }
  }

  /**
   * 发送失败回滚：移除最后一条乐观插入的用户消息（本地 id，无服务端 id）。
   * 与 removeTrailingEmptyAssistant 配对调用，避免失败后留下幽灵气泡。
   */
  function removeLastUserMessage(sessionId: string) {
    const sid = String(sessionId)
    const list = sessionMessages.value.get(sid)
    if (!list || list.length === 0) return
    const lastMsg = list[list.length - 1]
    if (lastMsg?.role !== 'user') return
    const id = String(lastMsg.id)
    // 仅回滚本地乐观消息（msg_/side_user_ 前缀）；已落库消息由 fetchSession 覆盖
    if (!id.startsWith('msg_') && !id.startsWith('side_user_')) return
    list.pop()
  }

  // 流式期间数组引用替换节流：delta 高频到达时避免每字符 O(n) 复制整条消息数组。
  // 元素本身深层响应式，原地修改即时生效；引用替换仅服务于以数组身份为依赖的 watcher（150ms 节流）。
  const pendingArrayNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>()
  function notifyMessagesUpdate(sid: string) {
    if (pendingArrayNotifyTimers.has(sid)) return
    pendingArrayNotifyTimers.set(sid, setTimeout(() => {
      pendingArrayNotifyTimers.delete(sid)
      const list = sessionMessages.value.get(sid)
      if (list) sessionMessages.value.set(sid, [...list])
    }, 150))
  }

  function setLiveRound(sessionId: string, round: number) {
    const value = Number(round)
    if (Number.isFinite(value) && value > 0) sessionLiveRound.set(String(sessionId), value)
    // 新一轮执行从 1 计（崩溃恢复同样重计）：重置已完成轮次，避免旧执行的高轮次垫底
    if (Number.isFinite(value) && value <= 1) sessionLastCompletedRound.set(String(sessionId), 0)
  }

  /**
   * round_end 到达即「该轮 ASSISTANT+TOOL 已落库」（后端 await 落库后才发 round_end），
   * 记录下来供后台子代理完成通知卡片定位落库顺序中的轮次边界。气泡收尾不清除：
   * message_end 后迟到的通知仍要按最后已完成轮内联。
   */
  function markRoundCompleted(sessionId: string, round: number) {
    const value = Number(round)
    if (!Number.isFinite(value) || value <= 0) return
    const sid = String(sessionId)
    const current = sessionLastCompletedRound.get(sid)
    if (current == null || value > current) sessionLastCompletedRound.set(sid, value)
  }

  function appendDelta(sessionId: string, delta: string) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    sessionStreaming.value.set(sid, true)
    const lastMsg = ensureStreamingAssistantMessage(sid)
    appendTextDelta(lastMsg, delta, sessionLiveRound.get(sid))
    notifyMessagesUpdate(sid)
  }

  function appendThinkingDelta(sessionId: string, delta: string) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    const lastMsg = ensureStreamingAssistantMessage(sid)
    appendThinkingDeltaUtil(lastMsg, delta, sessionLiveRound.get(sid))
    notifyMessagesUpdate(sid)
  }

  function resetStreamingAssistantMessage(sessionId: string) {
    const sid = String(sessionId)
    const list = getMessages(sid)
    const lastMsg = list[list.length - 1]
    if (lastMsg?.role !== 'assistant'
        || streamingAssistantMessageIds.get(sid) !== String(lastMsg.id)) return
    discardAbortedStreamTail(lastMsg)
    sessionStreaming.value.set(sid, false)
    sessionThinking.value.set(sid, true)
    sessionMessages.value.set(sid, [...list])
  }

  const TASK_TOOL_NAMES = new Set(['task_create', 'task_update', 'task_delete', 'task_list'])
  // 用户隐藏工具（report_issue，2026-11-27 agent-issue-report）：服务端实时流已过滤，
  // 此处为纵深防御（防未来新路径漏过滤）；start/result 对称拦截同 task 工具口径。
  const USER_HIDDEN_TOOL_NAMES = new Set(['report_issue'])
  const filteredToolCallIds = new Set<string>()

  function appendToolCallStart(sessionId: string, data: { tool_call_id: string; tool_name: string; arguments?: string; elapsed_ms?: number }) {
    if (isHistoryAnchored(sessionId)) return
    if (TASK_TOOL_NAMES.has(data.tool_name) || USER_HIDDEN_TOOL_NAMES.has(data.tool_name)) {
      filteredToolCallIds.add(data.tool_call_id)
      // 跳过 task 工具，但在末尾 text 段追加换行，保证后续文本不与前文粘连
      const sid = String(sessionId)
      const lastMsg = ensureStreamingAssistantMessage(sid)
      // 记下「本条气泡原本带隐藏工具」：分段时不能把它只凭末尾 text 当成最终答复。
      lastMsg.hadHiddenToolCalls = true
      const list = getMessages(sid)
      if (lastMsg.segments?.length) {
        const lastSeg = lastMsg.segments[lastMsg.segments.length - 1]
        if (lastSeg.type === 'text') {
          lastSeg.content += '\n\n'
          sessionMessages.value.set(sid, [...list])
        }
      }
      return
    }
    const sid = String(sessionId)
    const lastMsg = ensureStreamingAssistantMessage(sid)
    let input: Record<string, unknown> | undefined
    if (data.arguments) {
      try { input = JSON.parse(data.arguments) } catch { /* ignore */ }
    }
    appendToolCallStartUtil(lastMsg, {
      id: data.tool_call_id,
      name: data.tool_name,
      input,
      status: 'running',
      isExpanded: false,
      argsStreaming: true,
      argumentsText: data.arguments || '',
      // 执行中耗时起表：实时事件以收包时刻为准；订阅重放的在途调用带 elapsed_ms（服务端
      // 已耗时），基座换算到真正的开始时刻，页面刷新/重连后不再从 0 起表
      startedAtMs: elapsedBaseMs(data.elapsed_ms)
    }, sessionLiveRound.get(sid))
    const list = getMessages(sid)
    sessionMessages.value.set(sid, [...list])
  }

  function updateToolCallResult(sessionId: string, data: {
    tool_call_id: string
    tool_name?: string
    result: string
    status?: string
    summary?: string
    preview?: { media_type?: string; mime?: string; data_uri?: string }
    approval_mark?: { mode: ToolApprovalMarkMode; approved: boolean; reason: string }
    result_truncated?: boolean
  }) {
    if (isHistoryAnchored(sessionId)) return
    const sid = String(sessionId)
    const lastMsg = ensureStreamingAssistantMessage(sid)
    if (!lastMsg.toolCalls) lastMsg.toolCalls = []
    let call = lastMsg.toolCalls.find(c => c.id === data.tool_call_id)
    if (!call) {
      // tool_call_start 被跳过（如 task 工具），不创建新的 tool call
      if (filteredToolCallIds.has(data.tool_call_id)) {
        filteredToolCallIds.delete(data.tool_call_id)
        lastMsg.hadHiddenToolCalls = true
        return
      }
      call = {
        id: data.tool_call_id,
        name: data.tool_name || 'tool',
        status: 'running',
        isExpanded: false,
        argsStreaming: false
      }
      lastMsg.toolCalls.push(call)
      if (!lastMsg.segments) lastMsg.segments = []
      const round = sessionLiveRound.get(sid)
      lastMsg.segments.push({ type: 'tool', callId: data.tool_call_id, ...(round != null ? { round } : {}) })
    }
    if (data.tool_name && (!call.name || call.name === 'tool')) call.name = data.tool_name
    call.result = data.result
    // WS 事件 status 任意字符串不进联合：仅接受已知枚举，未知值回落 success（OD-14）
    call.status = data.status === 'pending' || data.status === 'running' || data.status === 'error'
      ? data.status
      : 'success'
    call.isExpanded = false
    call.argsStreaming = false
    if (data.summary) call.summary = data.summary
    if (data.preview) call.preview = data.preview
    if (data.approval_mark) call.approvalMark = data.approval_mark
    if (data.result_truncated) call.resultTruncated = true
    const list = getMessages(sid)
    sessionMessages.value.set(sid, [...list])
  }

  function updateToolCallArgs(sessionId: string, data: { tool_call_id: string; arguments: string }) {
    if (isHistoryAnchored(sessionId)) return
    const sid = String(sessionId)
    const lastMsg = ensureStreamingAssistantMessage(sid)
    if (!lastMsg.toolCalls) lastMsg.toolCalls = []
    const call = lastMsg.toolCalls.find(c => c.id === data.tool_call_id)
    if (call) {
      call.argumentsText = data.arguments
      try { call.input = JSON.parse(data.arguments) } catch { call.input = {} }
      notifyMessagesUpdate(sid)
    }
  }

  /**
   * 同一会话换了 executionId 重新开跑（崩溃恢复 / 蓝绿续跑 / 重试）。
   *
   * 断线期间旧执行的 tracked 气泡仍挂在尾部，且其中可能留有永远等不到结果的
   * running 工具调用：新执行的 tool_call_start 会让 ensureStreamingAssistantMessage
   * 新建一条气泡，于是同一次工具调用在界面上一式两份——旧的那份转圈到天荒地老，
   * 直到任务结束或刷新页面（REST 覆盖）才消失。
   *
   * 这里在新 executionId 登记时就地把旧气泡里未终结的调用标记为中断：已终结的
   * 工具轮次与已流出文本原样保留（那是旧执行真实产出过的内容），只是不再有转圈。
   * 气泡同时打上 interrupted（内容在此中止）与 superseded（由新执行重跑）标记：
   * 终态 REST 重拉时 superseded 不按「唯一副本」保留——旧气泡排在最终回复之后
   * 会被轮次渲染当成 finalReply，把真正的最终回复挤进折叠步骤（部署后终态回归）。
   */
  function discardStaleStreamingBubble(sessionId: string, reason = '执行中断，已重新开始') {
    const sid = String(sessionId)
    const liveId = streamingAssistantMessageIds.get(sid) ?? pendingSupersedeBubbleIds.get(sid)
    if (!liveId) return
    const list = getMessages(sid)
    const msg = list.find(m => String(m.id) === liveId)
    if (msg) {
      for (const call of msg.toolCalls ?? []) {
        if (call.status === 'running' || call.status === 'pending') {
          call.status = 'error'
          call.argsStreaming = false
          call.summary = call.summary || reason
          call.result = call.result || reason
        }
      }
      msg.interrupted = true
      msg.superseded = true
      sessionMessages.value.set(sid, [...list])
    }
    streamingAssistantMessageIds.delete(sid)
    finishedStreamingAssistantMessageIds.delete(sid)
    pendingSupersedeBubbleIds.delete(sid)
    sessionExecutionHostId.delete(sid)
    sessionLiveRound.delete(sid)
  }

  function finishInterruptedStreamingMessage(sessionId: string, reason = '已被新的纠偏中断') {
    const sid = String(sessionId)
    // message_end 先到时会清掉 streamingAssistantMessageIds；这里回退到刚收尾的气泡，
    // 否则随后的 CANCELLED/FAILED 帧找不到气泡，中断标记与尾部终结全部落空。
    const liveId = streamingAssistantMessageIds.get(sid) ?? finishedStreamingAssistantMessageIds.get(sid)
    if (!liveId) return
    const list = getMessages(sid)
    const msg = list.find(m => String(m.id) === liveId)
    if (msg?.toolCalls?.length) {
      for (const call of msg.toolCalls) {
        if (call.status === 'running' || call.status === 'pending') {
          call.status = 'error'
          call.argsStreaming = false
          call.summary = call.summary || reason
          call.result = call.result || reason
        }
      }
    }
    pendingSupersedeBubbleIds.delete(sid)
    if (msg) {
      // 被中止的轮次服务端不落库：打上中断标记，终态 REST 重拉时保留这条唯一副本
      //（见 applyFetchedMessages 尾部规则），否则已流出的部分回复会被静默丢弃
      msg.interrupted = true
      // 末尾没有未落库正文的工具聚合气泡没有唯一副本可保：先登记为待接管，等真正
      // 有新执行顶掉（discardStaleStreamingBubble）时补 superseded，让 REST 重拉整条替换。
      if (!hasTrailingReplyText(msg) && msg.toolCalls?.length) pendingSupersedeBubbleIds.set(sid, liveId)
      sessionMessages.value.set(sid, [...list])
    }
    streamingAssistantMessageIds.delete(sid)
    finishedStreamingAssistantMessageIds.delete(sid)
    sessionLiveRound.delete(sid)
    sessionStreaming.value.set(sid, false)
    sessionThinking.value.set(sid, false)
  }

  function markMessageComplete(sessionId: string, _data: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }) {
    const sid = String(sessionId)
    const liveId = streamingAssistantMessageIds.get(sid)
    if (liveId) finishedStreamingAssistantMessageIds.set(sid, liveId)
    streamingAssistantMessageIds.delete(sid)
    sessionLiveRound.delete(sid)
    sessionStreaming.value.set(sid, false)
    sessionThinking.value.set(sid, false)
    // 本轮结束：锚点始终没出现就不等了，兜底把暂存的通知放出来（见 flushPendingNotices）
    flushPendingNotices(sid, { allowTailAppend: true })
    // Message end — the full assistant message is now persisted server-side
    // Refresh will pick it up via fetchMessages
  }

  /** 正常终态清掉「已 message_end 但尚未判终态」的气泡登记，避免串到下一次执行。 */
  function clearFinishedStreamingMessage(sessionId: string) {
    finishedStreamingAssistantMessageIds.delete(String(sessionId))
  }

  // --- 子代理结果唤醒：会话级 live trigger（执行期，按 executionId 归属） ---

  /** 整体替换 Map 以触发 ref 响应（Pinia setup store 暴露的是 ref，Map 原地 set 不被追踪）。 */
  function setWakeupTrigger(sessionId: string, record: SessionWakeupTriggerRecord | null) {
    const sid = String(sessionId)
    const next = new Map(sessionWakeupTriggers.value)
    if (record == null) next.delete(sid)
    else next.set(sid, record)
    sessionWakeupTriggers.value = next
  }

  /** 仅返回 trigger 本体（供 useMessageRounds 兜底）；无记录返回 null。 */
  function getWakeupTrigger(sessionId: string): SubagentResultWakeupTrigger | null {
    return sessionWakeupTriggers.value.get(String(sessionId))?.trigger ?? null
  }

  /** 返回含 executionId 的完整归属记录（供 useStreamWS 做归属切换/终态判断）。 */
  function getWakeupTriggerRecord(sessionId: string): SessionWakeupTriggerRecord | null {
    return sessionWakeupTriggers.value.get(String(sessionId)) ?? null
  }

  /**
   * 该会话是否仍存在「未被 REST 接管」的实时/临时 assistant 气泡：
   *  - 流式登记（streaming / message_end 收尾暂存）命中；或
   *  - 消息列表末尾有非持久化 id、且未被标 interrupted/superseded 的 assistant 气泡。
   * 用于 assistant_message_saved 不重复插入、COMPLETED 终态补偿拉取的判定。
   */
  function hasUnclaimedLiveAssistantBubble(sessionId: string): boolean {
    const sid = String(sessionId)
    if (streamingAssistantMessageIds.has(sid) || finishedStreamingAssistantMessageIds.has(sid)) {
      return true
    }
    return hasLiveAssistantBubbleAtTail(getMessages(sid))
  }

  function clearMessages(sessionId: string) {
    const sid = String(sessionId)
    streamingAssistantMessageIds.delete(sid)
    sessionExecutionHostId.delete(sid)
    sessionLiveRound.delete(sid)
    sessionLastCompletedRound.delete(sid)
    finishedStreamingAssistantMessageIds.delete(sid)
    pendingSupersedeBubbleIds.delete(sid)
    setWakeupTrigger(sid, null)
    clearLiveBackgroundNotices(sid)
    sessionMessages.value.delete(sid)
    sessionProgressNotes.value.delete(sid)
    sessionWsProgressNoteKeys.value.delete(sid)
    sessionLiveProgressNoteKeys.value.delete(sid)
    sessionProgressNoteLive.value.delete(sid)
    sessionProgressNoteHostIds.value.delete(sid)
    // 缓存连内容一起清空，暂存的通知没有意义（重新拉取时 REST 历史会带回）
    pendingNoticeMessages.value.delete(sid)
  }

  /**
   * 截断指定消息之后的所有消息
   */
  function truncateMessagesAfter(sessionId: string, messageId: string) {
    const messages = sessionMessages.value.get(String(sessionId))
    if (!messages) return

    const targetIndex = messages.findIndex(m => String(m.id) === String(messageId))
    if (targetIndex === -1) return

    // 保留目标消息及其之前的消息
    sessionMessages.value.set(String(sessionId), messages.slice(0, targetIndex + 1))
  }

  /**
   * 更新指定消息的内容
   */
  function updateMessageContent(
    sessionId: string,
    messageId: string,
    newContent: string,
    images?: string[]
  ) {
    const messages = sessionMessages.value.get(String(sessionId))
    if (!messages) return

    const message = messages.find(m => String(m.id) === String(messageId))
    if (message) {
      message.content = newContent
      if (images !== undefined) {
        message.images = images
      }
      message.updatedAt = new Date().toISOString()
      // 触发响应式更新
      sessionMessages.value.set(String(sessionId), [...messages])
    }
  }

  const OPTIMISTIC_USER_ID_PREFIXES = ['msg_', 'side_user_', 'subagent-user-']

  /** 乐观插入（尚未落库）的用户消息 ID 判定：user_message_saved 替换 / fetch 合并去重共用。 */
  function isOptimisticUserId(id: string): boolean {
    return OPTIMISTIC_USER_ID_PREFIXES.some(prefix => id.startsWith(prefix))
  }

  /**
   * 落库消息是否为某条乐观用户消息的服务端回显：正文（剥离图片 URL 注入行后）与图片都相同。
   *
   * 剥离是为了容忍注入行：带图消息落库的文本 part 尾部有 `[图片 N] <url>` 行，而乐观消息
   * 是用户原始正文。`user_message_saved` 帧丢失/迟到后走 REST 兜底时，不剥离就判不出
   * 是同一条，同一次发送会重复上屏两条用户消息。对无注入行内容是恒等操作。
   */
  function isOptimisticEchoOf(fetched: ChatMessage, optimistic: ChatMessage): boolean {
    return sameMessageSender(fetched.senderUserId, optimistic.senderUserId)
      && stripImageUrlLines(fetched.content) === stripImageUrlLines(optimistic.content)
      && JSON.stringify(fetched.images ?? []) === JSON.stringify(optimistic.images ?? [])
  }

  /**
   * 追加消息到会话
   */
  function appendMessage(sessionId: string, msg: ChatMessage) {
    const sid = String(sessionId)
    if (isHistoryAnchored(sid)) return
    const list = getMessages(sid)
    sessionMessages.value.set(sid, [...list, msg])
    pruneClaimedLiveProgressNotes(sid)
  }

  /**
   * 更新最后一条指定角色消息的 ID（用于将临时 ID 替换为数据库真实 ID）
   */
  function updateLastMessageId(sessionId: string, role: 'user' | 'assistant', realId: string) {
    const sid = String(sessionId)
    const list = sessionMessages.value.get(sid)
    if (!list) return

    // 从后往前找最后一条指定角色的乐观消息（临时 ID），替换为数据库真实 ID
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === role && isOptimisticUserId(String(list[i].id))) {
        list[i].id = realId
        sessionMessages.value.set(sid, [...list])
        return
      }
    }
  }

  // --- Todo cache actions ---

  function setTodos(sessionId: string, todos: TodoItem[]) {
    sessionTodos.value.set(String(sessionId), todos)
  }

  function getTodos(sessionId: string): TodoItem[] {
    return sessionTodos.value.get(String(sessionId)) ?? []
  }

  function clearTodos(sessionId: string) {
    sessionTodos.value.set(String(sessionId), [])
  }

  // --- Activity cache actions ---

  function addActivity(sessionId: string, activity: any) {
    const sid = String(sessionId)
    const list = sessionActivities.value.get(sid) ?? []
    list.push(activity)
    if (list.length > 100) list.splice(0, list.length - 100)
    sessionActivities.value.set(sid, list)
  }

  function setContextWindow(sessionId: string, info: ContextWindowInfo) {
    sessionContextWindow.value.set(String(sessionId), info)
  }

  function getContextWindow(sessionId: string): ContextWindowInfo | null {
    return sessionContextWindow.value.get(String(sessionId)) ?? null
  }

  function setCompactionEvents(sessionId: string, events: CompactionEvent[]) {
    sessionCompactionEvents.value.set(String(sessionId), events)
  }

  function addCompactionEvent(sessionId: string, event: CompactionEvent) {
    const sid = String(sessionId)
    const list = sessionCompactionEvents.value.get(sid) ?? []
    if (list.some(e => e.id === event.id)) return
    sessionCompactionEvents.value.set(sid, [...list, event])
  }

  /** 播报 key：有 id 用 id（实时/REST 去重靠它）；落库失败的空 id 用轮次+锚点合成。 */
  function progressNoteKey(note: ProgressNote): string {
    return note.id !== '' ? note.id : `live-${note.round}-${note.anchorMsgId ?? 'none'}`
  }

  function upsertProgressNote(sessionId: string, note: ProgressNote) {
    const sid = String(sessionId)
    const list = sessionProgressNotes.value.get(sid) ?? new Map<string, ProgressNote>()
    const key = progressNoteKey(note)
    list.set(key, note)
    sessionProgressNotes.value.set(sid, new Map(list))
    const wsKeys = new Set(sessionWsProgressNoteKeys.value.get(sid) ?? [])
    wsKeys.add(key)
    sessionWsProgressNoteKeys.value.set(sid, wsKeys)

    const liveKeys = new Set(sessionLiveProgressNoteKeys.value.get(sid) ?? [])
    const hosts = new Map(sessionProgressNoteHostIds.value.get(sid) ?? [])
    if (isProgressNoteClaimedByHistory(sid, note)) {
      liveKeys.delete(key)
      hosts.delete(key)
    } else {
      // 宿主只在 WS 接收时绑定一次；message_end 后沿用 sessionExecutionHostId，
      // 新执行创建气泡也不会改写旧 note 的宿主。没有明确宿主时不进入 live，避免通配串场。
      const hostId = hosts.get(key) ?? sessionExecutionHostId.get(sid)
      if (hostId != null) {
        liveKeys.add(key)
        hosts.set(key, hostId)
      } else {
        liveKeys.delete(key)
        hosts.delete(key)
      }
    }
    sessionLiveProgressNoteKeys.value.set(sid, liveKeys)
    if (hosts.size === 0) sessionProgressNoteHostIds.value.delete(sid)
    else sessionProgressNoteHostIds.value.set(sid, hosts)
    // 实时节点驻留标记（§3.5.2 D1）：message_end 只把会话流式标清零，不会自动重拉消息，
    // 而锚点是库里的 assistant 消息 id、此时还没进已加载列表——不驻留就会出现
    // 「执行一结束播报当场消失，直到用户手动刷新才回来」的空窗。锚点消息落地或清理路径
    // 负责收回这个标记；REST 历史本身不会把任何条目变成实时播报。
    sessionProgressNoteLive.value.set(sid, liveKeys.size > 0)
  }

  function setProgressNotes(sessionId: string, notes: ProgressNote[]) {
    const sid = String(sessionId)
    const previous = sessionProgressNotes.value.get(sid) ?? new Map<string, ProgressNote>()
    const previousWsKeys = sessionWsProgressNoteKeys.value.get(sid) ?? new Set<string>()
    const previousLiveKeys = sessionLiveProgressNoteKeys.value.get(sid) ?? new Set<string>()
    const list = new Map<string, ProgressNote>()
    for (const note of notes) list.set(progressNoteKey(note), note)
    // REST 响应可能早于 WS 播报事件：快照里没有的 WS origin 条目必须保留，否则执行中刷新会闪丢。
    // 即使锚点已先随 messages 落地、live 标记已被收回，也仍需保留到下一份快照确认历史已接管。
    for (const key of previousWsKeys) {
      const note = previous.get(key)
      if (note != null && !list.has(key)) list.set(key, note)
    }
    sessionProgressNotes.value.set(sid, list)
    sessionLiveProgressNoteKeys.value.set(sid, new Set(previousLiveKeys))
    pruneClaimedLiveProgressNotes(sid)
    // REST 只合并历史数据，绝不修改实时宿主绑定。
    sessionProgressNoteLive.value.set(sid, (sessionLiveProgressNoteKeys.value.get(sid)?.size ?? 0) > 0)
  }

  /** 最新一条实时播报的宿主气泡；message_end 后仍保留，供渲染层精确识别。 */
  function getLiveProgressNoteHostId(sessionId: string): string | null {
    const sid = String(sessionId)
    const note = pickLiveProgressNote(sid)
    if (note == null) return null
    return sessionProgressNoteHostIds.value.get(sid)?.get(progressNoteKey(note)) ?? null
  }

  /** 指定会话的实时播报节点；传入 messageId 时只返回固定挂在该气泡上的那条。 */
  function getLiveProgressNote(sessionId: string, messageId?: string): ProgressNote | null {
    const sid = String(sessionId)
    const note = pickLiveProgressNote(sid)
    if (!note || messageId == null) return note
    const hostId = sessionProgressNoteHostIds.value.get(sid)?.get(progressNoteKey(note))
    return hostId != null && hostId === String(messageId) ? note : null
  }

  /** 指定气泡上要渲染的全部实时播报；传入 messageId 时只返回固定挂在该气泡上的条目。 */
  function getLiveProgressNotes(sessionId: string, messageId?: string): ProgressNote[] {
    const sid = String(sessionId)
    const notes = pickLiveProgressNotes(sid)
    if (messageId == null) return notes
    const hosts = sessionProgressNoteHostIds.value.get(sid)
    return notes.filter(note => hosts?.get(progressNoteKey(note)) === String(messageId))
  }

  /** 该会话是否有「还没被 REST 历史接管」的实时播报（决定实时节点能否越过 message_end 驻留）。 */
  function isProgressNoteLive(sessionId: string): boolean {
    return sessionProgressNoteLive.value.get(String(sessionId)) === true
  }

  function setCompacting(sessionId: string, compacting: boolean) {
    sessionCompacting.value.set(String(sessionId), compacting)
  }

  function setThinking(sessionId: string, thinking: boolean) {
    sessionThinking.value.set(String(sessionId), thinking)
  }

  function setStreaming(sessionId: string, streaming: boolean) {
    sessionStreaming.value.set(String(sessionId), streaming)
  }

  function setLlmRetry(sessionId: string, info: LlmRetryInfo) {
    sessionLlmRetry.value.set(String(sessionId), info)
  }

  function clearLlmRetry(sessionId: string) {
    sessionLlmRetry.value.delete(String(sessionId))
  }

  function clearAllLlmRetry() {
    sessionLlmRetry.value = new Map()
  }

  function getLlmRetry(sessionId: string): LlmRetryInfo | null {
    return sessionLlmRetry.value.get(String(sessionId)) ?? null
  }

  function isSessionCompacting(sessionId: string): boolean {
    return sessionCompacting.value.get(String(sessionId)) ?? false
  }

  function isSessionThinking(sessionId: string): boolean {
    return sessionThinking.value.get(String(sessionId)) ?? false
  }

  function isSessionStreaming(sessionId: string): boolean {
    return sessionStreaming.value.get(String(sessionId)) ?? false
  }

  // --- Pending approval tracking ---

  function incrementPendingApproval(sessionId: string) {
    const sid = String(sessionId)
    const current = sessionPendingApprovals.value.get(sid) ?? 0
    sessionPendingApprovals.value.set(sid, current + 1)
    syncPendingCount(sid, 'pendingApprovalCount', current + 1)
  }

  function decrementPendingApproval(sessionId: string) {
    const sid = String(sessionId)
    const current = sessionPendingApprovals.value.get(sid) ?? 0
    if (current === 0) return
    const next = current - 1
    if (next > 0) {
      sessionPendingApprovals.value.set(sid, next)
    } else {
      sessionPendingApprovals.value.delete(sid)
    }
    syncPendingCount(sid, 'pendingApprovalCount', next)
  }

  // --- Queue message actions ---

  function setQueueMessages(sessionId: string, queue: QueueMessage[]) {
    // REST 返回数字 id，WS queue_updated 返回字符串。拖拽用 dataset（永远是字符串）做严格相等，
    // 数字 id 会匹配失败并静默不发 reorder。灌入时统一成字符串。
    const normalized = (queue ?? []).map((item) => ({
      ...item,
      id: item.id == null ? '' : String(item.id),
      sessionId: item.sessionId == null ? String(sessionId) : String(item.sessionId),
    }))
    sessionQueueMessages.value.set(String(sessionId), normalized)
  }

  function getQueueMessages(sessionId: string): QueueMessage[] {
    return sessionQueueMessages.value.get(String(sessionId)) ?? []
  }

  function clearQueueMessages(sessionId: string) {
    sessionQueueMessages.value.delete(String(sessionId))
  }

  /** 飞书入站排队项：id 统一成字符串（REST 与 WS 两种来源口径一致）。 */
  function setInboundQueue(sessionId: string, items: FeishuInboundQueueItem[]) {
    const normalized = (items ?? []).map((item) => ({
      ...item,
      id: item.id == null ? '' : String(item.id),
    }))
    sessionInboundQueue.value.set(String(sessionId), normalized)
  }

  function getInboundQueue(sessionId: string): FeishuInboundQueueItem[] {
    return sessionInboundQueue.value.get(String(sessionId)) ?? []
  }

  function setLastRunFailed(sessionId: string, failed: boolean) {
    sessionLastRunFailed.value.set(String(sessionId), failed === true)
  }

  function getLastRunFailed(sessionId: string): boolean {
    return sessionLastRunFailed.value.get(String(sessionId)) ?? false
  }

  function setRunningChannel(sessionId: string, channel: QueueRunningChannel) {
    sessionRunningChannel.value.set(String(sessionId), channel)
  }

  function getRunningChannel(sessionId: string): QueueRunningChannel {
    return sessionRunningChannel.value.get(String(sessionId)) ?? null
  }

  function appendFileChange(sessionId: string, change: FileChange, workspace?: string | null) {
    const key = String(sessionId)
    const changes = sessionFileChanges.value.get(key) || []
    const existing = changes.find(c => c.path === change.path)
    if (existing) {
      existing.linesAdded += change.linesAdded
      existing.linesDeleted += change.linesDeleted
      if (change.type === 'CREATED') existing.type = 'CREATED'
      mergeFileChangeDiff(existing, change)
    } else {
      changes.push({ ...change })
    }
    sessionFileChanges.value.set(key, [...changes])
    if (workspace) bumpFileQuoteRevision(workspace, change.path)
  }

  function bumpFileQuoteRevision(workspace: string, rawPath: string): void {
    const rel = toRelativeWorkspacePath(workspace, rawPath)
    const outer = new Map(fileQuoteRevisions.value)
    const inner = new Map(outer.get(workspace) ?? [])
    inner.set(rel, (inner.get(rel) ?? 0) + 1)
    outer.set(workspace, inner)
    fileQuoteRevisions.value = outer
  }

  function fileQuoteRevision(workspace: string, rawPath: string): number {
    if (!workspace || !rawPath) return 0
    const rel = toRelativeWorkspacePath(workspace, rawPath)
    return fileQuoteRevisions.value.get(workspace)?.get(rel) ?? 0
  }

  function mergeFileChangeDiff(target: FileChange, incoming: FileChange) {
    if (!incoming.diffMode) return
    if (!target.diffMode) {
      target.diffMode = incoming.diffMode
      target.beforeContent = incoming.beforeContent
      target.afterContent = incoming.afterContent
      target.patchContent = incoming.patchContent
      target.patchTruncated = incoming.patchTruncated
      target.diffUnavailableReason = incoming.diffUnavailableReason
      return
    }

    if (target.diffMode === 'SNAPSHOT' && incoming.diffMode === 'SNAPSHOT') {
      target.afterContent = incoming.afterContent
      target.patchTruncated = Boolean(target.patchTruncated || incoming.patchTruncated)
      return
    }

    if (target.diffMode === 'PATCH' || incoming.diffMode === 'PATCH') {
      target.diffMode = 'PATCH'
      target.patchContent = [target.patchContent, incoming.patchContent].filter(Boolean).join('\n')
      target.beforeContent = undefined
      target.afterContent = undefined
      target.patchTruncated = Boolean(target.patchTruncated || incoming.patchTruncated)
      return
    }

    if (incoming.diffMode === 'UNSUPPORTED') {
      target.diffMode = 'UNSUPPORTED'
      target.diffUnavailableReason = incoming.diffUnavailableReason
    }
  }

  function setFileChanges(sessionId: string, changes: FileChange[]) {
    sessionFileChanges.value.set(String(sessionId), changes)
  }

  function getFileChanges(sessionId: string): FileChange[] {
    return sessionFileChanges.value.get(String(sessionId)) ?? []
  }

  function clearFileChanges(sessionId: string) {
    sessionFileChanges.value.delete(String(sessionId))
  }

  // --- Pending questions actions ---

  function markAskQuestionResolved(sid: string, requestId: string) {
    if (!requestId) return
    const set = resolvedAskQuestionIds.get(sid) ?? new Set<string>()
    set.add(requestId)
    while (set.size > 200) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
    resolvedAskQuestionIds.set(sid, set)
  }

  function appendAskQuestion(sessionId: string, question: PendingQuestion) {
    const sid = String(sessionId)
    if (resolvedAskQuestionIds.get(sid)?.has(question.requestId)) return
    const list = sessionPendingQuestions.value.get(sid) ?? []
    // Avoid duplicates
    if (!list.some(q => q.requestId === question.requestId)) {
      list.push(question)
      sessionPendingQuestions.value.set(sid, [...list])
      syncPendingCount(sid, 'pendingQuestionCount', list.length)
    }
  }

  function removeAskQuestion(sessionId: string, requestId: string) {
    const sid = String(sessionId)
    markAskQuestionResolved(sid, requestId)
    const list = sessionPendingQuestions.value.get(sid)
    if (!list) return
    const next = list.filter(q => q.requestId !== requestId)
    sessionPendingQuestions.value.set(sid, next)
    // 仅在客户端确实追踪该会话的提问时才回写计数，避免迟到的取消事件误清仍待回答的 VO 计数
    syncPendingCount(sid, 'pendingQuestionCount', next.length)
  }

  function clearAskQuestions(sessionId: string) {
    const sid = String(sessionId)
    for (const question of sessionPendingQuestions.value.get(sid) ?? []) {
      markAskQuestionResolved(sid, question.requestId)
    }
    sessionPendingQuestions.value.delete(sid)
    syncPendingCount(sid, 'pendingQuestionCount', 0)
  }

  function setExecutionError(sessionId: string, message: string) {
    const sid = String(sessionId)
    const next = new Map(sessionExecutionErrors.value)
    next.set(sid, message)
    sessionExecutionErrors.value = next
  }

  function clearExecutionError(sessionId: string) {
    const sid = String(sessionId)
    if (!sessionExecutionErrors.value.has(sid)) return
    const next = new Map(sessionExecutionErrors.value)
    next.delete(sid)
    sessionExecutionErrors.value = next
  }

  function getExecutionError(sessionId: string): string | null {
    return sessionExecutionErrors.value.get(String(sessionId)) ?? null
  }

  /** 集中清理单个会话的全部运行态缓存（响应式 Map + 流式占位等普通容器）。 */
  function purgeSessionRuntime(sid: string) {
    sessionMessages.value.delete(sid)
    sessionTodos.value.delete(sid)
    sessionActivities.value.delete(sid)
    sessionContextWindow.value.delete(sid)
    sessionCompactionEvents.value.delete(sid)
    sessionProgressNotes.value.delete(sid)
    sessionWsProgressNoteKeys.value.delete(sid)
    sessionLiveProgressNoteKeys.value.delete(sid)
    sessionProgressNoteLive.value.delete(sid)
    sessionProgressNoteHostIds.value.delete(sid)
    sessionQueueMessages.value.delete(sid)
    sessionInboundQueue.value.delete(sid)
    sessionLastRunFailed.value.delete(sid)
    sessionRunningChannel.value.delete(sid)
    sessionFileChanges.value.delete(sid)
    clearMessagePageState(sid)
    sessionCompacting.value.delete(sid)
    sessionThinking.value.delete(sid)
    sessionStreaming.value.delete(sid)
    sessionLlmRetry.value.delete(sid)
    sessionPendingApprovals.value.delete(sid)
    sessionPendingQuestions.value.delete(sid)
    resolvedAskQuestionIds.delete(sid)
    sessionExecutionErrors.value.delete(sid)
    sessionPhases.value.delete(sid)
    streamingAssistantMessageIds.delete(sid)
    sessionExecutionHostId.delete(sid)
    sessionLiveRound.delete(sid)
    sessionLastCompletedRound.delete(sid)
    finishedStreamingAssistantMessageIds.delete(sid)
    pendingSupersedeBubbleIds.delete(sid)
    setWakeupTrigger(sid, null)
    clearLiveBackgroundNotices(sid)
    if (historyAnchored.value.has(sid)) {
      const next = new Set(historyAnchored.value)
      next.delete(sid)
      historyAnchored.value = next
    }
  }

  function reset() {
    sessionMessages.value = new Map()
    sessionTodos.value = new Map()
    sessionActivities.value = new Map()
    sessionContextWindow.value = new Map()
    sessionCompactionEvents.value = new Map()
    sessionProgressNotes.value = new Map()
    sessionWsProgressNoteKeys.value = new Map()
    sessionLiveProgressNoteKeys.value = new Map()
    sessionProgressNoteLive.value = new Map()
    sessionProgressNoteHostIds.value = new Map()
    sessionCompacting.value = new Map()
    sessionThinking.value = new Map()
    sessionStreaming.value = new Map()
    sessionLlmRetry.value = new Map()
    sessionPendingApprovals.value = new Map()
    sessionFileChanges.value = new Map()
    fileQuoteRevisions.value = new Map()
    sessionQueueMessages.value = new Map()
    sessionInboundQueue.value = new Map()
    sessionLastRunFailed.value = new Map()
    sessionRunningChannel.value = new Map()
    sessionPendingQuestions.value = new Map()
    resolvedAskQuestionIds.clear()
    sessionExecutionErrors.value = new Map()
    sessionMessageHasMore.value = new Map()
    sessionMessageLoadingOlder.value = new Map()
    sessionMessageNextBeforeId.value = new Map()
    sessionMessageHasNewer.value = new Map()
    sessionMessageLoadingNewer.value = new Map()
    sessionMessageNextAfterId.value = new Map()
    historyAnchored.value = new Set()
    historyAnchorEpoch.value = new Map()
    sessionPhases.value = new Map()
    pendingNoticeMessages.value = new Map()
    streamingAssistantMessageIds.clear()
    sessionExecutionHostId.clear()
    sessionLiveRound.clear()
    sessionLastCompletedRound.clear()
    finishedStreamingAssistantMessageIds.clear()
    pendingSupersedeBubbleIds.clear()
    sessionWakeupTriggers.value = new Map()
    sessionLiveBackgroundNotices.value = new Map()
    filteredToolCallIds.clear()
  }

  return {
    // state
    sessionMessages,
    sessionTodos,
    sessionActivities,
    sessionContextWindow,
    sessionCompactionEvents,
    sessionProgressNotes,
    sessionProgressNoteLive,
    sessionCompacting,
    sessionThinking,
    sessionStreaming,
    streamingAssistantMessageIds,
    sessionWakeupTriggers,
    sessionLlmRetry,
    sessionPendingApprovals,
    sessionQueueMessages,
    sessionInboundQueue,
    sessionLastRunFailed,
    sessionRunningChannel,
    sessionFileChanges,
    fileQuoteRevisions,
    sessionPendingQuestions,
    sessionExecutionErrors,
    sessionMessageHasMore,
    sessionMessageLoadingOlder,
    sessionMessageNextBeforeId,
    sessionPhases,
    // computed
    activeMessages,
    activeTodos,
    activeActivities,
    activeContextWindow,
    activeCompactionEvents,
    activeProgressNotes,
    activeLiveProgressNote,
    activeCompacting,
    activeThinking,
    activeStreaming,
    activeLlmRetry,
    activeQueueMessages,
    activeInboundQueue,
    activeLastRunFailed,
    activeRunningChannel,
    activeFileChanges,
    activePendingQuestions,
    activeExecutionError,
    activeMessageHasMore,
    activeMessageLoadingOlder,
    activeMessageNextBeforeId,
    activeMessageHasNewer,
    activeMessageLoadingNewer,
    activeMessageNextAfterId,
    // actions
    setMessages,
    applyFetchedMessages,
    prependMessages,
    appendMessages,
    setMessagePageState,
    setMessageNewerState,
    setHistoryAnchored,
    isHistoryAnchored,
    historyAnchorEpochOf,
    setLoadingOlderMessages,
    setLoadingNewerMessages,
    getMessageHasMore,
    getMessageLoadingOlder,
    getMessageNextBeforeId,
    getMessageHasNewer,
    getMessageLoadingNewer,
    getMessageNextAfterId,
    clearMessagePageState,
    addUserMessage,
    addAssistantMessage,
    insertPersistedAssistantMessage,
    ensureStreamingAssistantMessage,
    getMessages,
    removeTrailingEmptyAssistant,
    removeLastUserMessage,
    setLiveRound,
    markRoundCompleted,
    appendDelta,
    appendThinkingDelta,
    resetStreamingAssistantMessage,
    appendToolCallStart,
    updateToolCallArgs,
    updateToolCallResult,
    discardStaleStreamingBubble,
    finishInterruptedStreamingMessage,
    markMessageComplete,
    clearFinishedStreamingMessage,
    setWakeupTrigger,
    getWakeupTrigger,
    getWakeupTriggerRecord,
    hasUnclaimedLiveAssistantBubble,
    clearMessages,
    truncateMessagesAfter,
    updateMessageContent,
    isOptimisticUserId,
    appendMessage,
    updateLastMessageId,
    setTodos,
    getTodos,
    clearTodos,
    addActivity,
    setContextWindow,
    getContextWindow,
    setCompactionEvents,
    addCompactionEvent,
    getCompactionEvents: (sessionId: string) =>
      sessionCompactionEvents.value.get(String(sessionId)) ?? [],
    upsertProgressNote,
    setProgressNotes,
    getLiveProgressNote,
    getLiveProgressNotes,
    getLiveBackgroundNotices,
    getLiveNoticeClaimedMessageIds,
    getLiveProgressNoteHostId,
    isProgressNoteLive,
    getProgressNotes: (sessionId: string) =>
      [...(sessionProgressNotes.value.get(String(sessionId))?.values() ?? [])]
        .sort((a, b) => Number(a.id) - Number(b.id)),
    setCompacting,
    setThinking,
    setStreaming,
    setLlmRetry,
    clearLlmRetry,
    clearAllLlmRetry,
    getLlmRetry,
    isSessionCompacting,
    isSessionThinking,
    isSessionStreaming,
    incrementPendingApproval,
    decrementPendingApproval,
    setQueueMessages,
    getQueueMessages,
    clearQueueMessages,
    setInboundQueue,
    getInboundQueue,
    setLastRunFailed,
    getLastRunFailed,
    setRunningChannel,
    getRunningChannel,
    appendFileChange,
    fileQuoteRevision,
    setFileChanges,
    getFileChanges,
    clearFileChanges,
    appendAskQuestion,
    removeAskQuestion,
    clearAskQuestions,
    setExecutionError,
    clearExecutionError,
    getExecutionError,
    purgeSessionRuntime,
    reset,
  }
}
