<template>
  <div v-if="visibleCount > 0 || (pauseReason && dispatch?.queuedCount)" class="queue-panel">
    <div class="queue-header">
      <span class="queue-title" role="status" aria-live="polite">待发送消息 ({{ visibleCount || dispatch?.queuedCount }})</span>
      <button v-if="visibleCount > 5" class="toggle-btn" @click="expanded = !expanded">
        {{ expanded ? '收起' : '展开' }}
      </button>
    </div>

    <div v-if="pauseBanner" class="queue-blocked" role="status">
      {{ pauseBanner }}<span v-if="oldest"> · 最早排队：{{ oldest }}</span>
    </div>
    <div v-else-if="showBlocked && !pauseReason" class="queue-blocked" role="status">
      ⚠️ 上一条任务执行失败，排队消息不会自动继续。重新发送一条消息，或点击失败卡片的「重试」后恢复。
    </div>

    <template v-if="localCount > 0">
      <div class="queue-group-header" role="group" :aria-label="`本地排队 ${localCount} 条`">
        <span class="queue-group-title">本地排队 ({{ localCount }})</span>
        <span v-if="nextGroup === 'local'" class="queue-next">下一组</span>
      </div>

      <VueDraggable
      v-if="expanded || visibleCount <= 5"
      v-model="queueView"
      tag="div"
      class="queue-list"
      :animation="150"
      handle=".queue-drag-handle"
      ghost-class="queue-item-ghost"
      :disabled="reordering"
      @start="onDragStart"
      @end="onDragEnd"
    >
      <div
        v-for="(item, index) in queueView"
        :key="item.msg.id"
        class="queue-item"
        :data-queue-id="item.msg.id"
      >
        <span v-if="queueView.length > 1" class="queue-drag-handle" title="拖拽调整顺序" aria-hidden="true">
          <svg width="10" height="14" viewBox="0 0 20 28" fill="currentColor">
            <circle cx="6" cy="6" r="2.4" /><circle cx="14" cy="6" r="2.4" />
            <circle cx="6" cy="14" r="2.4" /><circle cx="14" cy="14" r="2.4" />
            <circle cx="6" cy="22" r="2.4" /><circle cx="14" cy="22" r="2.4" />
          </svg>
        </span>
        <div class="queue-item-content">
          <span class="queue-index">{{ index + 1 }}.</span>
          <span v-if="showQueueSender && item.msg.userName" class="queue-user">{{ item.msg.userName }}</span>
          <span class="queue-text">
            <template v-for="(seg, segIdx) in item.segments" :key="segIdx">
              <span v-if="seg.type === 'quote'" class="queue-quote">{{ seg.content }}</span>
              <FileReferenceTag v-else-if="seg.type === 'file'" :file-path="seg.filePath" :line-start="seg.lineStart" :line-end="seg.lineEnd" />
              <QuickCommandTag v-else-if="seg.type !== 'text'" :type="seg.type" :name="seg.name" />
              <template v-else>{{ seg.content }}</template>
            </template>
            <span v-if="item.truncated" class="queue-ellipsis">…</span>
          </span>
          <span v-if="item.msg.images?.length" class="queue-images">
            [{{ item.msg.images.length }}张图片]
          </span>
        </div>
        <div class="queue-item-actions">
          <button
            class="action-btn"
            title="编辑"
            aria-label="编辑"
            :disabled="reordering"
            @click="emit('edit', item.msg)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>
          </button>
          <button
            class="action-btn insert-btn"
            :disabled="insertingQueueId !== null"
            title="立即发送"
            @click="handleInsert(item.msg.id)"
          >
            {{ insertingQueueId === item.msg.id ? '处理中...' : '立即发送' }}
          </button>
          <button
            class="action-btn delete-btn"
            title="删除"
            aria-label="删除"
            @click="handleDelete(item.msg.id)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
          </button>
        </div>
      </div>
    </VueDraggable>

      <!-- Collapsed state：本地组折叠时取本地首条，绝不在本地为空时索引 queueView[0] -->
      <div v-else class="queue-collapsed">
        <span class="queue-text">
          <template v-for="(seg, segIdx) in queueView[0].segments" :key="segIdx">
            <span v-if="seg.type === 'quote'" class="queue-quote">{{ seg.content }}</span>
            <FileReferenceTag v-else-if="seg.type === 'file'" :file-path="seg.filePath" :line-start="seg.lineStart" :line-end="seg.lineEnd" />
            <QuickCommandTag v-else-if="seg.type !== 'text'" :type="seg.type" :name="seg.name" />
            <template v-else>{{ seg.content }}</template>
          </template>
          <span v-if="queueView[0].truncated" class="queue-ellipsis">…</span>
        </span>
        <span v-if="localCount > 1" class="queue-more">还有 {{ localCount - 1 }} 条</span>
      </div>
    </template>

    <template v-if="inboundMessages.length > 0">
      <div class="queue-group-header" role="group" :aria-label="`飞书排队 ${inboundMessages.length} 条`">
        <span class="queue-group-title">飞书排队 ({{ inboundMessages.length }})</span>
        <span v-if="nextGroup === 'feishu'" class="queue-next">下一组</span>
      </div>
      <div class="queue-list">
        <div
          v-for="item in visibleInboundMessages"
          :key="item.id"
          class="queue-item queue-item-inbound"
          :data-queue-id="item.id"
        >
          <div class="queue-item-content">
            <span class="queue-index">{{ item.queuePosition }}.</span>
            <span class="queue-source">飞书</span>
            <span v-if="item.senderLabel" class="queue-sender">{{ item.senderLabel }}</span>
            <span class="queue-text">{{ item.summary }}</span>
            <span v-if="item.imageCount > 0" class="queue-images">[{{ item.imageCount }}张图片]</span>
            <span v-if="item.fileCount > 0" class="queue-images">[{{ item.fileCount }}个文件]</span>
          </div>
          <div v-if="item.cancelable" class="queue-item-actions">
            <button
              class="action-btn inbound-cancel-btn"
              :disabled="cancelingInboundId !== null"
              title="取消排队"
              @click="handleCancelInbound(item.id)"
            >
              {{ cancelingInboundId === item.id ? '取消中...' : '取消排队' }}
            </button>
          </div>
        </div>
      </div>
      <div v-if="hiddenInboundCount > 0" class="queue-more-inbound">
        还有 {{ hiddenInboundCount }} 条飞书排队
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { ElMessageBox } from 'element-plus'
import { VueDraggable } from 'vue-draggable-plus'
import type { SortableEvent } from 'vue-draggable-plus'
import { formatDateTime } from '../../utils/datetime'
import { queuePauseBanner } from '../../utils/sessionDispatch'
import { useSessionStore } from '../../stores/session'
import type { QueueMessage } from '../../types/chat'
import {
  nextQueueGroup,
  shouldShowQueueBlocked,
  truncateQueueSegments,
  visibleQueueCount,
  type QueueSegment,
} from '../../utils/queue-view'
import QuickCommandTag from './QuickCommandTag.vue'
import FileReferenceTag from './FileReferenceTag.vue'

const props = defineProps<{
  /** 可选：指定会话 ID，用于非活跃会话（如边路任务）的队列消息 */
  sessionId?: string
}>()

const emit = defineEmits<{
  edit: [msg: QueueMessage]
  insert: [queueId: string]
  delete: [queueId: string]
  reorder: [queueId: string, targetIndex: number]
  cancel: [queueId: string]
}>()

const sessionStore = useSessionStore()
/** 入队人只在共享会话队列里展示，个人会话保持原来的排队行。 */
const showQueueSender = computed(() => {
  const sid = props.sessionId || sessionStore.activeSession?.id
  if (!sid) return false
  const sharedId = sessionStore.getSessionEntity(String(sid))?.sharedWorkspaceId
    ?? (sessionStore.activeSession?.id === String(sid) ? sessionStore.activeSession?.sharedWorkspaceId : null)
  return sharedId != null && Number(sharedId) > 0
})
const queueMessages = computed(() => {
  if (props.sessionId) {
    return sessionStore.getQueueMessages(props.sessionId)
  }
  return sessionStore.activeQueueMessages
})

/** 飞书入站排队项：与本地队列并列展示，只读（取消按钮按 cancelable 控制）。 */
const inboundMessages = computed(() => {
  if (props.sessionId) {
    return sessionStore.getInboundQueue(props.sessionId)
  }
  return sessionStore.activeInboundQueue
})

const runningChannel = computed(() => {
  if (props.sessionId) {
    return sessionStore.getRunningChannel(props.sessionId)
  }
  return sessionStore.activeRunningChannel
})

const lastRunFailed = computed(() => {
  if (props.sessionId) {
    return sessionStore.getLastRunFailed(props.sessionId)
  }
  return sessionStore.activeLastRunFailed
})

const dispatch = computed(() => {
  const sid = props.sessionId ?? sessionStore.activeSessionId
  return sid ? sessionStore.getSessionDispatch(sid) : undefined
})
const pauseReason = computed(() => dispatch.value?.queuePausedReason)
const pauseBanner = computed(() => queuePauseBanner(dispatch.value))
const oldest = computed(() => {
  const times = [...queueMessages.value, ...inboundMessages.value]
    .map(item => formatDateTime(item.createdAt)).filter(Boolean)
  return times.sort()[0]
})
const localCount = computed(() => queueMessages.value.length)
const visibleCount = computed(() => visibleQueueCount(localCount.value, inboundMessages.value.length))
/** 「下一组」：显式计算（某组为空取另一组；都非空按当前执行来源；无执行在跑则不猜）。 */
const nextGroup = computed(() => pauseReason.value ? null : nextQueueGroup(localCount.value, inboundMessages.value.length, runningChannel.value))
const showBlocked = computed(() => shouldShowQueueBlocked(lastRunFailed.value, visibleCount.value))

/** 折叠态下飞书组只预览前 3 条（与本地组的折叠阈值一致），避免长队顶掉消息区。 */
const INBOUND_COLLAPSED_PREVIEW = 3
const visibleInboundMessages = computed(() => {
  if (expanded.value || visibleCount.value <= 5) return inboundMessages.value
  return inboundMessages.value.slice(0, INBOUND_COLLAPSED_PREVIEW)
})
const hiddenInboundCount = computed(() => inboundMessages.value.length - visibleInboundMessages.value.length)

const expanded = ref(false)
const insertingQueueId = ref<string | null>(null)
let insertResetTimer: ReturnType<typeof setTimeout> | null = null

function clearInserting() {
  insertingQueueId.value = null
  if (insertResetTimer) {
    clearTimeout(insertResetTimer)
    insertResetTimer = null
  }
}
/** 排序 in-flight 防重：禁用编辑与拖拽，列表刷新或超时后解除 */
const reordering = ref(false)
let reorderResetTimer: ReturnType<typeof setTimeout> | null = null

// Reset inserting state when the target message leaves the queue
// (consumed by backend, or deleted by user/error)
watch(queueMessages, (newMessages) => {
  if (insertingQueueId.value && !newMessages.some(m => m.id === insertingQueueId.value)) {
    clearInserting()
  }
  reordering.value = false
})

// Also reset on session phase change (handles insert timeout/error case
// where the message stays in queue but the insert was rejected)
const activePhase = computed(() => {
  if (props.sessionId) {
    return sessionStore.getSessionPhase(props.sessionId)
  }
  return sessionStore.activeSession?.phase
})
watch(activePhase, (phase) => {
  if (insertingQueueId.value && phase && ['CANCELLED', 'COMPLETED', 'FAILED', 'IDLE'].includes(phase)) {
    clearInserting()
  }
})

/** 队列行展示模型：以本地数组承载排序，拖拽先落本地、由服务端推送 queue_updated 后对齐。 */
interface QueueViewItem {
  msg: QueueMessage
  segments: QueueSegment[]
  truncated: boolean
}

const queueView = ref<QueueViewItem[]>([])
watch(queueMessages, (msgs) => {
  queueView.value = msgs.map(msg => {
    const { segments, truncated } = truncateQueueSegments(msg.content)
    return { msg, segments, truncated }
  })
}, { immediate: true })

/** 拖拽中的消息 id：onEnd 时据其在 queueView 中的新下标发 reorder，规避 DOM 下标换算 */
const draggingQueueId = ref<string | null>(null)

function onDragStart(e: SortableEvent) {
  draggingQueueId.value = e.item?.dataset.queueId ?? null
}

function onDragEnd(e: SortableEvent) {
  const draggedId = draggingQueueId.value ?? e.item?.dataset.queueId ?? null
  draggingQueueId.value = null
  if (!draggedId) return
  const toIndex = queueView.value.findIndex(v => v.msg.id === draggedId)
  if (toIndex < 0 || e.oldIndex === toIndex) return
  handleReorder(draggedId, toIndex)
}

/**
 * 插入防重：成功时由队列/phase watch 复位，兜底 8s 超时复位。
 * WS 发送失败时队列与 phase 都不变，两个 watch 都不触发；而本函数的守卫判的是
 * 「有没有任何一条在途」，少了超时兜底会让整个队列的「立即发送」失效到本轮执行结束。
 */
function handleInsert(queueId: string) {
  if (insertingQueueId.value) return
  insertingQueueId.value = queueId
  if (insertResetTimer) clearTimeout(insertResetTimer)
  insertResetTimer = setTimeout(() => {
    insertingQueueId.value = null
    insertResetTimer = null
  }, 8000)
  emit('insert', queueId)
}

/** 排序防重：in-flight 期间禁用拖拽；列表刷新即复位，兜底 2s 超时防卡死。 */
function handleReorder(queueId: string, targetIndex: number) {
  if (reordering.value) return
  reordering.value = true
  if (reorderResetTimer) clearTimeout(reorderResetTimer)
  reorderResetTimer = setTimeout(() => {
    reordering.value = false
    reorderResetTimer = null
  }, 2000)
  emit('reorder', queueId, targetIndex)
}

/** 飞书排队项取消：确认后 emit，成功由 inbound_queue_updated 驱动列表更新。 */
const cancelingInboundId = ref<string | null>(null)
/** 取消 in-flight 兜底复位：emit 无法拿回执，400/失败时列表不变，不能把按钮永久禁用。 */
let cancelResetTimer: ReturnType<typeof setTimeout> | null = null

function clearCancelingInbound() {
  cancelingInboundId.value = null
  if (cancelResetTimer) {
    clearTimeout(cancelResetTimer)
    cancelResetTimer = null
  }
}

watch(inboundMessages, (items) => {
  if (cancelingInboundId.value && !items.some(item => item.id === cancelingInboundId.value)) {
    clearCancelingInbound()
  }
})

async function handleCancelInbound(queueId: string) {
  if (cancelingInboundId.value) return
  try {
    await ElMessageBox.confirm(
      '确定取消这条飞书排队消息吗？取消后不会执行，飞书卡片的排队提示会同步更新。',
      '确认取消',
      { confirmButtonText: '取消排队', cancelButtonText: '保留', type: 'warning' },
    )
  } catch {
    return
  }
  cancelingInboundId.value = queueId
  if (cancelResetTimer) clearTimeout(cancelResetTimer)
  cancelResetTimer = setTimeout(clearCancelingInbound, 8000)
  emit('cancel', queueId)
}

onBeforeUnmount(() => {
  if (reorderResetTimer) clearTimeout(reorderResetTimer)
  if (insertResetTimer) clearTimeout(insertResetTimer)
  if (cancelResetTimer) clearTimeout(cancelResetTimer)
})

async function handleDelete(queueId: string) {
  try {
    await ElMessageBox.confirm(
      '确定删除这条待发送消息吗？删除后无法恢复。',
      '确认删除',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        type: 'warning',
        customClass: 'queue-delete-message-box'
      }
    )
    emit('delete', queueId)
  } catch {
    // user cancelled
  }
}
</script>

<style scoped>
.queue-panel {
  margin-bottom: 8px;
  background: var(--aw-canvas-parchment);
  border: 1px solid var(--aw-hairline);
  border-radius: 12px;
  padding: 10px 14px;
  flex-shrink: 0;
}

.queue-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.queue-title {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-80);
  font-weight: 500;
}

/* 分组头（本地 / 飞书）：组内序号各自独立，跨组顺序由「下一组」标注表达 */
.queue-group-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0 4px;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-80);
}

.queue-group-title {
  font-weight: 500;
}

.queue-next {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--aw-primary-hover);
  color: var(--aw-primary-focus);
  font-size: 11px;
  line-height: 16px;
}

/* 失败滞留提示：上一轮执行失败且仍有排队项时才出现（两侧失败都会拦接力） */
.queue-blocked {
  margin: 2px 0 6px;
  padding: 6px 8px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas);
  color: var(--aw-danger);
  font-size: var(--aw-text-fine);
  line-height: 1.5;
}

.queue-item-inbound {
  border-left: 2px solid var(--aw-primary);
}

.queue-source {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--aw-divider-soft);
  color: var(--aw-ink-muted-80);
  font-size: 11px;
  line-height: 16px;
}

.queue-sender {
  flex-shrink: 0;
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-fine);
}

.queue-more-inbound {
  margin-top: 2px;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
}

.toggle-btn {
  background: none;
  border: none;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  padding: 0;
}

.toggle-btn:hover {
  text-decoration: underline;
}

.queue-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.queue-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  background: var(--aw-canvas);
  border-radius: var(--aw-radius-xs);
  border: 1px solid var(--aw-hairline);
}

.queue-drag-handle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 22px;
  flex-shrink: 0;
  color: var(--aw-ink-muted-48);
  cursor: grab;
  touch-action: none;
}

.queue-drag-handle:hover {
  color: var(--aw-ink);
}

.queue-drag-handle:active {
  cursor: grabbing;
}

.queue-item-ghost {
  opacity: 0.4;
}

.queue-item-content {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.queue-index {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.queue-user {
  flex-shrink: 0;
  max-width: 8em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-fine);
}

.queue-text {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-ellipsis {
  color: var(--aw-ink-muted-48);
}

.queue-quote {
  color: var(--aw-ink-muted-64);
}

.queue-images {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.queue-item-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.action-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--aw-radius-xs);
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-80);
  cursor: pointer;
  transition: all 0.15s;
  font-size: var(--aw-text-fine);
}

.action-btn:hover:not(:disabled) {
  background: var(--aw-divider-soft);
  color: var(--aw-ink);
}

.action-btn:disabled {
  opacity: 0.3;
  cursor: default;
}

/* 触屏命中区内扩（技术方案 2026-11-07 D2）：密集操作行实体内扩零重叠；仅 pointer: coarse 生效，桌面像素不变。 */
@media (pointer: coarse) {
  .queue-item-actions .action-btn {
    min-width: 32px;
    min-height: 32px;
  }
}

.insert-btn {
  height: var(--aw-btn-height);
  width: auto;
  padding: var(--aw-btn-padding);
  font-size: var(--aw-text-fine);
  color: var(--aw-primary);
  white-space: nowrap;
}

.insert-btn:hover:not(:disabled) {
  background: var(--aw-primary-hover);
  color: var(--aw-primary-focus);
}

/* 压过 .action-btn 的 24px 方钮宽度：否则「取消排队」nowrap 会画出卡片右缘。 */
.action-btn.inbound-cancel-btn {
  width: auto;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  color: var(--aw-danger);
  font-size: var(--aw-text-fine);
  white-space: nowrap;
}

.action-btn.inbound-cancel-btn:hover:not(:disabled) {
  background: var(--aw-divider-soft);
  color: var(--aw-danger);
}

.delete-btn:hover:not(:disabled) {
  color: var(--aw-danger);
}

.queue-collapsed {
  display: flex;
  align-items: center;
  gap: 8px;
}

.queue-more {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

:global(.queue-delete-message-box) {
  width: 420px;
  max-width: calc(100vw - 32px);
  padding: 18px 20px 16px;
}

:global(.queue-delete-message-box .el-message-box__header) {
  padding: 0 28px 12px 0;
}

:global(.queue-delete-message-box .el-message-box__title) {
  font-size: 18px;
  line-height: 1.35;
}

:global(.queue-delete-message-box .el-message-box__content) {
  padding: 4px 0 16px;
}

:global(.queue-delete-message-box .el-message-box__status) {
  font-size: 22px !important;
}

:global(.queue-delete-message-box .el-message-box__message p) {
  font-size: 14px;
  line-height: 1.6;
}

:global(.queue-delete-message-box .el-message-box__btns) {
  padding: 0;
  gap: 8px;
}

:global(.queue-delete-message-box .el-message-box__btns .el-button) {
  min-width: 72px;
  height: 34px;
  padding: 0 16px;
  font-size: 14px;
  border-radius: 8px;
}
</style>
