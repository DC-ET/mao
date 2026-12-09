<template>
  <div class="subagent-chat-panel">
    <div class="subagent-banner">
      <span v-if="phaseLabel" class="banner-phase" :class="phaseClass">
        <span v-if="phaseClass === 'active'" class="banner-phase-dot mao-breath" aria-hidden="true"></span>
        {{ phaseLabel }}
      </span>
      <span v-if="agentType" class="banner-type">{{ agentType }}</span>
    </div>

    <div class="messages" ref="messagesContainer"
      @touchstart.passive="handleTouchStart" @touchmove.passive="handleTouchMove"
      @pointerdown="handlePointerDown">
      <div v-if="historyLoadError" class="subagent-empty" role="alert">
        <p>历史加载失败，最新消息仍会实时显示</p>
      </div>
      <div v-else-if="displayMessages.length === 0 && !sending" class="subagent-empty">
        <el-icon :size="40" class="empty-icon"><Opportunity /></el-icon>
        <p>等待子代理开始输出…</p>
      </div>

      <ChatRoundList
        v-if="displayMessages.length > 0"
        :messages="displayMessages"
        :sending="sending"
        :session-id="sid"
        :compaction-events="compactionEvents"
        :progress-notes="progressNotes"
        @add-to-command="(content: string) => commandEditDialogRef?.open({ content })"
      />

      <div v-if="showTypingIndicator" class="typing-indicator">
        <div class="typing-dots">
          <span></span>
          <span></span>
          <span></span>
        </div>
        <div v-if="typingRetry?.attempt" class="typing-retry">
          <span class="typing-retry-spinner"></span>
          <span>上游响应异常{{ typingRetry.statusCode ? `（HTTP ${typingRetry.statusCode}）` : '' }}，正在第 {{ typingRetry.attempt }}/{{ typingRetry.maxRetries }} 次重试，{{ typingRetry.delaySeconds }} 秒后继续…</span>
        </div>
      </div>

      <QuestionPanel
        v-if="pendingQuestions.length > 0"
        :items="pendingQuestions"
        @submit="submitQuestionAnswer"
      />
    </div>

    <ApprovalStack
      v-if="pendingApprovalsForSession.length > 0"
      :items="pendingApprovalsForSession"
      @confirm="confirmApproval"
    />

    <div class="readonly-footer">
      <ExecutionErrorBanner
        :message="executionError"
        :can-retry="!sending && !retrying"
        :session-id="sid"
        @retry="handleRetryExecution"
      />
      <p class="readonly-hint">子代理由主会话委派，不可在此追问或单独停止。可在主会话点击停止以取消。</p>
    </div>

    <CommandEditDialog ref="commandEditDialogRef" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { Opportunity } from '@element-plus/icons-vue'
import { useSessionStore } from '../../stores/session'
import { useStreamWS } from '../../composables/useStreamWS'
import { setTabSending } from '../../composables/useCenterTabs'
import { useChatScroll } from '../../composables/useChatScroll'
import { useToolApprovals } from '../../composables/useChat'
import { api } from '../../api'
import { ElMessage } from 'element-plus'
import {
  mapMessagesWithFileChanges,
  mapCompactionEvents,
  mapProgressNotes,
} from '../../utils/chatMessage'
import { shouldPreserveLiveStreamOnFetch } from '../../utils/preserve-live-stream'
import { normalizeMessageRole } from '../../types/chat'
import { shouldShowRunIndicator } from './runIndicator'
import type { QuestionAnswer } from '../../types/chat'
import ChatRoundList from './ChatRoundList.vue'
import QuestionPanel from './QuestionPanel.vue'
import ApprovalStack from './ApprovalStack.vue'
import ExecutionErrorBanner from './ExecutionErrorBanner.vue'
import CommandEditDialog from '../command/CommandEditDialog.vue'

const props = defineProps<{
  childSessionId: number
  agentType?: string
}>()

const sessionStore = useSessionStore()
const { subscribe, unsubscribe, retryExecution, sendAskUserQuestionsResult } = useStreamWS()
const { pendingApprovals, confirmApproval } = useToolApprovals()
const commandEditDialogRef = ref<InstanceType<typeof CommandEditDialog>>()

const messagesContainer = ref<HTMLElement>()
const agentType = ref(props.agentType || '')
const historyLoaded = ref(false)
// 历史加载失败可见化（第九节 9）：失败会被「等待子代理开始输出…」误读；实时消息不受影响
const historyLoadError = ref(false)
const retrying = ref(false)

const sid = computed(() => String(props.childSessionId))

const displayMessages = computed(() => sessionStore.getMessages(sid.value))
const compactionEvents = computed(() => sessionStore.getCompactionEvents(sid.value))
/** 执行进展播报（2026-11-30 §3.5.2）：子代理执行在后端被门禁挡掉，这里只作协议占位 */
const progressNotes = computed(() => sessionStore.getProgressNotes(sid.value))

const ACTIVE_PHASES = new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])
const TERMINAL_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'])

const phase = computed(() => sessionStore.getSessionPhase(sid.value))

const sending = computed(() => {
  const p = phase.value
  return p != null && ACTIVE_PHASES.has(p)
})

// D19 流式禁移登记（分屏 §6.1）：本面板的 tabId（subagent:<childSessionId>）随 sending
// 变化登记/注销进 useCenterTabs 的流式禁移注册表，splitPane / moveTabToPane 据此拒绝
// remount 流式中的子代理 Tab。注册表是模块级单例，与宿主生命周期解耦。
// BUG-N1：immediate——挂载时会话可能已在 RUNNING，sending 初值 true 且不再变化，
// 非 immediate watch 永不触发，导致流式 Tab 可被移动（remount 丢流式状态）。
// BUG-N2：disposed——卸载后（KeepAlive deactivate 期间 watch 仍活跃）迟到的
// sending=true（如 REST 竞态写回 RUNNING）不得再登记，否则全局分屏永久锁死。
let sendingDisposed = false
watch(sending, (isSending) => {
  if (sendingDisposed) return
  setTabSending(`subagent:${props.childSessionId}`, isSending)
}, { immediate: true })

const phaseLabel = computed(() => {
  switch (phase.value) {
    case 'RUNNING': return '执行中'
    case 'WAITING_APPROVAL': return '等待审批'
    case 'CANCELLING': return '取消中'
    case 'COMPLETED': return '已完成'
    case 'FAILED': return '失败'
    case 'CANCELLED': return '已取消'
    default: return phase.value || ''
  }
})

const phaseClass = computed(() => {
  switch (phase.value) {
    case 'RUNNING':
    case 'WAITING_APPROVAL':
    case 'CANCELLING':
      return 'active'
    case 'COMPLETED':
      return 'ok'
    case 'FAILED':
    case 'CANCELLED':
      return 'bad'
    default:
      return ''
  }
})

/** 执行中的唯一点：流式输出和工具间隙都画在列表底部。 */
const showTypingIndicator = computed(() => shouldShowRunIndicator({
  running: sending.value,
  streaming: sessionStore.isSessionStreaming(sid.value),
  messages: displayMessages.value,
}))

/** 底部重试提示：仅当消息区无 assistant 消息承载重试条时显示（如子代理首轮重试） */
const typingRetry = computed(() => {
  const retry = sessionStore.getLlmRetry(sid.value)
  if (!retry) return null
  const msgs = displayMessages.value
  const lastMsg = msgs[msgs.length - 1]
  if (lastMsg && normalizeMessageRole(lastMsg.role ?? '') === 'assistant') return null
  return retry
})

const pendingQuestions = computed(
  () => sessionStore.sessionPendingQuestions.get(sid.value) ?? []
)

const pendingApprovalsForSession = computed(() =>
  pendingApprovals.value.filter(a => a.sessionId === sid.value)
)

const executionError = computed(
  () => sessionStore.sessionExecutionErrors.get(sid.value) ?? null
)

async function handleRetryExecution() {
  if (retrying.value) return
  retrying.value = true
  sessionStore.clearExecutionError(sid.value)
  const ok = await retryExecution(sid.value)
  if (!ok) {
    retrying.value = false
    ElMessage.error('重试失败，网络连接不可用，请重试')
    return
  }
  sessionStore.ensureStreamingAssistantMessage(sid.value)
}

async function submitQuestionAnswer(requestId: string, answers: QuestionAnswer[], done: (ok: boolean) => void) {
  const ok = await sendAskUserQuestionsResult(sid.value, requestId, answers)
  done(ok)
  // Keep the panel until the server confirms completion with ask_user_questions_cancelled.
}

async function loadMeta() {
  try {
    const { data } = await api.get(`/sessions/${props.childSessionId}`)
    if (data?.phase) {
      // 补拉可能读到执行启动前的旧 phase（IDLE）：WS 已登记实时 phase 时不得回退，
      // 否则刚开始运行的子代理会被打回空闲态（徽标与圆点一起消失）。
      sessionStore.applySnapshotPhase(sid.value, data.phase, data?.sessionType)
    }
    if (data?.title && !agentType.value) {
      const m = String(data.title).match(/^子代理\(([^)]+)\)/)
      if (m) agentType.value = m[1]
    }
  } catch {
    // ignore
  }
}

/**
 * 是否应保留本地正在流式的内容，避免被可能滞后的历史回放整表覆盖。
 * 仅乐观 USER 占位不算「活跃流式」，必须允许 GET messages 回补；终态一律以 REST 为准。
 */
function shouldPreserveLiveStream(msgs: ReturnType<typeof sessionStore.getMessages>): boolean {
  return shouldPreserveLiveStreamOnFetch({
    phase: phase.value,
    streaming: sessionStore.isSessionStreaming(sid.value),
    lastMessage: msgs[msgs.length - 1],
  })
}

async function fetchMessages() {
  historyLoadError.value = false
  try {
    const existing = sessionStore.getMessages(sid.value)
    // 首次打开必须回补历史；后续激活已有真实流式输出时才跳过，避免重复覆盖。
    const preserveLive = shouldPreserveLiveStream(existing)
    if (historyLoaded.value && preserveLive) return

    const { data } = await api.get(`/sessions/${props.childSessionId}/messages`, {
      params: { roundLimit: 50 },
    })
    const raw: Array<Record<string, unknown>> = data?.messages || []
    const { messages, allChanges } = mapMessagesWithFileChanges(raw)
    if (messages.length === 0) return

    // 正在流式输出的 tracked 气泡保留在尾部：结果事件只会落到 tracked 气泡，
    // 合并进历史的副本永远等不到结果事件，会变成永不结束的幻影转圈
    sessionStore.applyFetchedMessages(sid.value, messages, {
      preserveStreamingAssistant: preserveLive,
    })
    historyLoaded.value = true
    sessionStore.setFileChanges(sid.value, allChanges)
    // mapper 自身接受 undefined | null 并对空/非数组返回 []（OD-15：守卫收敛到 mapper）
    sessionStore.setCompactionEvents(sid.value, mapCompactionEvents(data?.compactionEvents))
    sessionStore.setProgressNotes(sid.value, mapProgressNotes(data?.progressNotes))
  } catch {
    // 不清空 displayMessages、不动 historyLoaded（它只负责「已加载则跳过重拉」，错误态单独记）
    historyLoadError.value = true
  }
}

// --- 自动滚动：与主聊天 / 边路任务共用 useChatScroll ---
// 本面板只读、无历史分页，故 loadOlder 恒为 false（分页入口自然关闭）。
const {
  scrollToBottom, resumeFollow, restoreAfterActivate, cancelRestoreAfterActivate, handleMarkdownRendered,
  handleWheel, handleTouchStart, handleTouchMove, handlePointerDown, handleKeyDown, handleScroll,
  dispose: disposeScroll,
} = useChatScroll(messagesContainer, {
  loadOlder: async () => false,
  canLoadOlder: () => false,
})

// 重试提示出现/更新时滚动到底部（与主会话行为对齐）
watch(
  () => sessionStore.getLlmRetry(sid.value)?.attempt ?? 0,
  () => { void scrollToBottom() }
)

watch(
  () => phase.value,
  (p, prev) => {
    if (p && TERMINAL_PHASES.has(p) && prev && ACTIVE_PHASES.has(prev)) {
      void fetchMessages()
    }
    // 重试后进入执行或终态时复位 retrying；error 路径 phase 不变，由下方 executionError watcher 兜底
    if (p === 'RUNNING' || p === 'WAITING_APPROVAL' || (p && TERMINAL_PHASES.has(p))) {
      retrying.value = false
    }
  }
)

watch(executionError, (err) => {
  if (err) retrying.value = false
})

onMounted(async () => {
  // 分屏 §7.6：子代理面板 owner 全权负责订阅生命周期（事件分支不再隐式订阅）
  subscribe(sid.value, `subagent:${sid.value}`)
  const el = messagesContainer.value
  el?.addEventListener('scroll', handleScroll, { passive: true })
  el?.addEventListener('wheel', handleWheel, { passive: true })
  el?.addEventListener('keydown', handleKeyDown)
  window.addEventListener('mao:markdown-rendered', handleMarkdownRendered)
  await Promise.all([loadMeta(), fetchMessages()])
  resumeFollow()
})

/** 切回代际：上一次激活的历史回补晚到时，不再改这一次的滚动位置 */
let activateGeneration = 0

onActivated(() => {
  const generation = ++activateGeneration
  const restore = () => {
    if (generation !== activateGeneration) return
    restoreAfterActivate()
  }
  // 无活跃流式时先补历史（覆盖断线丢包）。列表替换会把 scrollTop 打回 0，
  // 所以只在拉完后恢复一次。拉历史前后各调一次会互相打断。
  if (!shouldPreserveLiveStream(sessionStore.getMessages(sid.value))) {
    void fetchMessages().finally(restore)
    return
  }
  restore()
})

onDeactivated(() => {
  // 晚到的回补不再发起写回；已经排队的那次也作废，避免清掉滚动基准
  activateGeneration++
  cancelRestoreAfterActivate()
})

onUnmounted(() => {
  // D19 兜底清除：卸载后注册表不得残留本面板的 sending 状态（否则 Tab 被永久锁死禁移）
  // BUG-N2：先置 disposed 再清除，封死「清除之后 watch 迟到一次 sending=true 重新登记」的竞态
  sendingDisposed = true
  setTabSending(`subagent:${props.childSessionId}`, false)
  unsubscribe(sid.value, `subagent:${sid.value}`)
  const el = messagesContainer.value
  el?.removeEventListener('scroll', handleScroll)
  el?.removeEventListener('wheel', handleWheel)
  el?.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('mao:markdown-rendered', handleMarkdownRendered)
  disposeScroll()
})
</script>

<style scoped>
.subagent-chat-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--aw-canvas);
}

.subagent-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--aw-hairline);
  background: var(--aw-canvas-parchment);
  flex-shrink: 0;
}

.banner-label {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
}

.banner-phase {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--aw-hairline);
}

.banner-phase.active {
  color: var(--aw-primary);
  border-color: var(--aw-primary);
}

.banner-phase-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}

.banner-phase.ok {
  color: var(--aw-success, #3a8f5c);
}

.banner-phase.bad {
  color: var(--aw-danger, #c44);
}

.banner-type {
  margin-left: auto;
  font-size: 12px;
  color: var(--aw-ink-muted-48);
}

.messages {
  flex: 1;
  overflow-y: auto;
  padding: 12px 16px 24px;
  min-height: 0;
  scrollbar-width: none;
}

.messages::-webkit-scrollbar {
  display: none;
}

.subagent-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 48px 16px;
  color: var(--aw-ink-muted-48);
}

.empty-icon {
  opacity: 0.5;
}

.typing-indicator {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 8px 0;
}

.typing-dots {
  display: flex;
  gap: 4px;
}

.typing-dots span {
  width: 6px;
  height: 6px;
  background: var(--aw-ink-muted-48);
  border-radius: 50%;
  animation: typing 1.4s infinite ease-in-out;
}

.typing-dots span:nth-child(1) { animation-delay: -0.32s; }
.typing-dots span:nth-child(2) { animation-delay: -0.16s; }

.typing-retry {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border: 1px solid var(--aw-warning, #e6a23c);
  border-radius: var(--aw-radius-sm, 8px);
  background: color-mix(in srgb, var(--aw-warning, #e6a23c) 10%, transparent);
  color: var(--aw-warning, #e6a23c);
  font-size: var(--aw-text-caption, 12px);
  line-height: 1.5;
}

.typing-retry-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid color-mix(in srgb, var(--aw-warning, #e6a23c) 30%, transparent);
  border-top-color: var(--aw-warning, #e6a23c);
  border-radius: 50%;
  animation: typing-retry-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes typing-retry-spin {
  to { transform: rotate(360deg); }
}
@keyframes typing {
  0%, 80%, 100% { transform: scale(0.8); opacity: 0.3; }
  40% { transform: scale(1); opacity: 1; }
}

.readonly-footer {
  flex-shrink: 0;
  padding: 10px 16px 14px;
  border-top: 1px solid var(--aw-hairline);
}

.readonly-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted-48);
  line-height: 1.4;
}
</style>
