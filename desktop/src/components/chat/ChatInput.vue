<template>
  <div
    class="chat-input-card"
    :class="{
      'is-initializing-workspace': initializingWorkspace,
      'is-disabled': disabled,
      'layout-centered': layout === 'centered',
      'layout-docked': layout === 'docked',
    }"
  >
    <div
      v-if="dispatchHint || canStopTask"
      class="dispatch-hint"
      :class="{ 'is-recovery': canResumeTask && !pendingAction }"
      role="status"
    >
      <div v-if="pendingAction" class="dispatch-hint-main">
        <span class="btn-spinner" aria-hidden="true"></span>
        <span class="dispatch-hint-text">{{ pendingAction === 'resume' ? '正在恢复任务…' : '正在忽略后台结果…' }}</span>
      </div>
      <div v-else-if="dispatchHint" class="dispatch-hint-main">
        <span v-if="canResumeTask" class="dispatch-hint-badge" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
            <path d="M8 4.2v4.3" />
            <circle cx="8" cy="11.6" r="0.8" fill="currentColor" stroke="none" />
          </svg>
        </span>
        <span v-else class="dispatch-hint-dot mao-breath" aria-hidden="true"></span>
        <span class="dispatch-hint-text">{{ dispatchHint }}</span>
      </div>
      <div v-if="!pendingAction && (canResumeTask || canStopTask)" class="dispatch-hint-actions">
        <button
          v-if="canResumeTask"
          type="button"
          class="resume"
          @click="requestAction('resume')"
        ><svg class="btn-icon" viewBox="0 0 12 12" width="10" height="10" fill="currentColor" aria-hidden="true"><path d="M3 2.2c0-.6.65-.97 1.17-.66l5.6 3.3c.5.3.5 1.02 0 1.32l-5.6 3.3C3.65 9.77 3 9.4 3 8.8V2.2Z" /></svg>继续任务</button>
        <button
          v-if="canStopTask"
          type="button"
          class="stop"
          :class="{ 'is-ignore': canResumeTask }"
          title="放弃本批后台结果并停止相关子代理"
          @click="requestAction('stop')"
        ><svg v-if="canResumeTask" class="btn-icon" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 3l6 6M9 3L3 9" /></svg><svg v-else class="btn-icon" viewBox="0 0 12 12" width="9" height="9" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.8" /></svg>{{ canResumeTask ? '忽略' : '停止' }}</button>
      </div>
    </div>
    <!-- New task config bar (docked bottom layout only; centered uses chips in toolbar) -->
    <ChatNewTaskConfigBar
      :is-new-task="isNewTask"
      :layout="layout"
      :is-touch-device="isTouchDevice"
      :is-electron-client="isElectronClientLocal"
      :execution-mode="executionMode"
      :workspace-mode="workspaceMode"
      :workspace="workspace"
      :dir-name="dirName"
      :cloud-project-key="cloudProjectKey"
      :git-clone-url="gitCloneUrl"
      :git-branch="gitBranch"
      :cloud-projects="cloudProjects"
      :local-workspaces="localWorkspaces"
      :selected-agent-id="selectedAgentId"
      :handle-mode-change="handleModeChange"
      :on-workspace-mode-change="onWorkspaceModeChange"
      :on-cloud-project-key-change="onCloudProjectKeyChange"
      :on-git-clone-url-change="onGitCloneUrlChange"
      :on-git-choice-change="onGitChoiceChange"
      :on-local-workspace-change="onLocalWorkspaceChange"
      :select-workspace="selectWorkspace"
      @update:selected-agent-id="(id: string | null) => emit('update:selectedAgentId', id)"
      @update:workspace="w => emit('update:workspace', w)"
      @update:git-branch="b => emit('update:gitBranch', b)"
    />

    <!-- Editor area -->
    <div
      class="textarea-area"
      :class="{ 'new-task-textarea': isNewTask && layout === 'docked', 'is-dragging-file': draggingFile }"
      @dragover.capture="handleRefDragOver"
      @drop.capture="handleRefDrop"
      @dragover.prevent="handleDragOver"
      @dragenter.prevent="handleDragEnter"
      @dragleave.prevent="handleDragLeave"
      @drop.prevent="handleDropFiles"
    >
      <QuickCommandPanel
        ref="quickCommandPanelRef"
        :visible="commandPanelVisible"
        :skills="panelSkills"
        :commands="quickCommands.commands"
        :filter="commandPanelFilter"
        :placement="commandPanelPlacement"
        @select="handleCommandSelect"
        @close="closePanel"
      />
      <FileReferencePanel
        ref="fileReferencePanelRef"
        :visible="filePanelVisible"
        :files="workspaceFiles"
        :filter="filePanelFilter"
        :loading="filePanelLoading"
        :load-error="fileListError"
        :placement="filePanelPlacement"
        @select="handleFileReferenceSelect"
        @close="closeFilePanel"
        @retry="retryFileFetch"
      />
      <div v-if="replyQuotes.length" class="reply-quote-list">
        <div v-for="quote in replyQuotes" :key="quote.id" class="reply-quote-item">
          <span class="reply-quote-text">{{ summarizeQuote(quote.text) }}</span>
          <button type="button" class="reply-quote-remove" :disabled="disabled" aria-label="移除引用" title="移除引用" @click="removeReplyQuote(quote.id)">
            <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
              <path d="M3 3l6 6M9 3L3 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        </div>
      </div>
      <EditorContent :editor="editor" class="rich-editor" />
    </div>

    <!-- Pending files -->
    <p v-if="fileLoadHint" class="draft-file-loading" role="status">正在恢复附件</p>
    <ChatPendingFileList
      :pending-files="pendingFiles"
      :disabled="disabled"
      :remove-file="removeFile"
      @annotate="startAnnotate"
    />
    <ImageAnnotatorDialog
      v-if="annotatingEntry && annotatingFile"
      :file="annotatingFile"
      @confirm="handleAnnotateConfirm"
      @update:visible="closeAnnotator"
    />

    <!-- Bottom toolbar -->
    <ChatInputToolbar
      :disabled="disabled"
      :execution-mode="executionMode"
      :is-new-task="isNewTask"
      :layout="layout"
      :is-mobile-viewport="isMobileViewport"
      :selected-agent-id="selectedAgentId"
      :workspace="workspace"
      :cloud-project-key="cloudProjectKey"
      :project-key="projectKey"
      :workspace-mode="workspaceMode"
      :git-clone-url="gitCloneUrl"
      :git-branch="gitBranch"
      :cloud-projects="cloudProjects"
      :local-workspaces="localWorkspaces"
      :cloud-indicator-label="cloudIndicatorLabel"
      :dir-name="dirName"
      :permission-level="permissionLevel"
      :executor-auto-approve="executorAutoApprove"
      :model-id="modelId"
      :waiting-for-save="waitingForSave"
      :loading="loading || queueOnly"
      :queue-only="queueOnly"
      :can-send="canSend"
      :initializing-workspace="initializingWorkspace"
      :can-continue="canContinue"
      :handle-file-select="handleFileSelect"
      :handle-mode-change="handleModeChange"
      :on-cloud-project-key-change="onCloudProjectKeyChange"
      :on-workspace-mode-change="onWorkspaceModeChange"
      :on-git-clone-url-change="onGitCloneUrlChange"
      :open-workspace="openWorkspace"
      :handle-stop="handleStop"
      :handle-continue="handleContinue"
      :handle-send="handleSend"
      @update:selected-agent-id="id => emit('update:selectedAgentId', id)"
      @update:workspace="w => emit('update:workspace', w)"
      @update:git-branch="b => emit('update:gitBranch', b)"
      @update:git-choice="onGitChoiceChange"
      @update:permission-level="$event => emit('update:permissionLevel', $event)"
      @update:model-id="id => emit('update:modelId', id)"
      @select:model="(id, modelIdStr) => emit('select:model', id, modelIdStr)"
    />

    <!-- 移动居中态：智能体/工作区配置条（输入与操作行下方，不占工具条横向空间） -->
    <ChatMobileConfigRow
      :is-new-task="isNewTask"
      :layout="layout"
      :is-mobile-viewport="isMobileViewport"
      :selected-agent-id="selectedAgentId"
      :disabled="disabled"
      :execution-mode="executionMode"
      :workspace="workspace"
      :cloud-project-key="cloudProjectKey"
      :project-key="projectKey"
      :workspace-mode="workspaceMode"
      :git-clone-url="gitCloneUrl"
      :git-branch="gitBranch"
      :cloud-projects="cloudProjects"
      :local-workspaces="localWorkspaces"
      :handle-mode-change="handleModeChange"
      :on-cloud-project-key-change="onCloudProjectKeyChange"
      :on-workspace-mode-change="onWorkspaceModeChange"
      :on-git-clone-url-change="onGitCloneUrlChange"
      @update:selected-agent-id="id => emit('update:selectedAgentId', id)"
      @update:workspace="w => emit('update:workspace', w)"
      @update:git-branch="b => emit('update:gitBranch', b)"
      @update:git-choice="onGitChoiceChange"
    />
  </div>
</template>

<script setup lang="ts">
import { isElectronClient as isElectronClientApi } from '../../utils/platform'
import { ref, computed, watch, onMounted, onBeforeUnmount, onActivated, nextTick, inject } from 'vue'
import { ElMessage } from 'element-plus'
import { shouldDeferFocusToSearchJump } from '../../composables/searchJumpFocus'
import { useEditor, EditorContent, type Editor } from '@tiptap/vue-3'
import { markedTextToEditorHtml } from '../../utils/editor-tags'
import { coerceDraftHtml, resolveDraftHtml } from './draft-html'
import StarterKit from '@tiptap/starter-kit'
import type { SessionDispatchSnapshot } from '@mao/contracts'
import { backgroundStatus } from '../../utils/sessionDispatch'
import Placeholder from '@tiptap/extension-placeholder'
import { TextSelection } from '@tiptap/pm/state'
import { Fragment, Slice } from '@tiptap/pm/model'
import QuickCommandPanel from './QuickCommandPanel.vue'
import FileReferencePanel from './FileReferencePanel.vue'
import ChatNewTaskConfigBar from './ChatNewTaskConfigBar.vue'
import ChatPendingFileList from './ChatPendingFileList.vue'
import ChatInputToolbar from './ChatInputToolbar.vue'
import ChatMobileConfigRow from './ChatMobileConfigRow.vue'
import { QuickCommandNode } from './tiptap/QuickCommandNode'
import { FileReferenceNode } from './tiptap/FileReferenceNode'
import { refreshFileQuoteStaleFlags } from './file-quote-stale'
import { useEditorTagPanels, type EditorPanelHandle } from '../../composables/useEditorTagPanels'
import type { Agent } from '../../stores/agent'
import { useSessionStore, type CloudProject, type LocalWorkspaceSummary } from '../../stores/session'
import { useDraftStore, type DraftEntry } from '../../stores/draft'
import { previewUrlForRestoredFile } from '../../stores/draft-persist'
import {
  capReplyQuote,
  serializeReplyQuotes,
  summarizeQuote,
  type FileRangeQuotePayload,
  type ReplyQuote,
} from '../../utils/selection-quote'
import { cloudWorkspaceIndicator, channelWorkspaceLabel, extractGitRepoSlug, gitSlugCollidesWithProject, isHttpsGitUrl, localWorkspaceLabel, sharedWorkspaceIdFromOptionValue, validateProjectSlug, workspaceTailLabel } from '../../utils/cloud-project'
import { channelLabelsVersion } from '../../utils/channel-labels'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { getUploadConfig } from '../../utils/storageMode'
import { generateUUID } from '../../utils/uuid'
import type { LocalPendingFile } from '../../utils/chatLocalAttach'
import { MAX_PENDING_ATTACHMENTS, PASTE_TEXT_FILE_THRESHOLD, createPastedTextFile, nextPastedTextSeq, planPastedText } from './pasted-text-file'
import { insertPlainParagraphs } from './paste-insert'
import { convertHtmlToMarkdown, ensureHtmlConverter, shouldConvertHtmlPaste } from '../../utils/html-to-markdown'
import ImageAnnotatorDialog from './ImageAnnotatorDialog.vue'
import { fileEntriesOf, hasWorkspaceDragPayload, parseWorkspaceDrag } from '../../utils/workspaceDrag'

const props = withDefaults(defineProps<{
  disabled?: boolean
  loading?: boolean
  dispatch?: SessionDispatchSnapshot
  initializingWorkspace?: boolean
  initializingWorkspaceLabel?: string
  workspace?: string
  cloudProjectKey?: string
  projectKey?: string
  executionMode?: string
  /** LOCAL 会话绑定的执行端设备名（技术方案 2026-11-05）：已有会话展示与离线拦截用 */
  targetDeviceName?: string | null
  /** 请求时快照：绑定执行端在线态；null / undefined = 未知（未绑定或非 WS 装配），不拦截 */
  targetDeviceOnline?: boolean | null
  modelId?: number
  modelSupportsVision?: boolean
  placeholder?: string
  permissionLevel?: string
  /** 当前执行端是否整体自动放行（--yolo，2026-12-30）：仅输入框权限徽标展示用 */
  executorAutoApprove?: boolean
  isNewTask?: boolean
  selectedAgentId?: string | null
  agents?: Agent[]
  workspaceMode?: string
  gitCloneUrl?: string
  gitBranch?: string
  /** cloud-projects 列表；null=尚未就绪（面板显示骨架，技术方案 2026-12-05 §5.6） */
  cloudProjects?: CloudProject[] | null
  /** 已有本地工作区条目（技术方案 2026-11-17）：浏览器新建 LOCAL 的下拉与守卫数据源 */
  localWorkspaces?: LocalWorkspaceSummary[]
  waitingForSave?: boolean
  /** 注册到「添加到聊天」的输入框 key：主会话默认 'chat'，边路任务传 tabId（如 'side:123'） */
  registerKey?: string
  /** 草稿绑定键：主会话 's:{id}' / 新建任务 'new' / 边路任务 tabId；null 表示暂不绑定（加载过渡期） */
  draftKey?: string | null
  /** 会话处于 CANCELLED 终态时，输入框为空则显示绿色「继续」按钮（续跑语义同重试） */
  canContinue?: boolean
  /** centered=新建会话居中态（chip 工具条、更高编辑区）；docked=底部贴靠（默认，会话中） */
  layout?: 'centered' | 'docked'
  /** 斜杠菜单按这个 Agent 过滤系统技能。空则列出全部。 */
  quickCommandAgentId?: string | number | null
}>(), {
  disabled: false,
  loading: false,
  initializingWorkspace: false,
  initializingWorkspaceLabel: '',
  workspace: '',
  cloudProjectKey: '',
  executionMode: 'CLOUD',
  targetDeviceName: null,
  targetDeviceOnline: null,
  placeholder: '告诉 Agent 你想做什么...',
  permissionLevel: 'READ_ONLY',
  executorAutoApprove: false,
  isNewTask: false,
  selectedAgentId: null,
  agents: () => [],
  workspaceMode: 'new',
  gitCloneUrl: '',
  gitBranch: '',
  cloudProjects: null,
  localWorkspaces: () => [],
  waitingForSave: false,
  registerKey: 'chat',
  draftKey: null,
  canContinue: false,
  layout: 'docked',
  quickCommandAgentId: null,
  // 视觉能力 tri-state：true=支持 / false=不支持 / undefined=未知（不拦截，交给后端校验）。
  // 必须显式声明，否则 Boolean 类型 props 未传时会被 Vue 强制为 false，导致发送被误拦截。
  modelSupportsVision: undefined,
})

const emit = defineEmits<{
  send: [text: string, files: File[], pendingUploads?: LocalPendingFile[]]
  stop: []
  stopTask: [onFailure: () => void]
  resumeTask: [onFailure: () => void]
  continue: []
  'update:permissionLevel': [level: string]
  'update:executionMode': [mode: string]
  'update:workspace': [workspace: string]
  'update:cloudProjectKey': [key: string]
  'update:selectedAgentId': [id: string | null]
  'update:modelId': [modelId: number]
  'select:model': [modelId: number, modelIdStr: string]
  'update:workspaceMode': [mode: string]
  'update:gitCloneUrl': [url: string]
  'update:gitBranch': [branch: string]
}>()

const sessionStore = useSessionStore()
const isElectronClientLocal = isElectronClientApi()
const isTouchDevice = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
const isMobileViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)
function syncMobileViewport() {
  isMobileViewport.value = window.innerWidth <= 768
}
if (typeof window !== 'undefined') {
  window.addEventListener('resize', syncMobileViewport, { passive: true })
}

// HTML→Markdown converter 预热（fire-and-forget）：handlePaste 是同步钩子，粘贴时未就绪
// 会回落现状纯文本兜底——setup 即预热让首贴几乎必然就绪
void ensureHtmlConverter()

// Register with parent for file tree context menu "add to chat"
const registerChatInput = inject<(key: string, handle: {
  insertFileReference: (filePath: string) => void
  addReplyQuote: (text: string) => void
  insertFileRangeQuote: (quote: FileRangeQuotePayload) => void
}) => void>('registerChatInput', () => {})
const unregisterChatInput = inject<(key: string) => void>('unregisterChatInput', () => {})

// ===== State =====
const draftStore = useDraftStore()

// 通道工作区展示名与任务面板分组别名共用一个事实源（重命名后输入区同步）
const { groupAliases, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()
const pendingFiles = ref<{ file: File; previewUrl: string; localPath?: string; originalFile?: File }[]>([])
const fileLoadHint = ref(false)
let fileLoadHintTimer: ReturnType<typeof setTimeout> | null = null
/** setContent 会同步触发 onUpdate。恢复过程中编辑器状态还没对齐，先别把半成品写进草稿。 */
let restoringDraft = false

// ===== 兜底保存守卫（分屏双实例缺陷 2026-12-17-sent-message-still-shows-draft-tag）=====
// 分屏/跨 Pane 移动后 KeepAlive 缓存出第二个 ChatInput，两实例共用同一草稿键。
// 旧实例「切键保存 / 卸载兜底保存」若不设防，会把早已被新实例发送清空的文本写回草稿槽位，
// 列表副标题随之重新挂上「草稿」。守卫两层，缺一不可：
// 1. dirty：本实例从上次 restore/clear 之后真实产生过内容（用户输入或程序化填充）。
//    restore 的 setContent 会同步触发 onUpdate，所以置位必须避开 restoringDraft 窗口。
// 2. observedGenerations：本实例最后观察到的各键写入版本号（setDraft/clearDraft/rekey 推进）。
//    dirty 只能证明「我编辑过」，挡不住「我编辑之后别人也动过这个键」（另一实例输入覆盖、
//    发送清空）。兜底保存前比对版本号，别人动过就放弃——同键槽位以最新写入者为准。
/** 本实例最后观察到的草稿键写入版本号 */
const observedGenerations = new Map<string, number>()
/** 本实例在当前编辑器内容基础上是否真实产生过内容 */
let dirty = false
function observeDraftGeneration(key: string | null | undefined): void {
  if (key) observedGenerations.set(String(key), draftStore.getDraftGeneration(key))
}
/** 别的实例 / 发送清空在本实例上次观察后写入过该键 */
function observedGenerationStale(key: string | null | undefined): boolean {
  if (!key) return false
  const id = String(key)
  return (observedGenerations.get(id) ?? 0) !== draftStore.getDraftGeneration(id)
}
/** 兜底保存（切键 / 卸载）：未经用户在本实例确认的静默写入，双重设防（见上）。 */
function saveFallback(key: string | null | undefined): void {
  if (!dirty || observedGenerationStale(key)) return
  persistEditor('now', key)
}

const replyQuotes = ref<ReplyQuote[]>([])
const draggingFile = ref(false)
const editorContent = ref('')

// ===== Computed =====
const canSend = computed(() => {
  if (props.disabled) return false
  if (props.waitingForSave) return false
  if (!(editorContent.value.trim().length > 0 || pendingFiles.value.length > 0 || replyQuotes.value.length > 0)) return false
  if (props.isNewTask && !props.selectedAgentId) return false
  if (props.isNewTask && props.executionMode === 'CLOUD') {
    // 工作区合法性在决策点拦截（技术方案 2026-12-05 P0-3）：Git 地址非法 / 新建项目名
    // 非法 / existing 未选项目时不允许发送，不再等后端报错；Git 与已有项目重名且
    // 用户未在「复用 / 仍然克隆」间做出选择时同样拦截（demo ⑦ / §4.5-94）
    if (props.workspaceMode === 'git' && !isHttpsGitUrl(props.gitCloneUrl || '')) return false
    if (
      props.workspaceMode === 'git'
      && gitSlugCollidesWithProject(props.gitCloneUrl || '', props.cloudProjects ?? [])
      && gitChoice.value !== 'clone'
    ) return false
    if (props.workspaceMode === 'existing' && !props.cloudProjectKey) return false
    if (props.workspaceMode === 'new' && props.cloudProjectKey && !sharedWorkspaceIdFromOptionValue(props.cloudProjectKey) && validateProjectSlug(props.cloudProjectKey)) return false
  }
  return true
})

const dirName = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  if (!props.workspace) return ''
  // 通道工作区（飞书群/私聊、钉钉）：任务面板分组别名优先，回落通道标签（飞书群1·oc_d1254d0）。
  // 仅 CLOUD 参与：本地目录即使恰好含 feishu-chat 段也不该被当成通道工作区。
  if (props.executionMode === 'CLOUD') {
    const channelLabel = channelWorkspaceLabel(
      props.workspace,
      props.isNewTask ? props.cloudProjectKey : props.projectKey,
      props.selectedAgentId,
      groupAliases.value,
    )
    if (channelLabel) return channelLabel
  }
  // LOCAL 本地目录与工作区选择器同口径：任务面板分组别名优先，回落路径末段。
  if (props.executionMode === 'LOCAL') {
    return localWorkspaceLabel(props.workspace, sessionStore.selectedLocalDeviceId, groupAliases.value)
  }
  return workspaceTailLabel(props.workspace)
})

const cloudIndicatorLabel = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  if (props.executionMode === 'CLOUD') {
    const channelLabel = channelWorkspaceLabel(
      props.workspace,
      props.isNewTask ? props.cloudProjectKey : props.projectKey,
      props.selectedAgentId,
      groupAliases.value,
    )
    if (channelLabel) return channelLabel
  }
  const sharedId = props.isNewTask ? sharedWorkspaceIdFromOptionValue(props.cloudProjectKey) : null
  if (sharedId != null) {
    const picked = (props.cloudProjects ?? []).find(p => p.kind === 'shared' && p.sharedWorkspaceId === sharedId)
    if (picked) return picked.name
  }
  return cloudWorkspaceIndicator(
    props.executionMode,
    props.workspace,
    props.isNewTask ? undefined : props.projectKey,
    {
      draftProjectKey: props.isNewTask ? props.cloudProjectKey : undefined,
      workspaceMode: props.isNewTask ? props.workspaceMode : undefined,
      gitCloneUrl: props.isNewTask ? props.gitCloneUrl : undefined,
    }
  )
})

function onWorkspaceModeChange(mode: string) {
  emit('update:workspaceMode', mode)
}

function onCloudProjectKeyChange(value: string) {
  emit('update:cloudProjectKey', value || '')
}

function onGitCloneUrlChange(value: string) {
  emit('update:gitCloneUrl', value || '')
}

/**
 * Git 重名用户选择（ProjectPicker 随选择/复位 watch 上抛）：null=未选。
 * 面板未打开时 watcher 依旧活着（popover 内容常驻），地址变化触发的复位也能到达这里；
 * 状态只服务于 canSend 门禁，不进请求体，留在 ChatInput 本地即可。
 */
const gitChoice = ref<'reuse' | 'clone' | null>(null)
function onGitChoiceChange(value: 'reuse' | 'clone' | null) {
  gitChoice.value = value
}

const dispatchHint = computed(() => backgroundStatus(props.dispatch))
const canStopTask = computed(() => props.dispatch?.mainState === 'IDLE' && props.dispatch.canStopTask)
/** 后台唤醒被打断：系统已保守暂停，用户可用「继续任务」接着处理未完成的后台结果。 */
const canResumeTask = computed(() => props.dispatch?.mainState === 'IDLE'
  && props.dispatch.queuePausedReason === 'RECOVERY_REQUIRED')
// 两个互斥操作共用锁；不改快照，拒绝或断线后仍可重试。
const pendingAction = ref<'resume' | 'stop' | null>(null)
let actionTimer: ReturnType<typeof setTimeout> | undefined
function resetAction() {
  clearTimeout(actionTimer)
  actionTimer = undefined
  pendingAction.value = null
}
function requestAction(action: 'resume' | 'stop') {
  if (pendingAction.value || !(action === 'resume' ? canResumeTask.value : canStopTask.value)) return
  if (!canResumeTask.value) return emit('stopTask', () => {})
  pendingAction.value = action
  const timer = setTimeout(() => {
    resetAction()
    ElMessage.warning('暂未收到任务状态，请核实执行结果后再操作')
  }, 20000)
  actionTimer = timer
  const onFailure = () => { if (actionTimer === timer) resetAction() }
  if (action === 'resume') emit('resumeTask', onFailure)
  else emit('stopTask', onFailure)
}
watch([() => props.dispatch?.sessionId, canResumeTask], resetAction)
onBeforeUnmount(resetAction)

const queueOnly = computed(() => props.dispatch?.mainState === 'IDLE' && !props.dispatch.canSendNow)
const dynamicPlaceholder = computed(() => {
  if (props.initializingWorkspace) {
    return props.initializingWorkspaceLabel || '正在初始化工作区...'
  }
  if (queueOnly.value) return '消息将进入队列...'
  if (props.loading) return '正在运行，消息将进入队列...'
  if (props.isNewTask) {
    // 居中态：工作区配置在 chip 内完成，placeholder 不再重复项目名/路径引导
    if (props.layout === 'centered') {
      if (props.executionMode === 'LOCAL') {
        return props.workspace ? `在「${dirName.value}」中开始新任务…` : '选择工作目录，然后告诉 Agent 你想做什么…'
      }
      if (props.workspaceMode === 'git' && !props.gitCloneUrl) {
        return '填写 Git 地址，然后描述任务…'
      }
      return '告诉 Agent 你想做什么…'
    }
    if (props.executionMode === 'LOCAL') {
      return props.workspace ? `在「${dirName.value}」中开始新任务...` : '先选择本地工作目录，再告诉 Agent 你想做什么...'
    }
    if (props.workspaceMode === 'git') {
      const slug = extractGitRepoSlug(props.gitCloneUrl || '')
      if (slug) return `在「${slug}」中开始新任务...`
      return props.gitCloneUrl ? '从 Git 仓库初始化后，告诉 Agent 你想做什么...' : '输入 HTTPS Git 地址，开始克隆并创建任务...'
    }
    if (props.workspaceMode === 'existing') {
      return props.cloudProjectKey ? `在「${props.cloudProjectKey}」中开始新任务...` : '选择一个已有云端工作区...'
    }
    return props.cloudProjectKey ? `在「${props.cloudProjectKey}」中开始新任务...` : '输入项目名（留空=临时工作区），然后描述任务...'
  }
  return props.placeholder
})

// ===== Editor =====

// useEditor 在 setup 里注册的 onBeforeUnmount 会先 destroy()，schema 被清空。
// 草稿必须在那之前落盘。销毁后再写，getHTML 失败会把纯文本塞进 html 字段，
// 进设置页再返回时 setContent 按 HTML 解析，换行被折成空格。
// 刷新经常来不及跑卸载钩子，读的是输入时写下的 HTML，所以换行还在。
let saveDraftBeforeEditorDestroy: () => void = () => {}
onBeforeUnmount(() => {
  try {
    saveDraftBeforeEditorDestroy()
  } catch {
    // getHTML 失败不能阻断路由切换
  }
})

const editor = useEditor({
  editable: !props.disabled,
  extensions: [
    StarterKit.configure({
      heading: false,
      codeBlock: false,
      blockquote: false,
      horizontalRule: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      code: false,
      bold: false,
      italic: false,
      strike: false,
    }),
    Placeholder.configure({
      placeholder: () => dynamicPlaceholder.value,
    }),
    QuickCommandNode,
    FileReferenceNode,
  ],
  editorProps: {
    handlePaste: (_view, event) => {
      if (props.disabled) return true
      const items = event.clipboardData?.items
      if (items && !attachmentsBlocked()) {
        let handledFile = false
        let warnedImageLimit = false
        for (const item of Array.from(items)) {
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile()
            if (!file) continue
            if (pendingFiles.value.length >= MAX_PENDING_ATTACHMENTS) {
              // 每次粘贴只提示一次超限，剩余图片逐张计数提示会刷屏
              if (!warnedImageLimit) {
                ElMessage.warning('最多上传 10 个附件，超出部分已忽略')
                warnedImageLimit = true
              }
              continue
            }
            addPendingImage(file)
            handledFile = true
          } else if (item.kind === 'file') {
            const file = item.getAsFile()
            if (!file) continue
            addPendingFile(file)
            handledFile = true
          }
        }
        if (handledFile) {
          // 图文混排粘贴（网页 / Office 复制「文字 + 截图」）：文件已入待发列表，
          // 但 text/plain 不能跟着丢——返回 true 会跳过 TipTap 默认粘贴，需手动按行插入
          const pastedText = event.clipboardData?.getData('text/plain')
          const view = editor.value?.view
          if (pastedText && view) {
            insertPlainParagraphs(view, pastedText)
          }
          return true
        }
      }
      // 超长纯文本粘贴：静默转待发附件（文件化），不插入编辑器 —— 大批量精确数据
      // （如 1000+ 个 ID）让模型复述必然出错、压缩还会丢精度，转成文件后由 Agent 用
      // read_file（分页）/ grep_search / shell 精确处理。先判长度再判 marker 语法：
      // 超长文本即使含 @{...}@ 也整体转文件（含 marker 的长文本更应走文件通道）。
      const text = event.clipboardData?.getData('text/plain')
      const pastePlan = planPastedText(text, pendingFiles.value.length)
      if (pastePlan.kind === 'limit-reached') {
        // 附件位已满：不能把用户粘贴的长文本丢掉，回落到普通粘贴（插入编辑器）
        ElMessage.warning('最多上传 10 个附件，超长文本已改为直接插入输入框')
      } else if (pastePlan.kind === 'convert' && typeof text === 'string') {
        // LOCAL 浏览器也转附件（走中继：服务端暂存 → 绑定设备拉取写盘），与桌面同权（D12）
        event.preventDefault()
        void addPendingFile(createPastedTextFile(text, nextPastedTextSeq()))
        return true
      }
      // Handle text paste — convert @{...}@, ${...}$, #{...}# patterns to editor nodes
      if (text && /(?:@\{[^}]+\}@|\$\{[^}]+\}\$|#\{[^}]+\}#)/.test(text)) {
        event.preventDefault()
        const view = editor.value?.view
        if (!view) return true
        const { state } = view
        const fileRefNodeType = state.schema.nodes.fileReference
        const quickCommandNodeType = state.schema.nodes.quickCommand
        if (!fileRefNodeType || !quickCommandNodeType) return true

        const workspace = props.workspace?.replace(/\/$/, '') || ''
        const parts = text.split(/(@\{[^}]+\}@|\$\{[^}]+\}\$|#\{[^}]+\}#)/)
        const contentNodes: any[] = []
        for (const part of parts) {
          if (!part) continue
          const fileMatch = part.match(/^@\{(.+)\}@$/)
          const skillMatch = part.match(/^\$\{(.+)\}\$$/)
          const commandMatch = part.match(/^#\{(.+)\}#$/)
          if (fileMatch) {
            let filePath = fileMatch[1]
            if (workspace && filePath.startsWith(workspace + '/')) {
              filePath = filePath.substring(workspace.length + 1)
            }
            contentNodes.push(fileRefNodeType.create({ filePath }))
          } else if (skillMatch) {
            contentNodes.push(quickCommandNodeType.create({ commandType: 'skill', commandName: skillMatch[1] }))
          } else if (commandMatch) {
            contentNodes.push(quickCommandNodeType.create({ commandType: 'command', commandName: commandMatch[1] }))
          } else {
            contentNodes.push(state.schema.text(part))
          }
        }

        if (contentNodes.length > 0) {
          const fragment = Fragment.fromArray(contentNodes)
          const slice = new Slice(fragment, 0, 0)
          const tr = state.tr.replaceSelection(slice)
          view.dispatch(tr.scrollIntoView())
        }
        return true
      }
      // 富文本粘贴（Word / 网页 / 飞书文档 / Excel）：text/html 是最富来源，转等义 Markdown
      // 源文本按段落插入。只接管「普通文本」——text/plain 为空或低于文件化阈值（≥ 阈值保持
      // 既有文件通道，保序见 §4.3-4；含 marker 的文本已被上方分支拦截）；converter 未就绪 /
      // 超限 / 转换空 → 回落到兜底，行为与现状完全一致（无损降级）。
      const html = event.clipboardData?.getData('text/html') ?? ''
      if (shouldConvertHtmlPaste(text, html, PASTE_TEXT_FILE_THRESHOLD)) {
        const md = convertHtmlToMarkdown(html)
        if (md) {
          event.preventDefault()
          const view = editor.value?.view
          if (view) {
            insertPlainParagraphs(view, md)
            return true
          }
        }
      }
      // Let TipTap handle text paste (strips formatting by default)
      return false
    },
    handleKeyDown: (_view, event) => {
      if (props.disabled) return false

      // 面板开时 ↑↓/Enter/Esc 分层消费（共享实现：技术方案 2026-11-12-message-edit-quick-command-panels）；
      // 面板关时不消费（本编辑器未传 onEscape），回落到下方 Enter-to-send 段——与原内联实现逐行为一致。
      if (panels.handleEditorKeyDown(_view, event)) return true

      // IME composing (e.g. Chinese/Japanese): Enter confirms candidates, must not send/select.
      // keyCode 229 is a legacy fallback some browsers emit during composition.
      const imeComposing = event.isComposing || event.keyCode === 229

      // Enter to send — only on non-touch devices
      // On touch devices (mobile), Enter inserts newline; send via button
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        if (isTouchDevice || imeComposing) return false
        event.preventDefault()
        handleSend()
        return true
      }
      return false
    },
  },
  onUpdate: ({ editor: ed }) => {
    editorContent.value = ed.getText({ blockSeparator: '\n' })
    // setContent（restoreDraft）也会同步走到这里，恢复期间不算用户编辑
    if (!restoringDraft) dirty = true
    panels.handleEditorUpdate()
    // 停在当前会话刷新时，卸载钩子经常来不及跑。文字进内存后由 store 防抖落库。
    persistEditor('debounce')
  },
})

// ===== Draft (per-session input draft) =====

/**
 * 取当前存活的编辑器实例。tiptap destroy() 会把 schema / commandManager 置空，
 * 之后读 `.commands` 会抛 TypeError（KeepAlive 激活钩子晚于卸载清理到达时会命中死实例）。
 * 注意不能用 isDestroyed：视图还没挂上时它也是 true，而 schema 还在、setContent 等命令可用。
 */
function liveEditor(): Editor | undefined {
  const ed = editor.value
  return ed?.schema ? ed : undefined
}

function readLiveEditorHtml(): string | null {
  const ed = liveEditor()
  if (!ed) return null
  try {
    return ed.getHTML()
  } catch {
    return null
  }
}

function buildCurrentDraft(key: string | null | undefined = props.draftKey): DraftEntry {
  const stored = key ? draftStore.getDraft(key) : undefined
  const meta = !stored && key ? draftStore.getDraftMeta(key) : undefined
  const html = resolveDraftHtml({
    liveHtml: readLiveEditorHtml(),
    plainText: editorContent.value || '',
    storedHtml: stored?.html ?? meta?.html,
    storedText: stored?.text ?? meta?.text,
  })
  return {
    html,
    text: editorContent.value,
    files: pendingFiles.value.map((item) => ({ ...item })),
    quotes: replyQuotes.value.map(quote => ({ ...quote })),
  }
}

/** 附件恢复完成前，编辑器里的空列表不能覆盖库里的文件。 */
function attachmentsBlocked(): boolean {
  return !!props.draftKey && draftStore.isFileLoading(props.draftKey)
}

function persistEditor(mode: 'debounce' | 'now', key: string | null | undefined = props.draftKey) {
  if (restoringDraft) return
  if (!key || draftStore.isCleared(key)) return
  draftStore.setDraft(key, buildCurrentDraft(key), mode)
  // 记下自己刚写出的版本号：之后比对才能发现「别人也写过了」
  observeDraftGeneration(key)
}

/** 将当前输入内容写入草稿槽位；key 为空或已被显式清除时跳过 */
function saveDraft(key?: string | null) {
  persistEditor('now', key)
}
// 兜底保存走 saveFallback：KeepAlive 缓存的旧实例（分屏/跨 Pane 移动）未经本实例确认的
// 内容不得写回草稿槽位，否则把已发送清空的文本重新写回（2026-12-17 缺陷）。
saveDraftBeforeEditorDestroy = () => saveFallback(props.draftKey)

/**
 * 恢复指定键的草稿；无草稿则清空编辑器与待发列表。
 * 恢复的文件都是本地已选定的 File，不存在上传中状态。
 */
function restoreDraft(key?: string | null) {
  const ed = liveEditor()
  if (!ed) return
  restoringDraft = true
  let textOnlyKey: string | null = null
  let restoredNonEmpty = false
  try {
    const d = key ? draftStore.getDraft(key) : undefined
    if (d) {
      // 必须 preserveWhitespace: 'full'：HTML 解析默认吞掉段尾空格，而文件/指令 chip 插入后自动补一个空格，
      // 段尾空格丢失会让恢复出的文本与发送时原文差一个空格 —— 发送收尾 clearInputIfUnedited 按「逐字相等」
      // 判断输入是否被改过，首次发送切键（占位键 → side:真实id）触发的 restoreDraft 就会被误判为已编辑而
      // 拒绝清空输入框（2026-12-26「消息发出去了输入框没清空」）。
      ed.commands.setContent(coerceDraftHtml(d.html || '', d.text || ''), { parseOptions: { preserveWhitespace: 'full' } })
      editorContent.value = d.text
      // 浅拷贝隔离 store 快照：移除待发文件时的 splice/revoke 不影响草稿槽位
      pendingFiles.value = d.files.map((item) => ({ ...item }))
      replyQuotes.value = (d.quotes ?? []).map(quote => ({ ...quote }))
      restoredNonEmpty = d.text.trim().length > 0 || d.files.length > 0 || (d.quotes ?? []).length > 0
    } else {
      const meta = key ? draftStore.getDraftMeta(key) : undefined
      if (meta && key) {
        // 先标上 filesLoading，随后的落库才不会把空附件列表写回库。
        const token = meta.files.length > 0 ? draftStore.startFileLoad(key) : 0
        pendingFiles.value = []
        replyQuotes.value = (meta.quotes ?? []).map(quote => ({ ...quote }))
        // 同上：草稿 HTML 还原保留段尾空格，避免文本被静默改写。
        ed.commands.setContent(coerceDraftHtml(meta.html || '', meta.text || ''), { parseOptions: { preserveWhitespace: 'full' } })
        editorContent.value = meta.text
        restoredNonEmpty = meta.text.trim().length > 0 || meta.files.length > 0 || meta.quotes.length > 0
        if (meta.files.length > 0) void recoverDraftFiles(key, token)
        else textOnlyKey = key
      } else {
        ed.commands.clearContent()
        editorContent.value = ''
        pendingFiles.value = []
        replyQuotes.value = []
      }
    }
  } finally {
    restoringDraft = false
  }
  // 恢复出的内容算 dirty（见下），并以此刻库内状态为观察基线。
  dirty = restoredNonEmpty
  if (textOnlyKey) draftStore.setDraft(textOnlyKey, buildCurrentDraft(textOnlyKey), 'now')
  // 观察基线 = 恢复后（含 textOnlyKey 的规范化补写）。恢复出的真实内容是编辑器可见态，
  // 切键 / 卸载时兜底保存把它写回是安全的（与库内一致）；纯文本草稿的换行 html 就靠
  // 这次写回落库（2026-08 换行修复），所以恢复非空时 dirty 置位而不是复位。
  observeDraftGeneration(key)
  refreshFileQuoteStale()
}

function clearFileLoadHint() {
  if (fileLoadHintTimer) clearTimeout(fileLoadHintTimer)
  fileLoadHintTimer = null
  fileLoadHint.value = false
}

async function recoverDraftFiles(key: string, token: number) {
  clearFileLoadHint()
  fileLoadHintTimer = setTimeout(() => {
    if (props.draftKey === key && draftStore.isFileLoading(key)) fileLoadHint.value = true
  }, 1000)
  try {
    const files = await draftStore.readDraftFiles(key, token)
    if (!files || props.draftKey !== key || !draftStore.isCurrentLoad(key, token)) return
    pendingFiles.value = files.map(item => ({
      file: item.file,
      originalFile: item.originalFile,
      localPath: item.localPath,
      previewUrl: previewUrlForRestoredFile(item.file),
    }))
    draftStore.finishFileLoad(key, token, buildCurrentDraft(key))
  } finally {
    if (props.draftKey === key) clearFileLoadHint()
  }
}

watch(() => props.draftKey, (newKey, oldKey) => {
  // 先按 filesLoading 把文字写上（附件列表仍沿用 meta），再取消这次字节回填。
  // 兜底保存走 saveFallback 双重设防：停用的缓存实例（KeepAlive）没再编辑过、
  // 或编辑后键已被别的实例/发送清空动过时，不写回旧文本。
  saveFallback(oldKey)
  if (oldKey) {
    draftStore.cancelFileLoad(oldKey)
    draftStore.deactivateDraftKey(oldKey)
  }
  if (newKey) {
    draftStore.activateDraftKey(newKey)
    observeDraftGeneration(newKey)
  }
  restoreDraft(newKey)
})

// ===== Editor tag panels（技术方案 2026-11-12-message-edit-quick-command-panels）=====
// 面板状态/检测/插入/键盘分层收敛到共享 composable；差异全部为入参（主输入框：触发符含「、」、
// 自动补全开启、Enter 回落触屏裁决版发送），行为与原内联实现逐项一致。
const quickCommandPanelRef = ref<EditorPanelHandle>()
const fileReferencePanelRef = ref<EditorPanelHandle>()

const panels = useEditorTagPanels({
  editorRef: editor,
  quickCommandPanelRef,
  fileReferencePanelRef,
  getContext: () => ({
    executionMode: props.executionMode,
    workspace: props.workspace,
    sessionId: sessionStore.activeSessionId,
    // 新任务选已有云项目时文件枚举回落 project-list（与原内联实现同口径）
    cloudProjectKey: props.workspaceMode === 'existing' ? (props.cloudProjectKey ?? null) : null,
  }),
  getAgentId: () => props.quickCommandAgentId,
  autoComplete: true,
  // 自动补全面板未浏览时 Enter = 发送：触屏不发送（回落换行），与原 isTouchDevice 分支逐行为一致
  onEnter: () => {
    if (isTouchDevice) return false
    handleSend()
  },
})

const {
  quickCommands,
  panelSkills,
  commandPanelVisible,
  commandPanelFilter,
  commandPanelPlacement,
  handleCommandSelect,
  closePanel,
  filePanelVisible,
  filePanelFilter,
  filePanelLoading,
  fileListError,
  workspaceFiles,
  filePanelPlacement,
  handleFileReferenceSelect,
  closeFilePanel,
  retryFileFetch,
} = panels

// ===== File handling =====

function handleFileSelect(event: Event) {
  if (props.disabled || attachmentsBlocked()) return
  const input = event.target as HTMLInputElement
  if (input.files) {
    for (const file of Array.from(input.files)) {
      if (file.type.startsWith('image/')) {
        addPendingImage(file)
      } else {
        addPendingFile(file)
      }
    }
  }
  input.value = ''
}

/** 校验文件大小是否在后台配置的上限内。 */
async function checkFileSize(file: File): Promise<{ ok: boolean; limitMb: number }> {
  const { maxSizeMb } = await getUploadConfig()
  return { ok: file.size <= maxSizeMb * 1024 * 1024, limitMb: maxSizeMb }
}

function addPendingImage(file: File) {
  if (attachmentsBlocked()) return
  if (pendingFiles.value.length >= MAX_PENDING_ATTACHMENTS) {
    ElMessage.warning('最多上传 10 个附件')
    return
  }
  // 同步入队占位，避免循环内长度检查被异步校验绕过
  const entry = { file, previewUrl: URL.createObjectURL(file), originalFile: file }
  pendingFiles.value.push(entry)
  saveDraft(props.draftKey)
  checkFileSize(file).then(({ ok, limitMb }) => {
    if (!ok) {
      ElMessage.warning(`图片 ${file.name} 超过 ${limitMb}MB 限制`)
      const idx = pendingFiles.value.indexOf(entry)
      if (idx >= 0) removePendingFileAt(idx)
    }
  })
}

/** 非图片文件暂存到待发列表，发送时再处理（CLOUD 懒上传 / LOCAL 懒拷贝，无需预先创建会话）。 */
async function addPendingFile(file: File) {
  if (attachmentsBlocked()) return
  if (pendingFiles.value.length >= MAX_PENDING_ATTACHMENTS) {
    ElMessage.warning('最多上传 10 个附件')
    return
  }
  const isLocalMode = props.executionMode === 'LOCAL' && isElectronClientLocal
  const entry = { file, previewUrl: '', localPath: isLocalMode ? resolveLocalFilePath(file) : '', originalFile: file }
  pendingFiles.value.push(entry)
  const removeEntry = () => {
    const idx = pendingFiles.value.indexOf(entry)
    if (idx >= 0) removePendingFileAt(idx)
  }
  const { ok, limitMb } = await checkFileSize(file)
  if (!ok) {
    ElMessage.warning(`文件 ${file.name} 超过 ${limitMb}MB 限制`)
    removeEntry()
    return
  }
  if (file.size === 0) {
    ElMessage.warning(`文件 ${file.name} 为空`)
    removeEntry()
    return
  }
  saveDraft(props.draftKey)
  // LOCAL 模式首次暂存时明示拷贝语义：文件不进服务端，只落本机 Mao 目录
  if (isLocalMode && pendingFiles.value.length === 1) {
    ElMessage.info('文件将在发送时复制到本机 Mao 目录（~/.mao/attachments），不出本机')
  }
}

/**
 * 取文件在本机的绝对路径：Electron 28-31 用 File.path；32.0 起该字段被移除，
 * 改走 preload 暴露的 webUtils.getPathForFile（compat 写法不变，升级只动 preload 一处）。
 * 取不到时返回空串，发送时按「无法获取文件路径」报错。
 */
function resolveLocalFilePath(file: File): string {
  const legacyPath = (file as File & { path?: string }).path
  if (typeof legacyPath === 'string' && legacyPath) return legacyPath
  const api = window.electronAPI
  if (api?.getPathForFile) {
    try {
      const resolved = api.getPathForFile(file)
      return typeof resolved === 'string' ? resolved : ''
    } catch {
      return ''
    }
  }
  return ''
}

// ===== 图片轻标注（技术方案 docs/plan/2026-11/2026-11-10-rich-paste-annotate-technical-design.md §4.5） =====
// 持条目对象引用而非下标：对话框打开期间条目可能被移除/增删，confirm 时按身份回查当前位置
const annotatingEntry = ref<{ file: File; previewUrl: string; localPath?: string; originalFile?: File } | null>(null)
const annotatingFile = computed(() => {
  const entry = annotatingEntry.value
  if (!entry) return null
  // 重标基于原图（originalFile），不在标注产物上叠加
  return entry.originalFile ?? entry.file
})

function startAnnotate(index: number) {
  if (attachmentsBlocked() || annotatingEntry.value) return
  const entry = pendingFiles.value[index]
  if (entry && entry.file.type.startsWith('image/')) annotatingEntry.value = entry
}

function closeAnnotator() {
  annotatingEntry.value = null
}

function handleAnnotateConfirm(file: File) {
  const entry = annotatingEntry.value
  annotatingEntry.value = null
  if (!entry) return
  const idx = pendingFiles.value.indexOf(entry)
  if (idx < 0) return
  if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl)
  pendingFiles.value[idx] = { ...entry, file, previewUrl: URL.createObjectURL(file) }
  saveDraft(props.draftKey)
  // 标注产物不再走 addPendingImage 的校验-移除路径（撤掉会毁掉用户刚画的标注）：
  // 原图已过校验，产物超限只警示，服务端上传层有最终兜底
  void checkFileSize(file).then(({ ok, limitMb }) => {
    if (!ok) ElMessage.warning(`标注产物超过 ${limitMb}MB 限制，发送时可能被服务端拒绝`)
  })
}

/** 移除指定下标的待发条目（图片或文件）。 */
function removePendingFileAt(idx: number) {
  const item = pendingFiles.value[idx]
  if (item?.previewUrl) {
    URL.revokeObjectURL(item.previewUrl)
  }
  pendingFiles.value.splice(idx, 1)
  saveDraft(props.draftKey)
}

function removeFile(index: number) {
  if (attachmentsBlocked()) return
  removePendingFileAt(index)
}

// ===== Drag & drop file upload =====

function hasFileDrag(e: DragEvent): boolean {
  const types = e.dataTransfer?.types
  return types != null && Array.from(types).includes('Files')
}

function handleDragOver(e: DragEvent) {
  if (props.disabled || !hasFileDrag(e)) return
  draggingFile.value = true
}

function handleDragEnter(e: DragEvent) {
  if (props.disabled || !hasFileDrag(e)) return
  draggingFile.value = true
}

function handleDragLeave(e: DragEvent) {
  if (props.disabled) return
  // 仅在真正离开输入区时取消高亮，避免子元素进出闪烁
  const current = e.currentTarget
  const next = e.relatedTarget
  if (!(current instanceof Node) || !(next instanceof Node) || !current.contains(next)) {
    draggingFile.value = false
  }
}

function handleWindowDragEnd() {
  draggingFile.value = false
}

onMounted(() => {
  document.addEventListener('dragend', handleWindowDragEnd)
})
onBeforeUnmount(() => {
  document.removeEventListener('dragend', handleWindowDragEnd)
})

function handleDropFiles(e: DragEvent) {
  if (props.disabled || attachmentsBlocked()) return
  draggingFile.value = false
  const files = e.dataTransfer?.files
  if (!files || files.length === 0) return
  for (const file of Array.from(files)) {
    if (file.type.startsWith('image/')) {
      addPendingImage(file)
    } else {
      addPendingFile(file)
    }
  }
}

// ===== 工作区文件跨面板拖入（capture 先于 ProseMirror，防编辑器兜底插裸路径）=====

function handleRefDragOver(e: DragEvent) {
  if (props.disabled) return
  // dragover 处于 protected mode 读不到载荷数据，只能查 types；目录 / 文件在此阶段无法区分
  if (!hasWorkspaceDragPayload(e.dataTransfer)) return
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  draggingFile.value = true // 复用既有 is-dragging-file 高亮，不新增视觉态
}

function handleRefDrop(e: DragEvent) {
  if (props.disabled) return
  const entries = parseWorkspaceDrag(e.dataTransfer)
  if (entries.length === 0) return // 非 mao 载荷：放行走 OS 文件上传 / 浏览器默认
  e.preventDefault()
  e.stopPropagation()
  draggingFile.value = false
  // 跨工作区来源（工作区总览的文件管理页签）不落当前会话：与 CenterTabContainer.onAddFileToChat 同一守卫
  const inSession = entries.filter((it) => !it.workspaceRoot || it.workspaceRoot === props.workspace)
  const files = fileEntriesOf(inSession) // 目录一律忽略（技术方案 D4）
  for (const it of files) insertFileReference(it.path)
  if (files.length > 0) saveDraft(props.draftKey) // 对齐 addReplyQuote：onUpdate 不落草稿，插完显式落一次
}

// ===== Send =====

async function handleSend() {
  const ed = liveEditor()
  if (props.disabled || !canSend.value || !ed) return
  if (props.executionMode === 'LOCAL' && !isElectronClientLocal && props.isNewTask && !props.workspace) {
    // 浏览器新建 LOCAL（技术方案 2026-11-17）：只能复用已有本地工作区；未选定工作区
    // （远程新建本地目录）不可用。已有 LOCAL 会话允许浏览器接管对话（执行端仍是绑定设备）。
    ElMessage.error('请先选择一台在线本地设备和该设备上的工作区或默认目录')
    return
  }
  // 绑定设备离线时前端先拦（技术方案 2026-11-05 §4.1-7，快照语义）；服务端发送校验仍是权威兜底。
  // 仅限浏览器：桌面端本身就是执行端，快照可能因 WS 重连/刚上线而过期，误拦会挡住自己的正常发送。
  if (props.executionMode === 'LOCAL' && !props.isNewTask && !isElectronClientLocal && props.targetDeviceOnline === false) {
    ElMessage.error(`设备「${props.targetDeviceName || '执行端'}」已离线，请在该设备上打开 Mao 后重试`)
    return
  }

  // 图片之外的「文件」走懒处理：发送时由父组件 ensureSession 后再上传（CLOUD）或拷贝（LOCAL）
  const imageFiles = pendingFiles.value.filter((item) => item.file.type.startsWith('image/')).map((item) => item.file)
  const pendingUploads: LocalPendingFile[] = pendingFiles.value
    .filter((item) => !item.file.type.startsWith('image/'))
    .map((item) => ({ file: item.file, localPath: item.localPath ?? '' }))
  const body = ed.getText({ blockSeparator: '\n' }).trim()
  const text = `${serializeReplyQuotes(replyQuotes.value)}${body}`.trim()
  if (!text && imageFiles.length === 0 && pendingUploads.length === 0) return

  // 检查视觉能力：如果有图片但模型明确不支持视觉，提示用户
  if (imageFiles.length > 0 && props.modelSupportsVision === false) {
    ElMessage.warning('当前模型不支持图片输入，请切换到支持视觉的模型')
    return
  }

  emit('send', text, imageFiles, pendingUploads)

  // 发送动作结束后焦点回归输入框（props.disabled 早退天然防抢焦点；Enter 场景为无害 no-op）
  focusInput()

  // 不立即清空输入框，等待消息保存确认
  // 清空操作将由父组件在收到消息保存确认后调用 clearInput 方法执行
}

// ===== Other =====

function openWorkspace() {
  if (!props.workspace) return
  const api = window.electronAPI
  if (api?.openFolder) {
    api.openFolder(props.workspace)
  } else {
    window.open(`file://${props.workspace}`, '_blank')
  }
}

function handleStop() {
  emit('stop')
}

function handleContinue() {
  if (props.disabled) return
  emit('continue')
}

function handleModeChange(mode: string) {
  // 共享工作区只支持云端执行：面板已隐藏「本地」（WorkspaceChip / ChatNewTaskConfigBar 同一口径），此处兜底忽略。
  if (mode === 'LOCAL' && sharedWorkspaceIdFromOptionValue(props.cloudProjectKey)) return
  // 本地模式始终可切换：设备面板会列出已登记设备及在线 / 离线状态，由用户挑选可用设备与工作区；
  // 不再因为没有「可远程新建」的设备而把切换拦在云端。
  emit('update:executionMode', mode)
}

/** 浏览器在已有本地工作区下拉选中（技术方案 2026-11-17）：与 selectWorkspace 同一出口 */
function onLocalWorkspaceChange(workspace: string) {
  emit('update:workspace', workspace)
}

async function selectWorkspace(): Promise<boolean> {
  const api = window.electronAPI
  if (api?.selectDirectory) {
    const dir = await api.selectDirectory()
    if (dir) {
      emit('update:workspace', dir)
      return true
    }
    return false
  }
  ElMessage.warning('浏览器端不能选择本地目录，请使用桌面客户端')
  return false
}

// Auto-fill suggestion text for git workspace mode
const GIT_SUGGEST_TEXT = '用一句话介绍一下当前工作区。'

function focusInput() {
  if (props.disabled) return
  // 搜索跳转焦点交接（composables/searchJumpFocus.ts）：跳转在途或焦点停驻在搜索触发按钮上时，
  // 目标视图「会话切换/面板挂载自动聚焦」的联动在此让位（联动与跳转后的 restoreFocus 双向竞争，
  // tiptap focus 还会把真实聚焦推迟到 rAF）；用户主动触发的聚焦不受影响。
  if (shouldDeferFocusToSearchJump()) return
  nextTick(() => liveEditor()?.commands.focus())
}

/** 快捷起步：把文案填入编辑器（追加到现有内容后），不自动发送。 */
function insertText(text: string) {
  const ed = liveEditor()
  if (props.disabled || !ed || !text) return
  const current = ed.getText({ blockSeparator: '\n' }).trim()
  if (current) {
    const endPos = ed.state.doc.content.size
    ed.chain().focus('end').insertContentAt(endPos, `\n${text}`).run()
  } else {
    ed.chain().focus().insertContent(text).run()
  }
  editorContent.value = ed.getText({ blockSeparator: '\n' })
  // 程序化填充也是真实内容：切键 / 卸载时允许兜底保存
  dirty = true
}

watch(() => props.disabled, (disabled) => {
  liveEditor()?.setEditable(!disabled)
  if (disabled) {
    panels.closeAll()
  }
})

watch(() => props.isNewTask, (val) => {
  if (val && !props.disabled) nextTick(() => liveEditor()?.commands.focus())
})

// Auto-fill/clear suggestion text when workspace mode or git URL changes
watch(
  [() => props.workspaceMode, () => props.gitCloneUrl],
  ([mode, url], [oldMode]) => {
    const ed = liveEditor()
    if (!ed || !props.isNewTask) return

    if (mode === 'git' && url) {
      // When git mode with URL entered and editor is empty, auto-fill suggestion
      if (ed.isEmpty) {
        ed.commands.setContent(`<p>${GIT_SUGGEST_TEXT}</p>`)
        editorContent.value = GIT_SUGGEST_TEXT
      }
    } else if (oldMode === 'git') {
      // When switching away from git mode, clear the suggestion text if present
      const text = ed.getText({ blockSeparator: '\n' }).trim()
      if (text === GIT_SUGGEST_TEXT) {
        ed.commands.clearContent()
        editorContent.value = ''
      }
    }
  }
)

watch(dynamicPlaceholder, () => {
  const ed = editor.value
  if (!ed?.view || !ed.isEmpty) return
  ed.view.dispatch(ed.state.tr)
})


function insertFileReference(filePath: string) {
  insertFileNode({ filePath })
}

function addReplyQuote(text: string) {
  if (props.disabled) return
  const capped = capReplyQuote(text)
  if (!capped.text) return
  replyQuotes.value = [...replyQuotes.value, {
    // generateUUID 而不是裸 crypto.randomUUID：后者要安全上下文，
    // HTTP 部署下是 undefined，引用按钮会静默失效
    id: generateUUID(),
    text: capped.text,
    truncated: capped.truncated,
  }]
  saveDraft(props.draftKey)
  focusInput()
}

function removeReplyQuote(id: string) {
  replyQuotes.value = replyQuotes.value.filter(quote => quote.id !== id)
  saveDraft(props.draftKey)
}

function insertFileRangeQuote(quote: FileRangeQuotePayload) {
  if (props.disabled) return
  insertFileNode({
    filePath: quote.filePath,
    lineStart: quote.lineStart,
    lineEnd: quote.lineEnd,
    snippet: quote.snippet,
    languageId: quote.languageId || null,
    capturedChangeCount: quote.capturedChangeCount,
  })
  refreshFileQuoteStale()
  saveDraft(props.draftKey)
}

function insertFileNode(attrs: Record<string, unknown>) {
  const ed = liveEditor()
  if (!ed || props.disabled) return
  const { state, dispatch } = ed.view
  const nodeType = state.schema.nodes.fileReference
  if (!nodeType) return

  const pos = state.selection.from
  const node = nodeType.create(attrs)
  let tr = state.tr.insert(pos, node)
  const space = state.schema.text(' ')
  tr = tr.insert(pos + node.nodeSize, space)
  tr = tr.setSelection(TextSelection.near(tr.doc.resolve(pos + node.nodeSize + 1)))
  dispatch(tr)
  ed.commands.focus()
}

function refreshFileQuoteStale() {
  const ed = liveEditor()
  if (!ed) return
  const workspace = props.workspace || ''
  refreshFileQuoteStaleFlags(ed, (filePath) =>
    workspace && sessionStore.fileQuoteRevision ? sessionStore.fileQuoteRevision(workspace, filePath) : 0)
}

watch(() => sessionStore.fileQuoteRevisions, () => refreshFileQuoteStale())
watch(() => props.workspace, () => refreshFileQuoteStale())

function getPlainText(): string {
  const body = liveEditor()?.getText({ blockSeparator: '\n' }).trim() ?? ''
  return `${serializeReplyQuotes(replyQuotes.value)}${body}`.trim()
}

function clearInput() {
  const ed = liveEditor()
  if (ed) {
    ed.commands.clearContent()
    editorContent.value = ''
  }
  replyQuotes.value = []
  pendingFiles.value.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl) })
  pendingFiles.value = []
  // 发送成功清空输入时同步清除对应草稿
  if (props.draftKey) draftStore.clearDraft(props.draftKey)
  // 清空后以「键已被发送清空」为新基准：dirty 复位、版本号对齐（clearDraft 推进了 generation），
  // 停用缓存实例的兜底保存不得再把旧文本写回该键
  dirty = false
  observeDraftGeneration(props.draftKey)
}

onMounted(() => {
  if (props.draftKey) {
    draftStore.activateDraftKey(props.draftKey)
    // restoreDraft 内部会对齐，这里兜底：draftKey 恰好为 null 的挂载（无会话过渡期）
    observeDraftGeneration(props.draftKey)
  }
  registerChatInput(props.registerKey, { insertFileReference, addReplyQuote, insertFileRangeQuote })
  restoreDraft(props.draftKey)
})

// KeepAlive 缓存的分屏实例重新激活时，以库内最新状态为基准恢复：停用期间同键草稿可能
// 已被活跃实例改写或随发送清空，不恢复会露出陈旧编辑器内容。onMounted 的首次挂载也会
// 触发一次 activated，用 activatedOnce 跳过。
const activatedOnce = ref(false)
onActivated(() => {
  if (!activatedOnce.value) {
    activatedOnce.value = true
    return
  }
  // Vue 把 KeepAlive 激活钩子延后到 post-flush，与卸载清理（从 KeepAlive 根钩子表移除）
  // 同轮时可能晚于销毁到达本实例：此时编辑器已 destroy，不能碰。
  if (!liveEditor()) return
  dirty = false
  restoreDraft(props.draftKey)
})
/** 输入框是否有未发送内容（文本或附件），供队列消息撤回前检查草稿冲突。 */
function hasDraft(): boolean {
  return editorContent.value.trim().length > 0 || pendingFiles.value.length > 0 || replyQuotes.value.length > 0
}

/** 撤回回填：清空当前内容后写入文本与附件。第三个参数省略时保留已有回复引用；传入数组则改成这组引用（队列撤回传空数组，避免和正文里的引用块叠两份）。 */
function restoreContent(
  text: string,
  files: File[],
  quotes?: Array<{ id: string; text: string; truncated: boolean }>,
) {
  const kept = (quotes ?? replyQuotes.value).map(quote => ({ ...quote }))
  clearInput()
  replyQuotes.value = kept
  if (text) {
    liveEditor()?.commands.setContent(`<p>${markedTextToEditorHtml(text)}</p>`)
    editorContent.value = text
  }
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      addPendingImage(file)
    } else {
      addPendingFile(file)
    }
  }
  // 撤回回填 / 失败回填是真实待发内容：切键 / 卸载时允许兜底保存。
  // addPendingImage/addPendingFile 内部的 saveDraft 已对齐版本号；文本部分走 setContent
  // 不触发 onUpdate，这里显式置位并记账。
  dirty = true
  observeDraftGeneration(props.draftKey)
}

defineExpose({ focusInput, insertFileReference, clearInput, getPlainText, hasDraft, restoreContent, insertText })

onBeforeUnmount(() => {
  unregisterChatInput(props.registerKey)
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', syncMobileViewport)
  }
  // 关闭面板 + 清理文件搜索防抖（逻辑归一到 composable，技术方案 §4.4）
  panels.closeAll()
  // 草稿已在 useEditor destroy 之前写入。这里再写会撞上已销毁的编辑器，把换行存成纯文本。
  if (props.draftKey) {
    draftStore.cancelFileLoad(props.draftKey)
    draftStore.deactivateDraftKey(props.draftKey)
  }
  clearFileLoadHint()
  const entry = props.draftKey ? draftStore.getDraft(props.draftKey) : undefined
  // 预览 URL 所有权已随草稿转移：仍有草稿条目时不 revoke，避免切回后预览失效
  if (!entry) {
    pendingFiles.value.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl) })
  }
  pendingFiles.value = []
  editor.value?.destroy()
})
</script>

<!-- 拆分子组件后样式须为非 scoped（:deep 已展平为普通后代选择器） -->
<style src="./chat-input.css"></style>
<style src="./chat-input-global.css"></style>
