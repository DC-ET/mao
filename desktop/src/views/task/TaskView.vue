<template>
  <div class="task-layout">
    <TaskIndexPanel
      :collapsed="panelCollapsed"
      :list-mode="listMode"
      :load-error="indexError"
      @update:list-mode="listMode = $event"
      @toggle="panelCollapsed = !panelCollapsed"
      @retry="retryTaskIndex"
      @new-task="handleNewTask"
      @new-task-from-group="handleNewTaskFromGroup"
    />
    <div
      v-if="isMobileViewport && !panelCollapsed"
      class="task-index-backdrop"
      aria-hidden="true"
      @click="panelCollapsed = true"
    />

    <div class="task-container">
      <CenterPaneLayout
        :panes="panes"
        :active-pane-id="activePaneId"
        :orientation="orientation"
        :ratio="ratio"
        :session-key="sessionIdForTabs"
        :split-enabled="splitAvailable"
        @focus-pane="setActivePane"
        @ratio-change="setSplitRatio"
        @split="onPaneSplit"
        @move-to-pane="onMoveToPane"
      >
        <template #pane="{ paneId }">
          <CenterPane
            :pane-id="asPaneId(paneId)"
            :tabs="paneTabs(asPaneId(paneId))"
            :active-tab-id="paneActiveTabId(asPaneId(paneId))"
            :agent-id="isNewTaskMode ? null : (agentId || null)"
            :agent-name="agentName || null"
            :session-id="sessionIdForTabs"
            :file-provider="fileProvider"
            :git-provider="gitProvider"
            :execution-mode="executionMode"
            :workspace="workspace"
            :agent-running="mainSessionBusy"
            :split-active="panes.length >= 2"
            :session-key="sessionIdForTabs"
            @activate="activateTab"
            @close="closeTab"
            @close-all="closeAllFileTabs"
            @close-others="closeOtherTabs"
            @close-right="closeRightTabs"
            @reorder="reorderTab"
            @move-to-pane="onMoveToPane"
            @move-to-other-pane="onMoveToOtherPane"
            @workspace-file-drop="handleWorkspaceFileDrop"
            @open-file="handleOpenFile"
            @add-file-to-chat="handleAddFileToChat"
            @add-commit-to-chat="quoteReplyToChat"
            @paths-changed="applyWorkspacePathChange"
            @tree-refresh="refreshFileTree"
            @locate-in-tree="revealInFileTree"
            @open-git-diff="handleOpenGitDiff"
            @open-commit-diff="handleOpenCommitDiff"
            @open-branch-diff="handleOpenBranchDiff"
            @git-changed="refreshInspectorGit"
            @use-for-new-task="handleUseForNewTask"
            @open-file-manager="openWorkspaceFileManagerTab"
          />
        </template>
      </CenterPaneLayout>

      <!-- 会话加载失败：覆盖整个中央会话区（不与会话内容平分高度）；关闭提示后可查看缓存内容 -->
      <div v-if="loadError && sessionIdParam && !loadErrorDismissed" class="index-error-overlay">
        <div class="index-error-card" role="alert">
          <p class="index-error-title">会话加载失败</p>
          <p class="index-error-sub">会话可能已被删除，或网络异常</p>
          <div class="index-error-actions">
            <button type="button" class="index-error-btn primary" @click="retryLoadSession">重试</button>
            <button type="button" class="index-error-btn" @click="dismissLoadError">关闭提示</button>
          </div>
        </div>
      </div>
      <!-- 任务索引加载失败：中央错误卡（D6）——门住「静默掉进新建态」，但保留显式出口 -->
      <div v-if="indexError && !sessionIdParam" class="index-error-overlay">
        <div class="index-error-card" role="alert">
          <p class="index-error-title">任务列表加载失败</p>
          <p class="index-error-sub">网络异常，请检查连接后重试</p>
          <div class="index-error-actions">
            <button type="button" class="index-error-btn primary" @click="retryTaskIndex">重试</button>
            <button type="button" class="index-error-btn" @click="forceNewTask">仍要新建任务</button>
          </div>
        </div>
      </div>
    </div>

    <TaskInspector
      ref="inspectorRef"
      :todos="inspectorTodos"
      :side-tasks="sideTasks"
      :subagents="subagents"
      :title="inspectorTitle"
      :agent-id="inspectorAgentId"
      :agent-name="inspectorAgentName"
      :workspace="workspace"
      :project-key="projectKey"
      :execution-mode="executionMode"
      :session-id="inspectorSessionId"
      :file-provider="fileProvider"
      :git-provider="gitProvider"
      :phase="inspectorPhase"
      :panel-collapsed="rightCollapsed"
      :context-window="inspectorContextWindow"
      :view-type="inspectorViewType"
      :is-new-task="isNewTaskMode"
      :new-task-workspace="newTaskWorkspace"
      :workspace-agent-id="agentId"
      :workspace-mode="newTaskWorkspaceMode"
      :git-clone-url="newTaskGitCloneUrl"
      :list-mode="listMode"
      @toggle-panel="toggleRight"
      @todo-update="handleTodoUpdate"
      @rename="handleRename"
      @open-file="handleOpenFile"
      @add-file-to-chat="handleAddFileToChat"
      @paths-changed="applyWorkspacePathChange"
      @open-side-task="handleOpenSideTask"
      @open-subagent="handleOpenSubagent"
      @open-trace="handleOpenTrace"
      @edit-title="handleEditSideTaskTitle"
      @delete-side-task="handleDeleteSideTask"
      @promote-side-task="handlePromoteSideTask"
      @open-git-diff="handleOpenGitDiff"
      @open-git="openGitTab"
      @open-manager="openFileManagerTab"
      @select-agent="handleAgentSwitch"
    />

    <!-- 首启向导 / 环境未就绪降级页：仅对新用户（PENDING）出现，存量用户零打扰 -->
    <ReadinessPending
      v-if="readinessPendingVisible"
      :reason="readinessPendingReason"
      @retry="readinessStore.fetch(true)"
    />
    <OnboardingOverlay
      v-else-if="onboardingVisible"
      :agents="agentStore.agents"
      :agents-loading="agentStore.loading"
      @complete="handleOnboardingComplete"
      @skip="handleOnboardingSkip"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, provide, reactive, onMounted, onUnmounted, watch, nextTick, h } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useAgentStore } from '../../stores/agent'
import { useAuthStore } from '../../stores/auth'
import { useSessionStore, type CloudProject, type LocalWorkspaceSummary, type TaskPhase, type SubagentItem } from '../../stores/session'
import { getLocalDeviceId } from '../../utils/device-info'
import { isMainBusy } from '../../utils/sessionRunState'
import { persistedContextWindow } from '../../stores/session/context-window'
import { useDraftStore } from '../../stores/draft'
import { usePanelLayout } from '../../composables/usePanelLayout'
import { closePaneRestoreWindow, openPaneRestoreWindow, resetNewTaskTabs, useCenterTabs } from '../../composables/useCenterTabs'
import { getPersistedActiveTab, resolveSideTaskRestoreIds, resolveSubagentRestoreId } from '../../utils/center-active-tab'
import { prepareChildSessionOpen } from '../../utils/navigateToSession'
import { isChildSessionType, resolveSessionOpenTarget } from '../../utils/sessionOpenTarget'
import { detailSnapshotForMerge, sessionPreviewFromEntity } from '../../utils/sessionPreview'
import { useWorkspaceFileProvider } from '../../composables/workspace-file-provider'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { useWorkspaceGitProvider } from '../../composables/workspace-git-provider'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import CenterPaneLayout from '../../components/center/CenterPaneLayout.vue'
import CenterPane from '../../components/center/CenterPane.vue'
import { isAndroidCapacitor } from '../../utils/capacitor'
import type { GitChangedFile } from '../../types/git'
import type { FileChange, SendDelivery } from '../../types/chat'
import { deliveryKey, resolveDeliveryUrlWithToken } from '../../utils/deliveryUrl'
import type { FileRangeQuotePayload } from '../../utils/selection-quote'
import type { SideTaskContextMode, CenterPaneId } from '../../types/file-browser'
import type { SideTaskEntryOptions } from '../../composables/useCenterTabs'
import type { WorkspaceDragEntry } from '../../utils/workspaceDrag'
import { getToken } from '../../utils/auth-storage'
import { nowDateTime } from '../../utils/datetime'
import { cloudProjectKeyForNewTask, newTaskWorkspaceFromSession, newTaskWorkspacePrefill, sharedWorkspaceIdFromOptionValue } from '../../utils/cloud-project'
import { resolveInspectorTarget, type InspectorTarget, type InspectorViewType } from '../../utils/inspector-target'
import { shouldApplyFetchedSideTaskAgent } from '../../utils/side-task-agent'
import { api, fetchWorkspaceOverview } from '../../api'
import { loadChannelWorkspaceLabels } from '../../utils/channel-labels'
import TaskIndexPanel from '../../components/task/TaskIndexPanel.vue'
import TaskInspector from '../../components/task/TaskInspector.vue'
import type { WorkspaceOverviewEntry } from '../../types/workspace-overview'
import OnboardingOverlay from '../../components/onboarding/OnboardingOverlay.vue'
import ReadinessPending from '../../components/onboarding/ReadinessPending.vue'
import { useReadinessStore } from '../../stores/readiness'
import { decideNewTaskModel } from '../../utils/new-task-model'
import { resolveVisibleNewTaskAgentId } from '../../utils/new-task-agent'
import {
  invalidateAgentModelPreferenceCache,
  loadAgentModelPreference,
  preferenceModelIdFor,
} from '../../utils/agent-model-preference'

const route = useRoute()
const router = useRouter()
const agentStore = useAgentStore()
const authStore = useAuthStore()
const sessionStore = useSessionStore()
const draftStore = useDraftStore()
const { loadPrefs } = useTaskPanelPrefs()
const { leftCollapsed: panelCollapsed, rightCollapsed, isMobileViewport, toggleRight, closeLeftOnMobile } = usePanelLayout()

const sessionIdParam = computed(() => route.params.sessionId as string)
const agentId = ref('')
const executionMode = ref('CLOUD')
const initialLoading = ref(true)
const NEW_TASK_QUERY = 'newTask'

/** 任务面板列表模式（标准分组 / 聚焦平铺 / 折叠区）：TaskView 单一事实源，每次挂载默认标准。 */
const listMode = ref<'standard' | 'focus' | 'folded' | 'favorite'>('standard')

// Task state
const currentPhase = ref<TaskPhase>('IDLE')
const projectKey = ref('')
const permissionLevel = ref('READ_ONLY')

// New task config state
const newTaskAgentId = ref<string | null>(null)
const newTaskMode = ref<'CLOUD' | 'LOCAL'>('CLOUD')
const newTaskWorkspace = ref('')
const newTaskCloudProjectKey = ref('')
const newTaskWorkspaceMode = ref<string>('new')
const newTaskGitCloneUrl = ref('')
const newTaskGitBranch = ref('')
/** cloud-projects 列表；null=尚未就绪——面板显示骨架、不渲染任何会跳变的选项（2026-12-05 §5.6） */
const newTaskCloudProjects = ref<CloudProject[] | null>(null)
// 已有本地工作区条目（技术方案 2026-11-17）：浏览器新建本地任务的下拉与守卫数据源，
// 镜像 newTaskCloudProjects 的 provide → ChatPanel → ChatInput 链路
const newTaskLocalWorkspaces = ref<LocalWorkspaceSummary[]>([])
const newTaskModelId = ref<number | undefined>()
/**
 * 用户是否在新建态手选过模型（技术方案 2026-11-24 §8.2）：
 * 未手选时模型跟随选中 Agent 的默认模型；手选后切 Agent 不覆盖。
 */
const newTaskModelTouched = ref(false)
const lastViewedSession = ref<{ sessionId?: string; agentId: string; executionMode: string; workspace?: string; cloudProjectKey?: string; permissionLevel?: string; modelId?: number } | null>(null)
// 任务索引加载失败（静默失败可见化）：门住 isNewTaskMode 不再静默掉进「新建任务」态（D6）
const indexError = ref(false)
// 会话详情加载失败（第九节 8）：404 与网络错误可区分，不再静默空白页
const loadError = ref(false)
/** 会话加载失败提示被用户关闭：关闭后露出缓存内容；下次加载/重试重新提示 */
const loadErrorDismissed = ref(false)
function dismissLoadError() {
  loadErrorDismissed.value = true
}
async function retryLoadSession() {
  if (sessionIdParam.value) await loadSession(sessionIdParam.value)
}
const isNewTaskMode = computed(() => !sessionIdParam.value && !initialLoading.value && !indexError.value)
const isExplicitNewTaskRoute = computed(() => !sessionIdParam.value && getQueryString(NEW_TASK_QUERY) === '1')

// Shared refs — must be declared before provide()
const workspace = ref('')
const agentName = ref('')
const chatTodos = ref<any[]>([])
const chatContextWindow = ref<any>(null)
const chatSending = ref(false)
const chatPendingApprovals = ref<any[]>([])

// Provide shared refs for ChatPanel
provide('agentId', agentId)
provide('executionMode', executionMode)
provide('workspace', workspace)
provide('newTaskModelId', newTaskModelId)
provide('newTaskModelTouched', newTaskModelTouched)
provide('syncNewTaskAgentModel', syncNewTaskAgentModel)
provide('permissionLevel', permissionLevel)
provide('isNewTaskMode', isNewTaskMode)
provide('newTaskAgentId', newTaskAgentId)
provide('newTaskMode', newTaskMode)
provide('newTaskWorkspace', newTaskWorkspace)
provide('newTaskCloudProjectKey', newTaskCloudProjectKey)
provide('newTaskWorkspaceMode', newTaskWorkspaceMode)
provide('newTaskGitCloneUrl', newTaskGitCloneUrl)
provide('newTaskGitBranch', newTaskGitBranch)
provide('newTaskCloudProjects', newTaskCloudProjects)
provide('newTaskLocalWorkspaces', newTaskLocalWorkspaces)
provide('initialLoading', initialLoading)
provide('currentPhase', currentPhase)
// ChatPanel 据此压制「空会话」引导，避免中央错误卡下方再渲染假空态
provide('taskIndexError', indexError)

/**
 * 新建态（会话未创建）：选择器里的工作区/项目/模式是右侧边栏与文件 provider 的事实源。
 * TaskView 的 workspace/executionMode/projectKey 在新建态跟随 newTask* 三兄弟，
 * 真实会话的这三个值由 loadSession / enterNewTaskMode / syncChatState 拥有，互不越写。
 */
watch(
  [isNewTaskMode, newTaskMode, newTaskWorkspace, newTaskCloudProjectKey],
  () => {
    if (!isNewTaskMode.value) return
    // 作废上次新建态的 Tab 状态：占位键无会话 id 可依，不清会在「新建态 → 会话 →
    // 新建态」之间复活陈旧文件页签并保持激活，把居中 Composer 顶掉；切换工作区
    // 选择时同样要作废，否则会用新 provider 读旧工作区的路径
    resetNewTaskTabs()
    executionMode.value = newTaskMode.value
    workspace.value = newTaskMode.value === 'LOCAL' ? newTaskWorkspace.value : ''
    projectKey.value = newTaskMode.value === 'CLOUD' ? newTaskCloudProjectKey.value : ''
  },
  { immediate: true },
)

function syncChatState(state: {
  workspace?: string
  agentName?: string
  todos?: any[]
  contextWindow?: any
  sending?: boolean
  pendingApprovals?: any[]
}) {
  // 新建态 workspace 由上方 newTask* 回写 watch 拥有：ChatPanel 上报的是 useChat 的
  // 占位空串（首发前不赋值），不守卫会把用户刚选的工作区擦掉
  if (state.workspace !== undefined && !isNewTaskMode.value) workspace.value = state.workspace
  if (state.agentName !== undefined) agentName.value = state.agentName
  if (state.todos !== undefined) chatTodos.value = state.todos
  if (state.contextWindow !== undefined) chatContextWindow.value = state.contextWindow
  if (state.sending !== undefined) {
    chatSending.value = state.sending
  }
  if (state.pendingApprovals !== undefined) chatPendingApprovals.value = state.pendingApprovals
}

provide('syncChatState', syncChatState)

// ── 首启向导（首次成功体验）───────────────────────────────────────────────
const readinessStore = useReadinessStore()

/** 仅新用户（PENDING）可见：模型或 Agent 未配置时先看降级提示页，不弹向导。 */
const readinessPendingVisible = computed(() => {
  const r = readinessStore.readiness
  return readinessStore.loaded && r != null && r.onboarding === 'PENDING'
    && (r.modelsConfigured === 0 || r.agentsEnabled === 0)
})
const readinessPendingReason = computed<'models' | 'agents'>(() => {
  const r = readinessStore.readiness
  return r != null && r.modelsConfigured === 0 ? 'models' : 'agents'
})
const onboardingVisible = computed(() => {
  const r = readinessStore.readiness
  return readinessStore.loaded && r != null && r.onboarding === 'PENDING'
    && r.modelsConfigured > 0 && r.agentsEnabled > 0
})

/** 完成语义一旦成立不再出现（无重进入口）；存量用户（AUTO_DONE）由服务端判定，天然不弹。 */
async function handleOnboardingComplete(payload: { chosenAgentId: string | null; sampleText: string }) {
  try {
    await readinessStore.completeOnboarding({
      chosenAgentId: payload.chosenAgentId != null ? Number(payload.chosenAgentId) : null,
    })
  } catch {
    // 完成标记写失败：覆盖层保持显示（store 未翻转），用户可再点一次；不做预填避免重复插入
    return
  }
  await startSampleTask(payload)
}

async function handleOnboardingSkip() {
  try {
    await readinessStore.completeOnboarding({ skipped: true })
  } catch {
    // 忽略：跳过失败时覆盖层仍在，用户可再点一次跳过
  }
}

/** 向导结束后的起步路径：进新建态并预填示例文案（草稿机制 + 聚焦），发送仍由用户手点。 */
async function startSampleTask(payload: { chosenAgentId: string | null; sampleText: string }) {
  const text = payload.sampleText.trim()
  // 向导所选 Agent 必须落到 newTaskAgentId：首条消息发送以它为准（两条路径都要设，
  // 已在新建态时尤其如此——挂载时 enterNewTaskMode 已把它预置成默认 Agent）
  if (payload.chosenAgentId) {
    newTaskAgentId.value = payload.chosenAgentId
  }
  if (!isNewTaskMode.value) {
    // 先写草稿再进新建态：ChatInput 挂载时 restoreDraft('new') 自动带上
    if (text) {
      draftStore.setDraft('new', { html: `<p>${escapeHtml(text)}</p>`, text, files: [] })
    }
    await navigateToNewTask(payload.chosenAgentId ? { agentId: payload.chosenAgentId, executionMode: 'CLOUD' } : undefined)
    await nextTick()
  } else if (text) {
    // 已在新建态：编辑器已挂载且为空（覆盖层挡住了输入），直接程序化插入
    chatPrefillInput.value?.(text)
  }
  await nextTick()
  chatFocusInput.value?.()
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// Chat input registration for file tree context menu
// 按 tab 维度注册输入框 handle：主会话 key='chat'，边路任务 key=tabId（如 'side:123'）。
// CenterTabContainer 用 KeepAlive 缓存全部面板，主会话与各边路任务的 ChatInput 同时挂载，
// 若用单例覆盖式注册，后挂载的边路任务会把主会话 handle 顶掉，导致「添加到聊天」插错对话框。
interface ChatInputHandle {
  insertFileReference: (filePath: string) => void
  addReplyQuote: (text: string) => void
  insertFileRangeQuote: (quote: FileRangeQuotePayload) => void
}
const chatInputHandles = ref<Record<string, ChatInputHandle>>({})
function registerChatInput(key: string, handle: ChatInputHandle) {
  chatInputHandles.value = { ...chatInputHandles.value, [key]: handle }
}
function unregisterChatInput(key: string) {
  const next = { ...chatInputHandles.value }
  delete next[key]
  chatInputHandles.value = next
}
provide('registerChatInput', registerChatInput)
provide('unregisterChatInput', unregisterChatInput)
// 供聊天区深层组件（如文件变更面板右键菜单「添加到聊天」）复用，与右侧栏 add-file-to-chat 同一入口
provide('addFileToChat', handleAddFileToChat)
provide('addFileToSideChat', handleAddFileToSideChat)

function withChatInput(apply: (handle: ChatInputHandle) => void) {
  // 分屏 §8.4：先取焦点 Pane 激活 Tab 的 handle（同会话内非 chat Tab 已注册的旧语义不变）
  const handle = chatInputHandles.value[activeTabId.value]
  if (handle) {
    nextTick(() => apply(handle))
    return
  }
  // 兜底切到 chat 所属 Pane 的 'chat' handle：只在 chatPaneId 的 Pane 内切 Tab，
  // 且先 setActivePane（焦点跟过去，检查器 / TabBar 激活态一致）
  const chatPane = chatPaneId.value
  if (activePaneId.value !== chatPane) setActivePane(chatPane)
  activateTab('chat')
  nextTick(() => {
    const main = chatInputHandles.value['chat']
    if (main) apply(main)
  })
}

function handleAddFileToChat(filePath: string) {
  withChatInput(handle => handle.insertFileReference(filePath))
}

/** 等指定输入框挂上注册表。新开边路任务时 ChatInput 要等 Tab 切过去才 mount。 */
function waitForChatInputHandle(key: string, timeoutMs = 2000): Promise<ChatInputHandle | null> {
  const existing = chatInputHandles.value[key]
  if (existing) return Promise.resolve(existing)
  return new Promise((resolve) => {
    let settled = false
    const finish = (handle: ChatInputHandle | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      stop()
      resolve(handle)
    }
    const timer = window.setTimeout(() => finish(chatInputHandles.value[key] ?? null), timeoutMs)
    const stop = watch(
      () => chatInputHandles.value[key],
      (handle) => {
        if (handle) finish(handle)
      },
      { immediate: true },
    )
  })
}

async function handleAddFileToSideChat(filePath: string) {
  handleNewSideTask()
  await nextTick()
  const tabId = activeTabId.value
  if (!tabId.startsWith('side:')) return
  const handle = await waitForChatInputHandle(tabId)
  if (!handle) return
  // ChatInput 挂载时先注册再 restoreDraft；多等一拍，避免刚插入的 @ 被草稿恢复盖掉
  await nextTick()
  const live = chatInputHandles.value[tabId] ?? handle
  live.insertFileReference(filePath)
}

function quoteReplyToChat(text: string) {
  withChatInput(handle => handle.addReplyQuote(text))
}

function quoteFileRangeToChat(quote: FileRangeQuotePayload) {
  withChatInput(handle => handle.insertFileRangeQuote(quote))
}

provide('quoteReplyToChat', quoteReplyToChat)
provide('quoteFileRangeToChat', quoteFileRangeToChat)

// Center tabs
const activeSessionIdRef = computed(() => sessionStore.activeSessionId ?? '')
const { tabs, activeTab, activeTabId, allTabs, panes, activePaneId, chatPaneId, orientation, ratio, setActivePane, splitPane, moveTabToPane, collapseToPane, setSplitRatio, paneView, paneActiveTabId, openFileTab, openDeliveryFileTab, openDiffTab, closeTab, closeAllFileTabs, closeOtherTabs, reorderTab, closeRightTabs, activateTab, openSideTaskTab, setSideTaskFork, openSubagentTab, openTraceTab, openFileManagerTab, openBrowserLiveTab, openWorkspaceFileManagerTab, openGitTab, updateSideTaskTab, restoreSideTaskTabs, restoreSubagentTabs, restoreTraceTab, restoreActiveTab, applyPersistedPanes, applyWorkspacePathChange } = useCenterTabs(activeSessionIdRef)

// ===== 分屏布局接线（分屏方案 §5.2 / §6）=====

/** Pane 的 TabBar 视图投影（模板函数调用，响应性来自内部 sessionTabsMap ref 读取）。 */
function paneTabs(paneId: 'main' | 'secondary') {
  return paneView(paneId)
}

/** 槽位插槽参数是宽 string：收窄到 CenterPaneId（布局只发 'main'/'secondary'）。 */
function asPaneId(v: string): 'main' | 'secondary' {
  return v === 'secondary' ? 'secondary' : 'main'
}

/**
 * 分屏可用性（§6.2）：非安卓 Capacitor + 非新建态 + 至少两个不同 Tab + 非窄窗。
 * 流式不再禁分屏（2026-12-10 完全放开）：流式连续性不依赖面板实例（WS 单例直达
 * store / 订阅 owner 按会话固定 / 审批队列模块级），remount 只丢实例级 UI 状态。
 * 单 Pane 内容区四边缘落点据此开关；双 Pane 后移动不受此限（移动是收回手段）。
 */
const splitAvailable = computed(() => {
  if (isAndroidCapacitor()) return false
  if (isNewTaskMode.value) return false
  if (isMobileViewport.value) return false
  const chatExists = true // chat 隐式 Tab 恒存在
  return chatExists && allTabs.value.length >= 1
})

/** 单 Pane 边缘 drop → splitPane（§6.2；状态机内部校验源空 / 双 Pane 已满，失败静默）。 */
function onPaneSplit(payload: { tabId: string; edge: 'left' | 'right' | 'top' | 'bottom' }) {
  splitPane(payload.tabId, payload.edge)
}

/** 跨 Pane 移动（TabBar / 内容区落点共用）：状态机内部校验归属与 D19；页签级 drop 带中点锚点。 */
function onMoveToPane(payload: {
  tabId: string
  fromPaneId: 'main' | 'secondary'
  toPaneId: 'main' | 'secondary'
  targetTabId?: string
  place?: 'before' | 'after'
}) {
  moveTabToPane(payload)
}

/** 右键「移到另一屏」：等价 moveTabToPane 到另一 Pane（无锚点追加）。 */
function onMoveToOtherPane(tabId: string) {
  const from = panes.value.find(p => p.tabIds.includes(tabId)) || panes.value.find(p => p.id === chatPaneId.value)
  if (!from) return
  const to = panes.value.find(p => p.id !== from.id)
  if (!to) return
  moveTabToPane({ tabId, fromPaneId: from.id, toPaneId: to.id })
}

// ===== 分屏布局偏好持久化（D14 / §9.1：仅方向与比例，Tab 成员与顺序不持久化）=====

// BUG-N3：写路径不监听 [orientation, ratio] 状态投影——那会把会话切换 / 工厂初始化
//（horizontal/0.5）也当成用户操作，覆盖已保存偏好。写点已收敛到 useCenterTabs 的
// 用户操作出口：splitPane（落点方向 + 恢复的偏好比例）、setSplitRatio。
// 读路径在 useCenterTabs.splitPane：拆分时用上次偏好做比例初值（方向由落点 edge 决定，§6.2）。

// 窄窗降级（§9.2）：进入窄窗（≤768px / 安卓壳）自动收起为单 Pane，不自动恢复——
// 保留焦点 Pane 及其激活 Tab（BUG-5：写死 panes[0] 会把用户正在看的屏合并掉）。
// 阈值抖动（拖窗口边缘反复跨界）时第二次进入不重复合并（合并已在单 Pane 态 no-op）。
watch(isMobileViewport, (mobile) => {
  if (mobile && panes.value.length >= 2) collapseToPane(activePaneId.value)
})

// ===== 聊天 Pane 隔离（分屏方案 §7.1：MainChatPane 覆盖 pane 相关键，宿主持注册表）=====

/** pane 私有 phase 登记（§7.1）：currentPhase 只镜像焦点 Pane，后台 Pane 不打扰检查器。 */
const paneChatPhases: Record<CenterPaneId, TaskPhase> = reactive({ main: 'IDLE', secondary: 'IDLE' })
function reportPanePhase(paneId: CenterPaneId, phase: TaskPhase) {
  paneChatPhases[paneId] = phase
  if (activePaneId.value === paneId) currentPhase.value = phase
}
// 焦点切换时镜像源跟着切（含单 Pane 归一化后 main 唯一）
watch(activePaneId, (paneId) => {
  currentPhase.value = paneChatPhases[paneId] ?? 'IDLE'
})

/**
 * 主会话真实相位：跟随 chat 实际所属 Pane（chatPaneId），而非焦点 Pane。
 * 2026-12-10 修复：分屏后焦点切到另一屏（点非对话 Tab 或点内容区），焦点 Pane 没有
 * chat、私有 phase 恒为 IDLE——右侧边栏状态圆点与运行态随之假死（用户反馈「冻结」）。
 * 边栏在 chat 视角下展示的是主会话，其相位应取 chatPaneId 那一屏的 paneChatPhases。
 * currentPhase 的焦点镜像语义保留给其他消费方（输入框、StickyRoundQuestion 等）。
 */
const mainChatPhase = computed<TaskPhase>(() => paneChatPhases[chatPaneId.value] ?? 'IDLE')
/** Git 弃用提示跟主执行占用走，不跟已经写成终态、执行权还没释放的相位。 */
const mainSessionBusy = computed(() => isMainBusy({
  dispatch: sessionIdParam.value ? sessionStore.getSessionDispatch(sessionIdParam.value) : undefined,
  sending: chatSending.value,
  phase: mainChatPhase.value,
}))

/** chat focus / prefill handle 按 Pane 登记（§8.4 全局入口取 chatPaneId 的 handle）。 */
const paneChatHandles = ref<Record<CenterPaneId, { focus: () => void; prefill: (text: string) => void } | null>>({ main: null, secondary: null })
function registerPaneChatHandles(paneId: CenterPaneId, handles: { focus: () => void; prefill: (text: string) => void } | null) {
  paneChatHandles.value = { ...paneChatHandles.value, [paneId]: handles }
}
provide('paneChatRegistry', {
  reportPhase: reportPanePhase,
  registerHandles: registerPaneChatHandles,
  // BUG-1 焦点守卫：MainChatPane 的宿主 phase 采纳仅在本 Pane 是焦点时生效
  isFocused: (paneId: CenterPaneId) => activePaneId.value === paneId,
})

/**
 * 全局「聚焦 / 预填聊天输入框」通道（§8.4）：分屏后 ChatPanel 的 handle 写进
 * paneChatHandles（按 Pane 存），原单例 ref 不再有写入方。这里把旧 provide 键
 * 代理到 chatPaneId 的 handle——向导 / loadSession / 路由切换等全局入口无须感知 Pane。
 */
const chatFocusInput = computed<(() => void) | null>(() => paneChatHandles.value[chatPaneId.value]?.focus ?? null)
const chatPrefillInput = computed<((text: string) => void) | null>(() => paneChatHandles.value[chatPaneId.value]?.prefill ?? null)

// 浏览器直播 Tab 的本会话入口：ChatPanel / SideChatPanel 的 chip 直接调这里，
// 不再绕 hub 的 activeSessionId + router.push（用户点了 A 会话却看到 B 会话画面，
// 且 Tab 被写进旧会话）。Tab 归属当前会话（中心 Tab 区），画面绑 liveSessionId。
provide('openBrowserLive', (liveSessionId: number) => {
  openBrowserLiveTab(liveSessionId)
})

provide('openDeliveryFile', (delivery: SendDelivery) => {
  // 活引用（2026-11-20 §5.2）：先 resolve 成 workspace-download URL（含渲染期 token），
  // 再交给 useCenterTabs / createDeliveryFileProvider——中心 Tab 全链路无需感知 ref。
  // key 传稳定身份（形态 A 为 ref、形态 B/C 为 url）：页签 id 不能含 token，
  // 否则 token 轮换会开出重复页签、并把 token 写进 localStorage 的激活态记录。
  openDeliveryFileTab({
    url: resolveDeliveryUrlWithToken(delivery),
    filename: delivery.filename,
    key: deliveryKey(delivery),
    ...(delivery.mime != null ? { mime: delivery.mime } : {}),
    ...(delivery.bytes != null ? { bytes: delivery.bytes } : {}),
    ...(delivery.ref?.type === 'send-file' ? { fileId: delivery.ref.id } : {}),
  })
})

/** 文件管理器 / 文件树拖文件到中心 Tab 栏：去重 / 激活 / version 递增由 openFileTab 内建；跨工作区来源按其所属根路由 */
function handleWorkspaceFileDrop(entries: WorkspaceDragEntry[]) {
  for (const it of entries) openFileTab(it.path, it.path.split('/').pop() || it.path, it.workspaceRoot)
}

// ===== 中心页签键盘循环切换（Ctrl/Cmd+Alt+←/→）=====

/** 与 TopNav.vue:307 同款 3 行：输入焦点内不触发快捷键（口径一致性由 center-tab-efficiency.test.ts 锁定） */
function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

/** 在中心页签（含 chat）间循环切换，端点回绕；e.repeat 防长按连跳，激活 id 失效时 idx===-1 早退防取模漂移。 */
function handleTabCycleKeydown(e: KeyboardEvent) {
  if (e.repeat) return
  if (!(e.ctrlKey || e.metaKey) || !e.altKey) return
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  if (isTypingTarget(e.target)) return
  const idx = tabs.value.findIndex(t => t.id === activeTabId.value)
  if (idx === -1) return
  e.preventDefault()
  const delta = e.key === 'ArrowRight' ? 1 : -1
  const next = (idx + delta + tabs.value.length) % tabs.value.length
  activateTab(tabs.value[next].id)
}

/** 总览页签「用于新任务」：项目目录带 cloudProjectKey（下拉/复用链路同形态），临时 / 其他目录直接预填路径 */
function handleUseForNewTask(entry: WorkspaceOverviewEntry) {
  if (entry.kind === 'project') {
    void navigateToNewTask({ executionMode: 'CLOUD', workspace: entry.path, reuseWorkspace: true, cloudProjectKey: entry.name })
    return
  }
  void navigateToNewTask({ executionMode: 'CLOUD', workspace: entry.path, reuseWorkspace: true })
}

/**
 * 项目列表就绪后的默认选中（2026-12-05 §5.6）：上次使用的项目命中列表 → existing；
 * 否则（无上次项目 / 项目已删除 / 无任何项目）回落「不关联项目（临时工作区）」，
 * 不再默认落在会静默复用的「新建项目」上。显式预填工作区（总览复用/通道沿用）不参与。
 */
function applyCloudProjectDefaults(projects: CloudProject[], carriedKey: string) {
  if (newTaskWorkspace.value) return
  const sharedId = sharedWorkspaceIdFromOptionValue(carriedKey)
  if (sharedId != null && projects.some(p => p.kind === 'shared' && p.sharedWorkspaceId === sharedId)) {
    newTaskMode.value = 'CLOUD'
    executionMode.value = 'CLOUD'
    newTaskWorkspaceMode.value = 'existing'
    newTaskCloudProjectKey.value = `shared:${sharedId}`
  } else if (carriedKey && projects.some(p => p.name === carriedKey && p.kind !== 'channel' && p.kind !== 'shared')) {
    newTaskWorkspaceMode.value = 'existing'
    newTaskCloudProjectKey.value = carriedKey
  } else {
    newTaskWorkspaceMode.value = 'new'
    newTaskCloudProjectKey.value = ''
  }
}

/** 新建任务下拉富化：overview 按 path 合并大小 / 会话数 / 最近使用到 cloud-projects 条目（仅 kind='project' 有对应目录）。 */
async function enrichCloudProjectsWithOverview(generation: number) {
  try {
    const result = await fetchWorkspaceOverview()
    if (generation !== newTaskModeGeneration) return
    const byPath = new Map(result.entries.map(e => [e.path, e]))
    newTaskCloudProjects.value = (newTaskCloudProjects.value ?? []).map(p => {
      const info = byPath.get(p.path)
      if (info == null) return p
      return { ...p, sizeBytes: info.sizeBytes, totalSessions: info.totalSessions, activeSessions: info.activeSessions, archivedSessions: info.archivedSessions, lastUsedAt: info.lastUsedAt }
    })
  } catch { /* 静默回落纯目录名 */ }
}

// Derived state
const sessionId = computed(() => sessionIdParam.value)
const todos = computed(() => chatTodos.value)
const contextWindow = computed(() => chatContextWindow.value)
const sideTasks = computed(() => sessionStore.getSideTasks(activeSessionIdRef.value || ''))
// 子代理列表：聚合主会话 + 各边路任务名下的子代理。
// 边路任务触发的子代理挂在其会话名下，若只取主会话则右侧边栏看不到。
const subagents = computed(() => {
  const active = activeSessionIdRef.value || ''
  if (!active) return []
  const scopeIds = [active, ...sessionStore.getSideTasks(active).map(s => String(s.id))]
  const seen = new Set<number>()
  const result: SubagentItem[] = []
  for (const sid of scopeIds) {
    for (const sa of sessionStore.getSubagents(sid)) {
      if (seen.has(sa.id)) continue
      seen.add(sa.id)
      result.push(sa)
    }
  }
  return result
})

const sessionIdForTabs = computed(() => sessionId.value || sessionIdParam.value || '')

/**
 * 右侧边栏展示对象：由当前中心 Tab 归属解析得出（utils/inspector-target.ts）。
 * 边路 / 子代理 / 轨迹 Tab 各自展示自己那个会话；文件 / Diff / 文件管理是浏览工具，
 * 无独立会话，保持主会话视角。轨迹 Tab 此前不参与判定，导致从边路任务点开运行轨迹后
 * 边栏悄悄退回主会话，排查时看到的是另一个会话的信息。
 */
const inspectorTarget = computed<InspectorTarget>(() => resolveInspectorTarget(activeTab.value, {
  mainSessionId: sessionIdForTabs.value,
  sideTasks: sideTasks.value,
  subagents: subagents.value,
}))
const inspectorViewType = computed<InspectorViewType>(() => inspectorTarget.value.viewType)
const inspectorSessionId = computed(() => inspectorTarget.value.sessionId)
/** 子会话数字 id：边路任务 / 子代理 Tab 与对应轨迹 Tab 下非空，主会话与占位态为 null */
const inspectorSubSessionId = computed(() => inspectorTarget.value.subSessionId)

const sessionTitle = computed(() => {
  const session = sessionStore.activeSession
  return session?.summary || session?.title || agentName.value || '新任务'
})

// 右侧边栏标题：子会话优先取列表缓存 title，缺失回退主会话标题
const inspectorTitle = computed(() => {
  const sid = inspectorSubSessionId.value
  if (sid != null) {
    if (inspectorViewType.value === 'side_task') {
      const item = sideTasks.value.find(t => t.id === sid)
      if (item?.title) return item.title
    } else if (inspectorViewType.value === 'subagent') {
      const item = subagents.value.find(sa => sa.id === sid)
      if (item?.title) return item.title
    }
  }
  return sessionTitle.value
})

// 右侧边栏状态：子会话优先取 phase 缓存（WS 实时），缺失回退主会话 phase。
// chat 视角取 mainChatPhase（chatPaneId 那一屏的真实相位）：焦点 Pane 换屏时
// currentPhase 会被非 chat 屏的 IDLE 镜像盖掉，边栏跟着假死（2026-12-10 修复）。
const inspectorPhase = computed<TaskPhase>(() => {
  if (inspectorViewType.value === 'chat') return mainChatPhase.value
  const sid = inspectorSubSessionId.value
  if (sid == null) return mainChatPhase.value
  const phase = sessionStore.getSessionPhase(String(sid))
  if (phase) return phase
  if (inspectorViewType.value === 'side_task') {
    const item = sideTasks.value.find(t => t.id === sid)
    if (item?.phase) return item.phase
  } else {
    const item = subagents.value.find(sa => sa.id === sid)
    if (item?.phase) return item.phase
  }
  return mainChatPhase.value
})

// 右侧边栏进度：子会话取对应会话 todos，缺失回退主会话
const inspectorTodos = computed(() => {
  if (inspectorViewType.value === 'chat') return todos.value
  const sid = inspectorSubSessionId.value
  if (sid == null) return todos.value
  return sessionStore.getTodos(String(sid))
})

// 右侧边栏上下文：子会话取对应会话 context_window，缺失回退主会话。
// 子代理例外：缺失时不回退——只读徽标展示的是它自己的占用，拿主会话水位冒充会误报。
const inspectorContextWindow = computed(() => {
  if (inspectorViewType.value === 'chat') return contextWindow.value
  const sid = inspectorSubSessionId.value
  if (sid == null) return contextWindow.value
  const own = sessionStore.getContextWindow(String(sid)) ?? null
  if (own) return own
  return inspectorViewType.value === 'subagent' ? null : contextWindow.value
})

// 右侧边栏智能体：边路任务展示自己的绑定，主会话与子代理视图仍用主会话的。
// 子代理不提供切换，这里不改它的展示来源。
const inspectorAgentId = computed(() => {
  if (isNewTaskMode.value) return newTaskAgentId.value
  if (inspectorViewType.value === 'side_task') {
    const sid = inspectorSubSessionId.value
    const item = sid != null ? sideTasks.value.find(t => t.id === sid) : undefined
    return item?.agentId || null
  }
  return agentId.value || null
})
const inspectorAgentName = computed(() => {
  if (isNewTaskMode.value) {
    const id = newTaskAgentId.value
    if (!id) return ''
    return agentStore.getAgentById(id)?.name || ''
  }
  if (inspectorViewType.value === 'side_task') {
    const sid = inspectorSubSessionId.value
    const item = sid != null ? sideTasks.value.find(t => t.id === sid) : undefined
    return item?.agentName || ''
  }
  return agentName.value
})

/**
 * 子会话元数据补拉：
 * - 成功才记账（fetchedInspector*），失败允许下次切入时重试；
 * - pendingInspector* 用 Map<sid, Promise>，pending 期间重入复用同一请求；
 * - 请求失败时若用户仍停留在此子会话，受控自动重试一次（autoRetried* 防循环）；
 * - meta 与 todos 相互独立，单接口失败不阻断另一个。
 * 请求前由调用方固定 viewType 与 parentId，响应写缓存不依赖当时的响应式状态。
 */
const fetchedInspectorMeta = new Set<string>()
const fetchedInspectorTodos = new Set<string>()
const pendingInspectorMeta = new Map<string, Promise<void>>()
const pendingInspectorTodos = new Map<string, Promise<void>>()
const autoRetriedMeta = new Set<string>()
const autoRetriedTodos = new Set<string>()
/** 组件卸载后置 true：重试 sleep 返回后不再发起请求 */
let disposed = false

function ensureInspectorMeta(sid: string, viewType: 'side_task' | 'subagent', parentId: string): Promise<void> {
  if (fetchedInspectorMeta.has(sid)) return Promise.resolve()
  const existing = pendingInspectorMeta.get(sid)
  if (existing) return existing
  const p = (async () => {
    try {
      const { data: meta } = await api.get(`/sessions/${sid}`)
      // 补拉可能读到执行启动前的旧 phase（IDLE）：WS 已登记实时 phase 时不得回退，
      // 否则刚开始运行的边路任务/子代理会被打回空闲态（徽标与圆点一起消失）。
      const effectivePhase = meta?.phase
        ? sessionStore.applySnapshotPhase(String(sid), meta.phase, meta?.sessionType)
        : undefined
      // 补拉上下文占用：context_window 事件仅在该会话执行期间经 WS 推送，
      // 页面刷新或会话已停止后 store 缓存缺失，会回退显示主会话上下文。
      // 仅当无实时缓存时写入，避免覆盖执行中的实时值。
      const persisted = persistedContextWindow(meta?.contextTokens, meta?.contextManifest)
      if (persisted && !sessionStore.getContextWindow(sid)) {
        sessionStore.setContextWindow(sid, persisted)
      }
      const num = Number(sid)
      if (viewType === 'side_task') {
        const cur = sessionStore.getSideTasks(parentId).find(t => t.id === num)
        if ((meta?.title && !cur?.title) || meta?.modelId != null) {
          sessionStore.updateSideTaskTitle(
            parentId,
            num,
            meta.title || cur?.title || '任务',
            meta.modelId
          )
        }
        if (meta?.agentId != null) {
          // 列表上已是另一个 id：请求在途时用户换过智能体，迟到的详情不能盖回去。
          // 列表上没有绑定：进设置再回来时整表替换会把 agentId 丢掉，详情仍要写回。
          const incomingAgentId = String(meta.agentId)
          const agentNow = sessionStore.getSideTasks(parentId).find(t => t.id === num)?.agentId
          if (shouldApplyFetchedSideTaskAgent(agentNow, incomingAgentId)) {
            sessionStore.updateSideTaskAgent(
              num,
              incomingAgentId,
              typeof meta.agentName === 'string' ? meta.agentName : undefined,
            )
          }
        }
      } else {
        sessionStore.updateSubagentMeta(num, {
          title: meta?.title,
          // 实时 phase 已登记时保留实时值，不回退补拉旧值
          phase: effectivePhase ?? meta?.phase,
          modelId: meta?.modelId,
        })
      }
      fetchedInspectorMeta.add(sid)
    } catch (e) {
      console.warn(`[inspector] Failed to fetch meta for sub-session ${sid}:`, e)
      pendingInspectorMeta.delete(sid)
      // inspectorSessionId === sid 已保证当前展示对象仍是该子会话（chat 时为主会话 id，不可能相等）
      if (!autoRetriedMeta.has(sid) && inspectorSessionId.value === sid) {
        autoRetriedMeta.add(sid)
        await new Promise(resolve => setTimeout(resolve, 600))
        if (disposed) return
        if (inspectorSessionId.value === sid) {
          await ensureInspectorMeta(sid, viewType, parentId)
        }
      }
    } finally {
      pendingInspectorMeta.delete(sid)
    }
  })()
  pendingInspectorMeta.set(sid, p)
  return p
}

function ensureInspectorTodos(sid: string): Promise<void> {
  if (fetchedInspectorTodos.has(sid)) return Promise.resolve()
  const existing = pendingInspectorTodos.get(sid)
  if (existing) return existing
  const p = (async () => {
    try {
      const { data } = await api.get(`/sessions/${sid}/todos`)
      if (Array.isArray(data)) sessionStore.setTodos(sid, data)
      fetchedInspectorTodos.add(sid)
    } catch (e) {
      console.warn(`[inspector] Failed to fetch todos for sub-session ${sid}:`, e)
      pendingInspectorTodos.delete(sid)
      if (!autoRetriedTodos.has(sid) && inspectorSessionId.value === sid) {
        autoRetriedTodos.add(sid)
        await new Promise(resolve => setTimeout(resolve, 600))
        if (disposed) return
        if (inspectorSessionId.value === sid) {
          await ensureInspectorTodos(sid)
        }
      }
    } finally {
      pendingInspectorTodos.delete(sid)
    }
  })()
  pendingInspectorTodos.set(sid, p)
  return p
}

watch(inspectorSessionId, (sid) => {
  const viewType = inspectorViewType.value
  if (viewType === 'chat') return
  if (!sid || sid === String(sessionIdForTabs.value)) return
  // 固定本次请求的上下文，防止 await 期间用户切换 Tab / 主会话导致写错缓存
  const parentId = activeSessionIdRef.value || ''
  void ensureInspectorMeta(sid, viewType, parentId)
  void ensureInspectorTodos(sid)
}, { immediate: true })

const { deviceId: currentDeviceId, resolved: deviceResolved } = useCurrentDevice()
// LOCAL 会话且当前端非执行端设备（浏览器 / 移动端，或双机互看）时走服务端 WS 代理浏览
// 执行端设备上的真实文件；执行端本机 / 未绑定存量会话为 null（直连 IPC，技术方案 2026-11-17 D6）。
// electronAPI 缺失时 getLocalDeviceInfo 恒为 null → currentDeviceId 为 null → 只要有绑定就走代理。
const localProxySessionId = computed<string | null>(() => {
  if (executionMode.value !== 'LOCAL') return null
  const sid = activeSessionIdRef.value
  const targetDeviceId = sessionStore.activeSession?.targetDeviceId ?? null
  if (!sid || !targetDeviceId) return null
  return currentDeviceId.value !== targetDeviceId ? sid : null
})
const fileProvider = useWorkspaceFileProvider(executionMode, workspace, activeSessionIdRef, projectKey, localProxySessionId)
const gitProvider = useWorkspaceGitProvider(executionMode, workspace, activeSessionIdRef, localProxySessionId, deviceResolved)
provide('fileProvider', fileProvider)

// Terminal

// Ctrl+` 终端快捷键已移至 TopNav 常驻注册

// Handle side_session_created window event (from useStreamWS)
function handleSideSessionCreated(e: Event) {
  const detail = (e as CustomEvent).detail
  if (!detail || !detail.sideSessionId) return

  const title = detail.title || '任务'
  const evtParent = detail.parentSessionId != null ? String(detail.parentSessionId) : ''
  // 占位 Tab 精确匹配：按预置来源会话对齐事件键（边路来源创建时事件键是边路会话 id）。
  // 无预置来源的旧占位只认当前主会话的事件，防止已切到别的主会话时错配占位。
  const placeholder = tabs.value.find((t) => {
    if (t.type !== 'side_task') return false
    if (t.sideSessionId != null && t.sideSessionId > 0) return false
    if (t.sourceSessionId != null) return evtParent !== '' && String(t.sourceSessionId) === evtParent
    return evtParent === String(activeSessionIdRef.value || '')
  })
  if (placeholder) {
    updateSideTaskTab(placeholder.id, detail.sideSessionId, title)
  }

  // 回写边路缓存一律用主会话缓存键（递归平铺口径）：事件键在边路来源创建时是
  // 边路会话 id，直接写入会落进主会话口径永远读不到的死缓存槽。
  // 仅当事件属于当前主会话的树（来源即主会话，或占位在本视图匹配成功）时才回写，
  // 其余情况（创建期间已切走）交给树信号触发的 refreshSideTasks 收敛。
  const mainKey = String(activeSessionIdRef.value || '')
  const belongsToCurrentTree = evtParent === mainKey || placeholder != null
  if (mainKey && belongsToCurrentTree) {
    // 服务端复制的是来源会话当时的智能体。来源是主会话用主会话的，来源是边路则用那一条的。
    const sourceIsMain = evtParent === mainKey
    const sourceSide = sourceIsMain ? undefined : sessionStore.getSideTasks(mainKey).find(t => String(t.id) === evtParent)
    const sourceAgentId = sourceIsMain ? (agentId.value || undefined) : sourceSide?.agentId
    sessionStore.addSideTask(mainKey, {
      id: detail.sideSessionId,
      title: title || detail.title || '任务',
      phase: 'RUNNING',
      createdAt: new Date().toISOString(),
      ...(sourceAgentId ? { agentId: sourceAgentId, agentName: sourceIsMain ? (agentName.value || undefined) : sourceSide?.agentName } : {}),
    })
  }
}

// Ctrl+` 终端快捷键已移至 TopNav 常驻注册（TopNav tooltip 对所有页面可见），
// 注册在 TaskView 作用域时切到 Settings 后快捷键失效，与提示文案不一致

onMounted(() => {
  window.addEventListener('side_session_created', handleSideSessionCreated)
  window.addEventListener('subagent_session_created', handleSubagentSessionCreated)
  window.addEventListener('focus', handleWindowFocus)
})

// 画中画双击放大（2026-12-07）：改由 App.vue 直接走模块级 openBrowserLiveTabFor，
// 不再经 CustomEvent 中转——监听挂在 TaskView 上、随路由共存亡，路由切换途中派发会丢。

function handleSubagentSessionCreated(e: Event) {
  const detail = (e as CustomEvent).detail
  if (!detail || !detail.childSessionId) return

  const parentId = String(detail.parentSessionId || activeSessionIdRef.value || '')
  const childId = String(detail.childSessionId)
  const title = detail.title || '子代理'
  if (parentId) {
    sessionStore.addSubagent(parentId, {
      id: detail.childSessionId,
      title,
      phase: 'RUNNING',
      createdAt: new Date().toISOString(),
      agentType: detail.agentType || undefined,
      taskDescription: detail.task || undefined,
    })
  }
  if (detail.toolCallId) {
    sessionStore.bindDelegateToolCall(String(detail.toolCallId), detail.childSessionId)
  }
  // 预置 USER 任务消息，避免用户稍后点开 Tab 时首包流式到达前空白
  if (detail.task && sessionStore.getMessages(childId).length === 0) {
    sessionStore.addUserMessage(childId, {
      id: `subagent-user-${detail.childSessionId}`,
      role: 'user',
      content: String(detail.task),
      createdAt: nowDateTime(),
    })
  }
  // 不自动打开、也不切换到子代理 Tab。主会话或边路任务触发 spawn_subagent 时留在当前页；
  // 侧栏列表已由 addSubagent 更新，用户从检查器、工具卡片或完成通知再打开。
}

// Open file from TaskInspector's file tree
function handleOpenFile(payload: { path: string; title: string; workspaceRoot?: string }) {
  openFileTab(payload.path, payload.title, payload.workspaceRoot)
}

/** 右侧边栏实例：文件管理器写操作后刷新文件树、定位目标路径；Git 管理器变更后重读摘要 */
interface TaskInspectorInstance {
  revealInFileTree(relPath: string): Promise<void>
  refreshFileTree(): void
  refreshGitStatus(): void
}
const inspectorRef = ref<TaskInspectorInstance | null>(null)

/** 点右侧智能体信息切换：确认后下一轮生效，聊天留在当前会话。边路任务只改这一条。 */
async function handleAgentSwitch(nextAgentId: string) {
  if (inspectorViewType.value === 'side_task') {
    await switchSideTaskAgent(nextAgentId)
    return
  }
  if (inspectorViewType.value !== 'chat') return
  const session = sessionStore.activeSession
  if (!session || String(session.agentId) === String(nextAgentId)) return
  const agent = agentStore.agents.find(a => String(a.id) === String(nextAgentId))
  const modelNote = session.modelId != null
    ? '会话已显式选择模型，切换后模型保持不变'
    : '会话未显式选模型，切换后自动跟随新智能体的默认模型'
  try {
    await confirmAgentSwitch(
      `确认切换到智能体「${agent?.name ?? nextAgentId}」？`,
      [modelNote, 'Skill / MCP / 经验库 / 子代理预设自下一轮起按新智能体配置，会话级审批放行规则保留。'],
    )
  } catch {
    return
  }
  try {
    await sessionStore.updateSessionAgent(String(session.id), Number(nextAgentId))
    const updated = sessionStore.activeSession
    if (updated?.agentId) agentId.value = String(updated.agentId)
    if (updated?.agentName) agentName.value = updated.agentName
    ElMessage.success(`已切换到「${agent?.name ?? nextAgentId}」，下一轮生效`)
  } catch {
    ElMessage.error('智能体切换失败，请重试')
  }
}

async function switchSideTaskAgent(nextAgentId: string) {
  const sid = inspectorSubSessionId.value
  if (sid == null) return
  const item = sideTasks.value.find(t => t.id === sid)
  if (item?.agentId && String(item.agentId) === String(nextAgentId)) return
  const agent = agentStore.agents.find(a => String(a.id) === String(nextAgentId))
  const modelNote = item?.modelId != null
    ? '这条边路任务已显式选择模型，切换后模型保持不变'
    : '这条边路任务若已显式选择模型，切换后保持不变；否则跟随新智能体的默认模型'
  try {
    await confirmAgentSwitch(
      `确认把当前边路任务切换到智能体「${agent?.name ?? nextAgentId}」？`,
      [
        '只影响这一条边路任务，下一轮生效。主会话和其他边路任务不变。',
        modelNote,
        'Skill / MCP / 经验库 / 子代理预设自下一轮起按新智能体配置，这条边路任务的审批放行规则保留。',
      ],
    )
  } catch {
    return
  }
  try {
    await sessionStore.updateSessionAgent(String(sid), Number(nextAgentId))
    const updated = sessionStore.getSessionEntity(String(sid))
    sessionStore.updateSideTaskAgent(
      sid,
      String(updated?.agentId ?? nextAgentId),
      updated?.agentName ?? agent?.name,
    )
    ElMessage.success(`这条边路任务已切换到「${agent?.name ?? nextAgentId}」，下一轮生效`)
  } catch {
    ElMessage.error('智能体切换失败，请重试')
  }
}

function confirmAgentSwitch(title: string, notes: string[]) {
  return ElMessageBox.confirm(
    h('div', { class: 'agent-switch-confirm' }, [
      h('p', { style: 'margin: 0 0 8px' }, title),
      ...notes.map((note, index) => h('p', {
        style: index === notes.length - 1
          ? 'margin: 0; color: var(--aw-ink-muted-80); font-size: 13px'
          : 'margin: 0 0 4px; color: var(--aw-ink-muted-80); font-size: 13px',
      }, note)),
    ]),
    '切换智能体',
    { confirmButtonText: '切换', cancelButtonText: '取消', type: 'warning' },
  )
}

function refreshFileTree() {
  inspectorRef.value?.refreshFileTree()
}

/** Git 管理器切换分支 / 提交 / 拉取等之后，检查器工作区摘要与变更清单重读当前 HEAD。 */
function refreshInspectorGit() {
  inspectorRef.value?.refreshGitStatus()
}

function revealInFileTree(relPath: string) {
  void inspectorRef.value?.revealInFileTree(relPath)
}

async function handleOpenGitDiff(file: GitChangedFile, repoPath?: string) {
  const provider = gitProvider.value
  if (!provider) return
  // 暂存 / 未暂存分区的 diff 口径不同：staged 取 HEAD → index，unstaged 取 index → 工作区。
  // 降级（旧端）会忽略这个额外参数，行为等价旧口径，因此总是按 file.staged 显式传。
  const scope: 'staged' | 'unstaged' = file.staged === true ? 'staged' : 'unstaged'
  const diff = await provider.getFileDiff(file.path, repoPath, scope)
  const change: FileChange = {
    path: diff.path,
    type: diff.changeType,
    linesAdded: file.insertions ?? 0,
    linesDeleted: file.deletions ?? 0,
    diffMode: diff.binary || diff.unavailableReason ? 'UNSUPPORTED' : 'SNAPSHOT',
    beforeContent: diff.beforeContent,
    afterContent: diff.afterContent,
    diffUnavailableReason: diff.unavailableReason
      || (diff.truncated ? '内容已截断，仅显示部分文本' : undefined),
  }
  const fileName = diff.path.split(/[/\\]/).pop() || diff.path
  // 暂存 / 未暂存各自独立 Tab（前缀隔离），标题带「已暂存」区分同一文件的两份 diff
  const titleSuffix = scope === 'staged' ? '(Git · 已暂存)' : '(Git)'
  const idPrefix = scope === 'staged' ? 'git-staged-diff:' : undefined
  if (repoPath) {
    // 多仓库模式：path 带仓库前缀，保证 diff tab id / 展示唯一，避免同名文件冲突
    change.path = `${repoPath}/${diff.path}`
    openDiffTab(change, `${repoPath} · ${fileName} ${titleSuffix}`, { source: 'git', idPrefix })
  } else {
    openDiffTab(change, `${fileName} ${titleSuffix}`, { source: 'git', idPrefix })
  }
}

/**
 * 历史视图的提交 diff：拉该提交对单文件的前后内容，落到独立 id 前缀的 diff Tab。
 * idPrefix 用 `git-commit-diff:<hash>:`：与工作区变更的 `git-diff:<path>` 隔离，
 * 不同提交的同路径文件也互不覆盖（技术方案 §5.1 P2 硬前置）。
 */
async function handleOpenCommitDiff(payload: { hash: string; file: GitChangedFile; repoPath?: string }) {
  const provider = gitProvider.value
  if (!provider) return
  let diff
  try {
    // 改名提交的 before 取自父提交的旧路径：不传会把改名显示成「整份新增」
    // （与同屏「改名」徽章矛盾）。只对 RENAMED 传 oldPath——复制文件的 before 本就是空
    const oldPath = payload.file.changeType === 'RENAMED' ? payload.file.oldPath : undefined
    diff = await provider.getCommitFileDiff(payload.hash, payload.file.path, payload.repoPath, oldPath)
  } catch (e: any) {
    ElMessage.error(e?.message || '读取提交文件内容失败')
    return
  }
  const change: FileChange = {
    path: diff.path,
    type: diff.changeType,
    linesAdded: payload.file.insertions ?? 0,
    linesDeleted: payload.file.deletions ?? 0,
    diffMode: diff.binary || diff.unavailableReason ? 'UNSUPPORTED' : 'SNAPSHOT',
    beforeContent: diff.beforeContent,
    afterContent: diff.afterContent,
    diffUnavailableReason: diff.unavailableReason
      || (diff.truncated ? '内容已截断，仅显示部分文本' : undefined),
  }
  const fileName = diff.path.split(/[/\\]/).pop() || diff.path
  const shortHash = payload.hash.slice(0, 7)
  const idPrefix = `git-commit-diff:${payload.hash}:`
  if (payload.repoPath) {
    change.path = `${payload.repoPath}/${diff.path}`
    openDiffTab(change, `${shortHash} · ${payload.repoPath} · ${fileName} (Git)`, { source: 'git', idPrefix })
  } else {
    openDiffTab(change, `${shortHash} · ${fileName} (Git)`, { source: 'git', idPrefix })
  }
}

/**
 * 分支对比的单文件 diff：内容由 provider 按「base → target」两点语义取（before 取
 * base 侧、after 取 target 侧，与文件清单同源同向），落到独立 id 前缀的 diff Tab。
 * idPrefix 用 `git-branch-diff:<base>-><target>:`：与工作区变更 `git-diff:` / 提交
 * `git-commit-diff:` 隔离，交换基准与目标后也不会互相覆盖。
 */
async function handleOpenBranchDiff(payload: { base: string; target: string; file: GitChangedFile; repoPath?: string }) {
  const provider = gitProvider.value
  if (!provider) return
  let diff
  try {
    // 改名行的 before 取 base 侧旧路径：不传会把改名显示成「整份新增」
    const oldPath = payload.file.changeType === 'RENAMED' ? payload.file.oldPath : undefined
    diff = await provider.compareBranchFileDiff(payload.base, payload.target, payload.file.path, payload.repoPath, oldPath)
  } catch (e: any) {
    ElMessage.error(e?.message || '读取分支对比文件内容失败')
    return
  }
  const change: FileChange = {
    path: diff.path,
    type: diff.changeType,
    linesAdded: payload.file.insertions ?? 0,
    linesDeleted: payload.file.deletions ?? 0,
    diffMode: diff.binary || diff.unavailableReason ? 'UNSUPPORTED' : 'SNAPSHOT',
    beforeContent: diff.beforeContent,
    afterContent: diff.afterContent,
    diffUnavailableReason: diff.unavailableReason
      || (diff.truncated ? '内容已截断，仅显示部分文本' : undefined),
  }
  const fileName = diff.path.split(/[/\\]/).pop() || diff.path
  const rangeLabel = `${payload.base} → ${payload.target}`
  const idPrefix = `git-branch-diff:${payload.base}->${payload.target}:`
  if (payload.repoPath) {
    change.path = `${payload.repoPath}/${diff.path}`
    openDiffTab(change, `${rangeLabel} · ${payload.repoPath} · ${fileName} (Git)`, { source: 'git', idPrefix })
  } else {
    openDiffTab(change, `${rangeLabel} · ${fileName} (Git)`, { source: 'git', idPrefix })
  }
}

function handleTodoUpdate() {
  // ChatPanel handles todo updates internally via useChat
}

function handleRename(title: string) {
  // 右侧边栏重命名按当前展示对象分流：边路任务走独立 PATCH；子代理只读（双保险不处理）
  const subSessionId = inspectorSubSessionId.value
  if (inspectorViewType.value === 'side_task') {
    if (subSessionId != null) {
      void handleEditSideTaskTitle({ sideSessionId: subSessionId, title })
    }
    return
  }
  if (inspectorViewType.value === 'subagent') return
  if (sessionStore.activeSessionId) {
    sessionStore.renameSession(sessionStore.activeSessionId, title)
  }
}

function handleOpenSideTask(payload: { sideSessionId: number; title: string }) {
  openSideTaskTab(payload.sideSessionId, payload.title)
}

function handleOpenSubagent(payload: { childSessionId: number; title: string }) {
  openSubagentTab(payload.childSessionId, payload.title)
}

/**
 * 打开轨迹 Tab：主会话用单例 'trace'，边路 / 子代理会话按 'trace:{sid}' 另开一个，
 * 标题带来源任务名，避免 Tab 条上两个「轨迹」分不清。stateKeySid 显式传主会话 id，
 * 不依赖 currentSessionId 的 watch 同步时机。
 */
function handleOpenTrace(traceSessionId?: string) {
  const key = sessionIdForTabs.value
  if (!key) return
  const traceSid = traceSessionId || key
  openTraceTab(traceSid, {
    stateKeySid: key,
    title: traceSid === key ? undefined : `轨迹 · ${inspectorTitle.value}`,
  })
}

provide('openSubagent', (payload: { childSessionId: number; title?: string }) => {
  openSubagentTab(payload.childSessionId, payload.title || '子代理')
})

async function handleEditSideTaskTitle(payload: { sideSessionId: number; title: string }) {
  // 请求前固定父会话 ID：PATCH 返回时可能已切换主会话，需用发起时的父会话更新缓存
  const parentSessionId = activeSessionIdRef.value || ''
  try {
    const { data } = await api.patch(`/sessions/${payload.sideSessionId}`, { title: payload.title })
    if (data) {
      const newTitle = data.summary || data.title || payload.title
      sessionStore.updateSideTaskTitle(parentSessionId, payload.sideSessionId, newTitle)
      // 标签状态基于当前主会话的 useCenterTabs 单例：仅当仍停留原父会话时才更新，避免改到别的会话
      if (parentSessionId && parentSessionId === activeSessionIdRef.value) {
        updateSideTaskTab('side:' + payload.sideSessionId, payload.sideSessionId, newTitle)
      }
    }
  } catch (e) {
    console.warn('[side-task] Failed to rename side task:', e)
    ElMessage.error('重命名失败，请稍后重试')
  }
}

async function handleDeleteSideTask(sideSessionId: number) {
  // 同样固定父会话 ID，避免删除返回时已切换主会话导致用错 ID 移除缓存
  const parentSessionId = activeSessionIdRef.value || ''
  try {
    await ElMessageBox.confirm('删除后该边路任务的会话记录将删除且不可恢复；其下层边路任务将从树中移除显示（数据保留）。确认删除？', '删除边路任务', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning'
    })
  } catch {
    return
  }
  try {
    await api.delete(`/sessions/${sideSessionId}`)
  } catch (e) {
    // API 失败不动本地状态：否则 UI 已移除、刷新后任务「复活」
    console.warn('[side-task] Failed to delete side task:', e)
    ElMessage.error('删除失败，请稍后重试')
    return
  }
  const tab = tabs.value.find(t =>
    t.type === 'side_task' && (t.sideSessionId === sideSessionId || t.id === 'side:' + sideSessionId)
  )
  if (tab) {
    closeTab(tab.id)
    draftStore.clearDraftAndMark(tab.id)
    if (sideSessionId > 0) draftStore.clearDraftAndMark(`side:${sideSessionId}`)
  }
  sessionStore.removeSideTask(parentSessionId, sideSessionId)
  // 递归口径下被删任务的深层后代成为孤儿（仍残留在平铺缓存里），按服务端为准整体刷新剔除
  if (parentSessionId) {
    void sessionStore.refreshSideTasks(parentSessionId)
  }
}

async function handlePromoteSideTask(sideSessionId: number) {
  const parentSessionId = activeSessionIdRef.value || ''
  try {
    await ElMessageBox.confirm(
      '升级后会创建一个新的主会话，并从当前主会话的边路任务列表中移除该边路任务。是否继续？',
      '升级为主会话',
      { confirmButtonText: '升级', cancelButtonText: '取消', type: 'info' }
    )
  } catch {
    return
  }
  try {
    const { data } = await api.post(`/sessions/${sideSessionId}/promote-side-task`)
    const tab = tabs.value.find(t =>
      t.type === 'side_task' && (t.sideSessionId === sideSessionId || t.id === 'side:' + sideSessionId)
    )
    if (tab) {
      closeTab(tab.id)
      draftStore.clearDraftAndMark(tab.id)
      if (sideSessionId > 0) draftStore.clearDraftAndMark(`side:${sideSessionId}`)
    }
    sessionStore.removeSideTask(parentSessionId, sideSessionId)
    // 提升后其边路子树跟随新主会话、从旧树消失：按服务端为准刷新旧根的平铺列表剔除子树
    if (parentSessionId) {
      void sessionStore.refreshSideTasks(parentSessionId)
    }
    if (data?.id != null) {
      await router.push(`/tasks/${data.id}`)
    }
  } catch (e) {
    console.warn('[side-task] Failed to promote side task:', e)
    ElMessage.error('升级失败，请稍后重试')
  }
}

type NewTaskDefaults = {
  agentId?: string | null
  executionMode?: string
  workspace?: string
  /** 显式复用该工作区（总览「用于新任务」）：只有带此标记时 CLOUD 才预填 workspace，
   *  其余入口（上次查看的会话、分组新建、路由直开）的 workspace 只对 LOCAL 生效 */
  reuseWorkspace?: boolean
  cloudProjectKey?: string
  permissionLevel?: string
  modelId?: number
  /** LOCAL 组已绑定设备时预填（技术方案 2026-12-23 §5.2） */
  targetDeviceId?: string
}

function getQueryString(key: string): string {
  const value = route.query[key]
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

function normalizeNewTaskMode(mode?: string): 'CLOUD' | 'LOCAL' {
  return mode === 'LOCAL' ? 'LOCAL' : 'CLOUD'
}

function getCurrentNewTaskDefaults(): NewTaskDefaults | null {
  const active = sessionStore.activeSession
    || (sessionIdParam.value ? sessionStore.sessions.find(s => String(s.id) === String(sessionIdParam.value)) : null)

  if (active) {
    // 通道会话（飞书群/私聊、钉钉）没有可沿用的项目 slug，改用显式工作区预填，
    // 新会话才继续落在该群/该私聊的共享目录（与总览「新任务」同链路）。
    const carriedWorkspace = newTaskWorkspaceFromSession(active)
    return {
      agentId: active.agentId ? String(active.agentId) : null,
      executionMode: active.executionMode || 'CLOUD',
      workspace: carriedWorkspace || undefined,
      reuseWorkspace: carriedWorkspace ? true : undefined,
      cloudProjectKey: cloudProjectKeyForNewTask(active),
      permissionLevel: active.permissionLevel,
      modelId: active.modelId,
      targetDeviceId: active.executionMode === 'LOCAL' && active.targetDeviceId
        ? active.targetDeviceId
        : undefined,
    }
  }

  return lastViewedSession.value
}

function getRouteNewTaskDefaults(): NewTaskDefaults {
  const modelId = Number(getQueryString('modelId'))
  return {
    agentId: getQueryString('agentId') || null,
    executionMode: getQueryString('mode') || 'CLOUD',
    workspace: getQueryString('workspace') || '',
    reuseWorkspace: getQueryString('reuse') === '1',
    cloudProjectKey: getQueryString('cloudProjectKey') || '',
    permissionLevel: getQueryString('permissionLevel') || 'READ_ONLY',
    modelId: Number.isFinite(modelId) && modelId > 0 ? modelId : undefined,
    targetDeviceId: getQueryString('deviceId') || undefined,
  }
}

function buildNewTaskRoute(defaults?: NewTaskDefaults | null) {
  const query: Record<string, string> = { [NEW_TASK_QUERY]: '1' }
  if (defaults?.agentId) query.agentId = String(defaults.agentId)
  if (defaults?.executionMode) query.mode = normalizeNewTaskMode(defaults.executionMode)
  if (defaults?.workspace) query.workspace = defaults.workspace
  if (defaults?.reuseWorkspace) query.reuse = '1'
  if (defaults?.cloudProjectKey) query.cloudProjectKey = defaults.cloudProjectKey
  if (defaults?.permissionLevel) query.permissionLevel = defaults.permissionLevel
  if (defaults?.modelId) query.modelId = String(defaults.modelId)
  if (defaults?.targetDeviceId) query.deviceId = defaults.targetDeviceId
  return { name: 'Home', query }
}

function isSameNewTaskRoute(target: ReturnType<typeof buildNewTaskRoute>) {
  if (route.name !== target.name) return false
  return Object.entries(target.query).every(([key, value]) => getQueryString(key) === value)
}

let newTaskModeGeneration = 0

async function resolveNewTaskDefaults(defaults?: NewTaskDefaults | null): Promise<NewTaskDefaults> {
  const resolved: NewTaskDefaults = {
    agentId: defaults?.agentId || null,
    executionMode: defaults?.executionMode || 'CLOUD',
    workspace: defaults?.workspace,
    reuseWorkspace: defaults?.reuseWorkspace,
    cloudProjectKey: defaults?.cloudProjectKey,
    permissionLevel: defaults?.permissionLevel || 'READ_ONLY',
    modelId: defaults?.modelId,
    targetDeviceId: defaults?.targetDeviceId,
  }

  if (agentStore.agents.length === 0) {
    await agentStore.fetchAgents()
  }
  resolved.agentId = resolveVisibleNewTaskAgentId(resolved.agentId, agentStore.agents)

  return resolved
}

async function enterNewTaskMode(defaults?: NewTaskDefaults | null) {
  const generation = ++newTaskModeGeneration
  newTaskModelTouched.value = false
  visibleModelIds = null
  // 每次进入新建态都重拉个人偏好：刚在设置页改完模型，返回新建任务应立即生效
  invalidateAgentModelPreferenceCache()
  // 显式进入新建任务（入口按钮 / 显式路由 / 错误卡出口）：清掉可能残留的索引错误门，
  // 否则过期的门会把用户挡在「任务列表加载失败」卡前（B3，与 D6「显式动作不挡」对齐）
  indexError.value = false
  // Apply known defaults synchronously BEFORE any await so the input model selector
  // does not briefly show a stale newTaskModelId from a previous draft/session.
  const earlyMode = defaults?.executionMode ? normalizeNewTaskMode(defaults.executionMode) : newTaskMode.value
  // 同步乐观预填（有则显示、无则清空），随后 syncNewTaskModel 会按可见性/Agent 默认模型校正。
  newTaskModelId.value = defaults?.modelId
  if (defaults?.agentId) {
    newTaskAgentId.value = String(defaults.agentId)
  }
  if (defaults?.executionMode) {
    newTaskMode.value = earlyMode
    executionMode.value = earlyMode
  }
  // 工作区/项目选择一并同步复位：isNewTaskMode 随路由立即转真，若等 await 之后再写，
  // 窗口内回写 watch 会用上一个新建态草稿的残留值建文件 provider，闪一下旧文件树。
  // CLOUD 只在「显式复用」（总览「用于新任务」带 reuseWorkspace 标记）时预填
  // workspace；其余入口一律 ''，新建会话由后端自动建目录。
  newTaskWorkspace.value = newTaskWorkspacePrefill(earlyMode, defaults) || ''
  newTaskCloudProjectKey.value = earlyMode === 'CLOUD' ? (defaults?.cloudProjectKey || '') : ''
  // 进入新建态一律从干净工作台开始：作废上次新建态遗留的中心 Tab（见 resetNewTaskTabs）
  resetNewTaskTabs()
  if (defaults?.permissionLevel) {
    permissionLevel.value = defaults.permissionLevel
  }

  const preferredAgentId = defaults?.agentId ? String(defaults.agentId) : null
  const resolved = await resolveNewTaskDefaults(defaults)
  if (generation !== newTaskModeGeneration) return
  const agentFellBack = preferredAgentId != null
    && String(resolved.agentId || '') !== preferredAgentId

  // 拉取已有本地工作区（技术方案 2026-11-17 D8）：供 LOCAL 列表、发送时设备沿用解析
  // 共用。Electron 同样需要——2026-12-06 本地模式由下拉改为列表后，本机用户也要看到
  // 历史目录（否则列表恒空、误报「还没有本地工作区」，选择器选中态也无行可高亮）。
  // 设备暂不可用也不再静默把默认 LOCAL 切回 CLOUD：工作区面板会列出设备在线 / 离线状态，
  // 用户可自行切换模式或等待设备上线。
  let mode = normalizeNewTaskMode(resolved.executionMode)
  newTaskLocalWorkspaces.value = await sessionStore.fetchLocalWorkspaces()
  // 静态导入：Vite 8/Rolldown 会把 device-info 并进 entry chunk，跨 chunk 动态 import 后
  // 按原导出名取 .getLocalDeviceId 得到 undefined（entry 只导出混淆名），生产构建直接
  // TypeError 中断本函数：initialLoading 永不置 false（刷新卡「正在加载历史对话…」）、
  // 云端项目列表永不拉取（新建态骨架不消失）。
  await sessionStore.fetchMyDevices(await getLocalDeviceId())
  if (generation !== newTaskModeGeneration) return
  if (mode === 'LOCAL' && resolved.targetDeviceId) {
    sessionStore.selectLocalDevice(resolved.targetDeviceId)
  } else if (mode === 'LOCAL') {
    sessionStore.selectLocalDevice(null)
  }
  newTaskAgentId.value = resolved.agentId ? String(resolved.agentId) : null
  newTaskMode.value = mode
  newTaskWorkspace.value = newTaskWorkspacePrefill(mode, resolved) || ''
  newTaskWorkspaceMode.value = 'new'
  newTaskGitCloneUrl.value = ''
  newTaskGitBranch.value = ''
  // CLOUD 默认值（2026-12-05 P0-1/P2-10）：项目列表就绪前不落「new + 项目名」组合——
  // 「空白 + 同名」会被后端静默复用老目录，若用户赶在加载完成前发送，宁可临时工作区。
  // 沿用的项目 key 先记住，等列表就绪且命中「projects/ 下同名项目」再落 existing。
  const carriedProjectKey = mode === 'CLOUD' && !newTaskWorkspace.value ? (resolved.cloudProjectKey || '') : ''
  if (mode === 'CLOUD' && !newTaskWorkspace.value) {
    newTaskCloudProjectKey.value = ''
  } else {
    newTaskCloudProjectKey.value = mode === 'CLOUD' ? (resolved.cloudProjectKey || '') : ''
  }
  // 项目列表：store 有缓存直接用（二次进新建态不闪骨架），否则请求并应用默认选中
  const cachedProjects = sessionStore.cloudProjectsCache
  if (mode === 'CLOUD' && cachedProjects) {
    newTaskCloudProjects.value = cachedProjects
    applyCloudProjectDefaults(cachedProjects, carriedProjectKey)
    void enrichCloudProjectsWithOverview(generation)
  } else {
    if (mode === 'CLOUD') newTaskCloudProjects.value = null
    sessionStore.fetchCloudProjects().then(projects => {
      if (generation !== newTaskModeGeneration) return
      newTaskCloudProjects.value = projects
      if (mode === 'CLOUD') applyCloudProjectDefaults(projects, carriedProjectKey)
      // 下拉富化（技术方案 2026-10-29 §2.1-4）：按 path 合并大小 / 会话数；失败静默回落纯目录名
      void enrichCloudProjectsWithOverview(generation)
    })
  }
  permissionLevel.value = resolved.permissionLevel || 'READ_ONLY'

  initialLoading.value = false
  executionMode.value = mode
  currentPhase.value = 'IDLE'
  projectKey.value = resolved.cloudProjectKey || ''
  sessionStore.setActiveSession(null)
  workspace.value = newTaskWorkspace.value
  agentName.value = ''
  chatTodos.value = []
  chatContextWindow.value = null
  chatSending.value = false
  chatPendingApprovals.value = []

  await syncNewTaskModel(resolved.agentId ?? null, agentFellBack ? undefined : defaults?.modelId, generation)
  if (generation !== newTaskModeGeneration) return
  await nextTick()
  chatFocusInput.value?.()
}

async function applyExplicitNewTaskRoute() {
  if (!isExplicitNewTaskRoute.value) return
  await enterNewTaskMode(getRouteNewTaskDefaults())
}

async function navigateToNewTask(defaults?: NewTaskDefaults | null) {
  const target = buildNewTaskRoute(defaults)
  if (isSameNewTaskRoute(target)) {
    await enterNewTaskMode(defaults ?? getRouteNewTaskDefaults())
  } else {
    await router.push(target)
  }
}

function getRouteWatchState() {
  return {
    sessionId: sessionIdParam.value || '',
    explicitNewTask: isExplicitNewTaskRoute.value,
    newTaskSignature: isExplicitNewTaskRoute.value ? JSON.stringify(getRouteNewTaskDefaults()) : ''
  }
}

let loadGeneration = 0

/** 会话切换乐观预提交（技术方案 2026-12-29 §3.3）：先写齐 refs 再 setActiveSession。
 *  条件不满足（无主实体 / 同会话重试 / 子会话 / 身份字段不全）返回 false，退回等 detail。 */
function previewSession(sid: string): boolean {
  const patch = sessionPreviewFromEntity(
    sessionStore.getSessionEntity(sid),
    sessionStore.activeSessionId,
    sessionStore.getSessionPhase(sid),
  )
  if (!patch) return false
  agentId.value = patch.agentId
  executionMode.value = patch.executionMode
  permissionLevel.value = patch.permissionLevel
  projectKey.value = patch.projectKey
  workspace.value = patch.workspace
  currentPhase.value = patch.currentPhase
  sessionStore.setActiveSession(sid)
  return true
}

async function loadSession(sid: string) {
  const gen = ++loadGeneration
  newTaskAgentId.value = null
  // 深链 / 前进后退进入具体会话属于显式导航：清掉过期的索引错误门（B3）
  indexError.value = false
  loadError.value = false
  loadErrorDismissed.value = false
  const phaseAtRequest = sessionStore.getSessionEntity(sid)?.phase
  previewSession(sid)

  try {
    const data = await sessionStore.fetchSessionDetail(sid)
    if (gen !== loadGeneration) return
    if (data) {
      // 边路任务 / 子代理不能当主会话打开：否则实体写不进列表，模型、上下文和定位都会空掉。
      if (isChildSessionType(data.sessionType)) {
        const target = await resolveSessionOpenTarget(sid, async (id) => {
          if (String(id) === String(sid)) return data
          try {
            const parent = await sessionStore.fetchSessionDetail(id)
            return parent ?? null
          } catch {
            return null
          }
        })
        if (gen !== loadGeneration) return
        if (!target || target.rootSessionId === String(sid)) {
          loadError.value = true
          sessionStore.setActiveSession(null)
          initialLoading.value = false
          return
        }
        prepareChildSessionOpen(target)
        await router.replace(`/tasks/${target.rootSessionId}`)
        return
      }
      // Preserve locally derived title (avoids race with deriveTitle in sendMessage)
      const existing = sessionStore.sessions.find(s => String(s.id) === String(sid))
      if (existing?.title && existing.title !== '未命名会话') {
        data.title = existing.title
      }
      // Update store BEFORE setActiveSession so ChatPanel's watcher reads correct data.
      // Keep a newer WS phase when this REST request started before the transition.
      // 返回值是合并后的最终 phase（实时 WS phase 优先）：新建会话首条消息的执行态常在
      // GET 在途时就经 session_status 落地，而快照读于执行启动前（IDLE）。currentPhase
      // 驱动右侧「执行中」徽标，直接采用 data.phase 会把徽标打回空态。
      // 未读竞态（D14）：点开未读会话时 read 与 detail 并行，detail 可能带回旧 unread=true；
      // 本地实体已明确已读时不得写回 true（否则圆点闪回并触发第二条 PUT）。
      const localUnread = sessionStore.getSessionEntity(sid)?.unread
      const snapshot = detailSnapshotForMerge(data, localUnread)
      const effectivePhase = sessionStore.updateSessionFromSnapshot(sid, snapshot, phaseAtRequest)
      sessionStore.ensureSessionInStandardProjection(sid)
      const normalizedAgentId = String(data.agentId)
      // Set shared refs — ChatPanel reads these for useChat
      // executionMode / permissionLevel 是 DB NOT NULL DEFAULT 列（OD-17：不再兜底）
      agentId.value = normalizedAgentId
      executionMode.value = data.executionMode
      currentPhase.value = effectivePhase ?? (data.phase || 'IDLE')
      projectKey.value = data.projectKey || ''
      permissionLevel.value = data.permissionLevel as string
      workspace.value = data.workspace || ''
      // Trigger ChatPanel watcher AFTER store and refs are updated
      sessionStore.setActiveSession(sid)
      // 用户正在查看此会话：清除后端未读标记，避免页面刷新后仍显示未读圆点
      if (snapshot.unread) {
        void sessionStore.markAsRead(sid)
      }
      // workspace and agentName will be synced from ChatPanel's useChat
      // agent 详情仅影响名称/头像展示：失败由拦截器 toast，不应把已加载成功的会话判成「会话加载失败」
      await agentStore.fetchAgent(normalizedAgentId).catch(() => null)
      if (gen !== loadGeneration) return
      lastViewedSession.value = {
        sessionId: String(sid),
        agentId: normalizedAgentId,
        executionMode: data.executionMode,
        // 只存「新建态该预填」的工作区（LOCAL 目录 / 通道工作区），临时与其他目录不存，
        // 回落时直接赋值即可，不必再判执行模式
        workspace: newTaskWorkspaceFromSession(data) || undefined,
        cloudProjectKey: cloudProjectKeyForNewTask(data),
        permissionLevel: data.permissionLevel,
        modelId: data.modelId
      }
    } else {
      sessionStore.setActiveSession(sid)
    }
  } catch {
    // 过期代次的失败静默丢弃：不置 loadError、不改 activeSessionId、不跑还原链
    if (gen !== loadGeneration) return
    // 会话加载失败可见化（第九节 8）：不再静默空白页。不提前 return——
    // 下方的边路 Tab 恢复照跑；拦截器已对网络错误弹过 toast，这里只补页面态。
    loadError.value = true
    sessionStore.setActiveSession(sid)
  }

  // Restore open side task tabs (excluding user-closed ones)
  // 激活态读一次，边路任务与子代理两个还原块共用（两者都按 sideSessionId 锚定）
  // Pane 归属还原窗口（center-pane-persistence §2 写点）：从还原链入口到
  // applyPersistedPanes 之间置位，链上的非 syncOnly notify（restoreActiveTab /
  // openTraceTab 命中）不会把待还原的双 Pane 记录覆盖成单 Pane 中间态；
  // finally 保证所有 early-return（gen 过期）与异常路径都关闭窗口。
  const persistedActive = getPersistedActiveTab(sid)
  openPaneRestoreWindow(sid)
  try {
    await restoreSessionTabs(sid, gen, persistedActive)
  } finally {
    closePaneRestoreWindow(sid)
  }

  if (gen === loadGeneration) {
    initialLoading.value = false
  }
}

/** 还原链主体（loadSession 内联逻辑抽出，便于统一包还原窗口 try/finally）。 */
async function restoreSessionTabs(
  sid: string,
  gen: number,
  persistedActive: ReturnType<typeof getPersistedActiveTab>,
): Promise<void> {
  try {
    // 走 store 刷新（recursive=1，并保留 agentId / 已补拉的名称）。
    // 手写 setSideTasks 会丢掉这两项。边路检查器只认列表上的绑定；
    // 进设置再回来时详情补拉可能已经记过「已拉过」，绑定被清掉后不再补，智能体模块就空了。
    // 失败时保留现有缓存：这里再清空会把返回前还在的绑定一起抹掉。
    await sessionStore.refreshSideTasks(sid)
    if (gen !== loadGeneration) return
    const items = sessionStore.getSideTasks(sid)
    // Tab 恢复维持直接子级口径：深层任务的 Tab 刷新后不自动重建，从检查器列表重新打开。
    // 唯一例外是「上次正停在其上」的那个（持久化激活态指向它）：不重建的话
    // restoreActiveTab 找不到目标，退出重开只能停在主会话，还得手动点一次边栏标题。
    // 传全量 items（带 parentSessionId），由 restoreSideTaskTabs 自己按口径过滤。
    const restoreIds = resolveSideTaskRestoreIds(persistedActive, items)
    if (items.length > 0) {
      restoreSideTaskTabs(
        sid,
        items.map((st) => ({ id: st.id, title: st.title || '任务', parentSessionId: st.parentSessionId })),
        { restoreIds },
      )
      // Tab 重建完再还原激活态：上次停在边路任务 / 子代理 Tab 时，刷新后直接回到那个 Tab
      restoreActiveTab(sid)
    }
  } catch (e) {
    console.warn('[side-task] Failed to restore side task tabs:', e)
  }

  // Restore subagent list (tabs opened on demand / via live event)
  try {
    const res = await api.get(`/sessions/${sid}/subagents`)
    if (gen !== loadGeneration) return
    // 拦截器 resolve 的就是 envelope 对象，res 不会为空（OD-19/21 去双保险）
    const subagentsData = res.data
    const items = Array.isArray(subagentsData)
      ? subagentsData.map((sa: {
          id: number
          title?: string
          phase?: string
          createdAt?: string
          agentType?: string
          taskDescription?: string
        }) => ({
          id: sa.id,
          title: sa.title || '子代理',
          phase: (sa.phase || 'IDLE') as TaskPhase,
          createdAt: sa.createdAt,
          agentType: sa.agentType,
          taskDescription: sa.taskDescription,
        }))
      : []
    sessionStore.setSubagents(sid, items)
    // 上次正停在某个子代理 Tab：点名补建那一个并还原激活，否则 restoreActiveTab
    // 找不到目标、退出重开只能停在主会话。其余子代理仍不自动重建（避免刷新刷屏），
    // 与深层边路任务的点名还原同一口径（restoreSubagentTabs 首个生产调用方）。
    const subagentId = resolveSubagentRestoreId(persistedActive, items)
    const namedSubagent = subagentId != null ? items.find((sa) => sa.id === subagentId) : undefined
    if (namedSubagent) {
      restoreSubagentTabs(sid, [{ id: namedSubagent.id, title: namedSubagent.title || '子代理' }], { openAll: true })
      restoreActiveTab(sid)
    }
  } catch (e) {
    console.warn('[subagent] Failed to load subagent list:', e)
    sessionStore.setSubagents(sid, [])
  }

  // 还原轨迹 tab（上次停在轨迹 tab 时刷新后直接回去）。与边路任务还原相互独立：
  // 没有边路任务的会话同样可能停在轨迹 tab。
  if (gen !== loadGeneration) return
  restoreTraceTab(sid)

  // Pane 归属还原（center-pane-persistence §3）：Tab 重建完成后统一套用持久化归属与焦点。
  // 此时仍在还原窗口内（调用方 loadSession 打开，本函数返回后由其 finally 关闭），
  // apply 内部 persistSessionCenterPanes 直接写、不受窗口抑制影响。
  applyPersistedPanes(sid)
}

async function navigateToLatestSession(): Promise<string | null> {
  // 优先恢复持久化的最后查看会话（刷新 / 安卓 WebView 冷启动后仍回到上次会话）
  const lastId = sessionStore.getLastSessionId()
  if (lastId) {
    // 侧栏仅含每组预览，最后会话可能不在列表中：先查本地列表，命中直接恢复；
    // 否则用 /sessions/{id} 验证（可能位于组内预览之外）
    const inList = sessionStore.sessions.some(s => String(s.id) === String(lastId))
    const sid = inList ? String(lastId) : await (async () => {
      const detail = await sessionStore.fetchSession(lastId)
      return detail ? String(detail.id) : null
    })()
    if (sid) {
      await router.replace(`/tasks/${sid}`)
      return sid
    }
    // 会话已删除/失效：遗忘并回退列表首项
    sessionStore.forgetLastSession()
  }
  const latest = sessionStore.sessions[0]
  if (!latest) return null
  const sid = String(latest.id)
  await router.replace(`/tasks/${sid}`)
  return sid
}

async function handleNewTask() {
  closeLeftOnMobile()
  await navigateToNewTask(getCurrentNewTaskDefaults())
}

async function handleNewTaskFromGroup(payload: { agentId: string; executionMode: string; workspace?: string; reuseWorkspace?: boolean; cloudProjectKey?: string; permissionLevel?: string; modelId?: number; targetDeviceId?: string }) {
  closeLeftOnMobile()
  await navigateToNewTask(payload)
}

function handleNewSideTask(
  contextMode: SideTaskContextMode = 'none',
  fork?: { messageId: string; label: string },
) {
  // 来源会话决策：边路任务 Tab 内发起 → 来源是该边路会话（新边路的父会话）；
  // 占位 Tab（会话未建）→ 沿用占位预置的来源；chat / 文件 / Diff / 子代理 Tab → 主会话视角（缺省）。
  const activeTabValue = activeTab.value
  let sourceSessionId: number | undefined
  if (activeTabValue?.type === 'side_task') {
    if (activeTabValue.sideSessionId != null && activeTabValue.sideSessionId > 0) {
      sourceSessionId = activeTabValue.sideSessionId
    } else if (activeTabValue.sourceSessionId != null && activeTabValue.sourceSessionId > 0) {
      sourceSessionId = activeTabValue.sourceSessionId
    }
  }
  const opts: SideTaskEntryOptions = {
    contextMode,
    ...(fork ? { fork } : {}),
    ...(sourceSessionId != null ? { sourceSessionId } : {}),
  }
  const placeholder = tabs.value.find(t => t.type === 'side_task' && (t.sideSessionId == null || t.sideSessionId <= 0))
  if (placeholder) {
    // 复用已存在的占位 Tab：整体覆写预置（含来源会话），避免上一次入口的 fork / 来源残留到本次新建
    setSideTaskFork(placeholder.id, opts)
    activateTab(placeholder.id)
    return
  }
  const tempId = -Date.now()
  openSideTaskTab(tempId, '任务', opts)
}

provide('openSideTask', handleNewSideTask)

/** 客户端可见模型 id 缓存：进入新建态时失效，后台改配置后下次进入即刷新。 */
let visibleModelIds: Set<number> | null = null

async function fetchVisibleModelIds(): Promise<Set<number>> {
  if (visibleModelIds != null) return visibleModelIds
  try {
    const { data } = await api.get('/models/active', { params: { scope: 'client' } })
    visibleModelIds = new Set(((data || []) as Array<{ id: number }>).map(m => m.id))
  } catch {
    // 拉不到就不拦预填：服务端会兜底校验，前端只需避免制造必然失败的默认值。
    // 不写缓存：一次网络抖动不该让本次新建态后续每次切 Agent 都判定「显式模型不可用」。
    return new Set()
  }
  return visibleModelIds
}

/**
 * 新建态模型预填（技术方案 2026-11-24 §8.2；2026-12-15 §7.2 增加个人偏好）：
 * 用户手选 > 个人偏好（有效时）> 路由/上次会话显式值（仍可用）> Agent 默认模型 > 全局默认。
 */
let modelSyncSeq = 0

async function syncNewTaskModel(agentId: string | null, explicitModelId?: number, generation?: number) {
  if (newTaskModelTouched.value) return
  // 竞态保护：连续进入新建态 / 快速切 Agent 时，只让最后一次请求写结果；
  // 旧请求晚到会把「新 Agent + 旧 Agent 的隐藏默认模型」写进会话，发送时被服务端拒绝。
  // generation 由调用方传入自己的那一代（不能取调用瞬间的全局值，否则晚到的旧调用会拿到新代号）。
  const seq = ++modelSyncSeq
  const enteredAt = generation ?? newTaskModeGeneration
  // 用户中途手选了模型，本次异步结果一律作废（含 global 分支的 /models/default 回写）
  const stillCurrent = () => seq === modelSyncSeq
    && enteredAt === newTaskModeGeneration
    && !newTaskModelTouched.value
  let agent: Awaited<ReturnType<typeof agentStore.fetchAgent>> | null = null
  if (agentId) {
    agent = agentStore.getAgentById(agentId)
    // 缓存未命中才拉详情；非 404 失败只影响模型预填（拦截器已提示），不中断整条预填链
    agent = agent ?? await agentStore.fetchAgent(agentId).catch(() => null)
  }
  // 偏好缓存按用户维度复用；进入新建态 / 保存偏好 / 窗口聚焦时由调用方失效。
  // 拉取失败返回空快照，按无偏好继续走 Agent 默认 → 全局默认（不阻断新建）。
  const preference = await loadAgentModelPreference(authStore.user?.id)
  if (!stillCurrent()) return
  const agentModelId = agent?.defaultModelId ?? null
  const preferenceModelId = preferenceModelIdFor(preference, agentId)
  const visible = explicitModelId != null ? await fetchVisibleModelIds() : new Set<number>()
  if (!stillCurrent()) return
  const decision = decideNewTaskModel({
    touched: newTaskModelTouched.value,
    preferenceModelId,
    explicitModelId,
    agentModelId,
    visibleModelIds: visible,
  })
  if (decision.action === 'keep') return
  if (decision.action === 'set') {
    newTaskModelId.value = decision.modelId
    return
  }
  newTaskModelId.value = undefined
  await loadDefaultModel(stillCurrent)
}

/** 切换 Agent 后重算模型（ChatPanel 调用）：未手选过就跟随新 Agent 的默认模型。 */
async function syncNewTaskAgentModel(agentId: string | null): Promise<void> {
  await syncNewTaskModel(agentId, undefined, newTaskModeGeneration)
}

/**
 * 窗口重新获得焦点：偏好可能已在其他端/设置页被修改或开关被管理员切换，
 * 一律失效缓存；新建态下按服务端最新偏好轻量重算一次（`touched` 语义仍最高，
 * 用户手选不会被覆盖）。
 */
function handleWindowFocus() {
  invalidateAgentModelPreferenceCache()
  // 会话列表的智能体头像依赖 agents 缓存：启动时拉取失败，窗口重新聚焦时补一次
  void agentStore.ensureAgents()
  if (isNewTaskMode.value) {
    void syncNewTaskModel(newTaskAgentId.value, newTaskModelId.value ?? undefined, newTaskModeGeneration)
  }
}

async function loadDefaultModel(stillCurrent?: () => boolean) {
  try {
    const { data } = await api.get('/models/default')
    if (data && (stillCurrent == null || stillCurrent())) {
      newTaskModelId.value = data.id
    }
  } catch {
    // ignore
  }
}

async function loadTaskIndex() {
  if (!getToken()) {
    await loadPrefs()
    initialLoading.value = false
    return false
  }

  try {
    await sessionStore.fetchSessions()
    await loadPrefs()
    return true
  } catch {
    // 网络 / HTTP 层失败置错误态：门住静默新建路径（D6）；!getToken() 分支不置错
    // （未登录态由登录重定向处理，不是加载失败）
    indexError.value = true
    initialLoading.value = false
    return false
  }
}

/** 中央错误卡「重试」：重新拉任务索引，成功则继续初始路由解析（落到最近会话等） */
async function retryTaskIndex() {
  indexError.value = false
  initialLoading.value = true
  if (await loadTaskIndex()) {
    await resolveInitialRoute()
  }
}

/** 中央错误卡「仍要新建任务」：用户显式动作，点击即清门进入新建任务态（D6 出口） */
async function forceNewTask() {
  indexError.value = false
  await enterNewTaskMode()
}

async function resolveInitialRoute() {
  const sid = sessionIdParam.value
  if (sid) {
    await loadSession(sid)
  } else if (isExplicitNewTaskRoute.value) {
    await enterNewTaskMode(getRouteNewTaskDefaults())
  } else {
    const latestSid = await navigateToLatestSession()
    if (latestSid) {
      await loadSession(latestSid)
    } else {
      await enterNewTaskMode()
    }
  }
}

// Keep lastViewedSession.modelId in sync when user switches model mid-conversation.
// 乐观预提交让 activeSession 在 detail 返回前就切到 B，此时 lastViewedSession 仍是 A：
// 不校验 sid 会把 B 的 modelId 混进 A 的预填（A 身份 + B 模型）。
watch(
  () => sessionStore.activeSession?.modelId,
  (modelId) => {
    if (modelId != null && lastViewedSession.value
      && String(sessionStore.activeSessionId ?? '') === String(lastViewedSession.value.sessionId ?? '')) {
      lastViewedSession.value = { ...lastViewedSession.value, modelId }
    }
  }
)

// 深链直达新建态时用户信息可能晚到：拿到 userId 后补一次偏好预填，避免永久按无偏好回落。
watch(
  () => authStore.user?.id,
  (next, prev) => {
    if (next != null && next !== prev && isNewTaskMode.value) {
      invalidateAgentModelPreferenceCache()
      void syncNewTaskModel(newTaskAgentId.value, newTaskModelId.value ?? undefined, newTaskModeGeneration)
    }
  }
)

// Session switching — single watcher avoids duplicate enterNewTaskMode on route transitions
watch(getRouteWatchState, async (state, prev) => {
  const prevState = prev ?? { sessionId: '', explicitNewTask: false, newTaskSignature: '' }

  if (state.sessionId && state.sessionId !== prevState.sessionId) {
    await loadSession(state.sessionId)
    nextTick(() => chatFocusInput.value?.())
    return
  }

  if (!state.sessionId && prevState.sessionId) {
    sessionStore.setActiveSession(null)
    if (state.explicitNewTask) {
      await applyExplicitNewTaskRoute()
      return
    }

    initialLoading.value = false
    const isNewTaskFromGroup = !!newTaskAgentId.value
    if (!isNewTaskFromGroup) {
      const previous = lastViewedSession.value
      if (previous) {
        if (agentStore.agents.length === 0) {
          await agentStore.fetchAgents()
        }
        const visibleAgentId = resolveVisibleNewTaskAgentId(previous.agentId, agentStore.agents)
        const agentChanged = String(visibleAgentId || '') !== String(previous.agentId || '')
        newTaskAgentId.value = visibleAgentId
        newTaskMode.value = (previous.executionMode as 'CLOUD' | 'LOCAL') || 'CLOUD'
        newTaskWorkspace.value = previous.workspace || ''
        // 预填了显式工作区就不能停在残留的 git / existing 模式上：git 模式下 payload 不带
        // workspace，会把预填的通道工作区悄悄丢成临时工作区
        newTaskWorkspaceMode.value = 'new'
        newTaskGitCloneUrl.value = ''
        newTaskCloudProjectKey.value = previous.cloudProjectKey || ''
        permissionLevel.value = previous.permissionLevel || 'READ_ONLY'
        newTaskModelTouched.value = false
        visibleModelIds = null
        invalidateAgentModelPreferenceCache()
        newTaskModelId.value = agentChanged ? undefined : previous.modelId
        void syncNewTaskModel(visibleAgentId, agentChanged ? undefined : previous.modelId, newTaskModeGeneration)
        // 已有本地工作区（技术方案 2026-11-17）：预填 LOCAL 时拉取，供列表 / 守卫与
        // 发送时设备沿用解析（Electron 也要拉，见 enterNewTaskMode 同处注释）
        if (newTaskMode.value === 'LOCAL') {
          void sessionStore.fetchLocalWorkspaces().then((list) => {
            if (!sessionIdParam.value && !indexError.value) {
              newTaskLocalWorkspaces.value = list
            }
          })
        }
        // 云端工作区列表：这条快速预填路径不经过 enterNewTaskMode，而列表是新建态工作区
        // 选择器的事实源，不补拉会让面板一直停在骨架（2026-12-23）。不按当前执行模式跳过：
        // 预填 LOCAL 后切「云端」同样需要列表。有缓存直接回显，无缓存拉取后落地。
        const cachedProjects = sessionStore.cloudProjectsCache
        if (cachedProjects) {
          newTaskCloudProjects.value = cachedProjects
        } else {
          newTaskCloudProjects.value = null
          void sessionStore.fetchCloudProjects().then((projects) => {
            if (!sessionIdParam.value && !indexError.value) {
              newTaskCloudProjects.value = projects
            }
          })
        }
      } else {
        await enterNewTaskMode()
      }
    }
    return
  }

  if (!state.sessionId && state.explicitNewTask && state.newTaskSignature !== prevState.newTaskSignature) {
    await applyExplicitNewTaskRoute()
  }
})

onMounted(async () => {
  document.addEventListener('keydown', handleTabCycleKeydown)
  // 通道工作区展示名（飞书机器人名/群名）与任务索引并行拉取：未命中时先用路径推导名，名称到达后自动刷新。
  void loadChannelWorkspaceLabels()
  // 首启向导判定：就绪数据与任务索引并行拉取，先到先渲染
  void readinessStore.fetch()
  // 左侧会话列表的智能体头像靠 agents 缓存（含 avatarUrl）；进任务页先预取，
  // 否则只有打开右侧边栏挂载 AgentSwitcher 后才补拉出头像
  void agentStore.ensureAgents()
  if (!await loadTaskIndex()) return
  await resolveInitialRoute()
})

onUnmounted(() => {
  disposed = true
  document.removeEventListener('keydown', handleTabCycleKeydown)
  window.removeEventListener('side_session_created', handleSideSessionCreated)
  window.removeEventListener('subagent_session_created', handleSubagentSessionCreated)
  window.removeEventListener('focus', handleWindowFocus)
})
</script>

<style scoped>
.task-layout {
  position: relative;
  display: flex;
  height: 100%;
  overflow: hidden;
}

/* 移动端左侧抽屉的遮罩：层级在抽屉（task-index-panel.css）之下、对话区之上 */
.task-index-backdrop {
  position: absolute;
  inset: 0;
  z-index: 40;
  background: rgba(0, 0, 0, 0.32);
  animation: task-index-backdrop-in 0.2s ease-out;
}

@keyframes task-index-backdrop-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.task-container {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

/* 中央错误覆盖层：盖住整个中央区域（含 Tab 栏与输入框），不参与 flex 高度分配 */
.index-error-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  overflow-y: auto;
  background: var(--aw-canvas);
}

/* 中央错误卡内容 */
.index-error-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  max-width: 320px;
  text-align: center;
}

.index-error-card p {
  margin: 0;
}

.index-error-title {
  font-size: var(--aw-text-body);
  font-weight: 600;
  color: var(--aw-ink);
}

.index-error-sub {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
}

.index-error-actions {
  display: flex;
  gap: 10px;
  margin-top: 12px;
}

.index-error-btn {
  padding: 5px 18px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas);
  color: var(--aw-ink);
  font-size: var(--aw-text-caption);
  cursor: pointer;
  transition: background 0.15s;
}

.index-error-btn:hover {
  background: var(--aw-canvas-parchment);
}

.index-error-btn.primary {
  background: var(--aw-primary);
  border-color: var(--aw-primary);
  color: #fff;
}

.index-error-btn.primary:hover {
  opacity: 0.9;
}
</style>
