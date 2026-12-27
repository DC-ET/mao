<template>
  <!-- 历史轮次：始终折叠 -->
  <template v-for="round in historyRounds" :key="round.id">
    <MessageBubble
      v-if="round.showUser"
      :message="round.userMessage"
      :session-id="sessionId"
      :readonly-links="readonlyLinks"
      :dislike-enabled="dislikeEnabled"
      :show-time="true"
      :show-copy="showUserCopy"
      :can-edit="canEditMessage?.(round.userMessage) ?? false"
      :is-editing="editingMessageId === round.userMessage.id"
      @edit="$emit('edit', round.userMessage)"
      @cancel-edit="$emit('cancelEdit')"
      @confirm-edit="(content: string, images: string[]) => $emit('confirmEdit', round.userMessage.id, content, images)"
      @add-to-command="$emit('addToCommand', $event)"
    />
    <CompactionMarker
      v-for="ev in round.showUser ? markersAfter(round.userMessage) : []"
      :key="'c-' + ev.id"
      :event="ev"
    />

    <SubagentWakeupDivider
      v-if="round.triggerSource"
      :trigger="round.triggerSource"
      :hide-subagent-process="hideSubagentProcess"
    />

    <template v-if="round.collapsedSteps.length > 0">
      <div
        v-if="round.finalReply"
        class="final-reply-time"
        :title="formatDateTime(round.finalReply.createdAt)"
      >
        {{ formatMessageTime(round.finalReply.createdAt) }}
      </div>

      <!-- 折叠段按压缩边界切分：边界落在轮内步骤上时把「已执行 N 个步骤」一分为二，
           分隔线夹在段与段之间，精确落在拥有边界消息的那一步之后（2026-12-22）；
           无边界事件时只有一段，渲染与切分前完全一致。展开态共用同一个开关。 -->
      <template v-for="(segment, segmentIndex) in collapsedSegmentsOf(round)" :key="round.id + ':' + segmentIndex">
        <div class="execution-steps-collapse">
          <button type="button" class="steps-summary" :aria-expanded="Boolean(roundsExpanded[round.id])" @click="toggleRound(round.id)">
            <el-icon class="steps-expand-icon" :class="{ expanded: roundsExpanded[round.id] }"><ArrowDown /></el-icon>
            <span>已执行 {{ segment.stepCount }} 个步骤<template v-if="segment.durationText">，任务耗时 {{ segment.durationText }}</template></span>
          </button>
          <div v-if="roundsExpanded[round.id]" class="steps-detail">
            <template v-for="step in segment.steps" :key="step.id">
              <MessageBubble
                :message="step"
                :session-id="sessionId"
                :readonly-links="readonlyLinks"
                :dislike-enabled="dislikeEnabled"
                :show-time="false"
                :show-copy="false"
                :hide-thinking="hideThinking"
                :hide-file-changes="true"
                :hide-subagent-process="hideSubagentProcess"
                :segment-markers="inlineSegmentMarkers(step)"
              />
              <ProgressNoteLine
                v-for="note in notesForMessage(step)"
                :key="'pn-' + note.id"
                :note="note"
              />
            </template>
          </div>
        </div>
        <CompactionMarker
          v-for="ev in segment.markers"
          :key="'c-' + ev.id"
          :event="ev"
        />
      </template>

      <MessageBubble
        v-if="round.finalReply"
        :message="round.finalReply"
        :session-id="sessionId"
        :readonly-links="readonlyLinks"
        :dislike-enabled="dislikeEnabled"
        :fork-enabled="forkEnabled"
        :share-enabled="shareEnabled"
        @fork="handleFork"
        @share="$emit('share')"
        :hide-thinking="true"
        :hide-file-changes="true"
        :hide-subagent-process="hideSubagentProcess"
        :segment-markers="inlineSegmentMarkers(round.finalReply)"
      />
      <ChatDeliveryBar :deliveries="round.deliveries" />
      <FileChangePanel
        v-if="showFileChangePanel && round.fileChanges.length > 0"
        :changes="round.fileChanges"
        :session-id="fileChangeSessionId || sessionId"
        mode="history"
      />
      <!-- 压缩分隔线标记轮次边界：必须排在本轮回复与它的文件变更之后，
           插在中间会把一条回复和它自己的变更割开，读起来像分隔线属于下面那块面板。 -->
      <CompactionMarker
        v-for="ev in markersAfter(round.finalReply)"
        :key="'c-' + ev.id"
        :event="ev"
      />
      <ProgressNoteLine
        v-for="note in notesForMessage(round.finalReply)"
        :key="'pn-' + note.id"
        :note="note"
      />
    </template>

    <template v-else>
      <MessageBubble
        v-if="round.finalReply"
        :message="round.finalReply"
        :session-id="sessionId"
        :readonly-links="readonlyLinks"
        :dislike-enabled="dislikeEnabled"
        :fork-enabled="forkEnabled"
        :share-enabled="shareEnabled"
        @fork="handleFork"
        @share="$emit('share')"
        :show-time="true"
        :hide-thinking="hideThinking"
        :hide-file-changes="true"
        :hide-subagent-process="hideSubagentProcess"
        :segment-markers="inlineSegmentMarkers(round.finalReply)"
      />
      <ChatDeliveryBar :deliveries="round.deliveries" />
      <FileChangePanel
        v-if="showFileChangePanel && round.fileChanges.length > 0"
        :changes="round.fileChanges"
        :session-id="fileChangeSessionId || sessionId"
        mode="history"
      />
      <CompactionMarker
        v-for="ev in markersAfter(round.finalReply)"
        :key="'c-' + ev.id"
        :event="ev"
      />
      <ProgressNoteLine
        v-for="note in notesForMessage(round.finalReply)"
        :key="'pn-' + note.id"
        :note="note"
      />
    </template>
    <template v-for="msg in round.trailingMessages" :key="msg.id">
      <MessageBubble
        :message="msg"
        :session-id="sessionId"
        :readonly-links="readonlyLinks"
        :dislike-enabled="dislikeEnabled"
        :show-time="true"
        :hide-thinking="hideThinking"
        :hide-file-changes="true"
        :hide-subagent-process="hideSubagentProcess"
        :segment-markers="inlineSegmentMarkers(msg)"
      />
      <CompactionMarker v-for="ev in markersAfter(msg)" :key="'c-' + ev.id" :event="ev" />
      <ProgressNoteLine v-for="note in notesForMessage(msg)" :key="'pn-' + note.id" :note="note" />
    </template>
  </template>

  <!-- 当前轮次：执行中平铺展示 -->
  <template v-if="activeRound">
    <MessageBubble
      v-if="activeRound.showUser"
      :message="activeRound.userMessage"
      :session-id="sessionId"
      :readonly-links="readonlyLinks"
      :dislike-enabled="dislikeEnabled"
      :show-time="true"
      :show-copy="showUserCopy"
      :can-edit="canEditMessage?.(activeRound.userMessage) ?? false"
      :is-editing="editingMessageId === activeRound.userMessage.id"
      @edit="$emit('edit', activeRound.userMessage)"
      @cancel-edit="$emit('cancelEdit')"
      @confirm-edit="(content: string, images: string[]) => $emit('confirmEdit', activeRound!.userMessage.id, content, images)"
      @add-to-command="$emit('addToCommand', $event)"
    />
    <CompactionMarker
      v-for="ev in activeRound.showUser ? markersAfter(activeRound.userMessage) : []"
      :key="'c-' + ev.id"
      :event="ev"
    />
    <SubagentWakeupDivider
      v-if="activeRound.triggerSource"
      :trigger="activeRound.triggerSource"
      :hide-subagent-process="hideSubagentProcess"
    />
    <template v-for="msg in activeRoundMsgs" :key="msg.id">
      <MessageBubble
        :message="msg"
        :session-id="sessionId"
        :readonly-links="readonlyLinks"
        :dislike-enabled="dislikeEnabled"
        :show-time="false"
        :show-copy="false"
        :hide-thinking="hideThinking"
        :hide-file-changes="true"
        :hide-subagent-process="hideSubagentProcess"
        :is-last="msg === activeRoundMsgs[activeRoundMsgs.length - 1]"
        :segment-markers="inlineSegmentMarkers(msg)"
      />
      <CompactionMarker
        v-for="ev in markersAfter(msg)"
        :key="'c-' + ev.id"
        :event="ev"
      />
      <ProgressNoteLine
        v-for="note in notesForMessage(msg)"
        :key="'pn-' + note.id"
        :note="note"
      />
    </template>
    <!-- 执行中不展示文件变更；刷新后 API 虽会带回已落库变更，也须等轮次完成后再展示 -->
    <!-- 发送媒体副本随 tool_call_result 实时到达，进行中轮次即画（§7.1） -->
    <ChatDeliveryBar :deliveries="activeRound.deliveries" />
  </template>

  <!-- 无轮次时：直接渲染所有消息 -->
  <template v-if="historyRounds.length === 0 && !activeRound">
    <template v-for="(msg, idx) in timelineMessages" :key="msg.id">
      <SubagentWakeupDivider
        v-if="getSubagentWakeupTrigger(msg)"
        :trigger="getSubagentWakeupTrigger(msg)!"
        :hide-subagent-process="hideSubagentProcess"
      />
      <MessageBubble
        :message="msg"
        :session-id="sessionId"
        :file-change-session-id="fileChangeSessionId || sessionId"
        :readonly-links="readonlyLinks"
        :dislike-enabled="dislikeEnabled"
        :show-time="msg.role === 'user' || (msg.role === 'assistant' && idx < timelineMessages.length - 1)"
        :show-copy="showUserCopy && msg.role === 'user'"
        :hide-thinking="hideThinking"
        :hide-subagent-process="hideSubagentProcess"
        :is-last="idx === timelineMessages.length - 1"
        :can-edit="canEditMessage?.(msg) ?? false"
        :is-editing="editingMessageId === msg.id"
        @edit="$emit('edit', msg)"
        @cancel-edit="$emit('cancelEdit')"
        @confirm-edit="(content: string, images: string[]) => $emit('confirmEdit', msg.id, content, images)"
        @add-to-command="$emit('addToCommand', $event)"
        :segment-markers="inlineSegmentMarkers(msg)"
      />
      <CompactionMarker
        v-for="ev in markersAfter(msg)"
        :key="'c-' + ev.id"
        :event="ev"
      />
      <ProgressNoteLine
        v-for="note in notesForMessage(msg)"
        :key="'pn-' + note.id"
        :note="note"
      />
    </template>
  </template>
</template>

<script setup lang="ts">
import { computed, inject, toRef, watch, ref as vueRef } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import type { ChatMessage, CompactionEvent, ProgressNote } from '../../types/chat'
import { resolveForkCutPoint, useMessageRounds, expandRoundContainingMessage, formatElapsedText, stepUnitsOf, type MessageRound } from '../../composables/useMessageRounds'
import { visibleTimelineMessages } from '../../utils/chatMessage'
import { getSubagentWakeupTrigger } from '../../utils/messageTriggerSource'
import { LOCATE_FLASH_KEY } from '../../composables/useMessageLocate'
import { formatDateTime, formatMessageTime } from '../../utils/datetime'
import { userAskExcerpt } from '../../utils/selection-quote'
import MessageBubble from './MessageBubble.vue'
import FileChangePanel from './FileChangePanel.vue'
import ChatDeliveryBar from './ChatDeliveryBar.vue'
import CompactionMarker from './CompactionMarker.vue'
import ProgressNoteLine from './ProgressNoteLine.vue'
import SubagentWakeupDivider from './SubagentWakeupDivider.vue'
import { useSessionStore } from '../../stores/session'

const props = withDefaults(defineProps<{
  messages: ChatMessage[]
  sending: boolean
  editingMessageId?: string | null
  canEditMessage?: (msg: ChatMessage) => boolean
  compactionEvents?: CompactionEvent[]
  /** 执行进展播报（2026-11-30 §3.5.2）：按 anchorMsgId 内联在锚点消息之后 */
  progressNotes?: ProgressNote[]
  /** 会话 ID，透传给 MessageBubble 以按会话读取重试状态 */
  sessionId?: string
  /**
   * 文件变更数据所属会话（透传给 FileChangePanel 懒加载详情）。
   * Fork 预览时真实会话尚未创建，需显式传来源会话；缺省回落 sessionId。
   */
  fileChangeSessionId?: string
  /** 是否显示点踩按钮（主聊天/边路会话 true；子代理面板不传） */
  dislikeEnabled?: boolean
  /** 是否显示「Fork 到边路任务」按钮（仅主聊天 true） */
  forkEnabled?: boolean
  /** 是否显示「分享会话」入口（仅主聊天 true） */
  shareEnabled?: boolean
  /** 只读分享页：折叠后的步骤也不展示思考，且无子代理过程入口 */
  hideThinking?: boolean
  hideSubagentProcess?: boolean
  /** 只读分享页：聊天正文链接不写中心区页签、不做站内路由跳转（外链/锚点照常） */
  readonlyLinks?: boolean
  /** 主聊天在每轮末尾展示文件变更；分享页改为页面底部的汇总列表 */
  showFileChangePanel?: boolean
  /** 分享页只在最终回复上保留复制按钮 */
  showUserCopy?: boolean
}>(), {
  hideThinking: false,
  hideSubagentProcess: false,
  readonlyLinks: false,
  showFileChangePanel: true,
  showUserCopy: true,
})

const emit = defineEmits<{
  edit: [msg: ChatMessage]
  cancelEdit: []
  confirmEdit: [messageId: string, content: string, images: string[]]
  addToCommand: [content: string]
  /** 分叉到边路任务：messageId 是被点击那一轮的助手最终回复 id，label 是该轮来源摘录 */
  fork: [payload: { messageId: string; label: string }]
  /** 打开「分享会话」弹窗 */
  share: []
}>()

const sessionStore = useSessionStore()

/**
 * 时间线可见消息（2026-12-07；2026-12-09 补完成态过滤；2026-12-16 补取消态过滤）：
 * 0. 完成/取消的后台子代理通知整条不展示——卡片只剩失败一种，其余留着只会变成空气泡
 *    占位（完成信息在 spawn/wait/check 工具行里已有，取消只是回显用户自己的操作）。
 * 1. 历史重定位——通知消息移到「收集该子代理结果的 wait/check 消息」之后（观察点锚定），
 *    与实时气泡的内联规则（insertBackgroundNoticeAtCall）位置一致；收集消息不在已加载
 *    窗口时保持库内原位。
 * 2. 实时抑制——执行期间通知由流式气泡内的内联卡片代表（store 登记条目、宿主存活期间
 *    有效），对应独立消息行在这里抑制，避免同一张卡片画两遍；条目被收回（终态 REST
 *    接管气泡）后也不恢复：完成态的通知行已被第 0 条丢掉。
 */
const timelineMessages = computed<ChatMessage[]>(() =>
  visibleTimelineMessages(
    props.messages,
    props.sessionId == null ? undefined : sessionStore.getLiveNoticeClaimedMessageIds(props.sessionId),
  ),
)

const messagesRef = computed(() => timelineMessages.value)
const sendingRef = toRef(props, 'sending')
const locateFlashId = inject(LOCATE_FLASH_KEY, vueRef<string | null>(null))
/**
 * 锚点不能被相邻工具吸收，否则播报/压缩标记移位，定位也找不到目标 DOM。
 * 压缩边界经常是 TOOL 行 id，聊天区没有这条消息；改为保护吸收了这条工具结果的助手气泡。
 */
const preservedIds = computed(() => {
  const ids = new Set<string>()
  for (const note of props.progressNotes ?? []) {
    if (note.anchorMsgId != null) ids.add(String(note.anchorMsgId))
  }
  const boundaries = new Set<string>()
  for (const event of props.compactionEvents ?? []) {
    const boundary = String(event.boundaryMsgId)
    boundaries.add(boundary)
    ids.add(boundary)
  }
  if (boundaries.size > 0) {
    for (const message of timelineMessages.value) {
      if (message.absorbedToolMsgIds?.some(id => boundaries.has(id))) {
        ids.add(String(message.id))
      }
    }
  }
  if (locateFlashId.value) ids.add(locateFlashId.value)
  return ids
})

/**
 * 执行期 live 唤醒 trigger（WS session_status RUNNING / session_snapshot 下发，按会话存于
 * store 的响应式 Map）。必须在 computed 内调用 getWakeupTrigger 以建立对该 Map 的依赖；
 * useMessageRounds 仅在 active round 自身无持久化 triggerSource 时用它兜底，历史轮仍只认 metadata。
 */
const liveWakeupTrigger = computed(() =>
  props.sessionId ? (sessionStore.getWakeupTrigger(props.sessionId) ?? null) : null,
)

const {
  roundsExpanded,
  messageRounds,
  historyRounds,
  activeRound,
  activeRoundMsgs,
  toggleRound,
} = useMessageRounds(messagesRef, sendingRef, preservedIds, liveWakeupTrigger)

watch(locateFlashId, (id) => {
  if (!id) return
  expandRoundContainingMessage(messageRounds.value, roundsExpanded.value, id)
}, { flush: 'pre' })

/**
 * 一条可见气泡代表的消息 id：自身、被折叠进来的助手消息、被吸收的工具结果。
 * 压缩 boundaryMsgId 三者都可能是，只认气泡 id 会把绝大多数执行中压缩画丢。
 */
function anchorIdsOf(message: ChatMessage): string[] {
  return [
    String(message.id),
    ...(message.mergedSourceIds ?? []),
    ...(message.absorbedToolMsgIds ?? []),
  ]
}

/**
 * 压缩事件锚在该消息上（气泡级挂点）：按边界消息 id 匹配，认自身 / 被折叠来源 /
 * 被吸收工具结果。toolCallId 锚定的实时事件不走这里——下传 MessageBubble 画在
 * 工具组后（见 inlineSegmentMarkers），两条通道互斥，不会把同一事件画两遍。
 */
function markerAnchoredOn(message: ChatMessage, event: CompactionEvent): boolean {
  return anchorIdsOf(message).includes(String(event.boundaryMsgId))
}

function markersAfter(message?: ChatMessage | null): CompactionEvent[] {
  if (message == null) return []
  return (props.compactionEvents ?? []).filter(ev => markerAnchoredOn(message, ev))
}

/**
 * toolCallId 锚定的实时压缩事件（2026-12-22）：执行中的气泡是本地占位、没有落库 id，
 * 且整次执行的步骤长在同一条气泡里——气泡级挂点会让分隔线漂到最新内容之后。改为
 * 下传 MessageBubble，画在拥有该调用的工具组之后，精确落在压缩边界上。已被本气泡
 * 按 boundaryMsgId 认领的事件不重复下传；接管后的 REST 事件不带 toolCallId，两条
 * 通道天然不重叠。
 */
function inlineSegmentMarkers(message?: ChatMessage | null): CompactionEvent[] {
  if (message == null) return []
  return (props.compactionEvents ?? []).filter(ev =>
    ev.toolCallId != null
    && !markerAnchoredOn(message, ev)
    && !!message.toolCalls?.some(call => call.id === ev.toolCallId))
}

/**
 * 锚点之后的播报（§3.5.2 历史通道）：匹配「这条消息自己的 id」加上「被它折叠吸收的
 * assistant 消息 id」（mergedSourceIds）——连续纯工具轮会被 mergeAdjacentToolMessages
 * 折叠，而播报锚点恰恰是那一轮的 assistant 消息 id，只按存活 id 匹配会整条漏渲染。
 * 锚点为空、或对应消息不在当前已加载列表里（更早轮次未加载 / 被过滤剥除）的条目
 * 不渲染——不错插到别的位置；分页加载更早轮次后会自动出现。
 */
function notesForMessage(message?: ChatMessage | null): ProgressNote[] {
  if (message == null) return []
  const ids = new Set<string>([String(message.id), ...(message.mergedSourceIds ?? [])])
  return (props.progressNotes ?? []).filter(n => n.anchorMsgId != null && ids.has(String(n.anchorMsgId)))
}

/** 折叠段：一轮展示步骤按压缩边界切开后的连续片段，段尾可挂压缩分隔线。 */
interface CollapsedStepsSegment {
  steps: ChatMessage[]
  stepCount: number
  durationText: string
  markers: CompactionEvent[]
}

/**
 * 折叠段切分（2026-12-22）：压缩边界落在轮内步骤上时，把「已执行 N 个步骤」按边界
 * 一分为二，分隔线夹在段与段之间——精确落在拥有边界消息的那一步之后，而不是整体
 * 提升到最终回复前。边界是最后一步时尾段为空不渲染（分隔线紧跟折叠条，与旧提升位
 * 等价）；边界消息不在已加载步骤里（更早轮次未分页 / 被过滤剥除）时不切段，事件
 * 仍按 markersAfter 的既有口径等待分页加载，不错插到别的位置。
 */
function collapsedSegmentsOf(round: MessageRound): CollapsedStepsSegment[] {
  const displaySteps = round.displaySteps
  if (displaySteps.length === 0) return []
  // 展示气泡下标 → 挂在其上的压缩事件（气泡级只认边界消息 id；toolCallId 事件由 MessageBubble 段内渲染）
  const markersByIndex = new Map<number, CompactionEvent[]>()
  for (const event of props.compactionEvents ?? []) {
    const index = displaySteps.findIndex(step => markerAnchoredOn(step, event))
    if (index < 0) continue
    const list = markersByIndex.get(index)
    if (list) list.push(event)
    else markersByIndex.set(index, [event])
  }
  // 原始步骤 → 展示气泡分组：mergeAdjacentToolMessages 把被折叠来源 id 与被吸收工具
  // 结果 id 都上卷到存活气泡（useMessageRounds 同名函数），按序单调分配即可全覆盖。
  const rawStepsByIndex: ChatMessage[][] = displaySteps.map(() => [])
  let cursor = 0
  for (const step of round.collapsedSteps) {
    let index = cursor
    while (index < displaySteps.length && !anchorIdsOf(displaySteps[index]).includes(String(step.id))) index++
    if (index >= displaySteps.length) index = displaySteps.length - 1
    rawStepsByIndex[index].push(step)
    cursor = index
  }
  const segments: CollapsedStepsSegment[] = []
  let start = 0
  for (const cut of [...markersByIndex.keys()].sort((a, b) => a - b)) {
    if (cut < start) continue
    segments.push(buildCollapsedSegment(round, displaySteps, rawStepsByIndex, start, cut, markersByIndex.get(cut) ?? []))
    start = cut + 1
  }
  if (start < displaySteps.length) {
    segments.push(buildCollapsedSegment(round, displaySteps, rawStepsByIndex, start, displaySteps.length - 1, []))
  }
  return segments
}

function buildCollapsedSegment(
  round: MessageRound,
  displaySteps: ChatMessage[],
  rawStepsByIndex: ChatMessage[][],
  startIndex: number,
  endIndex: number,
  markers: CompactionEvent[],
): CollapsedStepsSegment {
  const rawSteps = rawStepsByIndex.slice(startIndex, endIndex + 1).flat()
  // 首段沿用整轮耗时口径：首跑从提问起算，续跑从本段首步计时；末段终点含最终回复的
  // updatedAt（任务终态刷新），保证各段耗时之和与原整轮耗时一致。
  const isFirstSegment = startIndex === 0 && round.showUser
  const first = isFirstSegment ? round.userMessage.createdAt : rawSteps[0]?.createdAt
  const lastMessage = endIndex === displaySteps.length - 1 && round.finalReply
    ? round.finalReply
    : rawSteps[rawSteps.length - 1]
  return {
    steps: displaySteps.slice(startIndex, endIndex + 1),
    stepCount: rawSteps.reduce((total, step) => total + stepUnitsOf(step), 0),
    durationText: formatElapsedText(first, lastMessage?.updatedAt || lastMessage?.createdAt),
    markers,
  }
}

/** 分叉来源标签：该轮用户消息的时间 + 真正问题的前 12 字（回复引用和行区间片段不占这 12 字）。 */
function forkLabelOf(round: MessageRound): string {
  const time = formatDateTime(round.userMessage.createdAt)
  const excerpt = userAskExcerpt(round.userMessage.content).slice(0, 12)
  return excerpt ? `${time} · ${excerpt}` : time
}

function handleFork(messageId: string) {
  const cutPoint = resolveForkCutPoint(messageRounds.value, messageId)
  if (cutPoint == null) return
  const round = messageRounds.value.find(r => r.finalReply?.id === cutPoint)
  if (!round) return
  emit('fork', { messageId: cutPoint, label: forkLabelOf(round) })
}
</script>

<style scoped>
.final-reply-time {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  letter-spacing: var(--aw-tracking);
  margin-bottom: 4px;
}

.execution-steps-collapse {
  margin-bottom: 5px;
}

.execution-steps-collapse .steps-summary {
  /* button 显式重置：对齐原 div 计算样式（技术方案 2026-11-07 D1；验收=改前后计算样式仅多 focus-visible 轮廓，
     故不采纳重置清单里的 width:100% / background:none——父容器非 flex，原 div 为收缩宽且带羊皮纸背景） */
  font: inherit;
  text-align: left;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 0;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  user-select: none;
  transition: background 0.15s, color 0.15s;
}

.execution-steps-collapse .steps-summary:hover {
  background: var(--aw-divider-soft);
  color: var(--aw-ink);
}

.execution-steps-collapse .steps-summary:focus-visible {
  outline: 1px solid var(--aw-ink-muted-48);
  outline-offset: 1px;
}

.execution-steps-collapse .steps-expand-icon {
  font-size: 12px;
  transition: transform 0.2s;
  transform: rotate(-90deg);
}

.execution-steps-collapse .steps-expand-icon.expanded {
  transform: rotate(0deg);
}

.steps-detail {
  margin-top: 8px;
}
</style>
