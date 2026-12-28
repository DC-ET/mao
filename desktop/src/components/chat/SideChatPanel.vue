<template>
  <div class="side-chat-panel">
    <!-- 消息列表 -->
    <div class="messages-wrap">
      <div class="messages" ref="messagesContainer" :aria-busy="sideHistoryLoading"
        @touchstart.passive="handleTouchStart" @touchmove.passive="handleTouchMove"
        @pointerdown="handlePointerDown">
        <!-- LOCAL 边路会话执行端提示（技术方案 2026-11-05 §4.1-3）：当前设备即绑定执行端时组件内部不渲染 -->
        <LocalTargetBanner
          v-if="hasRealSession && parentExecutionMode === 'LOCAL'"
          :execution-mode="parentExecutionMode"
          :target-device-id="sideTargetDeviceId"
          :target-device-name="sideTargetDeviceName"
          :target-device-online="sideTargetDeviceOnline"
          :executor-client-type="sideExecutorClientType"
          :current-device-id="currentDeviceId"
        />
        <!-- 边路会话历史加载中：首次打开且本地无缓存时占位，避免白屏 -->
        <div
          v-if="sideHistoryLoading && displayMessages.length === 0"
          class="side-chat-loading"
          role="status"
          aria-live="polite"
        >
          <el-icon :size="32" class="is-loading"><Loading /></el-icon>
          <p>正在加载历史对话…</p>
        </div>

        <!-- 创建会话中 loading -->
        <div v-else-if="!hasRealSession && sending && displayMessages.length === 0" class="side-chat-loading">
          <el-icon :size="32" class="is-loading"><Loading /></el-icon>
        </div>

        <!-- Fork 预览加载中 -->
        <div v-else-if="forkPreviewLoading && displayMessages.length === 0" class="side-chat-loading">
          <el-icon :size="32" class="is-loading"><Loading /></el-icon>
        </div>

        <!-- 首条消息提示 -->
        <div v-else-if="!hasRealSession && displayMessages.length === 0 && !sending" class="side-chat-empty">
          <template v-if="forkPreviewSelected">
            <el-icon :size="48" class="empty-icon"><Connection /></el-icon>
            <p>Fork 预览：下面是新任务创建时会被一同写入的历史消息</p>
            <p class="side-chat-empty-hint">仅为预览，发出首条消息后才会真正保存</p>
          </template>
          <template v-else>
            <el-icon :size="48" class="empty-icon"><Opportunity /></el-icon>
            <p>边路任务：独立的对话通道，不影响主任务上下文</p>
          </template>
        </div>

        <!-- Fork 预览提示条：明确接下来这几条会随新任务落库，避免误以为已经在跑 -->
        <div v-if="sideHistoryLoadError" class="fork-preview-banner" role="alert">
          <el-icon :size="14"><Warning /></el-icon>
          <span>历史加载失败，最新消息仍会实时显示</span>
        </div>
        <div v-if="forkPreviewSelected" class="fork-preview-banner" role="status">
          <el-icon :size="14"><Connection /></el-icon>
          <span>Fork 预览：以下历史消息将在你发出首条消息时一并写入这条新任务</span>
        </div>

        <!-- 消息列表（轮次折叠，与主聊天一致）。
             fork 预览态走本地 ref（不写 sessionStore）：真实会话还没创建，缓存会在会话
             转正 / Tab 复用 / 卸载清理上与后端 fork 回来的消息抢镜。 -->
        <ChatRoundList
          v-if="displayMessages.length > 0"
          :messages="displayMessages"
          :sending="mainRunning"
          :session-id="hasRealSession ? String(realSessionId) : ''"
          :file-change-session-id="forkPreviewSelected ? sourceSession : undefined"
          :editing-message-id="editingMessageId"
          :can-edit-message="canEditMessage"
          :compaction-events="compactionEvents"
          :progress-notes="progressNotes"
          :dislike-enabled="hasRealSession"
          :fork-enabled="true"
          :share-enabled="hasRealSession"
          @edit="startEdit"
          @cancel-edit="cancelEdit"
          @confirm-edit="confirmEdit"
          @add-to-command="(content: string) => commandEditDialogRef?.open({ content })"
          @fork="openSideTask?.('fork', $event)"
          @share="openShareDialog"
        />

        <div v-if="sideCompacting" class="compaction-hint" role="status">
          <span class="compaction-spinner" aria-hidden="true"></span>
          <span>正在整理历史对话，腾出上下文空间…</span>
        </div>

        <!-- 执行期间常驻状态行 -->
        <RunIndicator
          :visible="showTypingIndicator"
          :kind="runStatus.kind"
          :text="runStatus.text"
          :retry="typingRetry"
        />

        <!-- Agent 提问面板（边路任务） -->
        <QuestionPanel
          v-if="sidePendingQuestions.length > 0"
          :items="sidePendingQuestions"
          @submit="submitQuestionAnswer"
        />
      </div>

      <StickyRoundQuestion
        v-if="hasRealSession && !isMobileViewport"
        :container="messagesContainer"
        :messages="displayMessages"
        :shared="!!sessionStore.getSessionEntity(String(props.sideSessionId))?.sharedWorkspaceId || !!sessionStore.activeSession?.sharedWorkspaceId"
        @locate="locateMessage"
      />
      <!-- 回到最新：边路消息条同样隐藏滚动条，上滑后新内容在视口外生成，用户既看不到
           位置也收不到「有更新」提示（与主会话 ChatPanel 同款，终端面板早有同款按钮）。
           执行中加 .is-running：外圈光环呼吸 + 箭头漂浮，提示下面仍在生成新内容。 -->
      <button
        v-if="userScrolledUp"
        type="button"
        class="scroll-bottom-btn"
        :class="{ 'is-running': mainRunning }"
        aria-label="回到最新"
        title="回到最新"
        @click="resumeFollow"
      >
        <el-icon :size="14"><ArrowDown /></el-icon>
      </button>
    </div>

    <!-- 消息队列面板 -->
    <QueuePanel
      v-if="hasRealSession"
      :session-id="String(realSessionId)"
      @edit="handleQueueEdit"
      @insert="insertQueueMessage"
      @delete="deleteQueueMessage"
      @reorder="reorderQueueMessage"
      @cancel="cancelInboundQueueMessage"
    />

    <ApprovalStack
      v-if="sidePendingApprovals.length > 0"
      :items="sidePendingApprovals"
      @confirm="confirmApproval"
    />

    <!-- 输入区 -->
    <div class="input-area">
      <div class="side-task-entry">
        <!-- 浏览器直播状态条（方案 2026-11-22）：本边路会话直播中，或该会话已有历史回放（V202）时显示，点击打开直播 Tab。 -->
        <button
          v-if="showBrowserLiveChip"
          type="button"
          class="browser-live-chip"
          title="点击查看浏览器直播 / 历史回放"
          @click="openBrowserLive"
        >
          <span class="live-dot" aria-hidden="true"></span>浏览器
        </button>
        <button type="button" class="side-task-btn" @click="openSideTask?.()">
          + 边路任务
        </button>
      </div>

      <ExecutionErrorBanner
        :message="executionError"
        :can-retry="!mainRunning && hasRealSession"
        :session-id="realSessionId > 0 ? String(realSessionId) : ''"
        @retry="handleRetryExecution"
      />

      <!-- 继承方式单选：会话创建前可选。fork 预览态也必须保留——预览消息来自来源会话，
           用户看完要能改回不继承 / 摘要，否则一旦选中 Fork 就失去了选择权。 -->
      <div v-if="!hasRealSession && (displayMessages.length === 0 || forkPreviewSelected)" class="inherit-bar">
        <el-radio-group v-model="contextMode" size="small">
          <el-radio value="none">不继承</el-radio>
          <el-radio value="summary">{{ sourceLabelText }}摘要</el-radio>
          <el-radio value="fork">Fork {{ sourceLabelText }}</el-radio>
        </el-radio-group>
      </div>

      <div class="composer-dock">
      <ChatInput
        ref="chatInputRef"
        :register-key="tabId"
        :draft-key="draftKey"
        :loading="mainRunning"
        :dispatch="dispatch"
        @stop-task="stopTask"
        @resume-task="handleRetryExecution"
        :can-continue="canContinue"
        :waiting-for-save="waitingForSave"
        :workspace="parentWorkspace"
        :cloud-project-key="parentCloudProjectKey"
        :project-key="parentProjectKey"
        :execution-mode="parentExecutionMode"
        :target-device-name="sideTargetDeviceName"
        :target-device-online="sideTargetDeviceOnline"
        :model-id="currentModelId"
        :model-supports-vision="currentModelSupportsVision"
        :permission-level="sidePermissionLevel"
        :is-new-task="false"
        :selected-agent-id="parentSession?.agentId ? String(parentSession.agentId) : null"
        :quick-command-agent-id="sideQuickCommandAgentId"
        @send="handleChatSend"
        @stop="handleStop"
        @continue="handleRetryExecution"
        @update:model-id="handleModelSwitch"
        @update:permission-level="handleSidePermissionChange"
      />
      <SessionIdCaption v-if="hasRealSession" :session-id="String(realSessionId)" />
      </div>
    </div>

    <CommandEditDialog ref="commandEditDialogRef" />
    <ShareDialog v-model="shareVisible" :session-id="shareSessionId" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted, onActivated, onDeactivated, inject, provide, type Ref } from 'vue'
import { isElectronClient } from '../../utils/platform'
import { Opportunity, Loading, Connection, Warning, ArrowDown } from '@element-plus/icons-vue'
import { useSessionStore } from '../../stores/session'
import { useAuthStore } from '../../stores/auth'
import { useDraftStore } from '../../stores/draft'
import { useBrowserLiveStore } from '../../stores/browserLive'
import { useStreamWS } from '../../composables/useStreamWS'
import { api } from '../../api'
import { fetchSessionMessagePage } from '../../api/session-messages'
import { cloudProjectKeyForNewTask } from '../../utils/cloud-project'
import { extractPendingQuestionsFromApiMessages, mapMessagesWithFileChanges, mapCompactionEvents, mapProgressNotes } from '../../utils/chatMessage'
import { shouldPreserveLiveStreamOnFetch } from '../../utils/preserve-live-stream'
import { generateUUID } from '../../utils/uuid'
import { collectLocalUnsyncedSkills } from '../../utils/localSkills'
import { collectAgentsMdContent } from '../../utils/agentsMd'
import { nowDateTime } from '../../utils/datetime'
import { claimSessionListUserPreview, type SessionListPreviewClaim } from '../task/sidebarVisual'
import { normalizeMessageRole } from '../../types/chat'
import { runIndicatorStatus, shouldShowRunIndicator } from './runIndicator'
import { isMainBusy } from '../../utils/sessionRunState'
import { shouldSyncSendingFromSideMeta } from './sideMetaSending'
import { shouldRefetchMessagesAfterTurn } from '../../utils/sessionDispatch'
import RunIndicator from './RunIndicator.vue'
import type { ChatMessage, QuestionAnswer } from '../../types/chat'
import { useToolApprovals } from '../../composables/useChat'
import { loadDislikedIds } from '../../composables/useMessageFeedback'
import { useForkPreview } from '../../composables/useForkPreview'
import { useChatScroll } from '../../composables/useChatScroll'
import { useChatQueue } from '../../composables/useChatQueue'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { guardUploadsBeforeSend, waitForMessageSaved, awaitExecutionSettled, SupersededWaitError, finalizeCancelledSession, editAndResendMessage, canEditUserMessage } from '../../composables/chatSessionActions'
import { LOCATE_FLASH_KEY, newestUserMessageId, useMessageLocate } from '../../composables/useMessageLocate'
import { uploadImages } from '../../utils/imageUpload'
import { uploadPendingFiles } from '../../utils/chatFileUpload'
import { copyLocalPendingFiles } from '../../utils/chatLocalAttach'
import type { PendingUploadFile } from '../../composables/useChat'
import type { SideTaskContextMode } from '../../types/file-browser'
import ChatRoundList from './ChatRoundList.vue'
import ChatInput from './ChatInput.vue'
import StickyRoundQuestion from './StickyRoundQuestion.vue'
import SessionIdCaption from './SessionIdCaption.vue'
import LocalTargetBanner from './LocalTargetBanner.vue'
import QuestionPanel from './QuestionPanel.vue'
import QueuePanel from './QueuePanel.vue'
import ApprovalStack from './ApprovalStack.vue'
import ExecutionErrorBanner from './ExecutionErrorBanner.vue'
import CommandEditDialog from '../command/CommandEditDialog.vue'
import ShareDialog from '../task/ShareDialog.vue'
import { ElMessage } from 'element-plus'

const chatInputRef = ref<InstanceType<typeof ChatInput>>()

const messagesContainer = ref<HTMLElement>()

/** 窄窗口隐藏吸顶问题条：与主会话 ChatPanel 同口径，浮层会压住正文 */
const isMobileViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)
function syncMobileViewport() {
  isMobileViewport.value = window.innerWidth <= 768
}

const props = defineProps<{
  tabId: string
  sideSessionId: number
  /** 创建入口预置的上下文继承方式（fork 图标入口）；未传默认「不继承」 */
  contextMode?: SideTaskContextMode
  /** 分叉切点：被点击那一轮的助手最终回复 id（字符串形式），仅按轮分叉时传入 */
  forkFromMessageId?: string
  /** 分叉来源标签（该轮用户消息摘录 + 时间），仅用于 Tab hover，不参与发送 */
  forkFromLabel?: string
  /** 本次创建的来源会话 id：从边路任务发起时为该边路会话；缺省 = 主会话 */
  sourceSessionId?: number
}>()

const sessionStore = useSessionStore()
const draftStore = useDraftStore()

/** 当前这次发送的副标题占位。同一面板同时只有一次发送，不同面板各自持有。 */
let previewClaim: SessionListPreviewClaim | null = null

/** 边路任务刚发出的用户消息写到根主会话的列表副标题。 */
function publishListUserPreview(sessionId: string, content: string, hasImages: boolean) {
  previewClaim = claimSessionListUserPreview(sessionId, content, hasImages, {
    findSideTaskRootKey: (id) => sessionStore.findSideTaskRootKey(id),
    readPreview: (rowId) => sessionStore.getSessionEntity(rowId)?.lastUserText,
    updateSession: (id, updates) => sessionStore.updateSession(id, updates),
  })
}
const { connect, createSideSession, sendMessage, cancel, retryExecution, subscribe, unsubscribe, sendAskUserQuestionsResult, enqueueMessage } = useStreamWS()
const { pendingApprovals, confirmApproval } = useToolApprovals()
const browserLiveStore = useBrowserLiveStore()
/** 宿主（TaskView）注入的开 Tab 能力：Tab 落在当前中心 Tab 区（父会话），
 *  但画面绑死边路会话 id —— 不再靠 hub「最近活跃直播」猜。 */
const openBrowserLiveTab = inject<((liveSessionId: number) => void) | undefined>('openBrowserLive')
/** 打开本边路会话的浏览器直播视图：绑死本会话 id，不做会话跳转。
 *  无直播时点击 → Tab 打开后落在回放列表模式。 */
function openBrowserLive() {
  const sid = realSessionId.value
  if (sid <= 0) return
  if (browserLiveStore.sessions[String(sid)]?.isLive !== true) browserLiveStore.requestReplayBrowse(sid)
  openBrowserLiveTab?.(sid)
}

const commandEditDialogRef = ref<InstanceType<typeof CommandEditDialog>>()


const parentExecutionMode = inject<Ref<string>>('executionMode', ref('CLOUD'))
const isElectron = isElectronClient()

/** 创建入口（每轮 fork 按钮 / + 边路任务），与主会话 ChatPanel 同源于 TaskView provide */
const openSideTask = inject<
  ((contextMode?: SideTaskContextMode, fork?: { messageId: string; label: string }) => void) | undefined
>('openSideTask', undefined)

const parentSession = computed(() => sessionStore.activeSession)

/** 来源会话：边路任务发起时为该边路会话，缺省回落主会话。创建边路会话时作为父会话上报后端。 */
const sourceSession = computed(() => {
  if (props.sourceSessionId != null && props.sourceSessionId > 0) return String(props.sourceSessionId)
  return sessionStore.activeSessionId ?? ''
})

/** 继承单选文案：来源为边路任务 → 「来源会话」，缺省 → 「主会话」 */
const sourceLabelText = computed(() =>
  props.sourceSessionId != null && props.sourceSessionId > 0 ? '来源会话' : '主会话'
)

// 来源为边路会话时补拉其 modelId / permissionLevel 作占位缺省：
// 边路任务这两项可改（PATCH），与主会话可能不一致，缺省必须跟随来源会话
// 而非主会话——否则 fork 出的新任务会静默拿到主会话的模型 / 权限。
const sourceSessionMeta = ref<{
  modelId?: number
  permissionLevel?: string
  /** 来源会话的执行端设备（占位期用它预展示边路任务继承的绑定，技术方案 2026-11-05） */
  targetDeviceId?: string | null
  targetDeviceName?: string | null
  targetDeviceOnline?: boolean | null
  executorClientType?: string | null
} | null>(null)
const fetchedSourceMetaId = ref<number | null>(null)

async function fetchSourceSessionMeta(sourceId: number) {
  if (fetchedSourceMetaId.value === sourceId) return
  fetchedSourceMetaId.value = sourceId
  try {
    const { data } = await api.get(`/sessions/${sourceId}`)
    // 补拉返回前来源可能已被覆写/清除（占位复用的竞态窗口）：迟到响应不得覆盖最新选择
    if (fetchedSourceMetaId.value !== sourceId) return
    if (data) {
      sourceSessionMeta.value = {
        modelId: data.modelId,
        permissionLevel: data.permissionLevel,
        targetDeviceId: data.targetDeviceId ?? null,
        targetDeviceName: data.targetDeviceName ?? null,
        targetDeviceOnline: data.targetDeviceOnline ?? null,
        executorClientType: data.executorClientType ?? null,
      }
    }
  } catch {
    if (fetchedSourceMetaId.value !== sourceId) return
    sourceSessionMeta.value = null
    fetchedSourceMetaId.value = null
  }
}

watch(
  () => props.sourceSessionId,
  (id) => {
    // 已转正的真实会话不再消费入口预置
    if (props.sideSessionId != null && props.sideSessionId > 0) return
    if (id != null && id > 0) {
      void fetchSourceSessionMeta(id)
    } else {
      // 来源回退主会话（占位复用）：必须清除上一个边路来源补拉的缺省，
      // 否则新任务会静默继承无关边路会话的模型 / 权限（发送时显式传值、后端传值优先）
      sourceSessionMeta.value = null
      fetchedSourceMetaId.value = null
    }
  },
  { immediate: true },
)

const parentWorkspace = computed(() => parentSession.value?.workspace || '')
const parentProjectKey = computed(() => parentSession.value?.projectKey)
const parentCloudProjectKey = computed(() => {
  const session = parentSession.value
  return session ? cloudProjectKeyForNewTask(session) || '' : ''
})
// Real session ID: start with props if positive, otherwise 0
const realSessionId = ref(props.sideSessionId > 0 ? props.sideSessionId : 0)
/** 刷新后 Tab 会按真实会话 id 重建；占位 tab.id（side:0）不能当库键。 */
const draftKey = computed(() =>
  realSessionId.value > 0 ? `side:${realSessionId.value}` : props.tabId,
)
/** 边路任务自己的 Agent，不借用主会话。还没建会话或元数据未到时留空，斜杠菜单先列全部。 */
const sideQuickCommandAgentId = computed(() => {
  const sid = realSessionId.value
  if (!(sid > 0)) return null
  const rootKey = sessionStore.findSideTaskRootKey(sid)
  const fromTab = rootKey
    ? sessionStore.getSideTasks(rootKey).find((task) => task.id === sid)?.agentId
    : undefined
  if (fromTab != null && String(fromTab) !== '') return String(fromTab)
  const entityAgentId = sessionStore.sessionEntities.get(String(sid))?.agentId
  return entityAgentId != null && String(entityAgentId) !== '' ? String(entityAgentId) : null
})
const hasRealSession = computed(() => realSessionId.value > 0)

/** 浏览器 chip 显示条件：本边路会话直播中，或该会话已有历史回放（V202，30s 惰性探测）。
 *  必须排在 realSessionId/hasRealSession 与 parentExecutionMode inject 之后：immediate watch 会立即求值，前向引用即 TDZ 崩整页。 */
const showBrowserLiveChip = computed(() => {
  const live = browserLiveStore.sessions[String(realSessionId.value)]?.isLive === true
  const replayAvailable = browserLiveStore.replayAvailability[String(realSessionId.value)]?.available === true
  return hasRealSession.value && (live || replayAvailable)
})
// 会话切换或直播状态翻转都要重探可用性（翻转时 store 已把缓存置过期）
watch([() => realSessionId.value, () => browserLiveStore.sessions[String(realSessionId.value)]?.isLive], ([sid]) => {
  if (sid > 0) void browserLiveStore.ensureReplayAvailability(sid, parentExecutionMode.value)
}, { immediate: true })

/** 真实边路会话的设备绑定（loadSideSessionMeta 从会话详情回填） */
const sideSessionDevice = ref<{
  id: string | null
  name: string | null
  online: boolean | null
  executorClientType: string | null
} | null>(null)

/**
 * 执行端上下线实时同步（服务端 device_status 广播，技术方案 2026-11-05 §4.1-7）：
 * 边路会话与占位期来源会话的设备态都是本地快照（不在 session store 实体里），
 * store 的 applyDeviceStatus 覆盖不到，需自行订阅 window 事件；
 * 父/主会话实体已由 store 统一更新，无需在此处理。
 */
function handleDeviceStatus(event: Event) {
  const detail = (event as CustomEvent<{
    deviceId?: string
    deviceName?: string | null
    online?: boolean
    clientType?: string | null
  }>).detail
  if (!detail?.deviceId || typeof detail.online !== 'boolean') return
  const nextType = detail.clientType === 'electron' || detail.clientType === 'cli' ? detail.clientType : undefined
  const device = sideSessionDevice.value
  if (device && device.id === detail.deviceId) {
    sideSessionDevice.value = {
      ...device,
      online: detail.online,
      name: detail.deviceName ?? device.name,
      executorClientType: nextType ?? device.executorClientType,
    }
  }
  const meta = sourceSessionMeta.value
  if (meta && (meta.targetDeviceId ?? '') === detail.deviceId) {
    sourceSessionMeta.value = {
      ...meta,
      targetDeviceOnline: detail.online,
      targetDeviceName: detail.deviceName ?? meta.targetDeviceName,
      executorClientType: nextType ?? meta.executorClientType,
    }
  }
}
window.addEventListener('device_status', handleDeviceStatus)

/**
 * 边路任务目标设备（技术方案 2026-11-05 §4.1-4）：边路会话继承父/来源会话绑定。
 * 真实会话读会话详情；占位期（会话尚未创建）用来源会话、回退主会话预展示，
 * 避免输入区把已绑定设备的本地边路任务误显示为「未登记执行端」。
 */
const sideTargetDeviceId = computed<string | null>(() => {
  if (hasRealSession.value) return sideSessionDevice.value?.id ?? null
  return sourceSessionMeta.value?.targetDeviceId ?? parentSession.value?.targetDeviceId ?? null
})
const sideTargetDeviceName = computed<string | null>(() => {
  if (hasRealSession.value) return sideSessionDevice.value?.name ?? null
  return sourceSessionMeta.value?.targetDeviceName ?? parentSession.value?.targetDeviceName ?? null
})
const sideTargetDeviceOnline = computed<boolean | null>(() => {
  if (hasRealSession.value) return sideSessionDevice.value?.online ?? null
  return sourceSessionMeta.value?.targetDeviceOnline ?? parentSession.value?.targetDeviceOnline ?? null
})
const sideExecutorClientType = computed<string | null>(() => {
  if (hasRealSession.value) return sideSessionDevice.value?.executorClientType ?? null
  return sourceSessionMeta.value?.executorClientType ?? parentSession.value?.executorClientType ?? null
})

/** 当前 Electron 设备 id（浏览器为 null）：LOCAL 边路会话执行端提示条据此在「本机即执行端」时隐藏 */
const { deviceId: currentDeviceId } = useCurrentDevice()

// 队列操作与主会话共用同一实现；差异只有会话 id 来源（占位态还没有真实会话）
const { fetchQueue, insertQueueMessage, deleteQueueMessage, reorderQueueMessage, handleQueueEdit, cancelInboundQueueMessage } = useChatQueue(
  () => hasRealSession.value ? String(realSessionId.value) : null,
  () => chatInputRef.value,
)

/** 分享会话弹窗（与任务列表右键「分享…」共用 ShareDialog）：只分享当前边路会话 */
const shareVisible = ref(false)
const shareSessionId = ref('')

function openShareDialog() {
  if (!hasRealSession.value) return
  shareSessionId.value = String(realSessionId.value)
  shareVisible.value = true
}
let prefetchAfterLocate = () => {}
/** 吸顶问题条定位：与全局搜索跳转同构（flash 内含 pauseFollow + nextTick 滚动 + 2s 自清） */
const { flashId: locateFlashId, flash: locateMessage } = useMessageLocate({
  sessionId: () => hasRealSession.value ? String(realSessionId.value) : null,
  container: messagesContainer,
  onLocate: () => pauseFollow(),
  afterLocate: () => prefetchAfterLocate(),
})
provide(LOCATE_FLASH_KEY, locateFlashId)
const sideHasNewer = computed(() => hasRealSession.value && sessionStore.getMessageHasNewer(String(realSessionId.value)))
const sideLoadingNewer = computed(() => hasRealSession.value && sessionStore.getMessageLoadingNewer(String(realSessionId.value)))

// Stable cache key for placeholder tabs — tabId does not change when sideSessionId is assigned
const placeholderCacheKey = computed(() => props.tabId)

const contextMode = ref<'none' | 'summary' | 'fork'>(props.contextMode ?? 'none')
/** 消息 id 是数字字符串，解析失败（NaN）按无切点处理，等价于全量分叉 */
function parseCutPoint(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}
const forkFromMessageId = ref<number | null>(parseCutPoint(props.forkFromMessageId))
// 占位 Tab 已挂载时入口又改了预置值（fork 图标 / 普通「+ 边路任务」）：同步到单选组。
// 只在会话创建前生效——创建后再改不影响已开始的执行。
watch([() => props.contextMode, () => props.forkFromMessageId], ([mode, messageId]) => {
  if (hasRealSession.value) return
  if (mode) contextMode.value = mode
  forkFromMessageId.value = parseCutPoint(messageId)
})

// --- Fork 预览：把「发出后会复制过来的历史」先画出来，不落任何会话缓存 ---
const forkPreview = useForkPreview({
  sourceSessionId: computed(() => sourceSession.value || null),
  contextMode,
  forkFromMessageId,
  hasRealSession,
})
/**
 * 占位态是否展示 fork 预览。
 * `sending` 也要排除：首条消息发出后乐观气泡与流式占位都写在 sessionStore 的占位缓存里，
 * 若继续显示预览，用户会看不到自己刚发出去的那条消息和正在生成的回复。
 * 发送被拒时 sending 复位、乐观消息回滚，自然回到预览。
 */
const forkPreviewSelected = computed(() =>
  !hasRealSession.value && contextMode.value === 'fork' && !sending.value
)
/** 预览请求在途：仅在预览还没有任何消息时展示 loading，避免与消息列表抖动 */
const forkPreviewLoading = computed(() => forkPreviewSelected.value && forkPreview.loading.value)
/** 预览是否真正有数据：切换模式 / 会话转正后立刻回到真实数据源 */
const forkPreviewActive = computed(() => forkPreviewSelected.value && forkPreview.messages.value.length > 0)
/** 向上翻页加载更早的历史轮次（滚到顶部触发，与真实会话聊天一致） */
async function loadOlderForkPreview(): Promise<boolean> {
  return forkPreview.loadOlder()
}

const sending = ref(false)
// D19 流式禁移登记（分屏 §6.1）：本面板的 tabId 在 sending 变化时登记/注销进
/** 发送互斥：仅防双击/双 Enter 重入。与 sending（忙碌/loading）分离——执行中 sending 由 phase 置位，不能拿来拦入队。 */
const sendInFlight = ref(false)
const waitingForSave = ref(false)
// 发送收尾代数（与主会话 ChatPanel.sendGeneration 同口径）：每轮发送自增，标记收尾归属本轮。
// 是否「输入被改过」一律以文本比较为准——代数没变不能当成输入没变。
let sendGeneration = 0

/** 边路会话处于 CANCELLED 终态且未在执行时，输入框为空显示「继续」按钮（续跑语义同重试） */
const canContinue = computed(() =>
  hasRealSession.value && !sending.value
  && sessionStore.getSessionPhase(String(realSessionId.value)) === 'CANCELLED'
)

/** 等待 user_message_saved 期间的清理回调（卸载时需主动调用，避免泄漏 watcher / 回调） */
let pendingSendCleanup: (() => void) | null = null
const selectedModelId = ref<number | undefined>(undefined)
const sideModelId = ref<number | undefined>(undefined)

const sidePermissionTouched = ref(false)
const sidePermissionLevel = ref('READ_ONLY')

function inheritedPermissionLevel(): string {
  if (realSessionId.value > 0) {
    const side = sessionStore.sessions.find(item => String(item.id) === String(realSessionId.value))
    if (side?.permissionLevel) return side.permissionLevel
  }
  // 占位态缺省链：来源会话（边路发起，可能改过权限）> 主会话（现状回退）
  const sourceLevel = sourceSessionMeta.value?.permissionLevel
  if (sourceLevel) return sourceLevel
  return parentSession.value?.permissionLevel || 'READ_ONLY'
}

watch(inheritedPermissionLevel, (level) => {
  if (!sidePermissionTouched.value) sidePermissionLevel.value = level
}, { immediate: true })

async function handleSidePermissionChange(level: string) {
  if (level === sidePermissionLevel.value) return
  sidePermissionTouched.value = true
  const previous = sidePermissionLevel.value
  sidePermissionLevel.value = level
  if (!hasRealSession.value) return
  const sid = String(realSessionId.value)
  sessionStore.updateSession(sid, { permissionLevel: level })
  try {
    await api.patch(`/sessions/${sid}`, { permissionLevel: level })
  } catch {
    sidePermissionLevel.value = previous
    sessionStore.updateSession(sid, { permissionLevel: previous })
    ElMessage.error('权限级别更新失败，请重试')
  }
}

const currentModelId = computed(() => {
  if (hasRealSession.value) {
    return sideModelId.value ?? parentSession.value?.modelId
  }
  // 占位态缺省链：用户已选 > 来源会话（边路发起，可能改过模型）> 主会话（现状回退）
  return selectedModelId.value ?? sourceSessionMeta.value?.modelId ?? parentSession.value?.modelId
})

// 可用模型列表（判断当前模型的视觉能力；占位会话 / PATCH 未完成时无法依赖会话缓存）
const models = ref<Array<{ id: number; supportsVision: boolean }>>([])
async function loadModels() {
  try {
    const { data } = await api.get('/models/active')
    models.value = data || []
  } catch {
    // ignore
  }
}

/**
 * 当前模型视觉能力 tri-state：true=支持 / false=不支持 / undefined=未知（不拦截，交给后端校验）。
 * 优先按用户当前选择的模型从模型列表查（切换后立即生效，不受 PATCH 时序影响）；
 * 列表未命中时回退会话缓存。
 */
const currentModelSupportsVision = computed<boolean | undefined>(() => {
  const mid = currentModelId.value
  if (mid == null) return undefined
  const m = models.value.find(x => x.id === mid)
  if (m) return m.supportsVision
  if (hasRealSession.value) {
    const s = sessionStore.sessions.find(x => String(x.id) === String(realSessionId.value))
    if (s?.modelSupportsVision != null) return s.modelSupportsVision
  }
  return undefined
})

/**
 * 消息区数据源：
 *  - 真实会话：会话自己的消息缓存（流式 + REST 回填都在里面）；
 *  - 占位 + Fork 预览：preview.messages（本地 ref，不发请求落库）；
 *  - 占位 + 其他模式：占位 Tab 的乐观消息（发送前为空，发送后的流式气泡走这里）。
 */
const displayMessages = computed(() => {
  if (hasRealSession.value) {
    return sessionStore.getMessages(String(realSessionId.value))
  }
  if (forkPreviewSelected.value) return forkPreview.messages.value
  return sessionStore.getMessages(placeholderCacheKey.value)
})

const compactionEvents = computed(() => {
  if (!hasRealSession.value) {
    return forkPreviewSelected.value ? forkPreview.compactionEvents.value : []
  }
  return sessionStore.getCompactionEvents(String(realSessionId.value))
})

/** 执行进展播报（2026-11-30 §3.5.2）：fork 预览无播报协议，只读真实会话缓存 */
const progressNotes = computed(() =>
  hasRealSession.value ? sessionStore.getProgressNotes(String(realSessionId.value)) : []
)

const sideCompacting = computed(() => {
  if (!hasRealSession.value) return false
  return sessionStore.isSessionCompacting(String(realSessionId.value))
})

const dispatch = computed(() => sessionStore.getSessionDispatch(String(realSessionId.value)))
const mainRunning = computed(() => isMainBusy({
  dispatch: dispatch.value,
  sending: sending.value,
  phase: hasRealSession.value ? sessionStore.getSessionPhase(String(realSessionId.value)) : null,
}))

/** 执行中的唯一点：流式输出和工具间隙都画在列表底部。 */
const showTypingIndicator = computed(() => shouldShowRunIndicator({
  running: mainRunning.value,
  dispatch: dispatch.value,
}))

/** 执行期间常驻的状态行：running 期间恒定显示（固定高度），不再随流式/工具/间隙闪现。 */
const runStatus = computed(() => {
  const sid = hasRealSession.value ? String(realSessionId.value) : placeholderCacheKey.value
  return runIndicatorStatus({
    running: mainRunning.value,
    dispatch: dispatch.value,
    streaming: sessionStore.isSessionStreaming(sid),
    thinking: sessionStore.isSessionThinking(sid),
    messages: displayMessages.value,
    pendingApprovals: sidePendingApprovals.value.length,
    pendingQuestions: sidePendingQuestions.value.length,
    phase: hasRealSession.value ? sessionStore.getSessionPhase(String(realSessionId.value)) : null,
  })
})

/** 底部重试提示：仅当消息区无 assistant 消息承载重试条时显示（如边路首轮重试） */
const typingRetry = computed(() => {
  if (!hasRealSession.value) return null
  const retry = sessionStore.getLlmRetry(String(realSessionId.value))
  if (!retry) return null
  const msgs = displayMessages.value
  const lastMsg = msgs[msgs.length - 1]
  if (lastMsg && normalizeMessageRole(lastMsg.role ?? '') === 'assistant') return null
  return retry
})

const sidePendingQuestions = computed(() => {
  if (!hasRealSession.value) return []
  return sessionStore.sessionPendingQuestions.get(String(realSessionId.value)) ?? []
})

const sidePendingApprovals = computed(() => {
  if (!hasRealSession.value) return []
  const sid = String(realSessionId.value)
  return pendingApprovals.value.filter(a => a.sessionId === sid)
})

const executionError = computed(() => {
  if (!hasRealSession.value) return null
  return sessionStore.sessionExecutionErrors.get(String(realSessionId.value)) ?? null
})

const ACTIVE_PHASES = new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])
const TERMINAL_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'])

/**
 * 本地发送 / 重试 / 编辑重发开始的代数。
 * 相位帧到达时不推进：那一轮已经写进实时相位，详情补拉应继续按相位回写 sending。
 */
let localSideSendEpoch = 0

function claimLocalSideSend() {
  localSideSendEpoch += 1
}

async function stopTask(onFailure?: () => void) {
  if (dispatch.value?.mainState !== 'IDLE' || !dispatch.value.canStopTask) return onFailure?.()
  if (!await cancel(String(realSessionId.value), true)) {
    onFailure?.()
    ElMessage.error('停止失败，网络连接不可用，请重试')
  }
}

const isSideActive = computed(() => {
  if (dispatch.value) return dispatch.value.mainState !== 'IDLE' || !dispatch.value.canSendNow
  if (!hasRealSession.value) return false
  const phase = sessionStore.getSessionPhase(String(realSessionId.value))
  return phase != null && ACTIVE_PHASES.has(phase)
})

// Watch phase changes to reset sending state and re-fetch structured messages
watch(
  () => {
    const sid = realSessionId.value
    if (sid <= 0) return null
    return sessionStore.getSessionPhase(String(sid))
  },
  (phase, prevPhase) => {
    if (!phase) return
    if (TERMINAL_PHASES.has(phase)) {
      sending.value = false
      if (hasRealSession.value && prevPhase && ACTIVE_PHASES.has(prevPhase)) {
        const sid = String(realSessionId.value)
        if (shouldRefetchMessagesAfterTurn(sessionStore.getQueueMessages(sid).length, sessionStore.getSessionDispatch(sid))) {
          fetchMessages()
        }
      }
    } else if (ACTIVE_PHASES.has(phase)) {
      sending.value = true
    }
  }
)

watch(
  () => props.sideSessionId,
  async (newId) => {
    // 切换会话后容器内容整体更换，旧基准失效
    resetScrollBaseline()
    if (newId > 0 && realSessionId.value !== newId) {
      const fromKey = realSessionId.value > 0 ? `side:${realSessionId.value}` : props.tabId
      const toKey = `side:${newId}`
      if (fromKey !== toKey) {
        // 必须先于 draftKey 变化：子组件恢复新键时条目已经在，输入框不会被清空。
        draftStore.rekey(fromKey, toKey)
        nextTick(() => draftStore.clearDraft(fromKey))
      }
    }
    if (newId > 0 && realSessionId.value <= 0) {
      // 会话已转正：预览使命结束，丢弃在途请求与残留消息，
      // 真实数据改由下方 fetchMessages 从 REST 拉回来后填。
      forkPreview.clear()
      const tempMsgs = sessionStore.getMessages(placeholderCacheKey.value)
      if (tempMsgs.length > 0) {
        sessionStore.setMessages(String(newId), [...tempMsgs])
        sessionStore.clearMessages(placeholderCacheKey.value)
      }

      if (selectedModelId.value != null) {
        sideModelId.value = selectedModelId.value
      }

      realSessionId.value = newId
      // 分屏 §7.6：边路面板 owner 全权负责订阅生命周期（事件分支不再隐式订阅）
      subscribe(String(newId), `side:${newId}`)
      await loadSideSessionMeta()
      // Fork 模式下后端已将主会话消息复制到边路会话，需从 REST 拉取以展示历史消息
      if (contextMode.value === 'fork') {
        await fetchMessages()
      }
    } else if (newId > 0 && realSessionId.value !== newId) {
      realSessionId.value = newId
    }
  }
)

async function loadSideSessionMeta() {
  if (!hasRealSession.value) return
  const sid = realSessionId.value
  const sendEpochAtRequest = localSideSendEpoch
  const rootKey = sessionStore.findSideTaskRootKey(sid)
  const agentAtRequest = rootKey
    ? sessionStore.getSideTasks(rootKey).find(t => t.id === sid)?.agentId
    : undefined
  try {
    const { data } = await api.get(`/sessions/${sid}`)
    // 同一 Tab 可能在请求返回前被指派给另一个边路会话。迟到响应不得把来源会话的 phase 写进去。
    if (realSessionId.value !== sid) return
    // 绑定设备快照（技术方案 2026-11-05）：边路会话继承来源会话的 targetDeviceId/Name
    sideSessionDevice.value = {
      id: data?.targetDeviceId ?? null,
      name: data?.targetDeviceName ?? null,
      online: data?.targetDeviceOnline ?? null,
      executorClientType: data?.executorClientType ?? null,
    }
    if (data?.modelId != null) {
      sideModelId.value = sideModelId.value ?? data.modelId
    }
    if (data?.agentId != null) {
      const rootNow = sessionStore.findSideTaskRootKey(sid)
      const agentNow = rootNow
        ? sessionStore.getSideTasks(rootNow).find(t => t.id === sid)?.agentId
        : undefined
      if (agentNow === agentAtRequest) {
        sessionStore.updateSideTaskAgent(
          sid,
          String(data.agentId),
          typeof data.agentName === 'string' ? data.agentName : undefined,
        )
      }
    }
    if (data?.dispatch) sessionStore.applySessionDispatch(String(sid), data.dispatch)
    if (data?.phase) {
      // 补拉可能读到执行启动前的旧 phase（IDLE）：WS 已登记实时 phase 时不得回退，
      // 否则刚开始运行的边路任务会被打回空闲态（徽标与圆点一起消失）。
      const effectivePhase = sessionStore.applySnapshotPhase(String(sid), data.phase, data?.sessionType)
      const phaseActive = ACTIVE_PHASES.has(effectivePhase)
      // 请求发出后本地又开始了新一轮：终态快照不能把 sending 打回 false（相位帧可能还没到）
      if (shouldSyncSendingFromSideMeta(sendEpochAtRequest, localSideSendEpoch, sending.value, phaseActive)) {
        sending.value = phaseActive
      }
    }
  } catch {
    // ignore
  }
}

/**
 * 是否应保留本地正在流式的内容，避免被可能滞后的历史回放整表覆盖。
 * 刷新/重连后 onMounted 先 subscribe 后拉历史：服务端订阅重放的「执行中」工具
 * 先于 REST 历史写入缓存，不保留就会被整表吞掉（与 SubagentChatPanel 同口径）。
 * 终态一律以 REST 为准（部署重启留下的旧执行气泡不得盖在最终回复之后）。
 */
function shouldPreserveLiveStream(msgs: ReturnType<typeof sessionStore.getMessages>): boolean {
  return shouldPreserveLiveStreamOnFetch({
    phase: sessionStore.getSessionPhase(String(realSessionId.value)),
    streaming: sessionStore.isSessionStreaming(String(realSessionId.value)),
    lastMessage: msgs[msgs.length - 1],
  })
}

// 真实会话历史加载失败可见化（第九节 9）：错误提示与消息并存，不清 displayMessages
const sideHistoryLoadError = ref(false)
/** 真实会话历史加载态：首次打开 / 本地无缓存时显示占位，后台刷新有内容时不闪 */
const sideHistoryLoading = ref(false)
let sideHistoryFetchCount = 0

async function fetchMessages() {
  sideHistoryLoadError.value = false
  if (!hasRealSession.value) return
  const sid = String(realSessionId.value)
  if (sessionStore.isHistoryAnchored(sid)) return
  const anchorEpoch = sessionStore.historyAnchorEpochOf(sid)
  sideHistoryFetchCount++
  sideHistoryLoading.value = true
  sessionStore.clearMessagePageState(sid)
  try {
    const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5 })
    if (sessionStore.historyAnchorEpochOf(sid) !== anchorEpoch) return
    const raw: Array<Record<string, unknown>> = data?.messages || []
    for (const pendingQuestion of extractPendingQuestionsFromApiMessages(raw)) {
      sessionStore.appendAskQuestion(sid, pendingQuestion)
    }
    const { messages, allChanges } = mapMessagesWithFileChanges(raw)
    if (messages.length > 0) {
      // 在 REST 响应到达后判定：订阅重放的执行中工具若在请求期间写入缓存也能被认出。
      // 保留的流式气泡继续承接后续 tool_call_result / content_delta 并随之收尾；
      // 服务端只在会话活跃时才重放在途调用，不会保留出无人收尾的幻影转圈。
      sessionStore.applyFetchedMessages(sid, messages, {
        preserveStreamingAssistant: shouldPreserveLiveStream(sessionStore.getMessages(sid)),
      })
      sessionStore.setFileChanges(sid, allChanges)
    }
    // mapper 自身接受 undefined | null 并对空/非数组返回 []（OD-15：守卫收敛到 mapper）
    sessionStore.setCompactionEvents(sid, mapCompactionEvents(data?.compactionEvents))
    sessionStore.setProgressNotes(sid, mapProgressNotes(data?.progressNotes))
    sessionStore.setMessagePageState(
      sid,
      Boolean(data?.hasMore),
      data?.nextBeforeMessageId != null ? String(data.nextBeforeMessageId) : null,
    )
    // 会话消息加载后回显该会话内的点踩状态
    void loadDislikedIds(sid)
  } catch {
    // 顶部守卫已确保只有真实会话会走到这里；不清消息，错误提示与实时消息并存
    sideHistoryLoadError.value = true
  } finally {
    sideHistoryFetchCount--
    if (sideHistoryFetchCount <= 0) {
      sideHistoryFetchCount = 0
      sideHistoryLoading.value = false
    }
  }
}

const sideMessageHasMore = computed(() => {
  if (forkPreviewActive.value) return forkPreview.hasMore.value
  if (!hasRealSession.value) return false
  return sessionStore.getMessageHasMore(String(realSessionId.value))
})

const sideMessageLoadingOlder = computed(() => {
  if (forkPreviewActive.value) return forkPreview.loadingOlder.value
  if (!hasRealSession.value) return false
  return sessionStore.getMessageLoadingOlder(String(realSessionId.value))
})

/** 滚到顶部加载更早历史：真实会话走会话分页，Fork 预览走预览分页（同一套 roundLimit 口径） */
async function loadOlderMessages(): Promise<boolean> {
  if (forkPreviewActive.value) return loadOlderForkPreview()
  if (!hasRealSession.value) return false
  const sid = String(realSessionId.value)
  const hasMore = sessionStore.getMessageHasMore(sid)
  const loading = sessionStore.getMessageLoadingOlder(sid)
  const nextBeforeId = sessionStore.getMessageNextBeforeId(sid)
  if (loading || !hasMore || !nextBeforeId) return false
  sessionStore.setLoadingOlderMessages(sid, true)
  try {
    const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5, beforeMessageId: nextBeforeId })
    const raw: Array<Record<string, unknown>> = data?.messages || []
    const { messages: olderMessages, allChanges } = mapMessagesWithFileChanges(raw)
    sessionStore.prependMessages(sid, olderMessages)
    const existingChanges = sessionStore.getFileChanges(sid)
    sessionStore.setFileChanges(sid, [...allChanges, ...existingChanges])
    sessionStore.setMessagePageState(
      sid,
      Boolean(data?.hasMore),
      data?.nextBeforeMessageId != null ? String(data.nextBeforeMessageId) : null,
    )
    return true
  } catch {
    return false
  } finally {
    sessionStore.setLoadingOlderMessages(sid, false)
  }
}

async function loadNewerMessages(): Promise<boolean> {
  if (!hasRealSession.value || forkPreviewActive.value) return false
  const sid = String(realSessionId.value)
  const afterId = sessionStore.getMessageNextAfterId(sid)
  if (sessionStore.getMessageLoadingNewer(sid) || !sessionStore.getMessageHasNewer(sid) || !afterId) return false
  sessionStore.setLoadingNewerMessages(sid, true)
  try {
    const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5, afterMessageId: afterId })
    const raw: Array<Record<string, unknown>> = data?.messages || []
    const { messages: newerMessages, allChanges } = mapMessagesWithFileChanges(raw)
    sessionStore.appendMessages(sid, newerMessages)
    const existingChanges = sessionStore.getFileChanges(sid)
    sessionStore.setFileChanges(sid, [...existingChanges, ...allChanges])
    const hasNewer = data?.hasNewer === true
    const nextAfterId = !hasNewer
      ? null
      : data?.nextAfterMessageId != null
        ? String(data.nextAfterMessageId)
        : (newestUserMessageId(newerMessages) ?? afterId)
    sessionStore.setMessageNewerState(sid, hasNewer, nextAfterId)
    if (!hasNewer) sessionStore.setHistoryAnchored(sid, false)
    return newerMessages.length > 0
  } catch {
    return false
  } finally {
    sessionStore.setLoadingNewerMessages(sid, false)
  }
}

// --- 自动滚动：与主聊天共用 useChatScroll（同一套手势判定与定位时序） ---
const {
  userScrolledUp, scrollToBottom, resumeFollow, restoreAfterActivate, cancelRestoreAfterActivate, pauseFollow, prefetchNewer, handleMarkdownRendered,
  handleWheel, handleTouchStart, handleTouchMove, handlePointerDown, handleKeyDown, handleScroll,
  resetScrollBaseline, dispose: disposeScroll,
} = useChatScroll(messagesContainer, {
  loadOlder: loadOlderMessages,
  canLoadOlder: () => sideMessageHasMore.value && !sideMessageLoadingOlder.value,
  loadNewer: loadNewerMessages,
  canLoadNewer: () => sideHasNewer.value && !sideLoadingNewer.value,
})
prefetchAfterLocate = prefetchNewer

function handleBackgroundReviewSaved(e: Event) {
  const detail = (e as CustomEvent<{
    sessionId?: number | string
    messageId?: string
    hasToolRounds?: boolean
  }>).detail
  // 不再因缺少 hasToolRounds 早退：纯文本无工具轮的唤醒回复同样已有实时气泡，需要 REST 接管。
  if (!hasRealSession.value) return
  if (detail.sessionId == null || String(detail.sessionId) !== String(realSessionId.value)) return
  // fetchMessages 内 shouldPreserveLiveStream 会在 REST 落地时按当前相位/流式状态决定是否保留
  // tracked 气泡：saved 接管时旧唤醒气泡已 message_end 收尾（streaming false、无 running 工具），
  // 判定为不保留、由 REST 替换；终态补偿后若新一轮已流式则保留新气泡。旧唤醒登记终态已清，不会误留。
  void fetchMessages()
}

onMounted(async () => {
  const el = messagesContainer.value
  el?.addEventListener('scroll', handleScroll, { passive: true })
  el?.addEventListener('wheel', handleWheel, { passive: true })
  el?.addEventListener('keydown', handleKeyDown)
  window.addEventListener('mao:markdown-rendered', handleMarkdownRendered)
  window.addEventListener('mao:background-review-saved', handleBackgroundReviewSaved)
  window.addEventListener('resize', syncMobileViewport, { passive: true })

  if (hasRealSession.value) {
    subscribe(String(realSessionId.value), `side:${realSessionId.value}`)
    await Promise.all([loadSideSessionMeta(), fetchMessages(), fetchQueue()])
    resumeFollow()
  }
  void loadModels()
  nextTick(() => chatInputRef.value?.focusInput())
})

onActivated(() => {
  // 离开前贴底则贴回当前底部；已上滑看历史则写回离开时的位置
  restoreAfterActivate()
  nextTick(() => chatInputRef.value?.focusInput())
})

onDeactivated(() => {
  cancelRestoreAfterActivate()
})

onUnmounted(() => {
  pendingSendCleanup?.()
  pendingSendCleanup = null

  window.removeEventListener('device_status', handleDeviceStatus)

  const el = messagesContainer.value
  el?.removeEventListener('scroll', handleScroll)
  el?.removeEventListener('wheel', handleWheel)
  el?.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('mao:markdown-rendered', handleMarkdownRendered)
  window.removeEventListener('mao:background-review-saved', handleBackgroundReviewSaved)
  window.removeEventListener('resize', syncMobileViewport)
  disposeScroll()

  if (hasRealSession.value) {
    unsubscribe(String(realSessionId.value), `side:${realSessionId.value}`)
  } else {
    sessionStore.clearMessages(placeholderCacheKey.value)
  }
})

function handleModelSwitch(modelId: number) {
  if (hasRealSession.value) {
    sideModelId.value = modelId
    void sessionStore.updateSessionModel(String(realSessionId.value), modelId)
  } else {
    selectedModelId.value = modelId
  }
}

async function handleChatSend(text: string, files: File[], pendingUploads?: PendingUploadFile[]) {
  const trimmed = text.trim()
  if (!trimmed && (!files || files.length === 0) && (!pendingUploads || pendingUploads.length === 0)) return

  // 发送互斥只防双击/双 Enter 重入，不能用 sending——执行中 phase watch 会把 sending 置 true
  // 表示忙碌/loading，若在此拦下则执行中永远走不到入队分支。
  if (sendInFlight.value) return
  sendInFlight.value = true
  // 发送时快照：上传 / 连接 / 等待 user_message_saved（上限 60s）窗口内输入框未禁用，
  // 用户可以继续打字；收尾据此判断输入是否仍是原文，只有没被改过才清空（同主会话口径）。
  // 原文取输入框文本而非 resolvedText——后者在上传文件后会追加文件路径，与输入框内容不再相等。
  const sentText = trimmed
  const generation = ++sendGeneration
  const draftKeyAtSend = draftKey.value
  // 发送即跟随：与主会话同一语义。不能沿用历史的上滑状态——用户点发送就是要看最新内容，
  // 而边路滚动条是隐藏的，内部状态与「看起来在底部」经常并不一致。
  resumeFollow()
  /** 是否已进入非执行中发送路径并占用 sending（忙碌）；用于外层 catch 只在该路径复位 */
  let busyClaimed = false

  try {
    await connect()

    if (hasRealSession.value) {
      sessionStore.clearExecutionError(String(realSessionId.value))
    }

    const uploadSessionId = hasRealSession.value
      ? String(realSessionId.value)
      : (sourceSession.value || null)
    const imageUrls = files.length > 0 ? await uploadImages(files, uploadSessionId) : []

    // Upload non-image files to runtime incoming (uses parent session ID for first side send)
    // LOCAL + Electron 则拷贝到本机 ~/.mao/attachments（边路首发用来源会话 id，附件落来源会话目录）
    let resolvedText = trimmed
    let uploadedFileCount = 0
    if (pendingUploads && pendingUploads.length > 0 && uploadSessionId) {
      if (parentExecutionMode.value === 'LOCAL' && isElectron) {
        const copied = await copyLocalPendingFiles(resolvedText, pendingUploads, uploadSessionId)
        resolvedText = copied.text
        uploadedFileCount = copied.copiedCount
      } else {
        const uploaded = await uploadPendingFiles(
          resolvedText,
          pendingUploads.map((item) => item.file),
          uploadSessionId
        )
        resolvedText = uploaded.text
        uploadedFileCount = uploaded.uploadedCount
      }
    }
    // 与主会话同一道防线：全部失败阻断、部分失败二次确认、空内容拦截
    const canSend = await guardUploadsBeforeSend({
      imageCount: files.length,
      imageUrls,
      fileCount: pendingUploads?.length ?? 0,
      uploadedFileCount,
      resolvedText,
      failureLabel: parentExecutionMode.value === 'LOCAL' && isElectron ? '拷贝' : undefined,
    })
    if (!canSend) return

    // 边路任务正在执行中：消息入队。不改动 sending——它由 phase 维护表示执行中，
    // 入队后若误清会导致停止按钮/loading 提前消失。
    if (hasRealSession.value && isSideActive.value) {
      const enqueued = await enqueueMessage(String(realSessionId.value), resolvedText, generateUUID(), imageUrls)
      if (!enqueued) {
        ElMessage.error('消息发送失败，网络连接不可用，请重试')
        return
      }
      draftStore.clearDraft(draftKeyAtSend)
      // 等待上传 / 入队窗口内用户可以继续打字，只有未修改时才清空（与主会话 clearInputIfUnedited 同口径）
      clearInputIfUnedited(sentText, generation)
      // 入队成功后补一次定位：QueuePanel 出现会压缩消息区高度，底部会无声下移
      scrollToBottom()
      return
    }

    // 非执行中发送/首发：置忙碌。成功后由 phase 终态/watcher 收敛 sending；失败路径自行复位。
    // 先记代数再置位：进行中的详情补拉不能用上一轮终态把这次发送清掉。
    claimLocalSideSend()
    sending.value = true
    busyClaimed = true
    const releaseBusy = () => {
      sending.value = false
    }

    const localSkills = await collectLocalUnsyncedSkills(parentExecutionMode.value, isElectron)
    const agentsMdContent = await collectAgentsMdContent(parentWorkspace.value, parentExecutionMode.value, isElectron)

    // 设置发送中状态
    waitingForSave.value = true

    // 首次创建边路会话时尚未有真实 sessionId；后端先发 side_session_created 再发 user_message_saved。
    // TaskView 会在同事件中同步把 tab.sideSessionId 写成正数，不能再靠「占位 tab」判定。
    // 本监听仅在本次首次发送期间注册，用本地 realSessionId 绑定即可。
    const isFirstSideSend = !hasRealSession.value
    let expectedSavedSessionId: string | null = isFirstSideSend ? null : String(realSessionId.value)
    // 本次发送注册的监听统一收尾：被拒、发送失败、异常、保存确认、卸载都必须走到它，
    // 否则残留的 side_session_created 监听会被别处成功的创建命中，清掉本面板的输入框。
    let disposeSendListeners: (() => void) | null = null
    // 等待 user_message_saved 的取消信号：卸载 / 创建被拒 / 超时都要能立刻收尾
    const saveAbort = new AbortController()
    try {
      if (isFirstSideSend) {
        // 首次发送：先校验来源会话存在，再插乐观消息，避免校验失败后留下幽灵消息。
        // 来源会话 = 边路发起时的边路会话，缺省主会话；WS 事件键即来源会话 id。
        const parentSessionId = sourceSession.value
        if (!parentSessionId) {
          waitingForSave.value = false
          releaseBusy()
          ElMessage.warning('来源会话不存在，无法创建边路任务')
          return
        }

        const optimisticUserId = 'side_user_' + Date.now()
        // 两个事件都按父会话 id 过滤：同父会话的另一个边路面板的开创 / 被拒，
        // 不该写错本面板的等待状态。
        const onSideCreated = (e: Event) => {
          const detail = (e as CustomEvent).detail
          if (detail?.sideSessionId == null || realSessionId.value > 0) return
          if (detail?.parentSessionId != null && String(detail.parentSessionId) !== parentSessionId) return
          expectedSavedSessionId = String(detail.sideSessionId)
        }
        const onSideRejected = (e: Event) => {
          const detail = (e as CustomEvent).detail
          if (detail?.parentSessionId != null && String(detail.parentSessionId) !== parentSessionId) return
          // 创建被拒（切点失效 / 模型不支持图片 / 本地端未连接）：后端不建会话、也不发
          // user_message_saved，必须在这里收尾。否则占位 Tab 里留下两条发不出去的幽灵消息，
          // waitingForSave 还要干等 60 秒。
          rollbackOptimisticMessages(placeholderCacheKey.value, optimisticUserId)
          saveAbort.abort()
          disposeSendListeners?.()
          pendingSendCleanup = null
          waitingForSave.value = false
          releaseBusy()
          ElMessage.error(detail?.message || '边路任务创建失败，请重试')
        }
        window.addEventListener('side_session_created', onSideCreated)
        window.addEventListener('side_session_rejected', onSideRejected)
        disposeSendListeners = () => {
          window.removeEventListener('side_session_created', onSideCreated)
          window.removeEventListener('side_session_rejected', onSideRejected)
        }
        // 监听已挂上：await createSideSession 期间被卸载也要能摘掉
        pendingSendCleanup = () => {
          saveAbort.abort()
          disposeSendListeners?.()
          waitingForSave.value = false
        }

        sessionStore.addUserMessage(placeholderCacheKey.value, {
          id: optimisticUserId,
          role: 'user',
          content: resolvedText,
          createdAt: nowDateTime(),
          images: imageUrls.length > 0 ? imageUrls : undefined,
          senderUserId: useAuthStore().user?.id,
        })
        publishListUserPreview(parentSessionId, resolvedText, imageUrls.length > 0)
        sessionStore.ensureStreamingAssistantMessage(placeholderCacheKey.value)

        const created = await createSideSession(
          parentSessionId,
          resolvedText,
          contextMode.value,
          currentModelId.value,
          localSkills,
          agentsMdContent,
          imageUrls,
          sidePermissionLevel.value,
          forkFromMessageId.value
        )
        if (!created) {
          rollbackOptimisticMessages(placeholderCacheKey.value, optimisticUserId)
          disposeSendListeners?.()
          pendingSendCleanup = null
          waitingForSave.value = false
          releaseBusy()
          ElMessage.error('边路任务创建失败，网络连接不可用，请重试')
          return
        }
      } else {
        const sid = String(realSessionId.value)
        if (sessionStore.isHistoryAnchored(sid)) {
          sessionStore.setHistoryAnchored(sid, false)
          await fetchMessages()
        }

        const eventId = generateUUID()
        const optimisticUserId = 'side_user_' + eventId
        sessionStore.addUserMessage(sid, {
          id: optimisticUserId,
          role: 'user',
          content: resolvedText,
          createdAt: nowDateTime(),
          images: imageUrls.length > 0 ? imageUrls : undefined,
          senderUserId: useAuthStore().user?.id,
        })
        publishListUserPreview(sid, resolvedText, imageUrls.length > 0)
        sessionStore.ensureStreamingAssistantMessage(sid)
        const sent = await sendMessage(sid, resolvedText, eventId, imageUrls, localSkills, agentsMdContent, currentModelId.value)
        if (!sent) {
          rollbackOptimisticMessages(sid, optimisticUserId)
          waitingForSave.value = false
          releaseBusy()
          ElMessage.error('消息发送失败，网络连接不可用，请重试')
          return
        }
      }
    } catch (e) {
      disposeSendListeners?.()
      waitingForSave.value = false
      releaseBusy()
      ElMessage.error((e as Error)?.message || '消息发送失败，请重试')
      return
    }

    // 等待消息保存确认：仅在保存成功时清空输入（与主会话同一实现）；
    // 超时/卸载只解锁 waitingForSave，保留草稿以便重试。
    // 草稿键在发送开始时已经按稳定 id 捕获（draftKeyAtSend）。
    pendingSendCleanup = () => {
      saveAbort.abort()
      disposeSendListeners?.()
      waitingForSave.value = false
    }
    const saved = await waitForMessageSaved(() => expectedSavedSessionId, { signal: saveAbort.signal })
    pendingSendCleanup = null
    disposeSendListeners?.()
    waitingForSave.value = false
    // 成功路径由 phase 终态/watcher 收敛 sending；保存确认本身不释放忙碌态
    if (saved) {
      draftStore.clearDraft(draftKeyAtSend)
      // 等 user_message_saved 最长 60s，期间用户可以继续打字：只有未修改时才清空
      // （与主会话 clearInputIfUnedited 同口径），已改过则整块保留，避免静默清空且不可恢复。
      clearInputIfUnedited(sentText, generation)
    }
  } catch (e) {
    // connect/upload 等前置 await 异常；若已占用 sending（非执行中路径）则复位，避免忙碌卡住
    if (busyClaimed) sending.value = false
    waitingForSave.value = false
    ElMessage.error((e as Error)?.message || '消息发送失败，请重试')
  } finally {
    previewClaim?.commit()
    previewClaim = null
    sendInFlight.value = false
  }
  // 首发/普通发送成功：乐观消息与流式占位已入列表，DOM 更新后补一次定位
  scrollToBottom()
}

/**
 * 发送收尾守卫（与主会话 ChatPanel.clearInputIfUnedited 同口径）：
 * 上传 / 连接 / 等待 user_message_saved 窗口内输入框未禁用，用户可以继续打字；
 * 收尾时只有输入框当前文本仍等于发送时原文才清空，已改过则整块保留，
 * 避免静默清空用户新输入且不可恢复。
 * 代数仅用于对齐主会话签名——是否被改过一律以文本比较为准，不能把「代数没变」当成「输入没变」。
 */
function clearInputIfUnedited(sentText: string, _generation: number) {
  const current = chatInputRef.value?.getPlainText() ?? ''
  if (current === sentText.trim()) {
    chatInputRef.value?.clearInput()
  }
}

async function handleStop() {
  const sid = realSessionId.value
  if (sid <= 0) return
  const ok = await cancel(String(sid))
  if (!ok) {
    ElMessage.error('停止失败，网络连接不可用，请重试')
    return
  }
  // 与主会话同一套本地收尾：清流式/思考/压缩状态并标记气泡已中止
  finalizeCancelledSession(String(sid))
  sending.value = false
}

async function handleRetryExecution(onFailure?: () => void) {
  const sid = realSessionId.value
  if (sid <= 0) return onFailure?.()
  claimLocalSideSend()
  sending.value = true
  sessionStore.clearExecutionError(String(sid))
  const ok = await retryExecution(String(sid))
  if (!ok) {
    if (realSessionId.value === sid) sending.value = false
    onFailure?.()
    ElMessage.error('重试失败，网络连接不可用，请重试')
    return
  }
  // 首个流式增量创建新气泡；仅发送请求不能改变历史回复的位置。
  // 与主会话一致：等本轮执行收敛（终态/失败）后再收敛本地忙碌态
  try {
    await awaitExecutionSettled(String(sid))
  } catch (error) {
    if (error instanceof SupersededWaitError) return
    onFailure?.()
    // 失败提示由流事件负责，这里只收敛本地状态
  }
  if (realSessionId.value === sid) sending.value = false
}

async function submitQuestionAnswer(requestId: string, answers: QuestionAnswer[], done: (ok: boolean) => void) {
  if (!hasRealSession.value) {
    done(false)
    return
  }
  const ok = await sendAskUserQuestionsResult(String(realSessionId.value), requestId, answers)
  done(ok)
  // Keep the panel until the server confirms completion with ask_user_questions_cancelled.
}

// --- 编辑重发（主会话 / 边路任务同一实现：判据 canEditUserMessage + 动作 editAndResendMessage） ---

const editingMessageId = ref<string | null>(null)

/** 边路忙碌判据：sending（在途/入队窗口）、派发态与激活相位任一为真都不能编辑 */
const sideEditingBlocked = computed(() => sending.value || mainRunning.value || isSideActive.value)

function canEditMessage(msg: ChatMessage): boolean {
  if (!hasRealSession.value) return false
  const session = sessionStore.getSessionEntity(String(realSessionId.value || props.sideSessionId)) || parentSession.value
  return canEditUserMessage(displayMessages.value, msg, sideEditingBlocked.value, {
    currentUserId: useAuthStore().user?.id ?? null,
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
  await editAndResend(messageId, newContent, images)
  nextTick(scrollToBottom)
}

async function editAndResend(messageId: string, newContent: string, images?: string[] | null) {
  const sid = realSessionId.value
  if (!(sid > 0)) return
  const sidText = String(sid)
  await editAndResendMessage({
    sessionId: sidText,
    messageId,
    newContent,
    images,
    executionMode: parentExecutionMode.value,
    workspace: parentWorkspace.value,
    isElectron,
    subscribeOwner: `side:${sidText}`,
    isRunning: () => sideEditingBlocked.value,
    setRunning: (running) => {
      if (running) claimLocalSideSend()
      sending.value = running
    },
    isStillCurrent: () => {
      if (hasRealSession.value && String(realSessionId.value) === sidText) return true
      ElMessage.warning('会话已切换，请重新发送')
      return false
    },
    onSettled: async (targetSid) => {
      await loadSideSessionMeta()
      if (String(realSessionId.value) === targetSid && shouldRefetchMessagesAfterTurn(
        sessionStore.getQueueMessages(targetSid).length,
        sessionStore.getSessionDispatch(targetSid),
      )) {
        await fetchMessages()
      }
    },
    onRollback: async () => {
      // 边路会话不在主列表实体里，拉详情同步设备 / 派发态 / 相位（与 onSettled 同一收尾入口）
      await loadSideSessionMeta()
    },
  })
}

// --- 消息队列操作 ---

/** 发送失败时回滚乐观插入的用户消息与空 assistant 占位（二者必然位于列表尾部）。 */
function rollbackOptimisticMessages(cacheKey: string, optimisticUserId: string) {
  previewClaim?.rollback()
  previewClaim = null
  const list = sessionStore.getMessages(cacheKey)
  if (!list || list.length < 2) return
  const last = list[list.length - 1]
  const prev = list[list.length - 2]
  if (last.role === 'assistant' && !last.content && prev.id === optimisticUserId) {
    list.pop()
    list.pop()
  }
}

</script>

<style scoped>
.side-chat-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--aw-canvas);
  padding: 0 20px;
}

/* 吸顶问题条 / 回到最新的定位宿主：absolute 挂滚动容器 .messages 内会随内容滚走，
   且 .side-chat-panel 祖先链无定位祖先，缺了它 absolute 会回落视口（同 ChatPanel 的 0.0.337 教训） */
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

.messages {
  flex: 1;
  overflow-y: auto;
  padding-top: 16px;
  margin-bottom: 10px;
  scrollbar-width: none;
  /* 往下补历史时不要把视口粘在新内容底部 */
  overflow-anchor: none;
}

.messages::-webkit-scrollbar {
  display: none;
}

.input-area {
  flex-shrink: 0;
}

/* 与主会话 ChatPanel 的边路任务入口同款（窗口右下角） */
.side-task-entry {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 8px;
}

/* 浏览器直播状态条：与 ChatPanel 的 browser-live-chip 同款（该文件本就重复维护
   .side-task-entry / .side-task-btn 样式，沿用既有模式不抽公共组件，方案 2026-11-22 §3.1） */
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

@keyframes browser-live-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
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

.side-chat-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 100%;
  color: var(--aw-ink-muted-48, #909399);
}

.side-chat-loading p {
  margin: 0;
  font-size: var(--aw-text-body);
}

.side-chat-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--aw-ink-muted-48);
  gap: 12px;
}

.side-chat-empty p {
  font-size: 14px;
  margin: 0;
}

.side-chat-empty-hint {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  opacity: 0.8;
}

/* Fork 预览提示条：与压缩提示同款轻量样式，说明下面这批消息的来源与生效时机 */
.fork-preview-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
  padding: 6px 12px;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  background: var(--aw-canvas-parchment);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
}

.inherit-bar {
  padding: 6px 0 8px;
  border-top: 1px solid var(--aw-hairline);
  background: var(--aw-canvas);
}

.compaction-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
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

.empty-icon {
  color: var(--aw-ink-muted-48);
}
</style>
