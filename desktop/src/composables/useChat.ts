import { toApiError } from '../utils/apiError'
import { isElectronClient } from '../utils/platform'
import { ref, computed, watch, type Ref } from 'vue'
import { ElMessage } from 'element-plus'
import { api } from '../api'
import { fetchSessionMessagePage } from '../api/session-messages'
import { useSessionStore, type SessionEnvironmentInfo } from '../stores/session'
import { useAuthStore } from '../stores/auth'
import { useStreamWS } from './useStreamWS'
import {
  clearApprovalVoted,
  drainApprovalEcho,
  findPendingApproval,
  isApprovalRelaySupported,
  markApprovalVoted,
  markLocallyReleased,
  pendingApprovals,
  registerApprovalEcho,
  removeApproval,
  takePendingApprovals,
  upsertApproval,
} from './approvalQueue'
import { useChatQueue } from './useChatQueue'
import {
  guardUploadsBeforeSend,
  waitForMessageSaved,
  awaitExecutionSettled,
  SupersededWaitError,
  finalizeCancelledSession,
  editAndResendMessage,
} from './chatSessionActions'
import { loadDislikedIds } from './useMessageFeedback'
import { collectLocalUnsyncedSkills } from '../utils/localSkills'
import { collectAgentsMdContent } from '../utils/agentsMd'
import { mapMessagesWithFileChanges, mapCompactionEvents, mapProgressNotes, extractPendingQuestionsFromApiMessages } from '../utils/chatMessage'
import { sharedWorkspaceIdFromOptionValue } from '../utils/cloud-project'
import { newestUserMessageId } from './useMessageLocate'
import { applySessionListUserPreview } from '../components/task/sidebarVisual'
import { normalizeMessageRole, type QuestionAnswer } from '../types/chat'
import { shouldRefetchMessagesAfterTurn } from '../utils/sessionDispatch'

export type {
  ChatMessage,
  FileAttachment,
  MessageSegment,
  ToolCall,
  TodoItem
} from '../types/chat'
export { normalizeMessageRole }

import { uploadImages } from '../utils/imageUpload'
import { uploadPendingFiles } from '../utils/chatFileUpload'
import { copyLocalPendingFiles, type LocalPendingFile } from '../utils/chatLocalAttach'
import { generateUUID } from '../utils/uuid'
import { resolveBrowserLocalTarget } from '../utils/local-workspace'
import { validateHttpsGitUrl } from '../utils/cloud-project'
import { nowDateTime } from '../utils/datetime'
import type { ApprovalHint } from '../components/chat/ApprovalStack.vue'

/** 待发非图片文件：File + （LOCAL 模式）本机绝对路径。 */
export type PendingUploadFile = LocalPendingFile

export type { ApprovalItem } from './approvalQueue'

// Module-level shared approval queue lives in ./approvalQueue so that useStreamWS can
// consume the same state without importing useChat (circular dependency).
// IPC listener must close over a stable ref, not a per-useChat() instance.
let approvalListenerSetup = false

function ensureApprovalListener() {
  // isElectronClient() 是函数调用无法收窄 window.electronAPI，这里保留显式判空（函数调用口径统一，OD-15）
  const electron = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!electron || approvalListenerSetup) return
  approvalListenerSetup = true

  ;electron.onToolApprovalRequest((data: { requestId: string; toolName: string; description: string; sessionId?: number; dangerReason?: string; approvalHint?: ApprovalHint }) => {
    const sid = data.sessionId != null ? String(data.sessionId) : undefined
    upsertApproval({
      requestId: data.requestId,
      toolName: data.toolName,
      description: data.description,
      sessionId: sid,
      dangerReason: data.dangerReason,
      approvalHint: data.approvalHint,
      source: 'local',
    })
  })

  ;electron.onToolApprovalDismiss((data: { requestId: string }) => {
    removeApproval(data.requestId)
  })
}

/** Shared tool-approval queue for main chat and side tasks. */
export function useToolApprovals() {
  const isElectron = isElectronClient()
  ensureApprovalListener()

  async function confirmApproval(requestId: string, approved: boolean, alwaysAllow = false) {
    const item = findPendingApproval(requestId)
    removeApproval(requestId)
    markApprovalVoted(requestId)
    // alwaysAllow 只在 approved 时有意义；deny 永远不带该标记
    const allowForRule = approved && alwaysAllow
    const sessionId = item?.sessionId
    if (sessionId) {
      const { sendToolApproval } = useStreamWS()
      const sent = await sendToolApproval(sessionId, requestId, approved, allowForRule)
      if (!sent) {
        // 发送失败（断线/重连超时）时必须把审批项放回：服务端仍停在 WAITING_APPROVAL
        // 等回包，静默移除会让用户失去重试入口、任务像卡死。
        clearApprovalVoted(requestId)
        if (item) upsertApproval(item)
        ElMessage.error('审批发送失败，网络连接不可用，请重试')
        return
      }
    }
    if (!isElectron) {
      // 浏览器 / 移动端只投票：没有本地等待需要解锁
      return
    }
    if (!sessionId || !isApprovalRelaySupported()) {
      // 旧后端（connected 帧未声明 approvalRelay）或无会话的本地卡：不会等到回声，直接按本地选择放行
      markLocallyReleased(requestId)
      await window.electronAPI?.respondToolApprovalRemote(requestId, approved, allowForRule)
      return
    }
    // 支持中继：放行只认 tool_approval_resolved 回声；期间按 §4.5-6 重发同一票
    registerApprovalEcho(requestId, {
      sessionId,
      approved,
      alwaysAllow: allowForRule,
      resend: async () => {
        const { sendToolApproval: resendVote } = useStreamWS()
        return resendVote(sessionId, requestId, approved, allowForRule)
      },
    })
  }

  /**
   * 清空待审批队列。
   * @param onlySessionId 仅清理指定会话的审批项；不传则清空全部（登出等全局场景）。
   * 新建任务/面板卸载时必须传入当前会话，否则会误拒边路任务/子代理仍在等待的审批。
   */
  function clearPendingApprovals(onlySessionId?: string | null) {
    const items = takePendingApprovals(onlySessionId)
    for (const item of items) {
      // Electron：解锁主进程，避免 requestToolApproval() Promise 悬挂；不补发投票，
      // 避免在桌面上看 CLI 任务时一切走会话就替那次执行投出拒绝。
      if (item.requestId && isElectron) {
        void window.electronAPI?.respondToolApprovalRemote(item.requestId, false, false)
      }
    }
    // 已投票但一直没等到回声的项：同一触发点按拒绝兜底放行（§4.5-7）
    const drained = drainApprovalEcho((entry) => onlySessionId == null || entry.sessionId === onlySessionId)
    if (isElectron) {
      for (const requestId of drained) {
        void window.electronAPI?.respondToolApprovalRemote(requestId, false, false)
      }
    }
  }

  return { pendingApprovals, confirmApproval, clearPendingApprovals }
}

const FILE_REF_PATTERN = /@\{([^}]+)\}@/g

/**
 * 判断文件引用是否已是绝对路径：POSIX（/opt/...，含服务端 runtime incoming）
 * 或 Windows 盘符（C:\Users\...，LOCAL 本机附件拷贝落点）。
 * CLOUD 时代服务端路径恒为 POSIX 所以没暴露；LOCAL 附件在 Windows 上
 * 是盘符形态，只认 '/' 会把 `C:\...` 当相对路径拼坏引用。
 */
export function isAbsoluteFileRef(refPath: string): boolean {
  return /^([a-zA-Z]:[\\/]|\/)/.test(refPath)
}

/**
 * 把消息中的文件引用相对路径改写为工作区绝对路径。
 * 必须在乐观 UI 插入与 WS 发送之前对同一份文本执行，
 * 保证用户气泡展示的内容与服务端实际收到/持久化的一致。
 */
export function resolveFileRefPaths(text: string, workspace: string): string {
  if (!text.includes('@{') || !workspace) return text
  FILE_REF_PATTERN.lastIndex = 0
  return text.replace(FILE_REF_PATTERN, (_, relPath: string) => {
    // Skip absolute paths (runtime incoming uploads / local machine attachments)
    if (isAbsoluteFileRef(relPath)) return `@{${relPath}}@`
    const absPath = workspace.replace(/\/$/, '') + '/' + relPath.replace(/^\//, '')
    return `@{${absPath}}@`
  })
}

export function isCurrentChatSession(
  localSessionId: string | null,
  activeSessionId: string | null,
  expectedSessionId: string | null,
  switching: boolean
): boolean {
  return !switching
    && localSessionId === expectedSessionId
    && activeSessionId === expectedSessionId
}

/**
 * D4：只有网络 / HTTP 层失败才算「加载失败」，业务拒绝保持静默。
 * 拦截器把业务错误（HTTP 200 + code!=0，如「会话尚未落库」）包装成带数字 code 的
 * Error 且已自行 toast；axios 自身的网络 / HTTP 错误（断网、5xx、超时）code 是
 * 字符串（ERR_NETWORK / ERR_BAD_REQUEST / ECONNABORTED 等）。按「code 是否为
 * 数字」区分两类——不能用 code == null 判断，axios 错误几乎都带字符串 code。
 */
function isBusinessRejection(e: unknown): boolean {
  return typeof (e as { code?: unknown } | null)?.code === 'number'
}

export function useChat(agentId: Ref<string>, executionMode: Ref<string>, selectedModelId?: Ref<number | undefined>, permissionLevel?: Ref<string>) {
  const sessionStore = useSessionStore()
  const authStore = useAuthStore()
  const { connect, subscribe, unsubscribe, sendMessage: wsSendMessage, cancel: wsCancel, retryExecution: wsRetryExecution, sendAskUserQuestionsResult, enqueueMessage: wsEnqueueMessage, pendingCallbacks, setActiveExecution } = useStreamWS()
  const { pendingApprovals, confirmApproval, clearPendingApprovals } = useToolApprovals()

  const sending = ref(false)
  // —— 静默失败可见化（技术方案 2026-11-07）：历史 / 上拉加载失败态 ——
  // 按 sessionId 记（D7）：组件侧 computed 与当前 sessionId 比对后判定，加载成功
  // 无条件清空；切会话旧错误自动失活，不与 switchingSession/initialLoading 状态机耦合。
  const historyLoadError = ref<{ sessionId: string } | null>(null)
  const olderLoadError = ref<{ sessionId: string } | null>(null)
  const initializingWorkspace = ref(false)
  const initializingWorkspaceLabel = ref('')
  const switchingSession = ref(false)
  const sendingSessionId = ref<string | null>(null)
  const sessionId = ref<string | null>(null)
  const dispatch = computed(() => sessionId.value ? sessionStore.getSessionDispatch(sessionId.value) : undefined)
  const workspace = ref('')
  const cloudProjectKey = ref('')
  const workspaceMode = ref<string>('new')
  const gitCloneUrl = ref('')
  const gitBranch = ref('')
  const cloudProjects = ref<Array<{ name: string; path: string; isGit: boolean }>>([])
  const agentName = ref('Agent')
  const startedAt = ref<string | null>(null)
  let restoreGeneration = 0
  /** fetchMessages 的按 sid 序号（latest-wins）：同 sid 并发只认后发起的那次，成功/失败分支都校验。 */
  const messageFetchSeq = new Map<string, number>()

  const isElectron = isElectronClient()

  function isActivePhase(phase?: string | null) {
    return phase === 'RUNNING' || phase === 'RESUMING' || phase === 'WAITING_APPROVAL' || phase === 'CANCELLING'
  }

  // Computed refs from store — reactive to active session
  const messages = computed(() => sessionStore.activeMessages)
  const todos = computed(() => sessionStore.activeTodos)
  const activities = computed(() => sessionStore.activeActivities)
  const contextWindow = computed(() => sessionStore.activeContextWindow)

  async function fetchMessages(options?: { preserveLiveStream?: boolean; sessionId?: string; forceLatest?: boolean }) {
    const sid = options?.sessionId ?? sessionId.value
    if (!sid) return
    if (sessionStore.isHistoryAnchored(sid) && !options?.forceLatest) return
    if (options?.forceLatest) sessionStore.setHistoryAnchored(sid, false)
    const anchorEpoch = sessionStore.historyAnchorEpochOf(sid)
    sessionStore.clearMessagePageState(sid)
    // 同 sid 并发 latest-wins（技术方案 2026-12-29 §3.4）：A→B→A 两次 fetch 并发时只认后发起的那次
    const seq = (messageFetchSeq.get(sid) ?? 0) + 1
    messageFetchSeq.set(sid, seq)
    try {
      const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5 })
      if (messageFetchSeq.get(sid) !== seq) return
      // 迟到的跨会话成功响应不得清掉其他会话的错误态：只清自己的（D7 按 sid 记）
      if (historyLoadError.value?.sessionId === sid) historyLoadError.value = null
      if (sessionStore.historyAnchorEpochOf(sid) !== anchorEpoch) return
      const raw: Array<Record<string, unknown>> = data?.messages || []
      for (const pendingQuestion of extractPendingQuestionsFromApiMessages(raw)) {
        sessionStore.appendAskQuestion(sid, pendingQuestion)
      }
      const { messages, allChanges } = mapMessagesWithFileChanges(raw)
      // 正在流式输出的 tracked 气泡由 applyFetchedMessages 保留在尾部。
      // 运行中工具禁止合并进 REST 历史：结果事件只会落到 tracked 气泡，
      // 合并出的副本永远等不到结果事件，会变成永不结束的幻影转圈。
      sessionStore.applyFetchedMessages(sid, messages, {
        preserveStreamingAssistant: Boolean(options?.preserveLiveStream),
      })
      sessionStore.setFileChanges(sid, allChanges)
      // 会话消息加载后回显该会话内的点踩状态
      void loadDislikedIds(sid)
      // mapper 自身接受 undefined | null 并对空/非数组返回 []（OD-15：守卫收敛到 mapper）
      sessionStore.setCompactionEvents(sid, mapCompactionEvents(data?.compactionEvents))
      // 执行进展播报历史（2026-11-30 §3.7）：随首屏下发，按 id 与实时事件去重
      sessionStore.setProgressNotes(sid, mapProgressNotes(data?.progressNotes))
      sessionStore.setMessagePageState(
        sid,
        Boolean(data?.hasMore),
        data?.nextBeforeMessageId != null ? String(data.nextBeforeMessageId) : null
      )
    } catch (e) {
      // 同 sid 迟到失败同样丢弃：A→B→A 时第一次 A 的失败不得把 historyLoadError 记到当前 A 上
      if (messageFetchSeq.get(sid) !== seq) return
      // 业务拒绝（拦截器已 toast，如新建会话尚未落库）保持静默；仅网络 / HTTP 层失败置错误态（D4）。
      // 写入按「当前会话」守卫（B2/R2）：新鲜失败（用户正看着的会话）必须记录；
      // 迟到的跨会话失败（sid 已不是当前会话）必然被丢弃，不覆盖当前会话的错误态
      if (!isBusinessRejection(e) && sessionId.value === sid) {
        historyLoadError.value = { sessionId: sid }
      }
    }
  }

  /** 历史加载失败重试：清错误态后强制绕过 history-anchored 门重新拉取 */
  async function retryHistoryLoad() {
    historyLoadError.value = null
    await fetchMessages({ forceLatest: true, sessionId: sessionId.value ?? undefined })
  }

  async function loadOlderMessages() {
    if (!sessionId.value) return false
    const sid = sessionId.value
    if (sessionStore.activeMessageLoadingOlder || !sessionStore.activeMessageHasMore || !sessionStore.activeMessageNextBeforeId) {
      return false
    }
    sessionStore.setLoadingOlderMessages(sid, true)
    try {
      const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5, beforeMessageId: sessionStore.activeMessageNextBeforeId })
      // 同 fetchMessages：只清自己会话的错误态，迟到跨会话响应不动别人的（B2）
      if (olderLoadError.value?.sessionId === sid) olderLoadError.value = null
      const raw: Array<Record<string, unknown>> = data?.messages || []
      const { messages: olderMessages, allChanges } = mapMessagesWithFileChanges(raw)
      sessionStore.prependMessages(sid, olderMessages)
      const existingChanges = sessionStore.getFileChanges(sid)
      sessionStore.setFileChanges(sid, [...allChanges, ...existingChanges])
      sessionStore.setMessagePageState(
        sid,
        Boolean(data?.hasMore),
        data?.nextBeforeMessageId != null ? String(data.nextBeforeMessageId) : null
      )
      return olderMessages.length > 0
    } catch (e) {
      // 同 fetchMessages（D4）：业务拒绝静默；网络 / HTTP 层失败置错误态。
      // 写入按「当前会话」守卫（B2/R2），迟到跨会话失败不覆盖；仍 return false，
      // 加载返回值语义不变（useChatScroll 的滚动定位行为不受影响，D8）
      if (!isBusinessRejection(e) && sessionId.value === sid) {
        olderLoadError.value = { sessionId: sid }
      }
      return false
    } finally {
      sessionStore.setLoadingOlderMessages(sid, false)
    }
  }

  /** 搜索定位窗口之后的轮次。滚近底部时静默接上，直到没有更新的轮次。 */
  async function loadNewerMessages() {
    if (!sessionId.value) return false
    const sid = sessionId.value
    const afterId = sessionStore.getMessageNextAfterId(sid)
    if (sessionStore.getMessageLoadingNewer(sid) || !sessionStore.getMessageHasNewer(sid) || !afterId) {
      return false
    }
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

  async function fetchTodos() {
    const sid = sessionId.value
    if (!sid) return
    try {
      const { data } = await api.get(`/sessions/${sid}/todos`)
      sessionStore.setTodos(sid, data || [])
    } catch {
      // session might not exist yet
    }
  }

  function uploadChatImages(files: File[]): Promise<string[]> {
    return uploadImages(files, sessionId.value)
  }

  function resolveWorkspaceInitLabel(): string {
    if (executionMode.value === 'CLOUD' && workspaceMode.value === 'git' && gitCloneUrl.value) {
      return '正在克隆仓库...（可能需要 1-2 分钟）'
    }
    if (executionMode.value === 'CLOUD') {
      return '正在初始化工作区...'
    }
    return '正在创建任务...'
  }

  function syncMissingSessionFromStore() {
    if (sessionId.value || !sessionStore.activeSessionId) return
    sessionId.value = sessionStore.activeSessionId
    const active = sessionStore.activeSession
    if (active) {
      agentId.value = String(active.agentId)
      if (active.workspace) workspace.value = active.workspace
      if (active.agentName) agentName.value = active.agentName
    }
  }

  function requireCurrentSession(expectedSessionId: string | null): boolean {
    if (switchingSession.value) {
      ElMessage.warning('会话正在切换，请稍后重试')
      return false
    }
    if (isCurrentChatSession(
      sessionId.value,
      sessionStore.activeSessionId,
      expectedSessionId,
      switchingSession.value
    )) return true
    ElMessage.warning('会话已切换，请重新发送')
    return false
  }

  /**
   * 两个发送入口（sendMessage / sendMessageAndWaitForSave）的公共前置：
   * 上传附件 → 连接 WS → 按需建会话 → 解析文本/收集本地技能 → 注册流式气泡 → WS 发送。
   * 任一步骤失败时统一清理（复位 sending、移除尾部空 assistant、提示、刷新会话）并返回 null。
   */
  async function prepareAndSendMessage(text: string, files?: File[], pendingUploads?: PendingUploadFile[]): Promise<string | null> {
    if ((!text && (!files || files.length === 0) && (!pendingUploads || pendingUploads.length === 0)) || sending.value) return null
    syncMissingSessionFromStore()
    const targetSessionId = sessionStore.activeSessionId
    if (sessionId.value !== targetSessionId) {
      ElMessage.warning('会话已切换，请重新发送')
      return null
    }

    sending.value = true
    startedAt.value = new Date().toISOString()

    // 浏览器新建 LOCAL 的边界（技术方案 2026-11-17）：只能复用已有本地工作区（执行端沿用
    // 工作区绑定设备，浏览器只是消息入口）；未选定工作区（远程新建本地目录）仍不可用。
    if (executionMode.value === 'LOCAL' && !isElectron && !sessionId.value && !workspace.value) {
      ElMessage.error('请先选择一台在线本地设备和该设备上的工作区或默认目录')
      sending.value = false
      return null
    }

    // 入口捕获的会话 id：WS 发送是异步的，等待期间用户可能切到别的会话，
    // 失败回滚必须写回消息实际发往的会话（见 editAndResend 的 M-10 口径）
    let rollbackSessionId: string | null = null

    try {
      // Upload images to OSS
      const imageUrls = await uploadChatImages(files || [])
      // 图片全部失败且无待传文件：直接中止，不建会话不发文字-only 消息
      if ((files?.length ?? 0) > 0 && imageUrls.length === 0 && (!pendingUploads || pendingUploads.length === 0)) {
        ElMessage.error('图片全部上传失败，已取消发送')
        sending.value = false
        return null
      }

      // Ensure WS connection is established
      await connect()

      if (!requireCurrentSession(targetSessionId)) {
        sending.value = false
        return null
      }

      // Create session if needed
      if (!sessionId.value) {
        // 本机目录选择器只在本机设备（或未选设备）时弹出：已选远程设备时工作区必须来自
        // 该设备的工作区列表 / 默认目录，不能把本机刚选的路径绑到远程设备。
        let pickedLocalDirectory = false
        if (executionMode.value === 'LOCAL' && isElectron && !workspace.value) {
          const selected = sessionStore.selectedLocalDevice()
          if (selected != null && !selected.current) {
            ElMessage.error('请先选择该设备上的工作区或默认目录')
            sending.value = false
            return null
          }
          const dir = await window.electronAPI?.selectDirectory()
          if (dir) {
            workspace.value = dir
            pickedLocalDirectory = true
          } else {
            sending.value = false
            return null
          }
        }

        let environmentInfo: SessionEnvironmentInfo | undefined
        // 新建 LOCAL（技术方案 2026-11-17 / 2026-12-11 修复）：设备绑定与环境快照沿用所选
        // 工作区（端点条目 → 会话实体回退 → 全无则未绑定，交服务端惰性认领）。
        // Electron 与浏览器同一口径：在 A 设备客户端选 B 设备的工作区建任务，必须仍由
        // B 设备执行（工作区路径在 A 上不存在，绑 A 必然失败）。
        // browserLocalTarget 非 null = 沿用决策已做出（deviceId 可为空 = 该工作区从未绑定，
        // 同样不绑本机、交惰性认领）；null = 无任何沿用数据（Electron 的新目录），
        // 维持原行为：环境快照取本机、设备绑定本机——新目录只可能在本机。
        let browserLocalTarget: { deviceId?: string; deviceName?: string } | null = null
        if (executionMode.value === 'LOCAL' && !pickedLocalDirectory) {
          const selected = sessionStore.selectedLocalDevice()
          if (selected) {
            browserLocalTarget = {
              deviceId: selected.deviceId,
              deviceName: selected.deviceName,
            }
          } else {
            const resolved = resolveBrowserLocalTarget(workspace.value, sessionStore.localWorkspaces, sessionStore.sessions)
            if (resolved) {
              environmentInfo = resolved.environmentInfo
              browserLocalTarget = {
                deviceId: resolved.deviceId ?? undefined,
                deviceName: resolved.deviceName ?? undefined,
              }
            }
          }
        }
        if (executionMode.value === 'LOCAL' && isElectron && environmentInfo == null && window.electronAPI?.getEnvironmentInfo) {
          // 给其他设备远程新建时环境快照由服务端按目标设备覆盖，不取发起端本机。
          const selected = sessionStore.selectedLocalDevice()
          if (pickedLocalDirectory || selected == null || selected.current) {
            environmentInfo = await window.electronAPI.getEnvironmentInfo(workspace.value || undefined)
          }
        }

        if (executionMode.value === 'CLOUD' && workspaceMode.value === 'git') {
          const gitError = validateHttpsGitUrl(gitCloneUrl.value)
          if (gitError) {
            ElMessage.error(gitError)
            sending.value = false
            return null
          }
        }

        initializingWorkspace.value = true
        initializingWorkspaceLabel.value = resolveWorkspaceInitLabel()
        try {
          const sharedWorkspaceId = executionMode.value === 'CLOUD'
            ? sharedWorkspaceIdFromOptionValue(cloudProjectKey.value)
            : null
          const sessionData = await sessionStore.createSession(
            agentId.value,
            sharedWorkspaceId != null ? 'CLOUD' : executionMode.value,
            // CLOUD 常规新建态 workspace 为 ''（→ undefined，走后端自动建目录）；
            // 总览「用于新任务」带入的显式目录同样要传到后端（本地模式一直是这个口径）
            sharedWorkspaceId != null ? undefined : (workspace.value || undefined),
            environmentInfo,
            selectedModelId?.value,
            permissionLevel?.value,
            executionMode.value === 'CLOUD' ? cloudProjectKey.value || undefined : undefined,
            sharedWorkspaceId != null ? undefined : (executionMode.value === 'CLOUD' ? workspaceMode.value : undefined),
            sharedWorkspaceId == null && executionMode.value === 'CLOUD' && workspaceMode.value === 'git' ? gitCloneUrl.value : undefined,
            sharedWorkspaceId == null && executionMode.value === 'CLOUD' && workspaceMode.value === 'git' ? (gitBranch.value || undefined) : undefined,
            browserLocalTarget
          )
          sessionId.value = sessionData.id
          sessionStore.setActiveSession(sessionData.id)
          if (sessionData.workspace) {
            workspace.value = sessionData.workspace
          }
          if (sessionData.agentName) {
            agentName.value = sessionData.agentName
          }
        } finally {
          initializingWorkspace.value = false
          initializingWorkspaceLabel.value = ''
        }
      }

      const sid = sessionId.value!
      // 失败回滚的目标会话：此后即使用户切走也不跟着变
      rollbackSessionId = sid
      // 非图片文件在会话落库后处理：CLOUD 上传到 runtime incoming；
      // LOCAL+Electron 拷贝到本机 ~/.mao/attachments（文件不出本机）
      let resolvedText = text || ''
      let uploadedFileCount = 0
      if (pendingUploads && pendingUploads.length > 0) {
        if (executionMode.value === 'LOCAL' && isElectron) {
          const copied = await copyLocalPendingFiles(resolvedText, pendingUploads, sid)
          resolvedText = copied.text
          uploadedFileCount = copied.copiedCount
        } else {
          const uploaded = await uploadPendingFiles(
            resolvedText,
            pendingUploads.map((item) => item.file),
            sid
          )
          resolvedText = uploaded.text
          uploadedFileCount = uploaded.uploadedCount
        }
      }
      const canSend = await guardUploadsBeforeSend({
        imageCount: files?.length ?? 0,
        imageUrls,
        fileCount: pendingUploads?.length ?? 0,
        uploadedFileCount,
        resolvedText,
        failureLabel: executionMode.value === 'LOCAL' && isElectron ? '拷贝' : undefined,
      })
      if (!canSend) {
        sending.value = false
        return null
      }
      // Resolve file reference relative paths to absolute paths — before both
      // the optimistic UI insert and the WS send so they stay consistent
      resolvedText = resolveFileRefPaths(resolvedText, workspace.value)
      const localSkills = await collectLocalUnsyncedSkills(executionMode.value, isElectron)
      const agentsMdContent = await collectAgentsMdContent(workspace.value, executionMode.value, isElectron)
      if (!requireCurrentSession(sid)) {
        sending.value = false
        return null
      }

      // Track which session is sending (set AFTER session creation so ID is correct)
      sendingSessionId.value = sid

      // Clear previous turn's todos / execution error banner
      sessionStore.clearTodos(sid)
      sessionStore.clearExecutionError(sid)

      if (sessionStore.isHistoryAnchored(sid)) {
        sessionStore.setHistoryAnchored(sid, false)
        await fetchMessages({ sessionId: sid, forceLatest: true })
      }

      // 临时 ID 同时用于匹配直发抢占失败后的入队回执（可能由其他端触发）。
      const eventId = generateUUID()
      sessionStore.addUserMessage(sid, {
        id: `msg_${eventId}_user`,
        role: 'user',
        content: resolvedText,
        createdAt: nowDateTime(),
        images: imageUrls.length > 0 ? imageUrls : undefined,
        senderUserId: authStore.user?.id,
        sender: authStore.user != null ? {
          id: authStore.user.id,
          displayName: authStore.user.displayName || authStore.user.username || null,
          avatarUrl: authStore.user.avatarUrl || null,
        } : undefined,
      })
      applySessionListUserPreview(sid, resolvedText, imageUrls.length > 0, {
        findSideTaskRootKey: (id) => sessionStore.findSideTaskRootKey(id),
        updateSession: (id, updates) => sessionStore.updateSession(id, updates),
      })

      // Register streaming assistant bubble so WS deltas attach here instead of inserting a second bubble
      sessionStore.ensureStreamingAssistantMessage(sid)

      // Subscribe to this session's events
      // 分屏 D20：主会话 owner 固定 'main:chat'（不含 paneId），跨 Pane 移动 chat 无退订/重订抖动
      subscribe(sid, 'main:chat')


      // Send message via WS
      setActiveExecution(sid, eventId)
      const sent = await wsSendMessage(sid, resolvedText, eventId, imageUrls, localSkills, agentsMdContent)
      if (!sent) {
        throw new Error('消息发送失败，网络连接不可用，请重试')
      }

      return sid
    } catch (error: any) {
      sending.value = false
      initializingWorkspace.value = false
      initializingWorkspaceLabel.value = ''
      if (rollbackSessionId) {
        // 回滚乐观插入的用户消息与 assistant 占位，避免失败后留下幽灵气泡
        // （内容被修改后重发时，尾部保留逻辑无法识别旧乐观消息，会双条上屏）。
        // 必须用入口捕获的会话：期间用户可能已切到别的会话，用 sessionId.value
        // 会删掉当前会话的消息、甚至销毁它正在流式输出的气泡。
        sessionStore.removeTrailingEmptyAssistant(rollbackSessionId)
        sessionStore.removeLastUserMessage(rollbackSessionId)
        sessionStore.fetchSession(rollbackSessionId)
      }
      if (!toApiError(error).toastShown) {
        const failedBeforeSession = rollbackSessionId == null
        ElMessage.error(
          error?.response?.data?.message
          || error?.message
          || (failedBeforeSession ? '任务创建失败' : 'Agent 执行中断')
        )
      }
      return null
    }
  }

  async function sendMessage(text: string, files?: File[], pendingUploads?: PendingUploadFile[]) {
    const sid = await prepareAndSendMessage(text, files, pendingUploads)
    if (!sid) return

    try {
      // Wait for completion (session_status reaches COMPLETED/FAILED)
      await awaitExecutionSettled(sid)

      sending.value = false
      if (startedAt.value) {
        const lastMsg = messages.value[messages.value.length - 1]
        if (lastMsg && lastMsg.role === 'assistant') {
          lastMsg.durationMs = Date.now() - new Date(startedAt.value).getTime()
        }
        startedAt.value = null
      }
      // Refresh session to pick up server-generated title/summary
      if (sessionId.value) {
        sessionStore.fetchSession(sessionId.value)
        // 重拉消息，把单条流式气泡换成可折叠的分步历史。队列即将自动消费时不拉。
        if (shouldRefetchMessagesAfterTurn(
          sessionStore.getQueueMessages(sessionId.value).length,
          sessionStore.getSessionDispatch(sessionId.value),
        )) {
          fetchMessages()
        }
      }
    } catch (error: any) {
      if (error instanceof SupersededWaitError) return
      sending.value = false
      initializingWorkspace.value = false
      initializingWorkspaceLabel.value = ''
      // 回滚写回发起发送的会话：等待执行期间用户可能已切到别的会话，
      // 不能摘掉当前会话尾部的气泡（可能就是它正在流式输出的那条）
      sessionStore.removeTrailingEmptyAssistant(sid)
      if (!toApiError(error).toastShown) {
        ElMessage.error(
          error?.response?.data?.message
          || error?.message
          || 'Agent 执行中断'
        )
      }
      sessionStore.fetchSession(sid)
    }
  }

  /**
   * 发送消息并等待消息保存确认
   * @returns true 表示消息已发出（可清空输入框）；false 表示发送失败（保留输入以便重试）
   */
  async function sendMessageAndWaitForSave(text: string, files?: File[], pendingUploads?: PendingUploadFile[]): Promise<boolean> {
    const sid = await prepareAndSendMessage(text, files, pendingUploads)
    if (!sid) return false

    // 等待消息保存确认后立即返回，解锁输入框；Agent 在后台继续执行
    // 完成后的 sending / 刷新由 phase watcher 处理
    // 超时不得当作保存成功，否则 ChatPanel 会误清空输入并表现为「发送成功」
    let queued = false
    const saved = await waitForMessageSaved(sid, { onQueued: () => { queued = true } })

    // 保存确认后按实际 phase 同步 sending：
    // - Agent 尚未进入 RUNNING 时复位，避免误显示停止按钮
    // - 若 RUNNING 已先到达则保持 true；后续由 phase watcher 接管
    // 必须用本次发送的 sid，而非 activeSession（等待期间用户可能已切走会话）
    if (String(sessionId.value) === String(sid)) {
      sending.value = dispatch.value ? dispatch.value.mainState !== 'IDLE' : isActivePhase(sessionStore.getSessionPhase(sid))
    }
    if (queued) return true // 已入队，无需等待本轮执行收尾

    if (!saved) {
      // 服务端未确认落库（落库前拒绝：本地执行端未连接 / 会话被占用 / 预算 BLOCK 等；
      // 或 60s 超时）：回滚乐观插入的用户消息与 assistant 占位，避免「没发出去却上屏」
      // 的幽灵气泡。输入框文字由调用方（ChatPanel !saved 分支）保留，便于重试。
      // removeLastUserMessage 只删 msg_/side_user_ 临时 id——若迟到的 user_message_saved
      // 已把 id 换成服务端真实值（超时竞态），两个移除都是 no-op，不会误删已落库消息。
      sessionStore.removeTrailingEmptyAssistant(sid)
      sessionStore.removeLastUserMessage(sid)
      return false
    }

    // Fire-and-forget：记录本轮执行耗时（不阻塞返回）
    if (!pendingCallbacks.has(sid)) {
      awaitExecutionSettled(sid).then(() => {
        if (startedAt.value) {
          // 必须按本次发送的 sid 取消息：messages 绑的是活跃会话，等待期间用户可能已切走，
          // 否则耗时会写到另一个会话最后一条 assistant 上。
          const list = sessionStore.getMessages(sid)
          const lastMsg = list[list.length - 1]
          if (lastMsg && lastMsg.role === 'assistant') {
            lastMsg.durationMs = Date.now() - new Date(startedAt.value).getTime()
          }
          startedAt.value = null
        }
      }).catch(error => {
        if (error instanceof SupersededWaitError) return
        startedAt.value = null
      })
    }
    return true
  }

  async function stopTask(onFailure?: () => void) {
    const sid = sessionId.value
    if (!sid || !dispatch.value?.canStopTask || dispatch.value.mainState !== 'IDLE') return onFailure?.()
    // 不调用 finalizeCancelledSession：已完成的主轮次不是本次取消对象。
    if (!await wsCancel(sid, true)) {
      onFailure?.()
      ElMessage.error('停止失败，网络连接不可用，请重试')
    }
  }

  async function stopExecution() {
    if (!sessionId.value) return
    const sid = sessionId.value

    const cancelled = await wsCancel(sid)
    if (!cancelled) {
      ElMessage.error('停止失败，网络连接不可用，请重试')
      return
    }

    sending.value = false
    sendingSessionId.value = null
    startedAt.value = null

    // 与边路任务共用的取消收尾：清流式/思考/压缩状态、标记气泡已中止、唤醒等待收敛的调用方
    finalizeCancelledSession(sid)
  }

  async function retryExecution(onFailure?: () => void) {
    const sid = sessionId.value
    if (!sid) return onFailure?.()
    sending.value = true
    sessionStore.clearExecutionError(sid)
    const ok = await wsRetryExecution(sid)
    if (!ok) {
      if (sessionId.value === sid) sending.value = false
      onFailure?.()
      ElMessage.error('重试失败，网络连接不可用，请重试')
      return
    }
    // 续跑没有新用户消息；等第一条实际增量再建气泡，拒绝时不挤掉旧回复。
    // 注册 pendingCallbacks：error 事件 reject 到本地 catch 复位 sending，避免幽灵运行中
    try {
      await awaitExecutionSettled(sid)
      if (sessionId.value === sid) {
        sending.value = false
      }
    } catch (error) {
      if (error instanceof SupersededWaitError) return
      onFailure?.()
      if (sessionId.value === sid) {
        sending.value = false
        startedAt.value = null
      }
    }
  }

  /**
   * 编辑最后一条用户消息并重新发送
   *
   * images 三态语义（D5）：undefined（未传）= 沿用原消息图片（向后兼容）；
   * 数组（含空数组）= 显式指定本次重发的图片集合。不能用「length > 0」回落——
   * 那样「移除全部图片」无法表达，传 [] 会照发原图。
   */
  async function editAndResend(messageId: string, newContent: string, images?: string[] | null) {
    const sid = sessionId.value
    if (!sid || !requireCurrentSession(sid)) return

    // 乐观截断 / 改写 / 回滚与 ws 发送走 chatSessionActions.editAndResendMessage（边路任务同一实现），
    // 这里只提供主会话自己的忙碌态、会话守卫与成功收尾
    await editAndResendMessage({
      sessionId: sid,
      messageId,
      newContent,
      images,
      executionMode: executionMode.value,
      workspace: workspace.value,
      isElectron,
      subscribeOwner: 'main:chat',
      isRunning: () => sending.value,
      setRunning: (running) => {
        sending.value = running
      },
      isStillCurrent: () => requireCurrentSession(sid),
      onStarted: () => {
        startedAt.value = new Date().toISOString()
      },
      onAborted: () => {
        startedAt.value = null
      },
      onSettled: (targetSid) => {
        if (startedAt.value) {
          const sidMsgs = sessionStore.getMessages(targetSid)
          const lastMsg = sidMsgs[sidMsgs.length - 1]
          if (lastMsg && lastMsg.role === 'assistant') {
            lastMsg.durationMs = Date.now() - new Date(startedAt.value).getTime()
          }
          startedAt.value = null
        }
        sessionStore.fetchSession(targetSid)
        if (shouldRefetchMessagesAfterTurn(
          sessionStore.getQueueMessages(targetSid).length,
          sessionStore.getSessionDispatch(targetSid),
        )) {
          fetchMessages({ sessionId: targetSid })
        }
      },
    })
  }

  // Watch phase changes for state sync.
  // This watcher fires both on actual phase transitions AND when activeSession
  // changes (e.g. null → session). The latter triggers with whatever phase the
  // session currently has (often IDLE), which would incorrectly reset sending.
  // Guard: only handle transitions where oldPhase is defined (real phase change).
  watch(() => sessionStore.activeSession?.phase, (phase, oldPhase) => {
    // Skip during session switches — restoreSession handles state sync
    if (switchingSession.value) return
    // Skip if this is a session switch, not a phase change (oldPhase is undefined)
    if (oldPhase === undefined) return

    // Skip if phase didn't actually change
    if (phase === oldPhase) return

    if (phase === 'CANCELLED' || phase === 'COMPLETED' || phase === 'FAILED' || phase === 'IDLE') {
      sending.value = false
      sendingSessionId.value = null
      if (sessionId.value && pendingCallbacks.has(sessionId.value)) {
        const cb = pendingCallbacks.get(sessionId.value)
        pendingCallbacks.delete(sessionId.value)
        cb?.resolve?.()
      }
      if (sessionId.value) {
        sessionStore.fetchSession(sessionId.value)
        if (shouldRefetchMessagesAfterTurn(
          sessionStore.getQueueMessages(sessionId.value).length,
          sessionStore.getSessionDispatch(sessionId.value),
        )) {
          fetchMessages()
        }
      }
    } else if ((phase === 'RUNNING' || phase === 'WAITING_APPROVAL') && dispatch.value?.mainState !== 'IDLE') {
      // Auto-sync sending state (covers queue auto-consume case)
      if (!sending.value) {
        sending.value = true
        startedAt.value = new Date().toISOString()
        if (sessionId.value && !pendingCallbacks.has(sessionId.value)) {
          awaitExecutionSettled(sessionId.value).then(() => {
            sending.value = false
            startedAt.value = null
          }).catch(error => {
            if (error instanceof SupersededWaitError) return
            sending.value = false
            startedAt.value = null
          })
        }
      }
    }
  })

  // 调度释放可先于终态 phase 到达；不让过期的执行镜像阻止新的直发。
  watch(() => dispatch.value?.mainState, state => {
    if (state === 'IDLE' && sendingSessionId.value === sessionId.value) sending.value = false
  })

  // 乐观预提交后，restore 先用列表实体快照写 workspace / agentName，detail 对账更新实体后
  // 要把这两个字段同步回当前会话；否则 restore 收尾的 syncToTaskView 会用旧快照覆盖 TaskView（D4）。
  watch(
    () => [sessionStore.activeSession?.workspace, sessionStore.activeSession?.agentName] as const,
    ([workspaceVal, agentNameVal]) => {
      if (!sessionId.value || sessionId.value !== sessionStore.activeSessionId) return
      if (workspaceVal && workspaceVal !== workspace.value) workspace.value = workspaceVal
      if (agentNameVal && agentNameVal !== agentName.value) agentName.value = agentNameVal
    },
  )

  // --- Message Queue ---

  const isActive = computed(() => dispatch.value
    ? dispatch.value.mainState !== 'IDLE' || !dispatch.value.canSendNow
    : isActivePhase(sessionStore.activeSession?.phase))

  const { fetchQueue, insertQueueMessage, deleteQueueMessage, reorderQueueMessage } = useChatQueue(() => sessionId.value)

  async function sendMessageWithQueue(text: string, files: File[], pendingUploads?: PendingUploadFile[]): Promise<boolean> {
    if (isActive.value) {
      return enqueueMessage(text, files, pendingUploads)
    }
    await sendMessage(text, files, pendingUploads)
    return true
  }

  async function enqueueMessage(text: string, files: File[], pendingUploads?: PendingUploadFile[]): Promise<boolean> {
    const sid = sessionId.value
    if (!sid || !requireCurrentSession(sid)) return false
    sessionStore.clearExecutionError(sid)
    const imageUrls = files.length > 0 ? await uploadChatImages(files) : []
    let resolvedText = text
    let uploadedFileCount = 0
    if (pendingUploads && pendingUploads.length > 0) {
      if (executionMode.value === 'LOCAL' && isElectron) {
        const copied = await copyLocalPendingFiles(resolvedText, pendingUploads, sid)
        resolvedText = copied.text
        uploadedFileCount = copied.copiedCount
      } else {
        const uploaded = await uploadPendingFiles(
          resolvedText,
          pendingUploads.map((item) => item.file),
          sid
        )
        resolvedText = uploaded.text
        uploadedFileCount = uploaded.uploadedCount
      }
    }
    const canEnqueue = await guardUploadsBeforeSend({
      imageCount: files.length,
      imageUrls,
      fileCount: pendingUploads?.length ?? 0,
      uploadedFileCount,
      resolvedText,
      failureLabel: executionMode.value === 'LOCAL' && isElectron ? '拷贝' : undefined,
    })
    if (!canEnqueue) return false
    resolvedText = resolveFileRefPaths(resolvedText, workspace.value)
    await connect()
    if (!requireCurrentSession(sid)) return false
    const eventId = generateUUID()
    const sent = await wsEnqueueMessage(sid, resolvedText, eventId, imageUrls)
    if (!sent) {
      ElMessage.error('消息发送失败，网络连接不可用，请重试')
      return false
    }
    return true
  }

  function newSession() {
    restoreGeneration++
    switchingSession.value = false
    if (sessionId.value) {
      sessionStore.clearQueueMessages(sessionId.value)
      // 仅清当前会话的审批，避免误拒边路任务/子代理仍在等待的审批项
      clearPendingApprovals(sessionId.value)
    }
    sending.value = false
    sessionId.value = null
    workspace.value = ''
    cloudProjectKey.value = ''
    workspaceMode.value = 'new'
    gitCloneUrl.value = ''
    gitBranch.value = ''
    agentName.value = 'Agent'
    sessionStore.setActiveSession(null)
  }

  async function restoreSession(sessionIdVal: string, mode: string, initialWorkspace?: string) {
    // 已被更晚的点击顶掉：入口直接返回（必须在 ++restoreGeneration / switchingSession=true 之前）
    if (String(sessionStore.activeSessionId ?? '') !== String(sessionIdVal)) return
    const generation = ++restoreGeneration
    // Suppress phase watcher during session switch to prevent stale phase
    // from resetting sending/cancelling state
    switchingSession.value = true

    try {
      await runRestoreSession(sessionIdVal, mode, initialWorkspace, generation)
    } finally {
      // 无论中途被更新的切换代次截断还是抛错，都要让位给 phase watcher。
      // 提前 return 会永久停在 switchingSession=true：之后所有 phase 变化都被
      // 跳过（终态帧包括），输入框一直停在「正在运行，消息将进入队列...」。
      if (generation === restoreGeneration) {
        switchingSession.value = false
      }
    }
  }

  async function runRestoreSession(sessionIdVal: string, mode: string, initialWorkspace: string | undefined, generation: number) {
    // Unsubscribe from previous session
    if (sessionId.value && sessionId.value !== sessionIdVal) {
      unsubscribe(sessionId.value, 'main:chat')
    }

    sessionId.value = sessionIdVal
    executionMode.value = mode
    sessionStore.setActiveSession(sessionIdVal)

    // Read session data from the store — loadSession updates the store before
    // triggering this watcher, so the data is guaranteed to be fresh
    const session = sessionStore.activeSession
    if (session?.workspace) {
      workspace.value = session.workspace
    } else if (initialWorkspace) {
      workspace.value = initialWorkspace
    }
    cloudProjectKey.value = session?.projectKey && session.workspace?.includes('/projects/')
      ? session.projectKey
      : ''

    // Sync agent name from session data
    if (session?.agentName) {
      agentName.value = session.agentName
    }

    // Sync agentId from session data — critical for existing sessions
    if (session?.agentId) {
      agentId.value = String(session.agentId)
    }

    // Sync sending state with the session's actual phase
    const phase = sessionStore.activeSession?.phase
    const active = dispatch.value ? dispatch.value.mainState !== 'IDLE' : isActivePhase(phase)
    const cachedMessages = sessionStore.getMessages(sessionIdVal)
    // 后端会向该用户所有连接广播流式事件（不按 subscribe 过滤）。
    // 未打开过的进行中会话可能只缓存了残缺的 assistant 占位（无 user 消息），
    // 此时不能跳过 fetchMessages，否则会丢历史进度。
    const hasCompleteCache = cachedMessages.some(
      m => normalizeMessageRole(m.role) === 'user'
    )
    if (active) {
      sending.value = true
      sendingSessionId.value = sessionIdVal
      if (hasCompleteCache) {
        sessionStore.ensureStreamingAssistantMessage(sessionIdVal)
      }
      // Register a pending callback so stopExecution() works and session_status can resolve it.
      // 已注册时不得直接复用旧 Promise：那说明同会话上一轮执行的等待者还没收敛，
      // 而本端此刻看到的是 DB 里的活动相位——终态帧极可能已在路上或已被处理（订阅快照
      // 的 session_snapshot 分支此前只写 phase、不唤醒等待者），旧等待者若已被丢掉，
      // 新等待的 Promise 永远等不到 resolve，输入框会停在「正在运行，消息将进入队列...」。
      // awaitExecutionSettled 按单槽语义先让旧等待者以 superseded 失败退出，再挂新的，
      // 保证占槽者一定就是本次恢复要等的那个，终态帧到达时有对象可唤醒。
      awaitExecutionSettled(sessionIdVal)
        .then(() => {
          if (sessionId.value !== sessionIdVal) return
          sending.value = false
          sendingSessionId.value = null
          startedAt.value = null
        })
        .catch(error => {
          if (error instanceof SupersededWaitError || sessionId.value !== sessionIdVal) return
          sending.value = false
          sendingSessionId.value = null
          startedAt.value = null
        })
    } else {
      sending.value = false
      sendingSessionId.value = null
    }

    // Ensure WS connection is established before subscribing
    try {
      await connect()
    } catch {
      // WS connect failed (e.g. no token) — subscribe will be retried on reconnect
    }
    if (generation !== restoreGeneration || sessionId.value !== sessionIdVal) return
    subscribe(sessionIdVal, 'main:chat')

    if (!active || !hasCompleteCache) {
      await fetchMessages({ sessionId: sessionIdVal, preserveLiveStream: active })
      if (generation !== restoreGeneration || sessionId.value !== sessionIdVal) return
      if (isActivePhase(sessionStore.activeSession?.phase)) {
        sessionStore.ensureStreamingAssistantMessage(sessionIdVal)
      }
    }
    fetchTodos()
    fetchQueue()
  }

  async function submitQuestionAnswer(requestId: string, answers: QuestionAnswer[]): Promise<boolean> {
    if (!sessionId.value) return false
    return sendAskUserQuestionsResult(sessionId.value, requestId, answers)
    // Keep the panel until the server confirms completion with ask_user_questions_cancelled.
  }

  function cleanup() {
    if (sessionId.value) {
      unsubscribe(sessionId.value, 'main:chat')
      // 仅清当前会话的审批；边路任务/子代理的审批挂在其他 sessionId 上，不得被面板卸载误拒
      clearPendingApprovals(sessionId.value)
    }
  }

  return {
    messages,
    sending,
    initializingWorkspace,
    initializingWorkspaceLabel,
    sessionId,
    workspace,
    cloudProjectKey,
    workspaceMode,
    gitCloneUrl,
    gitBranch,
    cloudProjects,
    agentName,
    pendingApprovals,
    activities,
    todos,
    contextWindow,
    startedAt,
    sendMessage,
    sendMessageAndWaitForSave,
    sendMessageWithQueue,
    editAndResend,
    stopExecution,
    stopTask,
    dispatch,
    retryExecution,
    fetchMessages,
    retryHistoryLoad,
    loadOlderMessages,
    loadNewerMessages,
    historyLoadError,
    olderLoadError,
    newSession,
    restoreSession,
    confirmApproval,
    submitQuestionAnswer,
    fetchTodos,
    cleanup,
    // Queue
    isActive,
    insertQueueMessage,
    deleteQueueMessage,
    reorderQueueMessage,
    fetchQueue,
    switchingSession,
    sendingSessionId
  }
}
