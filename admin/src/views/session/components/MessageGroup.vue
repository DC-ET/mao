<template>
  <div class="message-group">
    <!-- User message (optional: orphan assistant turns may have none) -->
    <div v-if="userMessage" class="message-item user">
      <div class="message-content">
        <div class="message-time">
          <span>{{ formatDateTime(userMessage.createdAt) }}</span>
        </div>
        <div class="message-text user-text" :class="{ collapsed: userClamped }">
          <div ref="userContentRef" class="user-text-content">{{ userMessage.content }}</div>
          <button v-if="!userFits" class="user-collapse-toggle" @click="userCollapsed = !userCollapsed">
            {{ userCollapsed ? '展开全部' : '收起' }}
          </button>
        </div>
        <div v-if="userMessage.images && userMessage.images.length > 0" class="message-images">
          <el-image
            v-for="(url, idx) in userMessage.images"
            :key="idx"
            :src="url"
            :preview-src-list="userMessage.images"
            :initial-index="idx"
            fit="cover"
            class="message-image"
            :preview-teleported="true"
          />
        </div>
      </div>
    </div>
    <div v-else-if="systemMessage" class="message-item system">
      <div class="message-content">
        <div class="message-time"><span>系统消息 · {{ formatDateTime(systemMessage.createdAt) }}</span></div>
        <div class="system-text">{{ systemMessage.content }}</div>
      </div>
    </div>
    <div v-else-if="triggerLabel" class="message-item trigger">
      <div class="message-content">
        <div class="trigger-hint">
          <span class="trigger-dot">●</span>
          <span>{{ triggerLabel }}</span>
        </div>
      </div>
    </div>
    <div v-else class="orphan-hint">无对应用户消息</div>
    <template v-if="userMessage">
      <CompactionMarker v-for="event in markersAfter(userMessage.id)" :key="`c-${event.id}`" :event="event" />
      <ProgressNoteLine v-for="note in notesForMessage(userMessage)" :key="`pn-${note.id}`" :note="note" />
    </template>

    <!-- 执行中的当前轮平铺；历史轮次折叠执行过程。 -->
    <div v-if="phaseActive" class="active-round">
      <template v-for="entry in processEntries" :key="entry.message.id">
        <ThinkingBlock
          v-if="entry.thinkingContent"
          :thinking="entry.thinkingContent"
          :streaming="entry.message.id === lastTimelineMessageId"
        />
        <MarkdownContent v-if="entry.textContent" class="process-text markdown-body" :content="entry.textContent" :session-id="sessionId" />
        <div v-if="entry.images?.length" class="message-images assistant-images">
          <el-image
            v-for="(url, idx) in entry.images"
            :key="idx"
            :src="url"
            :preview-src-list="entry.images"
            :initial-index="idx"
            fit="contain"
            class="assistant-image"
            :preview-teleported="true"
          />
        </div>
        <ToolCallGroup
          v-if="entry.toolCalls.length > 0"
            :tool-calls="entry.toolCalls"
            @open-subagent="forwardOpenSubagent"
            @open-file="onFileChangePreview"
          />
        <template v-if="entry.message.id !== activeToolMessage?.id">
          <CompactionMarker v-for="event in markersAfterMessage(entry.message)" :key="`c-${event.id}`" :event="event" />
          <ProgressNoteLine v-for="note in notesForMessage(entry.message)" :key="`pn-${note.id}`" :note="note" />
        </template>
      </template>
    </div>

    <div v-else-if="hasProcess" class="process-block">
      <button
        type="button"
        class="process-header steps-summary"
        :aria-expanded="processExpanded"
        @click="processExpanded = !processExpanded"
      >
        <el-icon class="process-arrow" :class="{ expanded: processExpanded }"><ArrowDown /></el-icon>
        <span class="process-label">执行过程</span>
        <span class="process-hint">{{ processSummary }}</span>
      </button>
      <div v-if="processExpanded" class="process-body">
        <template v-for="entry in processEntries" :key="entry.message.id">
          <ThinkingBlock v-if="entry.thinkingContent" :thinking="entry.thinkingContent" />
          <MarkdownContent v-if="entry.textContent" class="process-text markdown-body" :content="entry.textContent" :session-id="sessionId" />
          <div v-if="entry.images?.length" class="message-images assistant-images">
            <el-image
              v-for="(url, idx) in entry.images"
              :key="idx"
              :src="url"
              :preview-src-list="entry.images"
              :initial-index="idx"
              fit="contain"
              class="assistant-image"
              :preview-teleported="true"
            />
          </div>
          <ToolCallGroup
            v-if="entry.toolCalls.length > 0"
          :tool-calls="entry.toolCalls"
          @open-subagent="forwardOpenSubagent"
          @open-file="onFileChangePreview"
        />
        <template v-if="phaseActive || entry.message.id !== finalReply?.id">
          <CompactionMarker v-for="event in markersAfterMessage(entry.message)" :key="`c-${event.id}`" :event="event" />
          <ProgressNoteLine v-for="note in notesForMessage(entry.message)" :key="`pn-${note.id}`" :note="note" />
        </template>
        </template>
      </div>
      <template v-else>
        <CompactionMarker
          v-for="event in compactionEventsInSteps"
          :key="`c-collapsed-${event.id}`"
          :event="event"
        />
      </template>
    </div>

    <!-- 正在执行的工具调用：保留独立可见块，不埋进折叠区。 -->
    <div v-if="activeToolCalls.length > 0" class="active-tools">
      <div class="active-tools-title">
        <el-icon class="is-loading active-tools-icon"><Loading /></el-icon>
        <span>正在执行</span>
      </div>
      <ToolCallCard
        v-for="tc in activeToolCalls"
        :key="tc.id"
        :tool-call="tc"
        @open-subagent="forwardOpenSubagent"
        @open-file="onFileChangePreview"
      />
      <template v-if="phaseActive && activeToolMessage">
        <CompactionMarker
          v-for="event in markersAfterMessage(activeToolMessage)"
          :key="`c-active-${event.id}`"
          :event="event"
        />
        <ProgressNoteLine
          v-for="note in notesForMessage(activeToolMessage)"
          :key="`pn-active-${note.id}`"
          :note="note"
        />
      </template>
    </div>

    <!-- 最终回复：历史轮次独立展示，执行中已在平铺时间线内。 -->
    <div v-if="!phaseActive && finalReply && finalReplyText" class="message-item assistant">
      <div class="message-content">
        <div class="message-time">
          <span>{{ formatDateTime(finalReply.createdAt) }}</span>
        </div>
        <MarkdownContent class="assistant-text markdown-body" :content="finalReply.content" :session-id="sessionId" />
        <div v-if="finalReply.images?.length" class="message-images assistant-images">
          <el-image
            v-for="(url, idx) in finalReply.images"
            :key="idx"
            :src="url"
            :preview-src-list="finalReply.images"
            :initial-index="idx"
            fit="contain"
            class="assistant-image"
            :preview-teleported="true"
          />
        </div>
        <div v-if="finalReplyCitations.length > 0" class="message-citations">
          <button
            type="button"
            class="cite-toggle"
            :aria-expanded="citationsExpanded"
            @click="citationsExpanded = !citationsExpanded"
          >
            <span>引用来源 {{ finalReplyCitations.length }}</span>
            <span>{{ citationsExpanded ? '收起' : '展开' }}</span>
          </button>
          <ol v-show="citationsExpanded" class="cite-list">
            <li v-for="(citation, idx) in finalReplyCitations" :key="citation.n" class="cite-item">
              <span class="cite-index">[{{ idx + 1 }}]</span>
              <a :href="citation.url" target="_blank" rel="noopener noreferrer">
                {{ citation.title || citation.url }}
              </a>
            </li>
          </ol>
        </div>
      </div>
    </div>

    <div v-if="roundDeliveries.length > 0" class="delivery-bar">
      <span v-for="(delivery, idx) in roundDeliveries" :key="`${delivery.filename}-${idx}`" class="delivery-item">
        <span class="delivery-kind">{{ delivery.kind === 'image' ? '图片' : '文件' }}</span>
        <a v-if="delivery.url" :href="delivery.url" target="_blank" rel="noopener noreferrer">{{ delivery.filename }}</a>
        <button
          v-else-if="delivery.ref?.type === 'workspace'"
          type="button"
          class="delivery-link"
          @click="onFileChangePreview(deliveryPath(delivery))"
        >{{ delivery.filename }}</button>
        <span v-else class="delivery-filename">{{ delivery.filename }}</span>
        <span v-if="delivery.bytes != null" class="delivery-size">{{ delivery.bytes }} B</span>
      </span>
    </div>

    <!-- 一轮结束后在末尾合并展示；执行中的当前轮先不展示，和客户端一致 -->
    <FileChangePanel
      v-if="showFileChanges"
      :changes="aggregatedFileChanges"
      :workspace="workspace"
      @preview="onFileChangePreview"
    />

    <template v-if="!phaseActive && finalReply">
      <CompactionMarker v-for="event in markersAfter(finalReply.id)" :key="`c-final-${event.id}`" :event="event" />
      <ProgressNoteLine v-for="note in notesForMessage(finalReply)" :key="`pn-final-${note.id}`" :note="note" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowDown, Loading } from '@element-plus/icons-vue'
import { formatDateTime } from '../../../utils/datetime'
import { extractCitationsFromMetadata } from '../utils/chatMessage'
import { buildMessageRounds } from '../utils/messageRounds'
import type { ChatMessage, CompactionEvent, ProgressNote, SendDelivery, ToolCall } from '../types/chat'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolCallGroup from './ToolCallGroup.vue'
import ToolCallCard from './ToolCallCard.vue'
import FileChangePanel from './FileChangePanel.vue'
import CompactionMarker from './CompactionMarker.vue'
import ProgressNoteLine from './ProgressNoteLine.vue'
import MarkdownContent from './MarkdownContent.vue'

const props = withDefaults(defineProps<{
  userMessage: ChatMessage | null
  systemMessage?: ChatMessage | null
  assistantMessages: ChatMessage[]
  /** 无 USER 的系统触发轮来源（如子代理结果回传），替代孤儿提示。 */
  triggerLabel?: string
  progressNotes?: ProgressNote[]
  compactionEvents?: CompactionEvent[]
  /** 调用方已构建轮次时可传入，避免再次合并。 */
  stepCount?: number
  durationText?: string
  deliveries?: SendDelivery[]
  sessionId?: string | number
  workspace?: string
  isLastTurn?: boolean
  phase?: string
  phaseReady?: boolean
}>(), {
  isLastTurn: false,
  phase: '',
  phaseReady: false
})

const emit = defineEmits<{
  /** 文件变更 / 工作区投递路径点击：透传到详情页打开工作区文件预览 */
  (e: 'preview', relativePath: string): void
  (e: 'open-subagent', sessionId: string | number): void
}>()

function onFileChangePreview(relativePath: string) {
  emit('preview', relativePath)
}

function forwardOpenSubagent(payload: string | number | { childSessionId: string | number; title?: string }) {
  const sessionId = typeof payload === 'object' ? payload.childSessionId : payload
  emit('open-subagent', sessionId)
}

function deliveryPath(delivery: SendDelivery): string {
  return delivery.ref?.type === 'workspace' ? delivery.ref.path : ''
}

const ACTIVE_PHASES = new Set(['RUNNING', 'WAITING_APPROVAL', 'CANCELLING'])
const ACTIVE_TOOL_STATUS = new Set(['running', 'pending'])
const HIDDEN_TOOL_NAMES = new Set(['todo', 'task_list', 'task_create', 'task_update', 'task_delete'])

const processExpanded = ref(false)
const citationsExpanded = ref(false)
const phaseActive = computed(() => props.isLastTurn && ACTIVE_PHASES.has(props.phase))

function getVisibleToolCalls(msg: ChatMessage): ToolCall[] {
  return msg.toolCalls?.filter(tc => !HIDDEN_TOOL_NAMES.has(tc.name)) || []
}

const activeToolCalls = computed(() => {
  const last = props.assistantMessages[props.assistantMessages.length - 1]
  if (!last?.toolCalls?.length) return []
  return last.toolCalls.filter(tc => ACTIVE_TOOL_STATUS.has(tc.status) && tc.name !== 'ask_user_questions')
})

const activeToolIds = computed(() => new Set(activeToolCalls.value.map(tc => tc.id)))
const activeToolMessage = computed(() => {
  if (activeToolCalls.value.length === 0) return null
  const ids = activeToolIds.value
  const messages = phaseActive.value
    ? localRounds.value.activeRoundMsgs
    : localRound.value?.displaySteps ?? []
  return messages.find(message => message.toolCalls?.some(call => ids.has(call.id))) ?? null
})

const noteAnchorIds = computed(() => new Set(
  (props.progressNotes ?? [])
    .map(note => note.anchorMsgId)
    .filter((id): id is string => id != null)
    .map(String)
))

/** 单轮组件也走同一纯轮次算法；孤儿助手消息使用空用户占位以保留原有诊断。 */
const localRounds = computed(() => {
  const firstAssistant = props.assistantMessages[0]
  const user = props.userMessage ?? {
    id: '__orphan__', role: 'user' as const, content: '',
    // 无 USER 的触发轮用首条助手消息时间作为起算点，让「任务耗时」仍可展示。
    createdAt: firstAssistant?.createdAt ?? ''
  }
  return buildMessageRounds([user, ...props.assistantMessages], phaseActive.value, noteAnchorIds.value)
})

const localRound = computed(() => localRounds.value.messageRounds[0] ?? null)

const finalReply = computed(() => localRound.value?.finalReply ?? null)
const effectiveStepCount = computed(() => props.stepCount ?? localRound.value?.stepCount ?? 0)
const finalReplyText = computed(() => finalReply.value?.content?.trim() || '')
const roundDeliveries = computed(() => props.deliveries ?? localRound.value?.deliveries ?? [])

const finalReplyCitations = computed(() => {
  const reply = finalReply.value
  if (!reply) return []
  return extractCitationsFromMetadata({ citations: reply.citations ?? reply.metadata?.citations })
})

const aggregatedFileChanges = computed(() => localRound.value?.fileChanges ?? [])
const showFileChanges = computed(() => {
  if (aggregatedFileChanges.value.length === 0) return false
  if (props.isLastTurn && !props.phaseReady) return false
  return !phaseActive.value
})

interface ProcessEntry {
  message: ChatMessage
  thinkingContent?: string
  textContent?: string
  images?: string[]
  toolCalls: ToolCall[]
}

const processMessages = computed(() => {
  const round = localRound.value
  if (!round) return []
  if (phaseActive.value) return localRounds.value.activeRoundMsgs
  return [...round.displaySteps, ...(round.finalReply ? [round.finalReply] : [])]
})

const processEntries = computed((): ProcessEntry[] => processMessages.value.map(message => {
  const isFinal = finalReply.value?.id === message.id
  return {
    message,
    thinkingContent: message.thinkingContent || undefined,
    // 历史最终正文在折叠区外；执行中当前轮全部平铺。
    textContent: (phaseActive.value || !isFinal) && message.content?.trim() ? message.content : undefined,
    images: message.images,
    toolCalls: getVisibleToolCalls(message).filter(call => !activeToolIds.value.has(call.id))
  }
}))

const lastTimelineMessageId = computed(() => {
  const entries = processEntries.value
  return entries.length > 0 ? String(entries[entries.length - 1].message.id) : ''
})

const hasProcess = computed(() => processEntries.value.some(entry =>
  entry.thinkingContent || entry.textContent || entry.images?.length || entry.toolCalls.length > 0
) || effectiveStepCount.value > 0)

const processSummary = computed(() => {
  if (effectiveStepCount.value > 0) {
    const duration = props.durationText ?? localRound.value?.durationText ?? ''
    return `已执行 ${effectiveStepCount.value} 个步骤${duration ? `，任务耗时 ${duration}` : ''}`
  }
  let toolCount = 0
  let hasThinking = false
  for (const entry of processEntries.value) {
    if (entry.thinkingContent) hasThinking = true
    toolCount += entry.toolCalls.length
  }
  const parts: string[] = []
  if (hasThinking) parts.push('思考')
  if (toolCount > 0) parts.push(`${toolCount} 次工具调用`)
  return parts.join('，')
})

function markersAfter(id: string | number | null | undefined): CompactionEvent[] {
  if (id == null) return []
  const target = String(id)
  return (props.compactionEvents ?? []).filter(event => String(event.boundaryMsgId) === target)
}

function markersAfterMessage(message: ChatMessage): CompactionEvent[] {
  const ids = new Set([String(message.id), ...(message.mergedSourceIds ?? [])])
  return (props.compactionEvents ?? []).filter(event => ids.has(String(event.boundaryMsgId)))
}

/** 合并吸收的 assistant id 仍可找回播报锚点；空锚点不随意插入。 */
function notesForMessage(message: ChatMessage | null): ProgressNote[] {
  if (!message) return []
  const ids = new Set([String(message.id), ...(message.mergedSourceIds ?? [])])
  return (props.progressNotes ?? []).filter(note => note.anchorMsgId != null && ids.has(String(note.anchorMsgId)))
}

const compactionEventsInSteps = computed(() => {
  const ids = new Set<string>()
  for (const step of localRound.value?.collapsedSteps ?? []) {
    ids.add(String(step.id))
    for (const sourceId of step.mergedSourceIds ?? []) ids.add(sourceId)
  }
  return (props.compactionEvents ?? []).filter(event => ids.has(String(event.boundaryMsgId)))
})

// 用户消息折叠按「实际渲染行数」判定：同一条消息宽屏一行放得下、窄屏折成十几行，
// 按源码字符数或换行数估算会漏判（窄屏被裁掉又没有展开入口）。这里在挂载/尺寸变化后量真实高度。
const MAX_USER_LINES = 10

const userCollapsed = ref(true)
const userContentRef = ref<HTMLElement | null>(null)
// 测量前先按折叠态渲染（10 行内放得下的内容视觉上无差别），量出未超限再取消折叠。
const userFits = ref(false)

const userClamped = computed(() => userCollapsed.value && !userFits.value)

function measureUserOverflow() {
  const el = userContentRef.value
  if (el == null) return
  const style = getComputedStyle(el)
  const lineHeight = Number.parseFloat(style.lineHeight)
  const fontSize = Number.parseFloat(style.fontSize)
  const perLine = lineHeight > 0 ? lineHeight : (fontSize > 0 ? fontSize : 14) * 1.5
  const maxHeight = Math.ceil(perLine * MAX_USER_LINES) + 1
  // 临时撤掉 clamp 量自然高度，同一个 JS 任务内还原，不会闪。
  const prevDisplay = el.style.display
  const prevClamp = el.style.webkitLineClamp
  el.style.display = 'block'
  el.style.webkitLineClamp = 'none'
  const naturalHeight = el.scrollHeight
  el.style.display = prevDisplay
  el.style.webkitLineClamp = prevClamp
  userFits.value = naturalHeight <= maxHeight
}

let userTextObserver: ResizeObserver | null = null

onMounted(() => {
  measureUserOverflow()
  if (typeof ResizeObserver !== 'undefined' && userContentRef.value != null) {
    userTextObserver = new ResizeObserver(() => measureUserOverflow())
    userTextObserver.observe(userContentRef.value)
  }
})

onBeforeUnmount(() => {
  userTextObserver?.disconnect()
  userTextObserver = null
})

// 组件复用到下一轮对话（消息内容整体替换）时重新测量
watch(() => props.userMessage?.content, async () => {
  userCollapsed.value = true
  await nextTick()
  measureUserOverflow()
})
</script>

<style scoped>
.message-group {
  margin-bottom: 20px;
}

.orphan-hint {
  margin-bottom: 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.message-item.trigger .message-content {
  max-width: 100%;
}

.trigger-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding: 6px 10px;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  border-left: 3px solid var(--el-color-primary);
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.6;
}

.trigger-dot {
  font-size: 8px;
}

.message-item {
  display: flex;
  gap: 12px;
  margin-bottom: 12px;
}

.message-item.user {
  flex-direction: row-reverse;
}

.message-item.system .message-content {
  max-width: 100%;
}

.system-text {
  padding: 8px 12px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border-left: 3px solid var(--el-border-color);
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.message-content {
  min-width: 100%;
  max-width: 100%;
}

.message-item.user .message-content {
  text-align: left;
  min-width: 20%;
  max-width: 75%;
}

.message-time {
  margin-bottom: 4px;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.message-text {
  border-radius: 8px;
  line-height: 2;
  word-break: break-word;
  font-size: 14px;
}

.user-text {
  color: var(--el-text-color-primary);
  background: rgba(0, 102, 204, 0.08);
  border-top-right-radius: 2px;
  white-space: pre-line;
  padding: 8px 14px;
}

.user-text.collapsed .user-text-content {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 10;
  overflow: hidden;
}

.user-collapse-toggle {
  display: inline-block;
  margin-top: 6px;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--el-color-primary);
  font-size: 12px;
  cursor: pointer;
  line-height: 1.5;
}

.user-collapse-toggle:hover {
  opacity: 0.7;
}

.assistant-text {
  color: var(--el-text-color-regular);
  font-size: 14px;
  line-height: 2;
  word-break: break-word;
}

/* Markdown body styles */
.markdown-body :deep(p) {
  margin: 0;
  font-size: 14px;
  line-height: 2;
}

.markdown-body :deep(pre) {
  margin: 2px 0;
  border-radius: 4px;
  overflow: hidden;
}

.markdown-body :deep(.code-block) {
  margin: 2px 0;
  border-radius: 4px;
  overflow: hidden;
}

.markdown-body :deep(.code-block-header) {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 12px;
  background: var(--el-fill-color);
  font-size: 12px;
}

.markdown-body :deep(.code-lang) {
  color: var(--el-text-color-secondary);
  font-family: 'SF Mono', Monaco, Consolas, monospace;
  text-transform: uppercase;
}

.markdown-body :deep(.code-copy-btn) {
  background: none;
  border: 1px solid var(--el-border-color);
  color: var(--el-text-color-secondary);
  padding: 2px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  transition: all 0.15s;
}

.markdown-body :deep(.code-copy-btn:hover) {
  color: var(--el-text-color-primary);
  border-color: var(--el-text-color-secondary);
}

.markdown-body :deep(code) {
  font-family: 'SF Mono', Monaco, Consolas, monospace;
  font-size: 13px;
}

.markdown-body :deep(.hljs) {
  padding: 12px;
  background: var(--el-fill-color);
  color: var(--el-text-color-regular);
  overflow-x: auto;
}

.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 2px 0;
  padding-left: 20px;
}

.markdown-body :deep(li) {
  font-size: 14px;
  line-height: 2;
}

.markdown-body :deep(blockquote) {
  margin: 2px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--el-color-primary);
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border-radius: 0 4px 4px 0;
}

.markdown-body :deep(table) {
  border-collapse: collapse;
  margin: 2px 0;
  width: 100%;
}

.markdown-body :deep(th),
.markdown-body :deep(td) {
  border: 1px solid var(--el-border-color);
  padding: 6px 10px;
  text-align: left;
  font-size: 13px;
}

.markdown-body :deep(th) {
  background: var(--el-fill-color-light);
  font-weight: 600;
}

.markdown-body :deep(hr) {
  border: none;
  border-top: 1px solid var(--el-border-color-lighter);
  margin: 2px 0;
}

.markdown-body :deep(h1),
.markdown-body :deep(h2),
.markdown-body :deep(h3),
.markdown-body :deep(h4) {
  font-weight: 600;
  color: var(--el-text-color-primary);
  margin: 4px 0 2px;
}

.markdown-body :deep(h1) { font-size: 20px; }
.markdown-body :deep(h2) { font-size: 18px; }
.markdown-body :deep(h3) { font-size: 16px; }
.markdown-body :deep(h4) { font-size: 14px; }

.message-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.message-item.user .message-images {
  justify-content: flex-end;
}

.message-image {
  max-width: 60px;
  max-height: 60px;
  object-fit: cover;
  border-radius: 4px;
  cursor: pointer;
  transition: opacity 0.15s;
}

.message-image:hover {
  opacity: 0.85;
}

.process-inline {
  padding: 2px 0;
}

/* 正在执行（内存态补齐的进行中工具）：默认可见，与折叠的执行过程区分开 */
.active-tools {
  margin: 4px 0 12px;
  padding: 6px 8px 8px;
  border: 1px solid var(--el-color-primary-light-7);
  border-radius: 4px;
  background: var(--el-color-primary-light-9);
}

.active-tools-title {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 2px 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--el-color-primary);
}

.active-tools-icon {
  font-size: 13px;
}

.assistant-images {
  margin-top: 8px;
}

.assistant-image {
  width: 180px;
  max-width: 100%;
  max-height: 240px;
  border-radius: 4px;
}

.active-round {
  margin: 4px 0 12px;
}

.message-citations {
  margin-top: 8px;
}

.cite-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  cursor: pointer;
}

.cite-toggle:hover {
  color: var(--el-color-primary);
}

.cite-list {
  margin: 4px 0 0;
  padding-left: 22px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.8;
}

.cite-item a {
  color: var(--el-color-primary);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.cite-item a:hover {
  text-decoration: underline;
}

.cite-index {
  margin-right: 6px;
}

.delivery-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin: 6px 0 12px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.delivery-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.delivery-kind {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-placeholder);
}

.delivery-item a,
.delivery-link {
  color: var(--el-color-primary);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.delivery-item a:hover,
.delivery-link:hover {
  text-decoration: underline;
}

.delivery-link {
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  cursor: pointer;
}

.delivery-filename {
  overflow-wrap: anywhere;
}

.delivery-size {
  color: var(--el-text-color-placeholder);
}

/* Process block */
.process-block {
  margin: 4px 0 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
  overflow: hidden;
}

.process-header {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 10px;
  border: none;
  font: inherit;
  text-align: left;
  cursor: pointer;
  user-select: none;
  background: var(--el-fill-color-light);
  transition: background 0.15s;
}

.process-header:focus-visible {
  outline: 2px solid var(--el-color-primary-light-5);
  outline-offset: -2px;
}

.process-header:hover {
  background: var(--el-fill-color);
}

.process-arrow {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  transition: transform 0.2s;
  flex-shrink: 0;
}

.process-arrow.expanded {
  transform: rotate(180deg);
}

.process-label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-weight: 500;
}

.process-hint {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.process-body {
  border-top: 1px solid var(--el-border-color-lighter);
  padding: 4px 6px;
}

.process-text {
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.8;
  padding: 2px 4px;
}
</style>
