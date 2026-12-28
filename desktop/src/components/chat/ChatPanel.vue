<template>
  <div class="chat-panel" :class="{ 'is-center-composer': showCenterComposer }">
    <!-- 新建会话中心态：默认垂直居中；移动软键盘弹出时切上锚定 -->
    <div
      v-if="showCenterComposer"
      class="center-stage"
      :class="{ 'is-keyboard-open': keyboardOpen }"
    >
      <div class="center-brand" aria-hidden="true">
        <img :src="appIcon" alt="" class="brand-mark" />
      </div>
      <h1 class="center-greeting">今天想完成什么？</h1>
      <div class="center-composer">
        <ExecutionErrorBanner
          v-if="executionError"
          :message="executionError"
          :can-retry="!agentRunning"
          :action-label="budgetBlocked ? '查看我的预算' : undefined"
          @retry="handleRetry"
          @action="openBudgetDrawer"
        />
        <ChatInput
          ref="chatInputRef"
          layout="centered"
          :loading="agentRunning"
          :can-continue="canContinue"
          :initializing-workspace="initializingWorkspace"
          :initializing-workspace-label="initializingWorkspaceLabel"
          :workspace="newTaskWorkspace"
          :cloud-project-key="newTaskCloudProjectKey"
          :execution-mode="newTaskMode"
          :model-id="newTaskModelId"
          :model-supports-vision="currentModelSupportsVision"
          :permission-level="permissionLevel"
          :is-new-task="true"
          :selected-agent-id="newTaskAgentId"
          :quick-command-agent-id="newTaskAgentId"
          :agents="agentStore.agents"
          :workspace-mode="newTaskWorkspaceMode"
          :git-clone-url="newTaskGitCloneUrl"
          :git-branch="newTaskGitBranch"
          :cloud-projects="newTaskCloudProjects"
          :local-workspaces="newTaskLocalWorkspaces"
          :waiting-for-save="waitingForSave"
          :draft-key="currentDraftKey"
          @send="handleSend"
          @stop="handleStop"
          @continue="handleRetry"
          @update:permission-level="handlePermissionLevelChange"
          @update:execution-mode="handleNewTaskModeChange"
          @update:workspace="handleNewTaskWorkspaceChange"
          @update:cloud-project-key="handleNewTaskCloudProjectKeyChange"
          @update:selected-agent-id="handleNewTaskAgentChange"
          @update:model-id="handleModelSwitch"
          @select:model="handleModelSelect"
          @update:workspace-mode="handleNewTaskWorkspaceModeChange"
          @update:git-clone-url="handleNewTaskGitCloneUrlChange"
          @update:git-branch="handleNewTaskGitBranchChange"
        />
      </div>
      <StarterPrompts
        class="center-tips"
        :is-mobile="isMobileViewport"
        @select="handleStarterSelect"
      />
    </div>

    <!-- 会话态 / 加载态：底部 Composer -->
    <template v-else>
        <!-- .messages-wrap 提供吸顶问题条等浮层的定位宿主：absolute 直接挂 .messages 会随内容
             滚走，且整条祖先链无定位祖先时回落视口（0.0.337 类 bug） -->
        <div class="messages-wrap">
        <div class="messages" ref="messagesContainer" :aria-busy="historyLoading"
        @touchstart.passive="handleTouchStart" @touchmove.passive="handleTouchMove"
        @pointerdown="handlePointerDown">
        <!-- LOCAL 会话执行端提示（技术方案 2026-11-05 §4.1-3）：当前设备即绑定执行端时组件内部不渲染 -->
        <LocalTargetBanner
          v-if="sessionId && !isNewTaskMode && executionMode === 'LOCAL'"
          :execution-mode="executionMode"
          :target-device-id="currentSession?.targetDeviceId ?? null"
          :target-device-name="targetDeviceName"
          :target-device-online="currentSession?.targetDeviceOnline ?? null"
          :executor-client-type="currentSession?.executorClientType ?? null"
          :current-device-id="currentDeviceId"
        />
        <div v-if="historyLoading" class="history-loading"
          :class="{ 'empty-state': messages.length === 0 }" role="status" aria-live="polite">
          <el-icon :size="messages.length === 0 ? 28 : 16" class="is-loading" aria-hidden="true"><Loading /></el-icon>
          <p>正在加载历史对话…</p>
        </div>
        <div v-else-if="initializingWorkspace && messages.length === 0" class="empty-state workspace-init-state">
          <el-icon :size="32" class="is-loading"><Loading /></el-icon>
          <p>{{ initializingWorkspaceLabel }}</p>
        </div>
        <div v-else-if="historyLoadFailed && !agentRunning && !initialLoading" class="empty-state history-error-state">
          <el-icon :size="32" class="history-error-icon"><WarningFilled /></el-icon>
          <p class="history-error-title">历史消息加载失败</p>
          <p class="history-error-sub">网络异常，请检查连接后重试</p>
          <button type="button" class="history-retry-btn" @click="retryHistoryLoad">重试</button>
        </div>
        <div v-else-if="messages.length === 0 && !agentRunning && !initialLoading && !historyLoadFailed && !taskIndexError" class="empty-state">
          <template v-if="!sessionId">
            <el-icon :size="48" class="empty-icon"><ChatDotRound /></el-icon>
            <p>我可以帮你做点什么？</p>
          </template>
          <template v-else>
            <p class="guidance-text">在下方输入框描述你的任务，我会帮你完成</p>
          </template>
        </div>

        <!-- 历史上拉失败重试小条（D8：错误态记在 useChat，这里只消费） -->
        <button
          v-if="olderLoadFailed"
          type="button"
          class="older-retry-strip"
          @click="loadOlderMessages"
        >加载更早消息失败，点击重试</button>

        <!-- 历史轮次 + 当前轮次 -->
        <ChatRoundList
          :messages="messages"
          :sending="agentRunning"
          :session-id="sessionId ?? ''"
          :editing-message-id="editingMessageId"
          :can-edit-message="canEditMessage"
          :compaction-events="sessionStore.activeCompactionEvents"
          :progress-notes="sessionStore.activeProgressNotes"
          :dislike-enabled="true"
          :fork-enabled="true"
          :share-enabled="!!sessionId"
          @edit="startEdit"
          @cancel-edit="cancelEdit"
          @confirm-edit="confirmEdit"
          @add-to-command="(content: string) => commandEditDialogRef?.open({ content })"
          @fork="openSideTask?.('fork', $event)"
          @share="openShareDialog"
        />

        <RunIndicator
          :visible="showTypingIndicator"
          :kind="runStatus.kind"
          :text="runStatus.text"
          :retry="typingRetry"
        />
        </div>

        <StickyRoundQuestion
          v-if="sessionId && !isMobileViewport"
          :container="messagesContainer"
          :messages="messages"
          :shared="!!sessionStore.activeSession?.sharedWorkspaceId"
          @locate="onLocateMessage"
        />
        <!-- 回到最新：消息列表滚动条是隐藏的，上滑后新内容在视口外产生，用户既看不到
             滚动位置也收不到「有更新」的提示（终端面板早有同款按钮）。
             执行中加 .is-running：外圈光环呼吸 + 箭头漂浮，提示下面仍在生成新内容。 -->
        <button
          v-if="userScrolledUp"
          type="button"
          class="scroll-bottom-btn"
          :class="{ 'is-running': agentRunning }"
          aria-label="回到最新"
          title="回到最新"
          @click="resumeFollow"
        >
          <el-icon :size="14"><ArrowDown /></el-icon>
        </button>
        </div>

      <QueuePanel
        :session-id="sessionId ?? undefined"
        @edit="handleQueueEdit"
        @insert="insertQueueMessage"
        @delete="deleteQueueMessage"
        @reorder="reorderQueueMessage"
        @cancel="cancelInboundQueueMessage"
      />

      <ApprovalStack
        v-if="activePendingApprovals.length > 0"
        :items="activePendingApprovals"
        @confirm="confirmApproval"
      />

      <QuestionPanel
        v-if="activePendingQuestions.length > 0"
        :items="activePendingQuestions"
        @submit="handleSubmitQuestion"
      />

      <div v-if="sessionId && !isNewTaskMode" class="side-task-entry">
        <!-- 浏览器直播状态条：会话级语义 —— 只在本会话直播中 / 本会话有历史回放时显示
             （此前的全局 hasAnyLive 会让所有会话都亮起同一个入口，点开还静默切到别的会话）。
             无直播时点击落在回放列表（V202 回放入口刷新/关 Tab 后仍可达，技术方案 §5.1）。 -->
        <button
          v-if="showBrowserLiveChip"
          type="button"
          class="browser-live-chip"
          title="点击查看浏览器直播 / 历史回放"
          @click="openBrowserLive"
        >
          <!-- 圆点只在真直播中闪烁；仅回放可用（直播已结束）时置灰静止，不再误导「还在直播」 -->
          <span class="live-dot" :class="{ idle: !sessionLive }" aria-hidden="true"></span>浏览器
        </button>
        <button type="button" class="side-task-btn" @click="openSideTask?.()">
          + 边路任务
        </button>
      </div>

      <div v-if="sessionStore.activeCompacting" class="compaction-hint" role="status">
        <span class="compaction-spinner" aria-hidden="true"></span>
        <span>正在整理历史对话，腾出上下文空间…</span>
      </div>

      <ExecutionErrorBanner
        :message="executionError"
        :can-retry="!agentRunning"
        :session-id="sessionId ?? ''"
        :action-label="budgetBlocked ? '查看我的预算' : undefined"
        @retry="handleRetry"
        @action="openBudgetDrawer"
      />

      <div class="composer-dock">
      <ChatInput
        ref="chatInputRef"
        layout="docked"
        :dispatch="dispatch"
        @stop-task="stopTask"
        @resume-task="retryExecution"
        :loading="agentRunning"
        :can-continue="canContinue"
        :initializing-workspace="initializingWorkspace"
        :initializing-workspace-label="initializingWorkspaceLabel"
        :workspace="isNewTaskMode ? newTaskWorkspace : workspace"
        :cloud-project-key="isNewTaskMode ? newTaskCloudProjectKey : cloudProjectKey"
        :project-key="currentSession?.projectKey"
        :execution-mode="isNewTaskMode ? newTaskMode : executionMode"
        :target-device-name="isNewTaskMode ? null : targetDeviceName"
        :target-device-online="isNewTaskMode ? null : (currentSession?.targetDeviceOnline ?? null)"
        :model-id="isNewTaskMode ? newTaskModelId : currentSession?.modelId"
        :model-supports-vision="currentModelSupportsVision"
        :permission-level="permissionLevel"
        :is-new-task="isNewTaskMode"
        :selected-agent-id="isNewTaskMode ? newTaskAgentId : agentId"
        :quick-command-agent-id="isNewTaskMode ? newTaskAgentId : agentId"
        :agents="agentStore.agents"
        :workspace-mode="isNewTaskMode ? newTaskWorkspaceMode : 'new'"
        :git-clone-url="isNewTaskMode ? newTaskGitCloneUrl : ''"
        :git-branch="isNewTaskMode ? newTaskGitBranch : ''"
        :cloud-projects="isNewTaskMode ? newTaskCloudProjects : []"
        :local-workspaces="newTaskLocalWorkspaces"
        :waiting-for-save="waitingForSave"
        :draft-key="currentDraftKey"
        @send="handleSend"
        @stop="handleStop"
        @continue="handleRetry"
        @update:permission-level="handlePermissionLevelChange"
        @update:execution-mode="handleNewTaskModeChange"
        @update:workspace="handleNewTaskWorkspaceChange"
        @update:cloud-project-key="handleNewTaskCloudProjectKeyChange"
        @update:selected-agent-id="handleNewTaskAgentChange"
        @update:model-id="handleModelSwitch"
        @select:model="handleModelSelect"
        @update:workspace-mode="handleNewTaskWorkspaceModeChange"
        @update:git-clone-url="handleNewTaskGitCloneUrlChange"
        @update:git-branch="handleNewTaskGitBranchChange"
      />
      <SessionIdCaption v-if="sessionId && !isNewTaskMode" :session-id="sessionId" />
      </div>
    </template>

    <CommandEditDialog ref="commandEditDialogRef" />
    <ShareDialog v-model="shareVisible" :session-id="shareSessionId" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, inject, provide, watch, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { ChatDotRound, Loading, WarningFilled, ArrowDown } from '@element-plus/icons-vue'
import { useChat, normalizeMessageRole, type ChatMessage, type PendingUploadFile } from '../../composables/useChat'
import { canEditUserMessage } from '../../composables/chatSessionActions'
import { runIndicatorStatus, shouldShowRunIndicator } from './runIndicator'
import { isMainBusy } from '../../utils/sessionRunState'
import RunIndicator from './RunIndicator.vue'
import { useChatScroll } from '../../composables/useChatScroll'
import { useChatQueue } from '../../composables/useChatQueue'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { LOCATE_FLASH_KEY, useMessageLocate } from '../../composables/useMessageLocate'
import { useAgentStore } from '../../stores/agent'
import { useSessionStore, type CloudProject, type LocalWorkspaceSummary, type TaskPhase } from '../../stores/session'
import { useAuthStore } from '../../stores/auth'
import { useBrowserLiveStore } from '../../stores/browserLive'
import { isChannelWorkspacePath, resolveSessionTargetDeviceName, sharedWorkspaceIdFromOptionValue, storedCloudProjectKeyFromOptionValue } from '../../utils/cloud-project'
import { useDraftStore } from '../../stores/draft'
import { api } from '../../api'
import { ElMessage } from 'element-plus'
import type { QuestionAnswer } from '../../types/chat'
import type { SideTaskContextMode } from '../../types/file-browser'
import ChatRoundList from './ChatRoundList.vue'
import ChatInput from './ChatInput.vue'
import SessionIdCaption from './SessionIdCaption.vue'
import QueuePanel from './QueuePanel.vue'
import ApprovalStack from './ApprovalStack.vue'
import CommandEditDialog from '../command/CommandEditDialog.vue'
import ShareDialog from '../task/ShareDialog.vue'
import QuestionPanel from './QuestionPanel.vue'
import ExecutionErrorBanner from './ExecutionErrorBanner.vue'
import StarterPrompts from './StarterPrompts.vue'
import StickyRoundQuestion from './StickyRoundQuestion.vue'
import LocalTargetBanner from './LocalTargetBanner.vue'
import appIcon from '../../assets/app-icon-small.png'

// Inject shared refs from TaskView
const agentId = inject<Ref<string>>('agentId')!
const executionMode = inject<Ref<string>>('executionMode')!
const newTaskModelId = inject<Ref<number | undefined>>('newTaskModelId')!
const newTaskModelTouched = inject<Ref<boolean>>('newTaskModelTouched')!
const syncNewTaskAgentModel = inject<(agentId: string | null) => Promise<void>>('syncNewTaskAgentModel')!
const permissionLevel = inject<Ref<string>>('permissionLevel')!
const isNewTaskMode = inject<Ref<boolean>>('isNewTaskMode')!
const newTaskAgentId = inject<Ref<string | null>>('newTaskAgentId')!
const newTaskMode = inject<Ref<'CLOUD' | 'LOCAL'>>('newTaskMode')!
const newTaskWorkspace = inject<Ref<string>>('newTaskWorkspace')!
const newTaskCloudProjectKey = inject<Ref<string>>('newTaskCloudProjectKey')!
const newTaskWorkspaceMode = inject<Ref<string>>('newTaskWorkspaceMode')!
const newTaskGitCloneUrl = inject<Ref<string>>('newTaskGitCloneUrl')!
const newTaskGitBranch = inject<Ref<string>>('newTaskGitBranch')!
const newTaskCloudProjects = inject<Ref<CloudProject[] | null>>('newTaskCloudProjects')!
const newTaskLocalWorkspaces = inject<Ref<LocalWorkspaceSummary[]>>('newTaskLocalWorkspaces')!
const initialLoading = inject<Ref<boolean>>('initialLoading')!
const currentPhase = inject<Ref<TaskPhase>>('currentPhase')!

// 消息发送中状态，等待后端保存确认
const waitingForSave = ref(false)
// 用于在 KeepAlive 切回时作废进行中的发送 UI 副作用（避免晚到的 clearInput 清掉新输入）
let sendGeneration = 0

// Non-reactive callback to sync state to TaskView (avoids recursive updates)
type SyncChatStateFn = (state: {
  workspace?: string; agentName?: string; todos?: any[]; contextWindow?: any
  sending?: boolean; pendingApprovals?: any[]
}) => void
const syncChatState = inject<SyncChatStateFn>('syncChatState')!
const chatFocusInput = inject<Ref<(() => void) | null>>('chatFocusInput')!
const chatPrefillInput = inject<Ref<((text: string) => void) | null> | null>('chatPrefillInput', null)
const openSideTask = inject<
  ((contextMode?: SideTaskContextMode, fork?: { messageId: string; label: string }) => void) | undefined
>('openSideTask', undefined)

const agentStore = useAgentStore()
const sessionStore = useSessionStore()
const authStore = useAuthStore()
const browserLiveStore = useBrowserLiveStore()
const draftStore = useDraftStore()
const router = useRouter()
const commandEditDialogRef = ref<InstanceType<typeof CommandEditDialog>>()

const chatInputRef = ref<InstanceType<typeof ChatInput>>()
const models = ref<Array<{ id: number; supportsVision: boolean }>>([])

const {
  messages,
  sending,
  switchingSession,
  initializingWorkspace,
  initializingWorkspaceLabel,
  sessionId,
  workspace,
  cloudProjectKey,
  workspaceMode,
  gitCloneUrl,
  gitBranch,
  agentName,
  pendingApprovals,
  todos,
  contextWindow,
  sendMessageAndWaitForSave,
  sendMessageWithQueue,
  isActive,
  editAndResend,
  stopExecution,
  dispatch,
  stopTask,
  retryExecution,
  fetchMessages,
  loadOlderMessages,
  loadNewerMessages,
  retryHistoryLoad,
  historyLoadError,
  olderLoadError,
  newSession,
  restoreSession,
  confirmApproval,
  submitQuestionAnswer,
  cleanup,
  insertQueueMessage,
  deleteQueueMessage,
  reorderQueueMessage
} = useChat(agentId, executionMode, newTaskModelId, permissionLevel)

/** 本会话是否正在直播（chip 的圆点与本会话回放入口共用）。 */
const sessionLive = computed(() => browserLiveStore.sessions[String(sessionId.value ?? '')]?.isLive === true)

/** 浏览器 chip 显示条件：本会话直播中，或本会话已有历史回放（V202，30s 惰性探测）。
 *  会话级语义（2026-12-07）：此前是全局 hasAnyLive——任一会话直播就让所有会话都亮起同一个
 *  入口，点开还跟着「最近活跃直播」跑到别的会话去，用户会以为自己的会话被莫名切走。
 *  其他会话在直播时，本会话不再显示任何提示（2026-12-10 反馈）。
 *  必须排在 useChat() 解构之后：sessionId 由解构产出，之前的 watch({ immediate: true }) 会 TDZ 崩掉整页。 */
const showBrowserLiveChip = computed(() => {
  const replayAvailable = browserLiveStore.replayAvailability[String(sessionId.value ?? '')]?.available === true
  return sessionLive.value || replayAvailable
})

// 会话切换或直播状态翻转（直播结束 → 回放列表出现该场）都要重探可用性；
// 翻转时 store 已把缓存置过期（checkedAt=0），重探必发真实查询
watch([() => sessionId.value, () => browserLiveStore.sessions[String(sessionId.value ?? '')]?.isLive], ([sid]) => {
  if (sid != null && sid !== '') void browserLiveStore.ensureReplayAvailability(Number(sid), executionMode.value)
}, { immediate: true })

/** 宿主（TaskView）注入的开 Tab 能力：按显式会话落 Tab，不读「当前激活会话」。
 *  以前走 electronAPI.browserLive.expand() → 主进程按 hub 最近活跃直播回发 → App 先
 *  router.push 再派发事件；而 setActiveSession 发生在 loadSession 的异步 GET 之后，
 *  Tab 于是被写进了旧会话（用户看到「会话切走了、浏览器 Tab 没开」）。 */
const openBrowserLiveTab = inject<((liveSessionId: number) => void) | undefined>('openBrowserLive')

/** 打开本会话的浏览器直播视图：Tab 归属本会话，画面绑死本会话 id，不做会话跳转。
 *  本会话无直播时先记一次回放入口请求 → Tab 打开后落在回放列表。 */
function openBrowserLive() {
  const sid = Number(sessionId.value)
  if (!Number.isFinite(sid) || sid <= 0) return
  if (!sessionLive.value) browserLiveStore.requestReplayBrowse(sid)
  openBrowserLiveTab?.(sid)
}

/** 分享会话弹窗（与任务列表右键「分享…」共用 ShareDialog）：只分享当前会话 */
const shareVisible = ref(false)
const shareSessionId = ref('')

function openShareDialog() {
  const id = sessionId.value
  if (!id) return
  shareSessionId.value = id
  shareVisible.value = true
}

function handleSubmitQuestion(requestId: string, answers: QuestionAnswer[], done: (ok: boolean) => void) {
  submitQuestionAnswer(requestId, answers).then(done, () => done(false))
}

const historyLoading = computed(() => initialLoading.value || switchingSession.value)

// 任务索引加载失败（TaskView 提供）：门住新建态时同步压制本组件的「空会话」引导，
// 避免中央错误卡下方再渲染一块「我可以帮你做点什么？」假空态
const taskIndexError = inject<Ref<boolean>>('taskIndexError', ref(false))

/** 历史加载失败态（D7：按 sessionId 记，与当前会话比对后判定） */
const historyLoadFailed = computed(() => historyLoadError.value?.sessionId === sessionId.value)
/** 历史上拉失败态 */
const olderLoadFailed = computed(() => olderLoadError.value?.sessionId === sessionId.value)

/** 新建会话中心态：无 session 且不在加载历史时展示居中 Composer */
const showCenterComposer = computed(() => isNewTaskMode.value && !historyLoading.value)

const isMobileViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)
function syncMobileViewport() {
  isMobileViewport.value = window.innerWidth <= 768
}

/** 当前 Electron 设备 id（浏览器为 null）：LOCAL 会话执行端提示条据此在「本机即执行端」时隐藏 */
const { deviceId: currentDeviceId } = useCurrentDevice()

/** 软键盘弹出（visualViewport 明显矮于布局视口）时关闭几何居中，避免发送键被遮挡 */
const keyboardOpen = ref(false)
function syncKeyboardOpen() {
  if (typeof window === 'undefined') return
  const vv = window.visualViewport
  if (!vv) {
    keyboardOpen.value = false
    return
  }
  // 预留 120px：浏览器工具栏/轻微缩放不误判
  keyboardOpen.value = window.innerHeight - vv.height > 120
}

function handleStarterSelect(text: string) {
  chatInputRef.value?.insertText?.(text)
  nextTick(() => chatInputRef.value?.focusInput())
}

// Sync workspace source state from ChatInput events to useChat
watch(newTaskWorkspaceMode, (val) => { workspaceMode.value = val })
watch(newTaskGitCloneUrl, (val) => { gitCloneUrl.value = val })
watch(newTaskGitBranch, (val) => { gitBranch.value = val })

// Provide focusInput to TaskView
chatFocusInput.value = () => chatInputRef.value?.focusInput()
// Provide prefill to TaskView（首启向导「开始任务」把示例文案填进新建态 Composer）
if (chatPrefillInput) {
  chatPrefillInput.value = (text: string) => chatInputRef.value?.insertText?.(text)
}

// Sync state to TaskView via non-reactive callback (called explicitly, not via watchers)
function syncToTaskView() {
  syncChatState({
    workspace: workspace.value,
    agentName: agentName.value,
    todos: todos.value,
    contextWindow: contextWindow.value,
    sending: sending.value,
    pendingApprovals: pendingApprovals.value,
  })
}

// Sync after restoreSession completes and on key state changes
watch(workspace, () => syncToTaskView())
watch(agentName, () => syncToTaskView())
watch(todos, () => syncToTaskView(), { deep: true })
watch(contextWindow, () => syncToTaskView())
watch(sending, () => syncToTaskView())
watch(pendingApprovals, () => syncToTaskView(), { deep: true })

// Session restore — ChatPanel watches sessionStore.activeSessionId
const messagesContainer = ref<HTMLElement>()
const hasNewerMessages = computed(() => {
  const sid = sessionId.value
  return !!sid && sessionStore.getMessageHasNewer(sid)
})
const loadingNewerMessages = computed(() => {
  const sid = sessionId.value
  return !!sid && sessionStore.getMessageLoadingNewer(sid)
})

const {
  userScrolledUp, scrollToBottom, resumeFollow, pauseFollow, prefetchNewer, beginRestore, completeRestore, restoreAfterActivate, cancelRestoreAfterActivate,
  handleMarkdownRendered, handleWheel, handleTouchStart, handleTouchMove, handlePointerDown, handleKeyDown, handleScroll, cancelRestore, resetScrollBaseline, dispose: disposeScroll,
} = useChatScroll(messagesContainer, {
  loadOlder: loadOlderMessages,
  canLoadOlder: () => sessionStore.activeMessageHasMore && !sessionStore.activeMessageLoadingOlder,
  loadNewer: loadNewerMessages,
  canLoadNewer: () => hasNewerMessages.value && !loadingNewerMessages.value,
})
const { flashId, flash } = useMessageLocate({
  sessionId: () => sessionId.value,
  container: messagesContainer,
  onLocate: pauseFollow,
  afterLocate: prefetchNewer,
})
provide(LOCATE_FLASH_KEY, flashId)

/** 吸顶问题条定位：与全局搜索跳转同构（flash 内部含 pauseFollow 与 nextTick 滚动，展开由 ChatRoundList 的 flashId 监听完成） */
function onLocateMessage(messageId: string) {
  flash(messageId)
}

let restoreGeneration = 0

function restoreForActiveSession(newSid: string | null) {
  const generation = ++restoreGeneration
  cancelRestore()
  if (!newSid) {
    if (sessionId.value) {
      cleanup()
      newSession()
    }
    return
  }
  if (newSid === sessionId.value) return
  const scrollGeneration = beginRestore()
  const session = sessionStore.getSessionEntity(String(newSid))
    ?? sessionStore.sessions.find(s => String(s.id) === String(newSid))
  const mode = session?.executionMode || executionMode.value
  const ws = session?.workspace || undefined
  restoreSession(newSid, mode, ws).finally(() => {
    if (generation !== restoreGeneration) return
    syncToTaskView()
    completeRestore(scrollGeneration)
    nextTick(() => chatInputRef.value?.focusInput())
  })
}

watch(() => sessionStore.activeSessionId, (newSid) => {
  restoreForActiveSession(newSid)
})

watch(isNewTaskMode, (enabled) => {
  if (!enabled) return
  if (sessionId.value) {
    cleanup()
    newSession()
    syncToTaskView()
  }
  nextTick(() => chatInputRef.value?.focusInput())
})

const currentSession = computed(() => sessionStore.activeSession)

/**
 * 当前会话绑定设备的显示名（横幅 / 输入区离线提示共用）：
 * 设备清单里的最新名称优先（重命名即时生效），会话快照兜底（刷新早期设备清单未回）。
 */
const targetDeviceName = computed<string | null>(() =>
  resolveSessionTargetDeviceName(currentSession.value, sessionStore.myDevices?.localDevices),
)

/**
 * 当前草稿绑定键：新建任务共用 'new'，已有会话按会话 ID 隔离。
 * 加载过渡期（无 activeSessionId 且非新建任务）返回 null，输入框跳过存取。
 */
const currentDraftKey = computed<string | null>(() => {
  if (isNewTaskMode.value) return 'new'
  return sessionStore.activeSessionId ? `s:${sessionStore.activeSessionId}` : null
})

const currentModelSupportsVision = computed(() => {
  if (isNewTaskMode.value) {
    // 新建任务模式：从模型列表中查找
    const modelId = newTaskModelId.value
    if (!modelId) return undefined
    const model = models.value.find(m => m.id === modelId)
    return model?.supportsVision
  }
  // 已有会话模式：从会话中获取
  return currentSession.value?.modelSupportsVision
})

const activePendingApprovals = computed(() => {
  const parentId = sessionStore.activeSessionId
  if (!parentId) {
    return pendingApprovals.value.filter(a => !a.sessionId)
  }
  const subIds = new Set(
    sessionStore.getSubagents(parentId).map(s => String(s.id))
  )
  return pendingApprovals.value.filter(a => {
    if (!a.sessionId || a.sessionId === parentId) return true
    // 子代理 Tab 未激活时，仍在主聊天展示其 LOCAL 审批，避免卡死
    return subIds.has(String(a.sessionId))
  })
})

const activePendingQuestions = computed(() => sessionStore.activePendingQuestions)

const executionError = computed(() => sessionStore.activeExecutionError)

/**
 * 预算 BLOCK（技术方案 §5.7）：useStreamWS 收到 code=budget_exceeded 的 error 帧后派发
 * budget_blocked 窗口事件。仅当事件归属当前会话时置位，给错误横幅加「查看我的预算」跳转。
 * 复位只发生在错误消失（重试/新一轮执行清掉 executionError）或切换会话时——不能监听
 * executionError 的每次变化：budget_blocked 先于 setExecutionError 同步派发，watcher 在
 * 之后微任务运行，无条件复位会把刚置位的标志清掉。
 */
const budgetBlocked = ref(false)

function handleBudgetBlocked(e: Event) {
  const detail = (e as CustomEvent<{ sessionId?: number | string }>).detail
  if (detail?.sessionId != null && String(detail.sessionId) !== String(sessionId.value ?? '')) return
  budgetBlocked.value = true
}

function handleBackgroundReviewSaved(e: Event) {
  const detail = (e as CustomEvent<{
    sessionId?: number | string
    messageId?: string
    hasToolRounds?: boolean
  }>).detail
  // 不再因缺少 hasToolRounds 早退：纯文本无工具轮的唤醒回复同样已有实时气泡，需要 REST 接管。
  if (detail.sessionId == null || String(detail.sessionId) !== String(sessionId.value ?? '')) return
  // 事件分两种时序，preserve 策略相反：
  //  - 终态补偿（无 messageId，来自 session_status COMPLETED）：终态清理已删掉旧唤醒气泡的
  //    streaming/finished 登记，此刻 tracked 气泡只可能属于终态后立即开跑的新一轮执行；
  //    带 preserveLiveStream 以免 REST 重拉吞掉新一轮实时气泡。无新一轮时没有 tracked 气泡，
  //    preserve 不会保留任何旧气泡，REST 权威回复照常替换（幂等）。
  //  - saved 实时接管 / 工具轮刷新（带 messageId）：旧唤醒临时气泡仍 tracked，且它正是要被
  //    REST 持久化回复替换的对象，不能 preserve——否则 applyFetchedMessages 会把旧气泡保留在
  //    尾部，与 REST 回复并存重复。走默认拉取（preserveStreamingAssistant=false）替换临时气泡。
  const isTerminalCompensation = detail.messageId == null
  void fetchMessages(isTerminalCompensation ? { preserveLiveStream: true } : undefined)
}

watch(executionError, (v) => {
  if (!v) budgetBlocked.value = false
})

watch(sessionId, () => {
  budgetBlocked.value = false
})

function openBudgetDrawer() {
  window.dispatchEvent(new CustomEvent('open_usage_drawer', { detail: { tab: 'budget' } }))
}

const ACTIVE_PHASES: TaskPhase[] = ['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING']
const agentRunning = computed(() => isMainBusy({
  dispatch: dispatch.value,
  sending: sending.value,
  phase: sessionId.value ? sessionStore.getSessionPhase(sessionId.value) : null,
}))

/** 会话处于 CANCELLED 终态且未在执行时，输入框为空显示「继续」按钮（续跑语义同重试） */
const canContinue = computed(() => {
  if (isNewTaskMode.value || !sessionId.value) return false
  if (agentRunning.value) return false
  return sessionStore.getSessionPhase(sessionId.value) === 'CANCELLED'
})

/** 执行期间常驻的状态行：running 期间恒定显示（固定高度），不再随流式/工具/间隙闪现。 */
const runStatus = computed(() => runIndicatorStatus({
  dispatch: dispatch.value,
  running: agentRunning.value,
  streaming: sessionStore.activeStreaming,
  thinking: sessionStore.activeThinking,
  messages: messages.value,
  pendingApprovals: activePendingApprovals.value.length,
  pendingQuestions: activePendingQuestions.value.length,
  phase: sessionId.value ? sessionStore.getSessionPhase(sessionId.value) : null,
}))

const showTypingIndicator = computed(() => shouldShowRunIndicator({
  dispatch: dispatch.value,
  running: agentRunning.value,
  blockIdleIndicator: historyLoading.value || initializingWorkspace.value,
}))

/**
 * 底部打字区的重试提示：仅当消息区没有合适的 MessageBubble 承载重试条时显示
 * （如恢复会话后最后一条消息为 user 的重试场景），避免与消息气泡内的重试条重复。
 * 首轮重试由占位 assistant 消息 + MessageBubble 承载，此处不重复显示。
 * 返回 null 时不显示。
 */
const typingRetry = computed(() => {
  if (!sessionStore.activeLlmRetry) return null
  const lastMsg = messages.value[messages.value.length - 1]
  if (lastMsg && normalizeMessageRole(lastMsg.role ?? '') === 'assistant') return null
  return sessionStore.activeLlmRetry
})

// 中心态 → 会话态切换后 messages 容器会重建，需重新挂载滚动监听
watch(messagesContainer, (el, oldEl) => {
  oldEl?.removeEventListener('scroll', handleScroll)
  oldEl?.removeEventListener('wheel', handleWheel)
  oldEl?.removeEventListener('keydown', handleKeyDown)
  // 新容器的 scrollTop 起点与旧容器无关，重新度量避免误判上滑
  resetScrollBaseline()
  el?.addEventListener('scroll', handleScroll, { passive: true })
  el?.addEventListener('wheel', handleWheel, { passive: true })
  el?.addEventListener('keydown', handleKeyDown)
}, { flush: 'post' })

onMounted(async () => {
  window.addEventListener('mao:markdown-rendered', handleMarkdownRendered)
  window.addEventListener('budget_blocked', handleBudgetBlocked)
  window.addEventListener('mao:background-review-saved', handleBackgroundReviewSaved)
  window.addEventListener('resize', syncMobileViewport, { passive: true })
  window.visualViewport?.addEventListener('resize', syncKeyboardOpen, { passive: true })
  syncKeyboardOpen()

  // 任务执行中进入设置页再返回工作台时，TaskView/ChatPanel 整体卸载重建，
  // 而 store 的 activeSessionId 未变化，watcher 不会触发 → 新实例的
  // restoreSession 不执行，表现为执行状态不更新。挂载时兜底恢复一次。
  restoreForActiveSession(sessionStore.activeSessionId)

  // 获取模型列表，用于新建任务模式下判断视觉能力
  try {
    const { data } = await api.get('/models/active')
    models.value = data || []
  } catch {
    // ignore
  }
})

onUnmounted(() => {
  const el = messagesContainer.value
  el?.removeEventListener('scroll', handleScroll)
  el?.removeEventListener('wheel', handleWheel)
  el?.removeEventListener('keydown', handleKeyDown)
  // 组件卸载（KeepAlive 关 Tab / 切 Settings）必须退订 WS 并清理审批队列，
  // 否则订阅与 pendingApprovals 一直残留，依赖 KeepAlive LRU 淘汰才释放
  cleanup()
  // 恢复期可能注册的渲染监听与收尾定时器一并清理
  window.removeEventListener('mao:markdown-rendered', handleMarkdownRendered)
  window.removeEventListener('budget_blocked', handleBudgetBlocked)
  window.removeEventListener('mao:background-review-saved', handleBackgroundReviewSaved)
  window.removeEventListener('resize', syncMobileViewport)
  window.visualViewport?.removeEventListener('resize', syncKeyboardOpen)
  disposeScroll()
  restoreGeneration++
})

// Edit message
const editingMessageId = ref<string | null>(null)

function canEditMessage(msg: ChatMessage): boolean {
  const session = sessionStore.activeSession
  return canEditUserMessage(messages.value, msg, agentRunning.value, {
    currentUserId: authStore.user?.id ?? null,
    isShared: session?.sharedWorkspaceId != null,
    sessionCreatorId: session?.userId ?? session?.creator?.id ?? null,
  })
}

function startEdit(msg: ChatMessage) {
  editingMessageId.value = msg.id
}

function cancelEdit() {
  editingMessageId.value = null
}

async function confirmEdit(messageId: string, newContent: string, images: string[]) {
  editingMessageId.value = null
  userScrolledUp.value = false
  // 显式透传剩余图片集合（D5）：含空数组 = 移除全部图片；不再走「未传图回落原图」
  await editAndResend(messageId, newContent, images)
  nextTick(scrollToBottomSmooth)
}

// --- 队列消息撤回编辑 ---

const { handleQueueEdit, cancelInboundQueueMessage } = useChatQueue(
  () => sessionId.value,
  () => chatInputRef.value,
)

function scrollToBottomSmooth() {
  scrollToBottom()
}

// Phase sync
// When sending goes false, verify against the server-side phase before
// resetting currentPhase.  sending is a single ref shared by all sessions;
// a non-active session completing can resolve its pendingCallbacks and set
// sending=false even though the *active* session is still running.
watch(() => sending.value, (isSending) => {
  if (!sessionStore.activeSessionId) return
  if (isSending) {
    currentPhase.value = 'RUNNING'
  } else {
    if (currentPhase.value === 'RUNNING') {
      const serverPhase = sessionStore.activeSession?.phase as TaskPhase | undefined
      if (serverPhase && ACTIVE_PHASES.includes(serverPhase)) {
        currentPhase.value = serverPhase
      } else {
        currentPhase.value = 'IDLE'
      }
    }
  }
})

watch(() => sessionStore.activeSession?.phase, (serverPhase) => {
  if (serverPhase && serverPhase !== currentPhase.value) {
    currentPhase.value = serverPhase
  }
})

// KeepAlive 切回主会话：离开前贴底则继续跟随，已上滑则停在离开时的位置
onActivated(() => {
  restoreAfterActivate()
  // KeepAlive 缓存期间若仍卡在 waitingForSave（异步挂起/超时未完成），切回后需解锁发送按钮
  if (waitingForSave.value) {
    waitingForSave.value = false
    sendGeneration++
  }
})

onDeactivated(() => {
  // 已排队的写回不得在面板藏起后再改滚动基准或 scrollTop
  cancelRestoreAfterActivate()
})

// Send/stop handlers
const pendingNewTaskNav = ref(false)

// Navigate to new session as soon as it's created (don't wait for sendMessage to finish)
watch(sessionId, (newSid) => {
  if (pendingNewTaskNav.value && newSid) {
    pendingNewTaskNav.value = false
    router.replace(`/tasks/${newSid}`)
  }
})

async function handleSend(text: string, files: File[], pendingUploads?: PendingUploadFile[]) {
  if (isNewTaskMode.value) {
    if (!newTaskAgentId.value) return
    agentId.value = newTaskAgentId.value
    executionMode.value = newTaskMode.value
    workspace.value = newTaskWorkspace.value
    cloudProjectKey.value = newTaskCloudProjectKey.value
    pendingNewTaskNav.value = true
  }
  userScrolledUp.value = false

  // 发送前捕获草稿键：等待保存期间用户可能切走会话，
  // 无论 UI 是否被作废，已发出的草稿槽位都必须清除
  const draftKeyAtSend = currentDraftKey.value

  // Agent 运行中走队列，不阻塞输入框
  if (isActive.value) {
    const generation = ++sendGeneration
    const sent = await sendMessageWithQueue(text, files, pendingUploads)
    if (sent) {
      if (draftKeyAtSend) draftStore.clearDraft(draftKeyAtSend)
      // await 期间用户可能已切走并改过输入：原文未改仍清空，避免再发一次
      clearInputIfUnedited(text, generation)
      nextTick(scrollToBottomSmooth)
    }
    return
  }

  // 首条消息：等待保存确认后再清空输入框并解锁；失败时保留输入以便重试
  const generation = ++sendGeneration
  waitingForSave.value = true
  try {
    const saved = await sendMessageAndWaitForSave(text, files, pendingUploads)
    if (saved && draftKeyAtSend) draftStore.clearDraft(draftKeyAtSend)
    // 切回聊天 Tab 会作废本轮代数，避免清掉用户回来后新打的字。
    // 输入仍是刚发出的原文时仍要清空，否则看起来像没发出去、再按一次会重发。
    if (saved) clearInputIfUnedited(text, generation)
    // 新建任务首发失败：createSession 成功已跳转新会话，键切换时草稿被存入 'new' 槽位、
    // 编辑器被清空。失败需回填到当前输入框，避免用户误以为内容丢失。
    // 输入框已有内容（用户切回新建任务时草稿已自动恢复/重新输入）则跳过，防止覆盖。
    if (!saved && generation === sendGeneration && draftKeyAtSend === 'new') {
      const entry = draftStore.getDraft('new')
      if (entry && !chatInputRef.value?.hasDraft()) {
        // 回填时按文件类型重建预览 URL，旧 blob URL 不再使用，先释放
        entry.files.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl) })
        draftStore.clearDraft('new')
        chatInputRef.value?.restoreContent(
          entry.text,
          entry.files.map((item) => item.file),
          entry.quotes ?? [],
        )
      }
    }
  } finally {
    if (generation === sendGeneration) {
      waitingForSave.value = false
    }
  }

  nextTick(scrollToBottomSmooth)
}

function clearInputIfUnedited(sentText: string, _generation: number) {
  const current = chatInputRef.value?.getPlainText() ?? ''
  // 只在原文没被改过时清空。等待保存期间用户可以继续打字，代数没变不能当成「输入没变」。
  if (current === sentText.trim()) {
    chatInputRef.value?.clearInput()
  }
}

function handleStop() {
  stopExecution()
}

function handleRetry() {
  retryExecution()
}

async function handleModelSwitch(modelId: number) {
  // Keep new-task draft in sync so "新建会话" inherits the model just selected mid-chat
  const prevModelId = newTaskModelId.value
  const prevTouched = newTaskModelTouched.value
  newTaskModelId.value = modelId
  if (!isNewTaskMode.value && sessionStore.activeSessionId) {
    try {
      await sessionStore.updateSessionModel(sessionStore.activeSessionId, modelId)
      // 用户手选了模型：新建态不再跟随 Agent 默认模型（技术方案 2026-11-24 §8.2）。
      // 只在切换成功后置位：失败回滚后不能留下「已手选」的假状态。
      newTaskModelTouched.value = true
    } catch {
      newTaskModelId.value = prevModelId
      newTaskModelTouched.value = prevTouched
      ElMessage.error('模型切换失败，请重试')
    }
    return
  }
  // 新建态直接选模型：没有服务端调用，立即视为手选
  newTaskModelTouched.value = true
}

function handleModelSelect(modelId: number, _modelIdStr: string) {
  newTaskModelTouched.value = true
  newTaskModelId.value = modelId
}

async function handlePermissionLevelChange(level: string) {
  const prevLevel = permissionLevel.value
  permissionLevel.value = level
  if (!sessionStore.activeSessionId) return
  const sid = sessionStore.activeSessionId
  sessionStore.updateSession(sid, { permissionLevel: level })
  try {
    await api.patch(`/sessions/${sid}`, { permissionLevel: level })
  } catch (e) {
    // 失败回滚本地乐观修改，避免 UI 与服务端不一致
    permissionLevel.value = prevLevel
    sessionStore.updateSession(sid, { permissionLevel: prevLevel })
    ElMessage.error('权限级别更新失败，请重试')
  }
}

function handleNewTaskModeChange(mode: string) {
  // 本地模式始终可切换：没有可用设备时由工作区面板展示设备在线 / 离线状态，不在此拦回云端。
  newTaskMode.value = mode as 'CLOUD' | 'LOCAL'
  // 模式互斥：本地目录与云端工作区来源各只对自己模式有意义，切换即清空对面选择
  //（CLOUD 带入的显式工作区是服务器路径，不能留作本地目录候选；反之本地路径也不能用于 CLOUD）
  newTaskWorkspace.value = ''
  if (mode !== 'CLOUD') {
    newTaskCloudProjectKey.value = ''
  }
}

function handleNewTaskWorkspaceChange(ws: string) {
  newTaskWorkspace.value = ws
}

function handleNewTaskCloudProjectKeyChange(value: string) {
  // 下拉 option 值带来源前缀（channel:/project:/shared:），手动输入项目名则是裸 key：
  // 同名 project / channel 必须按来源精确匹配，否则选项目可能被当成通道、落到别的目录。
  // 共享工作区保留 shared:{id}，不能剥成裸数字，否则列表选不中、芯片只显示 id。
  const key = storedCloudProjectKeyFromOptionValue(value)
  const kind = value.startsWith('channel:')
    ? 'channel'
    : value.startsWith('project:')
      ? 'project'
      : null
  newTaskCloudProjectKey.value = key
  if (sharedWorkspaceIdFromOptionValue(key) != null) {
    newTaskWorkspace.value = ''
    return
  }
  // 通道工作区（飞书/钉钉群或私聊）：路径与 projectKey 必须成对提交——后端优先使用显式
  // workspace，projectKey 只作为分组/通道标识；其余项目键走后端 projects/{key} 解析，
  // 显式路径必须让位，避免「界面选项目、实际落在旧目录」。
  const picked = kind
    ? (newTaskCloudProjects.value ?? []).find(p => (p.kind ?? 'project') === kind && p.name === key)
    : (newTaskCloudProjects.value ?? []).find(p => p.name === key)
  newTaskWorkspace.value = picked?.kind === 'channel' ? picked.path : ''
}

function handleNewTaskWorkspaceModeChange(mode: string) {
  // 通道工作区的 projectKey 只在「现有」（连同显式 workspace 路径）下有语义：
  // 切到空白/Git 时若继续带着，后端会按 projects/{key} 解析并建出错误目录。
  // 以显式 workspace 路径判断；workspace 为空（旧链接/手输 key）时用通道条目名单兜底。
  const wasChannelKey = isChannelWorkspacePath(newTaskWorkspace.value)
    || (newTaskCloudProjects.value ?? []).some(p => p.kind === 'channel' && p.name === newTaskCloudProjectKey.value)
  if (mode !== newTaskWorkspaceMode.value) {
    // 主动切换工作区来源同样让位：否则旧显式路径仍优先生成会话
    newTaskWorkspace.value = ''
  }
  newTaskWorkspaceMode.value = mode
  if (mode === 'git') {
    newTaskCloudProjectKey.value = ''
  } else {
    newTaskGitCloneUrl.value = ''
    newTaskGitBranch.value = ''
    if (mode === 'new' && wasChannelKey) {
      newTaskCloudProjectKey.value = ''
    }
  }
}

function handleNewTaskGitCloneUrlChange(url: string) {
  newTaskGitCloneUrl.value = url
}

function handleNewTaskGitBranchChange(branch: string) {
  newTaskGitBranch.value = branch
}

async function handleNewTaskAgentChange(id: string | null) {
  newTaskAgentId.value = id
  if (!id) return
  // 详情用于头像/描述；模型按「未手选则跟随 Agent 默认」重算（技术方案 2026-11-24 §8.2）
  void agentStore.fetchAgent(id).catch(() => {}) // 失败拦截器已提示；fire-and-forget 防 unhandledrejection
  await syncNewTaskAgentModel(id)
}
</script>

<style scoped>
/* 吸顶问题条等浮层的定位宿主：absolute 挂滚动容器内会随内容滚走，
   且 .chat-panel 整条祖先链无定位祖先，缺了它 absolute 回落视口（0.0.337 教训） */
.messages-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.scroll-bottom-btn {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  bottom: 12px;
  z-index: var(--aw-z-sticky);
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--panel-line);
  border-radius: var(--aw-radius-pill);
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  box-shadow: var(--aw-shadow-menu);
  cursor: pointer;
  transition: background var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.scroll-bottom-btn:hover {
  background: var(--panel-hover);
  color: var(--panel-ink);
}

.scroll-bottom-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

/* 执行中（.is-running）：按钮外圈持续扩散一枚低透明度光环 + 箭头轻微漂浮，
   提示「下面的内容还在不断生成」。空闲时无此 class，保持原样。
   光环靠动画驱动 opacity，reduced-motion 关闭动画后自然不可见。 */
.scroll-bottom-btn.is-running::after {
  content: '';
  position: absolute;
  inset: -1px;
  z-index: -1;
  border: 1px solid var(--panel-primary-line);
  border-radius: inherit;
  opacity: 0;
  pointer-events: none;
  animation: scroll-bottom-ring 2.4s ease-out infinite;
}

.scroll-bottom-btn.is-running .el-icon {
  animation: scroll-bottom-float 2.4s ease-in-out infinite;
}

/* 悬停时停住动效，交互态稳定下来 */
.scroll-bottom-btn.is-running:hover::after,
.scroll-bottom-btn.is-running:hover .el-icon {
  animation-play-state: paused;
}

/* 按下时箭头快速下沉（停掉漂浮才能让位移生效） */
.scroll-bottom-btn:active .el-icon {
  animation: none;
  transform: translateY(2px);
}

@keyframes scroll-bottom-ring {
  0% {
    transform: scale(1);
    opacity: 1;
  }
  100% {
    transform: scale(1.55);
    opacity: 0;
  }
}

@keyframes scroll-bottom-float {
  0%, 100% { transform: translateY(-1px); }
  50% { transform: translateY(1.5px); }
}

@media (prefers-reduced-motion: reduce) {
  .scroll-bottom-btn.is-running::after,
  .scroll-bottom-btn.is-running .el-icon {
    animation: none;
  }
}

.chat-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  padding: 0px 20px;
}

/* ===== 新建会话中心态 ===== */
.center-stage {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 0 32px;
  scrollbar-width: none;
}

.center-stage::-webkit-scrollbar {
  display: none;
}

.center-brand {
  margin-bottom: 12px;
}

.brand-mark {
  width: 52px;
  height: 52px;
  aspect-ratio: 1 / 1;
  border-radius: 14px;
  object-fit: cover;
  display: block;
  flex-shrink: 0;
}

.center-greeting {
  margin: 0 0 20px;
  font-family: var(--aw-font-display);
  font-size: 26px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--aw-ink);
  text-align: center;
}

.center-composer {
  width: min(720px, 100%);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.center-tips {
  flex-shrink: 0;
}

/* 768–959：上半屏居中 */
@media (min-width: 769px) and (max-width: 959px) {
  .center-stage {
    justify-content: flex-start;
    padding-top: 12vh;
  }

  .center-greeting {
    font-size: 20px;
  }
}

/* ≤768：默认仍垂直居中；软键盘弹出时（.is-keyboard-open）改上锚定 */
@media (max-width: 768px) {
  .chat-panel {
    padding: 0 12px;
  }

  .center-stage {
    justify-content: center;
    padding: 16px 0 24px;
    overflow-y: auto;
  }

  .center-stage.is-keyboard-open {
    justify-content: flex-start;
    padding: 8px 0 16px;
  }

  .center-brand {
    margin-bottom: 8px;
  }

  .brand-mark {
    width: 44px;
    height: 44px;
    aspect-ratio: 1 / 1;
    border-radius: 12px;
  }

  .center-greeting {
    font-size: 18px;
    font-weight: 600;
    margin-bottom: 14px;
    align-self: center;
    text-align: center;
  }

  .center-composer {
    width: 100%;
  }
}

.messages {
  flex: 1;
  overflow-y: auto;
  padding-top: 16px;
  margin-bottom: 10px;
  /* 往下补历史时不要把视口粘在新内容底部 */
  overflow-anchor: none;
}

.messages > *:last-child {
  margin-bottom: 16px;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--aw-ink-muted-48);
}

.history-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px 0;
  box-sizing: border-box;
  color: var(--aw-ink-muted-48);
}

.history-loading p {
  margin: 0;
  font-size: var(--aw-text-body);
}

.history-loading.empty-state {
  margin-bottom: 0;
}

.empty-icon {
  color: var(--aw-hairline);
  margin-bottom: 12px;
}

.workspace-init-state p {
  margin-top: 12px;
  font-size: var(--aw-text-body);
  color: var(--aw-ink-muted-64);
}

.guidance-text {
  font-size: var(--aw-text-body);
  color: var(--aw-ink-muted-48);
  margin: 0;
}

.empty-state p {
  margin: 0;
  font-size: var(--aw-text-body);
}

/* 历史消息加载失败（静默失败可见化）：错误卡 + 重试 */
.history-error-state {
  gap: 4px;
}

.history-error-icon {
  color: var(--aw-danger);
  margin-bottom: 6px;
}

.history-error-title {
  font-weight: 600;
  color: var(--aw-ink);
}

.history-error-sub {
  color: var(--aw-ink-muted-48);
}

.history-retry-btn {
  margin-top: 10px;
  padding: 5px 18px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas);
  color: var(--aw-ink);
  font-size: var(--aw-text-caption);
  cursor: pointer;
  transition: background 0.15s;
}

.history-retry-btn:hover {
  background: var(--aw-canvas-parchment);
}

/* 历史上拉失败重试小条：列表顶部整条可点 */
.older-retry-strip {
  display: block;
  width: 100%;
  padding: 7px 12px;
  margin-bottom: 8px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-caption);
  text-align: center;
  cursor: pointer;
  box-sizing: border-box;
  transition: background 0.15s, color 0.15s;
}

.older-retry-strip:hover {
  background: var(--aw-divider-soft);
  color: var(--aw-ink);
}

.compaction-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 12px 8px;
  padding: 6px 12px;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  background: var(--aw-canvas-parchment);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
}

.compaction-spinner {
  flex-shrink: 0;
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--aw-primary-line);
  border-top-color: var(--aw-primary);
  border-radius: 50%;
  animation: compaction-spin 0.8s linear infinite;
}

@keyframes compaction-spin {
  to { transform: rotate(360deg); }
}

.side-task-entry {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 8px;
}

.side-task-btn {
  height: var(--aw-btn-height);
  border: 1px solid var(--aw-divider-soft);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.side-task-btn:hover {
  background: var(--aw-divider-soft);
  color: var(--aw-ink);
  border-color: var(--aw-hairline);
}

/* 浏览器直播状态条：复用 side-task-btn 的外观变量，margin-right:auto 把自己推到行左端 */
.browser-live-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-right: auto;
  height: var(--aw-btn-height);
  border: 1px solid var(--aw-divider-soft);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.browser-live-chip:hover {
  background: var(--aw-divider-soft);
  color: var(--aw-ink);
  border-color: var(--aw-hairline);
}

.browser-live-chip .live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--el-color-success, #67c23a);
  animation: browser-live-pulse 1.6s ease-in-out infinite;
}

/* 无直播（chip 仅因「有历史回放」显示）：圆点置灰静止——直播结束后保持闪烁绿点会
   误导用户以为浏览器还在线（2026-11-28 反馈） */
.browser-live-chip .live-dot.idle {
  background: var(--el-color-info, #909399);
  animation: none;
}

@keyframes browser-live-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

.messages {
  scrollbar-width: none;
}

.messages::-webkit-scrollbar {
  display: none;
}
</style>
