import { toApiError } from '../utils/apiError'
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { decodeBrowserFrameBinary } from '@mao/contracts'
import type { BrowserQualityControl, BrowserQualityLevel } from '@mao/contracts'
import { useSessionStore, type TaskPhase, type Session } from '../stores/session'
import { useBrowserLiveStore } from '../stores/browserLive'
import { api } from '../api'
import { getToken } from '../utils/auth-storage'
import { nowDateTime } from '../utils/datetime'
import { mapCompactionEvents, mapProgressNotes, sameMessageSender } from '../utils/chatMessage'
import { stripImageUrlLines } from '../utils/imageUrlAnnotation'
import { applySessionListUserPreview } from '../components/task/sidebarVisual'
import { clientKind, isElectronClient } from '../utils/platform'
import { isAndroidCapacitor } from '../utils/capacitor'
import { wsBaseUrl } from '../utils/api-base'
import { refreshAccessToken } from '../utils/token-refresh'
import { isTokenExpiring } from '../utils/token-expiry'
import { currentPageVersion, resolveClientVersion } from '../utils/client-version'
import { getLocalDeviceInfo } from '../utils/device-info'
import { updateSideTaskTabTitleFor } from './useCenterTabs'
import { applyRemoteTaskPanelUpdate } from './useTaskPanelPrefs'
import { applySharedWorkspaceUpdate } from '../utils/sharedWorkspaceUpdate'
import { setupTrayActivity } from './useTrayActivity'
import { ensureDesktopShellBridgeFromWs } from './useDesktopShell'
import { resolveFileChangeWorkspace } from '../utils/file-change-workspace'
import { getToolInputPreview } from '../utils/toolDisplay'
import { handleLocalFileFetch } from '../utils/local-file-fetch'
import { readInboundQueueSnapshot } from '../utils/queue-view'
import { handleDeliveryRead } from '../utils/delivery-fetch'
import { executeLocalFileOp } from '../utils/local-file-op'
import { parseSubagentWakeupTrigger } from '../utils/messageTriggerSource'
import {
  clearApprovalVoted,
  clearLocallyReleased,
  drainApprovalEcho,
  removeApproval,
  replayApprovalEcho,
  resolveApprovalEcho,
  setApprovalRelaySupported,
  upsertApproval,
  wasLocallyReleased,
} from './approvalQueue'
import type { SideTaskContextMode } from '../types/file-browser'
import type { ChatMessage } from '../types/chat'

/// <reference types="vite/client" />

function senderFromEvent(data: Record<string, unknown> | undefined): ChatMessage['sender'] | undefined {
  const raw = data?.sender
  if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
    const sender = raw as { id?: unknown; displayName?: unknown; avatarUrl?: unknown }
    if (sender.id != null && Number.isFinite(Number(sender.id))) {
      return {
        id: Number(sender.id),
        displayName: typeof sender.displayName === 'string' ? sender.displayName : null,
        avatarUrl: typeof sender.avatarUrl === 'string' ? sender.avatarUrl : null,
      }
    }
  }
  if (data?.senderUserId != null && Number.isFinite(Number(data.senderUserId))) {
    return { id: Number(data.senderUserId), displayName: null, avatarUrl: null }
  }
  return undefined
}

export interface ActivityData {
  id?: number
  type: string
  target?: string
  summary: string
  status?: string
}

// A local (not-yet-uploaded) skill from ~/.agents/skills, reported for LOCAL-mode tasks only
export interface LocalSkillReport {
  name: string
  description: string
  folderName: string
}

// Singleton state — shared across all components
let ws: WebSocket | null = null
const connected = ref(false)
/** 是否曾成功建立连接：区分「首次连接中」与「断线重连中」，断线横幅据此避免首屏闪现 */
const everConnected = ref(false)
const reconnectDelay = ref(1000)
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 连续重连失败次数：scheduleReconnect 每次调度 +1，任一次连接成功归零。
 * 阈值 3 对应退避前三次窗口（约 7 秒），短暂抖动不误报（D1）。
 * 达到阈值只把横幅标红，重连循环不停止。
 */
const consecutiveFailures = ref(0)
/**
 * 服务端鉴权被拒：每次重连都会重读 token 自动重试，但大概率继续失败，
 * 即时把横幅标红（D1）。令牌刷新后下一次重连自动恢复。
 */
const authRejected = ref(false)
/**
 * 断线已持续失败（D1）：连续失败 ≥3 次或鉴权被拒。连接成功立即恢复 false。
 * 只影响横幅颜色与文案，不停止自动重连。
 */
const reconnectFailed = computed(() =>
  connected.value ? false : (authRejected.value || consecutiveFailures.value >= 3)
)
/**
 * 握手看门狗：CONNECTING 或已 OPEN 但迟迟没有鉴权确认时，浏览器可能一直不触发
 * onopen/onclose。不切断的话 connectPromise 永久挂起，后台重连和唤醒都进不去。
 */
const HANDSHAKE_TIMEOUT_MS = 15_000
const HANDSHAKE_GIVE_UP_MS = 3_000
let handshakeTimer: ReturnType<typeof setTimeout> | null = null
let handshakeGiveUpTimer: ReturnType<typeof setTimeout> | null = null
/** 网络恢复 / 回到前台的立即重连防抖，避免 online 与 visibility 连着各打一枪 */
const WAKE_RECONNECT_DEBOUNCE_MS = 1_000
let lastWakeAt = 0
let wakeRecoveryRegistered = false
/** 每次 useStreamWS() 刷新，使监听始终打到当前实例的重连函数 */
let wakeKick: (() => void) | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let lastServerMessageAt = 0
/**
 * 最近一次 pong 时刻（方案 C，2026-12-09）：直播 Tab「连接异常」提示的健康依据。
 * 不能复用 lastServerMessageAt——会话流/通知等任何服务端消息都会刷新它，直播管线
 * 停了也看不出来；pong 只证明 WS 链路本身通，正是提示要判定的东西。
 */
let lastPongAt = 0
const SERVER_SILENCE_TIMEOUT_MS = 30_000
/**
 * 服务端鉴权失败时主动关闭连接的 reason（见 streaming-ws-registry.closeConnection）。
 * 这类关闭重试也不会成功，必须保持退避增长；token 刷新后重连会重新读取并使用新 token。
 */
const AUTH_CLOSE_REASONS = new Set([
  'Not authenticated',
  'Missing or invalid token',
  'Account disabled',
  'Authentication expired'
])

function isAuthRejection(event: CloseEvent): boolean {
  return event?.code === 1003 && AUTH_CLOSE_REASONS.has(event.reason)
}

function clearHandshakeTimers() {
  if (handshakeTimer) {
    clearTimeout(handshakeTimer)
    handshakeTimer = null
  }
  if (handshakeGiveUpTimer) {
    clearTimeout(handshakeGiveUpTimer)
    handshakeGiveUpTimer = null
  }
}

function ensureWakeRecovery() {
  if (wakeRecoveryRegistered) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
  wakeRecoveryRegistered = true
  const run = () => { wakeKick?.() }
  window.addEventListener('online', run)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') run()
  })
}
let intentionalClose = false
/**
 * 主动断开的代数：换票是异步的，若期间发生登出/换号，回来的刷新结果不能再拿去建连
 *（否则会在登出后再开一条已鉴权的连接）。disconnect() 自增，connect() 前后比对。
 */
let disconnectEpoch = 0
let connectPromise: Promise<void> | null = null
// 在途 connect() 的 settle 句柄与 socket 归属：与 connectPromise 同层级（模块级）。
// disconnect 可能来自另一个 useStreamWS() 实例（如登出时新建实例调用），旧 socket 的
// 迟到 onclose 也必须能跨实例 settle 本轮 Promise——放实例级会句柄错位导致 Promise 永不 settle
let pendingSettle: {
  resolve: () => void
  reject: (err: Error) => void
  socket: WebSocket
} | null = null

// Active execution ID per session — used to discard stale stream events after cancel
const activeExecutionIds = new Map<string, string>()
// Last cancelled execution ID per session — filters stragglers after clearActiveExecution
const cancelledExecutionIds = new Map<string, string>()
// Session-level gate: after cancel, drop ALL stream events until next RUNNING sets an executionId.
// Covers the race where stop happens before session_status carries executionId (events without id).
const suppressedStreamSessions = new Set<string>()
// Sessions the client intends to receive stream events for (main + side tasks).
// Restored on every reconnect — server subscriptions do not survive a new WS.
const subscribedSessionIds = new Set<string>()

// ===== 订阅引用计数（分屏方案 §7.6）：同一连接多面板共享 sid，退订不误伤 =====
// - subscriptionRefCounts：sid → owner 数；0→1 才发 subscribe 帧，1→0 才发 unsubscribe 帧。
// - sessionOwners：sid → owner 集合，同一 owner 对同一 sid 幂等（重复订阅不重复计数）。
// - owner 口径（D20）：主会话固定 'main:chat'（不含 paneId，跨 Pane 移动 chat 不产生
//   退订/重订抖动）；边路 'side:<sid>'；子代理 'subagent:<sid>'。
const DEFAULT_SUB_OWNER = 'main:chat'
const subscriptionRefCounts = new Map<string, number>()
const sessionOwners = new Map<string, Set<string>>()

export function setActiveExecution(sessionId: string, executionId: string) {
  cancelledExecutionIds.delete(sessionId)
  suppressedStreamSessions.delete(sessionId)
  activeExecutionIds.set(sessionId, executionId)
}

export function clearActiveExecution(sessionId: string) {
  const active = activeExecutionIds.get(sessionId)
  if (active) {
    cancelledExecutionIds.set(sessionId, active)
  }
  activeExecutionIds.delete(sessionId)
  suppressedStreamSessions.add(sessionId)
}

function isStaleExecution(sessionId: string, data: any): boolean {
  // 空闲手动压缩（compact_now 空闲路径）由后端合成 listener 以 sentinel executionId
  // `manual_compact_*` 下发 compaction_start/end/marker 与 context_window。这是会话跑完任务后
  // （已进 suppressedStreamSessions）、且无 RUNNING 帧登记的新型过程事件；不豁免则整批被陈旧帧门
  // 吞掉，违反「过程实时可见 / 水位下降 / 分隔线 / isCompacting 点亮」验收。该前缀只可能由手动压缩
  // 产生（真实执行是 UUID/数字 id），绝不会是被取消执行的迟到残留，故按 id 无条件放行即可。
  if (typeof data?.executionId === 'string' && data.executionId.startsWith('manual_compact_')) {
    return false
  }
  if (suppressedStreamSessions.has(sessionId)) {
    return true
  }
  const active = activeExecutionIds.get(sessionId)
  if (!active) {
    const cancelled = cancelledExecutionIds.get(sessionId)
    if (cancelled && data?.executionId === cancelled) return true
    return false
  }
  if (!data?.executionId) return false
  return data.executionId !== active
}

const STREAM_EVENT_TYPES = new Set([
  'content_delta', 'tool_call_start', 'tool_call_args_delta', 'tool_call_result',
  'thinking_start', 'thinking_end', 'thinking_delta', 'message_end',
  'file_change', 'activity', 'compaction_start', 'compaction_end', 'compaction_marker',
  'context_window', 'llm_waiting', 'llm_stream_reset', 'llm_retry', 'session_already_running', 'error',
  'round_start', 'round_end', 'progress_note'
])

function refreshQueue(sessionId: string) {
  const store = useSessionStore()
  // 两侧独立拉取：一个端点慢/失败不影响另一侧落地（失败侧保留旧值，后续事件/下次刷新会再收敛）。
  api.get(`/sessions/${sessionId}/queue`)
    .then(({ data }) => { store.setQueueMessages(sessionId, data || []) })
    .catch(() => { /* ignore */ })
  api.get(`/sessions/${sessionId}/inbound-queue`)
    .then(({ data }) => {
      const snapshot = readInboundQueueSnapshot(data)
      store.setInboundQueue(sessionId, snapshot.items)
      store.setRunningChannel(sessionId, snapshot.runningChannel)
      store.setLastRunFailed(sessionId, snapshot.lastRunFailed)
    })
    .catch(() => { /* ignore */ })
}
const pendingCallbacks = new Map<string, {
  onSending?: () => void
  resolve?: () => void
  reject?: (err: Error) => void
}>()

/**
 * 会话 shell 环境包按需拉取的在途请求（技术方案 2026-12-04）：
 * 桌面内嵌终端没有工具调用可搭载，`requestSessionShellEnv` 发 `shell_env_request` 并等
 * `shell_env_result` 回帧。断线 / 登出时统一 reject，调用方降级为「无包」继续开终端。
 */
const pendingShellEnvRequests = new Map<string, {
  resolve: (env: unknown | null) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}>()
/** 按需拉取超时：开终端不能因服务端慢而卡住，1.5s 内无回帧就退回本机环境。 */
const SHELL_ENV_REQUEST_TIMEOUT_MS = 1500

// 消息保存确认的回调机制：saved=false 表示服务端明确拒绝（未落库）——
// 调用方（waitForMessageSaved）据此解锁输入框并回滚乐观消息，而不是干等超时。
type MessageSavedCallback = (sessionId: string, messageId: string | null, saved: boolean) => void
const messageSavedCallbacks = new Map<string, MessageSavedCallback>()

// Module-level flags to ensure IPC listeners are registered only once
let skillSyncListenerRegistered = false
/** 浏览器直播停止下行（主进程 → renderer WS）监听只注册一次 */
let browserLiveStopRelayRegistered = false
/** Web 端停止通道（store.stopBrowser → WS 帧）注入只注册一次 */
let browserLiveWebStopRegistered = false
/** 协作输入下行（主进程 → renderer WS）监听只注册一次（方案 2026-11-27 §7.3） */
let browserLiveInputRelayRegistered = false
/** Web 端协作输入通道（store.inputBrowser → WS 帧）注入只注册一次 */
let browserLiveWebInputRegistered = false
/** 协作画质下行（主进程 → renderer WS）监听只注册一次（方案 §16.1） */
let browserLiveQualityRelayRegistered = false
let browserLiveWatchRelayRegistered = false
let browserLiveWebWatchRegistered = false
/** Web 端协作画质通道（store.sendQuality → WS 帧）注入只注册一次 */
let browserLiveWebQualityRegistered = false

/** skill_sync_done payloads waiting for WS to become OPEN (reconnect during sync). */
import { createSkillSyncRunner, type SkillSyncDonePayload } from '../utils/skillSyncRunner'

const pendingSkillSyncDones = new Map<number, SkillSyncDonePayload>()

/**
 * skill_sync_required 下发的轮次 ID：主进程的完成回调只带 sessionId，
 * 而后端按 syncId 匹配轮次（不带则忽略该信号并等到 60s 超时判会话失败）。
 */
const activeSkillSyncIds = new Map<number, string>()

/** 已完成同步的可重放结果缓存（重连补发同 syncId 时直接回报，不重复下载解压）。 */
const completedSkillSyncResults = new Map<number, SkillSyncDonePayload & { completedAt: number }>()
/** 缓存 TTL / 上限：结果只用于重连窗口重放，过期即清，防跨会话累积。 */
const COMPLETED_SKILL_SYNC_TTL_MS = 5 * 60_000
const COMPLETED_SKILL_SYNC_MAX = 50

function rememberCompletedSkillSync(payload: SkillSyncDonePayload) {
  completedSkillSyncResults.set(payload.sessionId, { ...payload, completedAt: Date.now() })
  if (completedSkillSyncResults.size > COMPLETED_SKILL_SYNC_MAX) {
    let oldestKey: number | null = null
    let oldestAt = Infinity
    for (const [k, v] of completedSkillSyncResults) {
      if (v.completedAt < oldestAt) { oldestAt = v.completedAt; oldestKey = k }
    }
    if (oldestKey != null) completedSkillSyncResults.delete(oldestKey)
  }
}

function takeCompletedSkillSync(sessionId: number): SkillSyncDonePayload | null {
  const hit = completedSkillSyncResults.get(sessionId)
  if (!hit) return null
  if (Date.now() - hit.completedAt > COMPLETED_SKILL_SYNC_TTL_MS) {
    completedSkillSyncResults.delete(sessionId)
    return null
  }
  return { ...hit }
}

function buildSkillSyncDoneFrame(payload: SkillSyncDonePayload) {
  return {
    type: 'skill_sync_done',
    sessionId: payload.sessionId,
    success: payload.success,
    error: payload.error,
    syncId: payload.syncId ?? null,
    localSkillsDir: payload.localSkillsDir ?? null,
    durationMs: payload.durationMs ?? null,
    stage: payload.stage ?? null
  }
}

function sendSkillSyncDoneNow(payload: SkillSyncDonePayload): boolean {
  if (ws?.readyState !== WebSocket.OPEN || !connected.value) return false
  ws.send(JSON.stringify(buildSkillSyncDoneFrame(payload)))
  return true
}

function sendOrQueueSkillSyncDone(data: SkillSyncDonePayload) {
  const payload: SkillSyncDonePayload = { ...data, syncId: data.syncId ?? activeSkillSyncIds.get(data.sessionId) ?? null }
  if (sendSkillSyncDoneNow(payload)) {
    rememberCompletedSkillSync(payload)
    pendingSkillSyncDones.delete(payload.sessionId)
    activeSkillSyncIds.delete(payload.sessionId)
    return
  }
  console.warn(
    '[skill-sync] WS not open, queue skill_sync_done for flush on reconnect, readyState=' + ws?.readyState
  )
  pendingSkillSyncDones.set(payload.sessionId, payload)
}

function flushPendingSkillSyncDones() {
  if (pendingSkillSyncDones.size === 0) return
  if (ws?.readyState !== WebSocket.OPEN) return
  const pending = Array.from(pendingSkillSyncDones.values())
  pendingSkillSyncDones.clear()
  for (const data of pending) {
    ws.send(JSON.stringify(buildSkillSyncDoneFrame(data)))
    rememberCompletedSkillSync(data)
    activeSkillSyncIds.delete(data.sessionId)
  }
  console.info(`[skill-sync] flushed ${pending.length} pending skill_sync_done after reconnect`)
}

/** 登录过期等可读失败文案来自 skillSyncRunner（可读、不塞原始 401 JSON）。 */

/**
 * 技能同步执行编排（useStreamWS 侧）：completed 缓存与活跃 syncId 校验依赖本模块的
 * WS 状态，run 的换票 / 401 重试 / 在途去重在 skillSyncRunner（依赖注入、可单测）。
 */
const skillSyncRunner = createSkillSyncRunner({
  skillSync: (sessionId, syncUrl, token, workspace, apiBase) => {
    const invoke = window.electronAPI?.skillSync
    return invoke ? invoke(sessionId, syncUrl, token, workspace, apiBase) : Promise.resolve(undefined)
  },
  report: (payload) => sendOrQueueSkillSyncDone(payload),
})

/** 收到 skill_sync_required 的执行入口：旧轮次 / 已完成 / 在途在进入 runner 前先拦。 */
function startSkillSync(sessionId: number, syncUrl: string, workspace: string, syncId: string | null) {
  const receivedAt = Date.now()
  // 重连补发的旧轮次（当前活跃 syncId 已更新）忽略，避免对已无 pending 的轮次重复下载
  if (syncId && activeSkillSyncIds.get(sessionId) !== syncId) return
  // 已完成同 syncId（重连补发场景）：直接重放缓存结果
  const completed = takeCompletedSkillSync(sessionId)
  if (syncId && completed?.syncId === syncId) {
    sendOrQueueSkillSyncDone({ ...completed })
    return
  }
  // 正在同步同 syncId：忽略重发
  if (syncId && skillSyncRunner.isInFlight(sessionId, syncId)) return
  void skillSyncRunner.run({ sessionId, syncUrl, workspace, syncId, receivedAt })
}

export function useStreamWS() {
  const sessionStore = useSessionStore()

  // 桌面壳事件桥接（托盘 / 快捷键失败提示）：幂等注册，登录后 WS 单例活跃即生效
  if (isElectronClient()) ensureDesktopShellBridgeFromWs()

  // Listen for skill sync completion from main process (register once)
  if (!skillSyncListenerRegistered && isElectronClient()) {
    skillSyncListenerRegistered = true
    ;window.electronAPI?.onSkillSyncComplete?.((data: SkillSyncDonePayload) => {
      sendOrQueueSkillSyncDone(data)
    })
  }

  // 浏览器直播停止下行（方案 2026-11-20 v2）：主进程把 CLOUD 模式的「停止浏览器」转请
  // renderer 发 WS 帧（WS 连接在本 renderer）。幂等注册，一次即可。
  if (!browserLiveStopRelayRegistered && isElectronClient()) {
    browserLiveStopRelayRegistered = true
    ;window.electronAPI?.browserLive?.onStopRelay?.((payload: { sessionId: number }) => {
      if (payload?.sessionId != null) {
        void sendReliable({ type: 'browser_live_stop', sessionId: payload.sessionId })
      }
    })
  }

  // Web 端观看（M2）：无主进程枢纽，注入停止通道让 store.stopBrowser 直接发 WS 帧
  //（后端 handleBrowserLiveStop 校验会话归属，任意本用户连接均可）。
  if (!browserLiveWebStopRegistered && !isElectronClient()) {
    browserLiveWebStopRegistered = true
    useBrowserLiveStore().setStopRequester((sessionId: number) => {
      void sendReliable({ type: 'browser_live_stop', sessionId })
    })
  }

  // 协作输入（技术方案 2026-11-27 §7.3）：普通 send 不排队不重试——输入丢了就丢了。
  // Electron CLOUD：主进程把输入转请本 renderer 发 WS 帧（与 stop-relay 同范式）。
  if (!browserLiveInputRelayRegistered && isElectronClient()) {
    browserLiveInputRelayRegistered = true
    ;window.electronAPI?.browserLive?.onInputRelay?.((payload: {
      sessionId: number
      payload: { targetId: string | null; events: unknown[] }
    }) => {
      if (payload?.sessionId != null) {
        send({ type: 'browser_live_input', sessionId: payload.sessionId, data: payload.payload })
      }
    })
  }

  // Web 端：注入输入通道让 store.inputBrowser 直接发 WS 帧。
  if (!browserLiveWebInputRegistered && !isElectronClient()) {
    browserLiveWebInputRegistered = true
    useBrowserLiveStore().setInputRequester((sessionId: number, data: { targetId: string | null; events: unknown[] }) => {
      send({ type: 'browser_live_input', sessionId, data })
    })
  }

  // 画质/帧率控制（常开协作方案 2026-11-28）：低频控制帧，普通 send（不排队不重试，
  // 丢了等下一次档位变化重报）。Electron CLOUD：主进程把 control 转请本 renderer 发 WS 帧
  // （与 input-relay 同范式）；legacy onQualityRelay 通道保留供「新 renderer + 旧壳」倾斜
  //（旧壳无 onQualityControlRelay，其 quality(level) 上报走旧通道回环）。
  if (!browserLiveQualityRelayRegistered && isElectronClient()) {
    browserLiveQualityRelayRegistered = true
    ;window.electronAPI?.browserLive?.onQualityRelay?.((payload: { sessionId: number; level: BrowserQualityLevel }) => {
      if (payload?.sessionId != null) {
        send({ type: 'browser_live_quality', sessionId: payload.sessionId, data: { level: payload.level } })
      }
    })
    ;window.electronAPI?.browserLive?.onQualityControlRelay?.((payload: {
      sessionId: number
      data: BrowserQualityControl
    }) => {
      if (payload?.sessionId != null && payload?.data != null) {
        send({ type: 'browser_live_quality', sessionId: payload.sessionId, data: payload.data })
      }
    })
  }

  // Web 端：注入画质控制通道让 store.sendQuality 直接发 WS 帧。
  if (!browserLiveWebQualityRegistered && !isElectronClient()) {
    browserLiveWebQualityRegistered = true
    useBrowserLiveStore().setQualityRequester((sessionId: number, control: BrowserQualityControl) => {
      send({ type: 'browser_live_quality', sessionId, data: control })
    })
  }

  // 按需推流（方案 2026-11-28 §6.4.2）：Electron 下主进程把聚合观看态翻转（Tab OR PiP）
  // 转请本 renderer 发 WS 帧（与 stop/input/quality-relay 同范式），并回填 store 记账供重连重放。
  // 记账先于发送：发送失败（WS 未就绪）时重连重放兜底。
  if (!browserLiveWatchRelayRegistered && isElectronClient()) {
    browserLiveWatchRelayRegistered = true
    ;window.electronAPI?.browserLive?.onWatchRelay?.((payload: { sessionId: number; watch: boolean }) => {
      if (payload?.sessionId == null) return
      const watching = payload.watch === true
      useBrowserLiveStore().recordWatchIntent(payload.sessionId, watching)
      void sendReliable({ type: 'browser_live_watch', sessionId: payload.sessionId, data: { watch: watching } })
    })
  }

  // 观看意图直发通道（按需推流 §6.4.2 / 评审 P2-4）：Electron 也注册——主窗 renderer 的
  // R4 快照回填（syncFromSnapshot）需要直发 WS 帧重放 PiP-only 观看声明，不能依赖
  // 「快照先于 WS 重连落地」的时序。PiP 窗不实例化 useStreamWS，requester 恒 null
  // 只记账不发送；Tab 激活边沿仍走 hub IPC（setWatchIntent 的 Electron 分支）。
  if (!browserLiveWebWatchRegistered) {
    browserLiveWebWatchRegistered = true
    useBrowserLiveStore().setWatchRequester((sessionId: number, watching: boolean) => {
      void sendReliable({ type: 'browser_live_watch', sessionId, data: { watch: watching } })
    })
  }

  // 直播连接健康（方案 C，2026-12-09）：pong 时刻注入 browserLive store，直播 Tab 的
  // 「连接异常」提示据此判定。所有端都走本 composable（PiP 窗不实例化、也不显示提示）；
  // 幂等覆盖注册，重连/重复调用不会叠加监听。
  useBrowserLiveStore().setPongAtProvider(() => lastPongAt)

  /**
   * 当前这只 socket 仍挂着且尚未鉴权成功时，拆掉它并排下一次重连。
   * onclose 已经排过重连时，scheduleReconnect 因定时器还在而直接返回。
   */
  function forceDropSocket(dying: WebSocket, reason: string) {
    if (ws !== dying) return
    ws = null
    connected.value = false
    stopHeartbeat()
    clearHandshakeTimers()
    sessionStore.clearAllLlmRetry()
    if (connectPromise && pendingSettle?.socket === dying) {
      connectPromise = null
      const settle = pendingSettle
      pendingSettle = null
      settle.reject(new Error(reason))
    }
    scheduleReconnect()
  }

  /** 握手超过 15s 仍未鉴权：先 close，3s 内等不到 onclose 就强制丢掉重连。 */
  function armHandshakeTimeout(socket: WebSocket) {
    clearHandshakeTimers()
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (socket !== ws || connected.value) return
      // 先挂兜底再 close：同步 onclose 会清掉兜底；close 被吞则兜底强制重连
      handshakeGiveUpTimer = setTimeout(() => {
        handshakeGiveUpTimer = null
        forceDropSocket(socket, 'WebSocket handshake timeout')
      }, HANDSHAKE_GIVE_UP_MS)
      try { socket.close() } catch { /* 半开连接上 close 可能抛 */ }
    }, HANDSHAKE_TIMEOUT_MS)
  }

  /**
   * 丢掉尚未鉴权成功的当前 socket，让随后的 connect() 能新建连接。
   * 先把 ws 置空，迟到 onclose 走早退，不会再排一次退避。
   */
  function abortInFlightSocket() {
    const dying = ws
    if (!dying) return
    if (dying.readyState === WebSocket.OPEN && connected.value) return
    ws = null
    connected.value = false
    stopHeartbeat()
    clearHandshakeTimers()
    sessionStore.clearAllLlmRetry()
    try { dying.close() } catch { /* ignore */ }
    if (connectPromise && pendingSettle?.socket === dying) {
      connectPromise = null
      const settle = pendingSettle
      pendingSettle = null
      settle.reject(new Error('WebSocket connection aborted'))
    }
  }

  /**
   * 建连入口：先确认手里的 access token 不是过期的。
   *
   * WS 只在首帧鉴权一次，服务端不会在连接存活期间重新校验；而刷票原本只挂在 REST 401
   * 上（api/index.ts 拦截器），应用空闲时没有任何带鉴权的请求 → 重连循环会永远带着同一张
   * 过期 token 打服务端，被 1003 'Missing or invalid token' 拒绝，横幅常红却永远连不上
   * （2026-12-12 线上故障）。这里在过期/将过期时先换票，失败则退回原 token 交服务端裁决。
   */
  function connect(): Promise<void> {
    // 只有「握手 + 服务端鉴权确认」都完成才算已连接：仅 OPEN 但尚未收到 connected 帧时，
    // 业务帧会被服务端按未认证连接关闭，且此时 connectPromise 仍在途，必须继续等它。
    if (ws && ws.readyState === WebSocket.OPEN && connected.value) {
      return Promise.resolve()
    }
    if (connectPromise) return connectPromise

    const stored = getToken()
    if (!stored) return Promise.reject(new Error('No token'))

    // token 新鲜时同步建连：保持「connect() 返回即可拿到 socket」的既有调用时序
    const epoch = disconnectEpoch
    const opened = isTokenExpiring(stored)
      // 换票加超时：刷新请求本身卡住（黑洞网络）不能把重连循环挂死，超时就退回原 token
      ? withTimeout(refreshAccessToken(), 15_000)
        .catch(() => getToken())
        .then((fresh) => {
          // 换票期间登出（disconnect 自增代数）：不再建连
          if (epoch !== disconnectEpoch) throw new Error('WebSocket connection cancelled')
          // 换票失败且本地凭据已被清空（登出/强制下线）：不再建连
          if (!fresh) throw new Error('No token')
          return openSocket(fresh)
        })
      : openSocket(stored)
    // 同步占住在途槽位（并发 connect() 复用同一次换票 + 建连），失败时回收到位，
    // 避免后续 connect() 拿到一张永不建连的死 Promise
    connectPromise = opened
    void opened.catch(() => {
      if (connectPromise === opened) connectPromise = null
    })
    return opened
  }

  /** 用给定 token 建一条 socket，并等到服务端 confirmed 帧；在途引用由 connect() 维护。 */
  function openSocket(token: string): Promise<void> {
    const wsBase = wsBaseUrl()
    const client = clientKind()
    // token 不进握手 URL（避免被代理/日志记录），改为连接成功后的首帧 auth 消息
    const url = `${wsBase}/ws/stream?client=${client}`
    // 局部引用：disconnect() 将模块级 ws 置空后，迟到回调仍能安全访问自身 socket
    const socket = new WebSocket(url)
    // 直播二进制帧（方案 2026-11-28 §6.4）：默认 'blob' 会让每帧多一次 Blob 包装，
    // arraybuffer 直取字节视图；文本 JSON 帧不受 binaryType 影响
    socket.binaryType = 'arraybuffer'
    ws = socket
    intentionalClose = false
    armHandshakeTimeout(socket)

    // 设备身份（仅 Electron）：IPC 异步取，拿到后发首帧。
    // 浏览器没有设备身份，auth 帧同步发出、不带 device。
    // 版本随首帧上报：浏览器是页面构建版本（同步）；桌面等壳版本、安卓等 APK 版本后再发。
    const sendAuth = () => {
      const deliver = (
        device: { id: string; name: string; platform: string } | null,
        clientVersion: string | undefined,
      ) => {
        if (socket !== ws || socket.readyState !== WebSocket.OPEN) return
        const electron = isElectronClient()
        // 按需推流观看通道可用性（评审 P0-1）：Electron 主窗远程加载 SPA——renderer 随
        // dist 部署即刻更新而 preload/主进程要等重装壳。watch 通道（watchSet 上报 +
        // onWatchRelay 转发）不完整时不得声明 watchIntent：缺省 = 旧客户端 = 后端恒推
        //（今天行为）；否则 Tab 激活的 IPC 上报落空、无人声明观看，A 层门把帧全拦 → 黑屏
        const electronAPIAny = window.electronAPI
        // Git 代理能力声明（技术方案 2026-12-30 §4.3.3）：Electron 且全部 git 桥为函数才声明 git_op；
        // 旧壳 + 新 dist 缺任一桥不得声明（避免被投递后报「不支持」而非准确的升级文案）。
        const gitBridgeNames = [
          'gitRepos', 'gitStatus', 'refreshGitStatus', 'gitFileDiff', 'gitLog', 'gitCommitInput',
          'gitCommit', 'gitPull', 'gitPush', 'gitFetch', 'gitSwitchBranch', 'gitStashOp',
          'gitDiscard', 'gitStage', 'gitUnstage', 'gitBranches', 'gitStashes', 'gitRemotes',
          'gitCommitFiles', 'gitCommitFileDiff', 'gitBranchCompare', 'gitBranchCompareFileDiff',
        ] as const
        const electronAPIRecord = electronAPIAny as unknown as Record<string, unknown> | undefined
        const gitBridgeReady = gitBridgeNames.every((name) => typeof electronAPIRecord?.[name] === 'function')
        const watchChannelReady = !electron
          || (typeof electronAPIAny?.browserLive?.watchSet === 'function'
            && typeof electronAPIAny?.browserLive?.onWatchRelay === 'function')
        socket.send(JSON.stringify({
          type: 'auth',
          token,
          client,
          ...(clientVersion ? { clientVersion } : {}),
          ...(electron && device ? { device } : {}),
          // 客户端能力声明（技术方案 2026-11-18 D2）：renderer 有 file_op 执行器才声明。
          // 浏览器 / 安卓不是文件投递候选，capabilities 保持缺省。
          ...(electron
            ? {
                capabilities: [
                  'file_op',
                  'file_op_write',
                  'local_multi_session',
                  // 附件中继（技术方案 2026-12-29）：仅当 Electron 壳带 localSaveAttachment 桥才声明；
                  // 旧壳 + 新 dist 不得声明，避免被误投递后报「不支持」而非准确的升级文案。
                  ...(typeof window.electronAPI?.localSaveAttachment === 'function' ? ['attachment_upload'] : []),
                  // 远程 Git 操作（技术方案 2026-12-30）：仅当 Electron 壳带全部 git 桥才声明。
                  ...(gitBridgeReady ? ['git_op'] : []),
                ],
              }
            : {}),
          // 直播观看意图能力（按需推流方案 §4.1）：声明后端才接受 browser_live_watch 并按
          // 观看记账过滤帧下发；旧后端忽略未知字段恒推（四象限兼容）
          ...(watchChannelReady ? { watchIntent: true } : {}),
        }))
      }
      if (!isElectronClient() && !isAndroidCapacitor()) {
        deliver(null, currentPageVersion())
        return
      }
      const versionPromise = resolveClientVersion()
      if (!isElectronClient()) {
        void versionPromise.then((clientVersion) => deliver(null, clientVersion))
        return
      }
      void Promise.all([getLocalDeviceInfo(), versionPromise]).then(([device, clientVersion]) => {
        deliver(device, clientVersion)
      })
    }

    const opened = new Promise<void>((resolve, reject) => {
      pendingSettle = { resolve, reject, socket }
      socket.onopen = () => {
        // 已被更新的连接或 disconnect() 取代：本轮握手结果不再有效
        if (socket !== ws) return
        // 鉴权首帧：必须是新连接发出的第一条业务帧，先于任何 subscribe 等业务帧。
        // 此刻还不算「已连接」——等服务端 connected 确认帧（handleAuthenticated）后
        // 才置 connected、重置退避并补订阅，避免业务帧与异步鉴权竞争。
        sendAuth()
        // 心跳与静默判死从握手起生效：鉴权迟迟无响应时由 30s 静默兜底触发重连
        startHeartbeat()
        if (isElectronClient()) {
          setupTrayActivity()
        }
      }

      socket.onmessage = (event) => {
        if (event.target !== ws) return
        lastServerMessageAt = Date.now()
        // 直播二进制帧（方案 2026-11-28 §6.4）：JSON 路径之外的字节直通，
        // 不进 JSON.parse（binaryType=arraybuffer 后以 ArrayBuffer 抵达）
        if (event.data instanceof ArrayBuffer) {
          routeBrowserFrameBinary(event.data)
          return
        }
        let msg: any
        try {
          msg = JSON.parse(event.data)
        } catch {
          return
        }
        routeEvent(msg)
      }

      // 只处理当前活跃连接的关闭事件：重连后旧 socket 的迟到 onclose
      // 不能清掉新连接的心跳/状态，也不能再排一次多余重连
      socket.onclose = (event) => {
        if (event.target !== ws) {
          // 旧 socket 的迟到关闭：若模块级在途 Promise 仍属于本 socket（未被新 connect
          // 取代、未被 disconnect settle），必须就地 settle，否则调用方 await 永久挂起
          if (connectPromise && pendingSettle?.socket === socket) {
            connectPromise = null
            const settle = pendingSettle
            pendingSettle = null
            if (intentionalClose) {
              settle.resolve()
            } else {
              settle.reject(new Error('WebSocket connection closed'))
            }
          }
          return
        }
        clearHandshakeTimers()
        connected.value = false
        stopHeartbeat()
        // 断线后内存中的瞬时 LLM 重试状态已不可信，全部清理避免重连后残留过期提示
        sessionStore.clearAllLlmRetry()
        if (!intentionalClose && isAuthRejection(event)) {
          // 鉴权被拒：保留退避增长（不重置 reconnectDelay），避免 1s 一次的热循环；
          // 每次重连都会重读 token，令牌刷新后自动恢复
          console.warn(`[ws] authentication rejected by server: code=${event.code} reason=${event.reason}`)
          // 鉴权失败重试大概率继续失败，即时升级断线终态（D1）
          authRejected.value = true
          // 服务端拒绝说明手里的凭据已不可用（多为 access token 过期）：本地主动换一次票，
          // 单飞复用已有在途刷新；成功后 setTokens 会触发退避后的下一次重连带新 token。
          // 失败静默——重连循环不能停，等 REST 401 或用户操作再收敛。
          void refreshAccessToken().catch(() => {})
        }
        const settle = pendingSettle
        connectPromise = null
        pendingSettle = null
        if (intentionalClose) {
          settle?.resolve()
        } else {
          // 首连失败、重连握手失败、已建立连接断开：都必须 settle 本轮 Promise，
          // 否则发送方 await connect() 会永久挂起，后续连通也无法恢复原发送。
          scheduleReconnect()
          settle?.reject(new Error('WebSocket connection closed'))
        }
      }

      socket.onerror = () => {
        // onclose will fire after onerror, which handles the reject/reconnect
      }
    })

    return opened
  }

  function disconnect() {
    intentionalClose = true
    disconnectEpoch += 1
    clearHandshakeTimers()
    lastWakeAt = 0
    stopHeartbeat()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ws) {
      ws.close()
      ws = null
    }
    connected.value = false
    // 主动断开（登出/换号）不构成重连失败：一并清失败计数与鉴权拒绝态，
    // 否则登出后横幅会残留上一次连接的红色终态
    consecutiveFailures.value = 0
    authRejected.value = false
    // 复位未 settle 的连接 Promise：disconnect 后 socket 迟到 onclose 会走早退分支，
    // 若 connectPromise 残留，后续 connect() 会返回永不 settle 的死 Promise（输入框锁死）
    if (connectPromise) {
      connectPromise = null
      const settle = pendingSettle
      pendingSettle = null
      settle?.reject(new Error('WebSocket connection cancelled'))
    }
    // 登出/强制下线：清空跨会话残留状态，避免换号登录后串用户；
    // pendingCallbacks 先 reject 等待中的 Promise 再清空，否则等待执行终态的调用方永久悬挂
    for (const cb of pendingCallbacks.values()) {
      cb.reject?.(new Error('已登出，执行已中断'))
    }
    pendingCallbacks.clear()
    for (const pending of pendingShellEnvRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('已登出，环境包拉取已中断'))
    }
    pendingShellEnvRequests.clear()
    activeExecutionIds.clear()
    cancelledExecutionIds.clear()
    suppressedStreamSessions.clear()
    messageSavedCallbacks.clear()
    pendingSkillSyncDones.clear()
    skillSyncRunner.clear()
    completedSkillSyncResults.clear()
    // 关闭已订阅会话在桌面端的 MCP 连接（stdio 子进程 / HTTP 会话）。
    // 分屏 §7.6 规则 6：disconnect / 登出清空订阅计数三集合——先按集合快照关 MCP，
    // 再清 subscribedSessionIds 与引用计数（保留原 MCP 清理语义，行序不可换）。
    const mcpSessionIds = Array.from(subscribedSessionIds)
    subscribedSessionIds.clear()
    subscriptionRefCounts.clear()
    sessionOwners.clear()
    if (mcpSessionIds.length > 0 && typeof window !== 'undefined' && window.electronAPI?.mcpClose) {
      mcpSessionIds.forEach((sid) => {
        ;window.electronAPI?.mcpClose?.(Number(sid))?.catch?.((err: Error) =>
          console.warn('[mcp-close] failed for session', sid, err?.message))
      })
    }
  }

  /**
   * 服务端确认首帧鉴权（connected 帧）：这一刻起连接才可收发业务帧。
   * 重连退避也在此刻复位——鉴权被拒时退避持续增长，避免 1s 一次的热循环。
   */
  function handleAuthenticated(data?: any) {
    // 能力协商（技术方案 2026-11-06 §4.1）：审批是否等回声放行只看本次连接。
    // 旧后端不带 approvalRelay → false → 投票后立即本地放行，不会等一个永远不来的回声。
    setApprovalRelaySupported(data?.approvalRelay === true)
    clearHandshakeTimers()
    connected.value = true
    everConnected.value = true
    // 任一次连接成功：失败计数与鉴权拒绝态归零，断线终态立即恢复自动重连文案（D1）
    consecutiveFailures.value = 0
    authRejected.value = false
    reconnectDelay.value = 1000
    const settle = pendingSettle
    connectPromise = null
    pendingSettle = null
    settle?.resolve()
    // Re-subscribe all tracked sessions (main + open side tasks).
    // Server-side subscriptions are tied to the previous socket and are lost on reconnect.
    // 分屏 §7.6 规则 4：按订阅计数表的 key 重建（不再是「已订阅集合 + 当前会话」），
    // 否则重连会丢掉边路面板 / 子代理面板的订阅。每个 sid 只补订一次。
    const toResubscribe = new Set<string>(subscriptionRefCounts.keys())
    if (sessionStore.activeSessionId) {
      toResubscribe.add(String(sessionStore.activeSessionId))
    }
    for (const sid of toResubscribe) {
      subscribedSessionIds.add(sid)
      send({ type: 'subscribe', sessionId: Number(sid) })
      refreshQueue(sid)
    }
    // 按需推流（方案 §4.1）：重连重放观看声明——后端断开即自动清账，不重放的话用户
    // 看着却断流（挂起后帧被 A 层门拦下）。Electron 的记账来自 hub watch-relay / 快照
    //（R4），Web 来自 setWatchIntent 直发时的记账。
    useBrowserLiveStore().replayWatchIntents((sessionId: number) => {
      void sendReliable({ type: 'browser_live_watch', sessionId, data: { watch: true } })
    })
    // Flush skill_sync_done that completed while WS was down (LOCAL skill sync race)
    flushPendingSkillSyncDones()
    // 聚焦数据已加载过：重连后静默重拉全量 ACTIVE，保证断线期间变化不丢失
    if (sessionStore.focusLoaded) {
      void sessionStore.fetchFocusSessions(true)
    }
    // 重连后立即补发仍在等回声的审批票（投票帧可能随旧连接丢失）
    replayApprovalEcho()
  }

  function startHeartbeat() {
    // Any server message proves the connection is alive; allow enough time for a delayed
    // pong when the shared outbound queue is busy with stream events.
    lastServerMessageAt = Date.now()
    // 连接起点先记一次 pong 时刻：首个 ping/pong 往返前（最多 5s）不把新连接判成异常
    lastPongAt = Date.now()
    // 先清理可能残留的上一代心跳定时器（旧连接迟到事件或未触发 onclose 的场景）
    stopHeartbeat()
    heartbeatTimer = setInterval(() => {
      if (ws?.readyState !== WebSocket.OPEN) return
      if (Date.now() - lastServerMessageAt > SERVER_SILENCE_TIMEOUT_MS) {
        const dying = ws
        dying.close()
        // 半开连接（合盖休眠/拔线无 RST）下 close() 的关闭帧可能永远得不到应答，
        // onclose 要等 OS 级 TCP 超时（分钟级）才触发；3s 内未关闭则强制按断开处理。
        // 迟到的 onclose 会因 event.target !== ws 走早退分支，不会重复重连。
        setTimeout(() => {
          if (ws !== dying) return
          ws = null
          connected.value = false
          stopHeartbeat()
          sessionStore.clearAllLlmRetry()
          // 鉴权/握手未完成就判死：必须同时结束在途 connect Promise，
          // 否则后续 connect() 会直接返回这个永挂的旧 Promise，再也建不出新连接
          if (connectPromise) {
            connectPromise = null
            const settle = pendingSettle
            pendingSettle = null
            settle?.reject(new Error('WebSocket handshake timeout'))
          }
          scheduleReconnect()
        }, 3_000)
        return
      }
      ws.send(JSON.stringify({ type: 'ping' }))
    }, 5_000)
  }

  function scheduleReconnect() {
    if (reconnectTimer) return
    // 每次调度重连计一次失败：累计到阈值触发断线终态（D1）
    consecutiveFailures.value += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      // 未登录窗口 connect() 会立即 reject，吞掉避免 unhandled rejection
      connect().catch(() => {})
    }, reconnectDelay.value)
    reconnectDelay.value = Math.min(reconnectDelay.value * 2, 30_000)
  }

  /**
   * 立刻重连：清掉退避、丢掉卡住的握手，再新建连接。
   * 网络恢复和回到前台走这里，不再等最长 30s 的退避，也不依赖用户点按钮。
   * 主动断开（登出）后 intentionalClose 为真，唤醒不得把连接拉回来。
   */
  function manualReconnect() {
    if (intentionalClose) return
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    reconnectDelay.value = 1000
    consecutiveFailures.value = 0
    authRejected.value = false
    abortInFlightSocket()
    void connect().catch(() => {})
  }

  wakeKick = () => {
    if (intentionalClose || !getToken()) return
    if (connected.value && ws?.readyState === WebSocket.OPEN) return
    const now = Date.now()
    if (lastWakeAt !== 0 && now - lastWakeAt < WAKE_RECONNECT_DEBOUNCE_MS) return
    lastWakeAt = now
    manualReconnect()
  }
  ensureWakeRecovery()

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function send(msg: any) {
    // 只有服务端确认鉴权后的连接才允许发业务帧：鉴权未完成时服务端会按未认证关闭连接
    if (ws?.readyState === WebSocket.OPEN && connected.value) {
      ws.send(JSON.stringify(msg))
    } else {
      console.warn('[ws] send dropped (not authenticated):', msg.type, 'readyState=' + ws?.readyState)
    }
  }

  async function sendReliable(msg: any): Promise<boolean> {
    const trySend = (): boolean => {
      const socket = ws
      // 鉴权确认（connected 帧）前不发业务帧：否则服务端会按未认证连接关闭
      if (socket?.readyState === WebSocket.OPEN && connected.value) {
        socket.send(JSON.stringify(msg))
        return true
      }
      return false
    }

    if (trySend()) {
      return true
    }
    try {
      // connect() 在 TCP 黑洞下可能挂起很久（浏览器无内建握手超时），
      // 超时后按发送失败处理，让调用方（停止/重试/发送）给出明确提示
      await withTimeout(connect(), 15_000)
    } catch {
      console.warn('[ws] sendReliable failed to reconnect for', msg.type)
      return false
    }
    if (trySend()) {
      return true
    }
    console.warn('[ws] sendReliable dropped after reconnect:', msg.type, 'readyState=' + ws?.readyState)
    return false
  }

  function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
      promise.then(
        (v) => { clearTimeout(timer); resolve(v) },
        (e) => { clearTimeout(timer); reject(e) }
      )
    })
  }

  function resetSessionStreamState(sessionId: string) {
    sessionStore.setStreaming(sessionId, false)
    sessionStore.setThinking(sessionId, false)
    sessionStore.clearLlmRetry(sessionId)
    sessionStore.clearAskQuestions(sessionId)
    clearActiveExecution(sessionId)
  }

  /**
   * 订阅会话（分屏方案 §7.6 owner 引用计数版）：
   * - 同一 owner 对同一 sid 只计一次（sessionOwners 去重）；
   * - 引用计数 0→1 才向服务端发 subscribe 帧；
   * - 计数先登记、帧发送失败回滚（规则 5）：await sendReliable 最终失败时回退，
   *   由重连补订（规则 4）兜底，不另造 pending 状态或第二套重试队列（规则 8）。
   * ownerId 缺省 = 主会话 owner（'main:chat'，D20），兼容未迁移调用方。
   */
  async function subscribe(sessionId: string | null, ownerId: string = DEFAULT_SUB_OWNER): Promise<boolean> {
    if (!sessionId) return false
    const sid = String(sessionId)
    let owners = sessionOwners.get(sid)
    if (!owners) {
      owners = new Set()
      sessionOwners.set(sid, owners)
    }
    if (owners.has(ownerId)) return true
    const count = (subscriptionRefCounts.get(sid) ?? 0) + 1
    subscriptionRefCounts.set(sid, count)
    owners.add(ownerId)
    const first = count === 1
    if (first && subscribedSessionIds.has(sid)) {
      // 陈旧集合残留（如 disconnect 未清）：引用计数口径为准，补齐集合不发重复帧
      return true
    }
    if (first) subscribedSessionIds.add(sid)
    const sent = first ? await sendReliable({ type: 'subscribe', sessionId: Number(sid) }) : true
    if (!sent) {
      rollbackSubscription(sid, ownerId, first)
      return false
    }
    return true
  }

  /** 订阅计数回滚：sendReliable 失败时撤销本次登记（规则 5）。 */
  function rollbackSubscription(sid: string, ownerId: string, wasFirst: boolean): void {
    const count = (subscriptionRefCounts.get(sid) ?? 1) - 1
    if (count <= 0) {
      subscriptionRefCounts.delete(sid)
      sessionOwners.delete(sid)
      if (wasFirst) subscribedSessionIds.delete(sid)
      return
    }
    subscriptionRefCounts.set(sid, count)
    sessionOwners.get(sid)?.delete(ownerId)
  }

  /**
   * 退订会话（owner 版）：仅当该 owner 是最后一个引用（1→0）才向服务端发 unsubscribe 帧。
   * owner 未登记 / 已被清除时幂等返回 true（不重复退订他人共享的会话）。
   */
  async function unsubscribe(sessionId: string | null, ownerId: string = DEFAULT_SUB_OWNER): Promise<boolean> {
    if (!sessionId) return false
    const sid = String(sessionId)
    const owners = sessionOwners.get(sid)
    if (!owners || !owners.has(ownerId)) return true
    const count = (subscriptionRefCounts.get(sid) ?? 1) - 1
    owners.delete(ownerId)
    if (count <= 0) {
      subscriptionRefCounts.delete(sid)
      sessionOwners.delete(sid)
      subscribedSessionIds.delete(sid)
      return sendReliable({ type: 'unsubscribe', sessionId: Number(sid) })
    }
    subscriptionRefCounts.set(sid, count)
    return true
  }

  async function sendMessage(sessionId: string, content: string, eventId: string, images?: string[], localSkills?: LocalSkillReport[], agentsMdContent?: string, modelId?: number): Promise<boolean> {
    const payload = {
      type: 'send_message',
      sessionId: Number(sessionId),
      data: {
        content,
        eventId,
        images: images || [],
        ...(modelId != null ? { modelId } : {}),
        ...(localSkills && localSkills.length > 0 ? { localSkills } : {}),
        ...(agentsMdContent ? { agentsMdContent } : {})
      }
    }
    return sendReliable(payload)
  }

  async function sendEditMessage(sessionId: string, content: string, messageId: string, images?: string[], localSkills?: LocalSkillReport[], agentsMdContent?: string): Promise<boolean> {
    const payload = {
      type: 'edit_and_resend',
      sessionId: Number(sessionId),
      messageId: Number(messageId),
      content,
      images: images || [],
      ...(localSkills && localSkills.length > 0 ? { localSkills } : {}),
      ...(agentsMdContent ? { agentsMdContent } : {})
    }
    return sendReliable(payload)
  }

  async function cancel(sessionId: string, stopTask = false): Promise<boolean> {
    return sendReliable({ type: 'cancel', sessionId: Number(sessionId), ...(stopTask ? { stopTask } : {}) })
  }

  async function retryExecution(sessionId: string): Promise<boolean> {
    return sendReliable({ type: 'retry_execution', sessionId: Number(sessionId), data: {} })
  }

  /** 手动整理上下文（技术方案 5.4）：空闲立即执行、运行中在下个工具轮边界执行，二者都由服务端回执事件驱动 UI。 */
  async function compactNow(sessionId: string): Promise<boolean> {
    return sendReliable({ type: 'compact_now', sessionId: Number(sessionId) })
  }

  /**
   * 按需拉取会话 shell 环境包（技术方案 2026-12-04）：桌面内嵌终端开终端前调用。
   * 失败 / 超时 / 断线都 resolve(null)——调用方退回本机环境，绝不能因此阻塞开终端。
   */
  async function requestSessionShellEnv(sessionId: string): Promise<unknown | null> {
    const id = Number(sessionId)
    if (!Number.isInteger(id) || id <= 0) return null
    const requestId = `shell-env-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const promise = new Promise<unknown | null>((resolve) => {
      const timer = setTimeout(() => {
        pendingShellEnvRequests.delete(requestId)
        resolve(null)
      }, SHELL_ENV_REQUEST_TIMEOUT_MS)
      pendingShellEnvRequests.set(requestId, { resolve, reject: () => resolve(null), timer })
    })
    const sent = await sendReliable({ type: 'shell_env_request', requestId, sessionId: id })
    if (!sent) {
      const pending = pendingShellEnvRequests.get(requestId)
      if (pending) {
        clearTimeout(pending.timer)
        pendingShellEnvRequests.delete(requestId)
      }
      return null
    }
    return promise
  }

  async function sendAskUserQuestionsResult(sessionId: string, requestId: string, answers: any[]): Promise<boolean> {
    return sendReliable({
      type: 'ask_user_questions_result',
      sessionId: Number(sessionId),
      data: { requestId, answers }
    })
  }

  async function enqueueMessage(sessionId: string, content: string, eventId: string, images: string[]): Promise<boolean> {
    return sendReliable({ type: 'enqueue_message', sessionId: Number(sessionId), data: { content, eventId, images } })
  }

  async function insertMessage(sessionId: string, queueId: string): Promise<boolean> {
    return sendReliable({ type: 'insert_message', sessionId: Number(sessionId), data: { queueId } })
  }

  async function deleteQueueMessage(sessionId: string, queueId: string): Promise<boolean> {
    return sendReliable({ type: 'delete_queue_message', sessionId: Number(sessionId), data: { queueId } })
  }

  async function reorderQueueMessage(sessionId: string, queueId: string, targetIndex: number): Promise<boolean> {
    return sendReliable({ type: 'reorder_queue_message', sessionId: Number(sessionId), data: { queueId, targetIndex } })
  }

  async function sendToolApproval(sessionId: string, requestId: string, approved: boolean, alwaysAllow = false): Promise<boolean> {
    return sendReliable({
      type: 'tool_approval',
      sessionId: Number(sessionId),
      requestId,
      approved,
      // 「总是允许」（V135）：仅布尔位，pattern 由服务端按 requestId 取回自己生成的 hint
      ...(alwaysAllow ? { alwaysAllow: true } : {})
    })
  }

  async function createSideSession(
    parentSessionId: string,
    content: string,
    contextMode: SideTaskContextMode,
    modelId?: number,
    localSkills?: LocalSkillReport[],
    agentsMdContent?: string,
    images?: string[],
    permissionLevel?: string,
    forkFromMessageId?: number | null
  ): Promise<boolean> {
    const payload = {
      type: 'create_side_session',
      sessionId: Number(parentSessionId),
      data: {
        content,
        contextMode,
        images: images || [],
        ...(modelId != null ? { modelId } : {}),
        ...(localSkills && localSkills.length > 0 ? { localSkills } : {}),
        ...(agentsMdContent ? { agentsMdContent } : {}),
        ...(permissionLevel ? { permissionLevel } : {}),
        // 按轮分叉的切点（被点击那一轮的助手最终回复 id）；缺省即全量分叉
        ...(forkFromMessageId != null ? { forkFromMessageId } : {})
      }
    }
    return sendReliable(payload)
  }

  /**
   * 会话进入终态（或用户离开会话）时，把「已投票但一直没等到回声」的审批按拒绝兜底放行，
   * 避免主进程 requestToolApproval Promise 永久悬挂（技术方案 2026-11-06 §4.5-7）。
   */
  function releaseApprovalsOnTerminal(sessionId: string) {
    const drained = drainApprovalEcho((entry) => entry.sessionId === sessionId)
    if (drained.length === 0 || !isElectronClient()) return
    const electronAPI = window.electronAPI
    for (const requestId of drained) {
      void electronAPI?.respondToolApprovalRemote?.(requestId, false, false)
    }
  }

  /**
   * 同一会话换了 executionId 重新开跑（崩溃恢复 / 蓝绿续跑 / 重试 / 插队执行）。
   *
   * 重绑前必须把旧执行留下的 tracked 气泡就地终结：那里面可能有永远等不到结果的
   * running 工具调用（断线期间结果帧丢失），而新执行的 tool_call_start 会另起一条
   * 气泡，同一次调用于是以两份形态并存在界面上，旧那份转圈到任务结束或刷新页面才消失。
   * 已在跑的会话（重连后 snapshot 带回同一 executionId）不触发，正常流式不受影响。
   */
  function rebindActiveExecution(sessionId: string, executionId: string) {
    const previous = activeExecutionIds.get(sessionId)
    if (previous && previous !== executionId) {
      sessionStore.discardStaleStreamingBubble(sessionId)
    }
    setActiveExecution(sessionId, executionId)
  }

  /**
   * 非 FAILED 相位到达时清除该会话残留的执行错误横幅。
   *
   * 错误横幅的产生有两条路：本端在线时收到 error 帧；断线错过 error 帧时由
   * FAILED 相位 + runtimeStatus.executionError 恢复（applyRuntimeStatus）。而清除
   * 原本只挂在本端发送/重试入口（useChat），新一轮执行由其他端发起（手机重试）
   * 时桌面端只能靠相位帧感知——不清的话横幅会一直挂到刷新页面（错误 Map 是内存态，
   * 刷新后服务端 VO 在非 FAILED 相位不再下发 executionError，才「看起来好了」）。
   *
   * FAILED 例外：执行中失败是「error 帧先设横幅、终态 FAILED 帧随后到达」（见
   * 测试「error 帧置 FAILED 后的终态重拉」），这里清会把刚显示的错误抹掉。
   * FAILED 横幅的清除交给下一轮执行的 RESUMING/RUNNING 或成功/取消终态。
   */
  function clearExecutionErrorOnPhase(sessionId: string, phase: TaskPhase) {
    if (phase !== 'FAILED') sessionStore.clearExecutionError(sessionId)
  }

  /**
   * 非终态 session_status 的 live 唤醒 trigger 归属切换（设计 §3.2-3）。
   *
   * - 帧带合法 wakeupTrigger：写入并把归属 executionId 记为该帧 id（唤醒 run 的 RUNNING）。
   * - 帧带 executionId 但无/非法 trigger 字段：仅当本地归属 id 存在且与帧 id 不同
   *   （新执行绑定：普通发送/手动重试/他端发起/崩溃恢复后的新 run）才清空；归属 id 相同
   *   （同一唤醒 run 的 RESUMING/重复 RUNNING/审批恢复等后续相位帧缺字段）一律保留。
   * - 帧不带 executionId（审批 WAITING_APPROVAL / 审批后恢复 RUNNING，ApprovalRegistry 只发
   *   {phase, sessionType}）：不是新执行，绝不清空——否则审批期间分隔条会消失。
   */
  function applyWakeupTriggerStatusFrame(sid: string, data: any) {
    const rawExecId = data?.executionId
    const execId = rawExecId != null && rawExecId !== '' ? String(rawExecId) : null
    if (!execId) return
    const parsed = parseSubagentWakeupTrigger(data?.wakeupTrigger)
    const existing = sessionStore.getWakeupTriggerRecord(sid)
    if (parsed) {
      sessionStore.setWakeupTrigger(sid, { executionId: execId, trigger: parsed })
      return
    }
    if (existing && existing.executionId !== execId) {
      sessionStore.setWakeupTrigger(sid, null)
    }
  }

  /**
   * session_snapshot（重连/订阅全量）的 live trigger 归属（设计 §3.2-3）。
   * - 终态：清空（终态帧不带 trigger，权威回复由 REST metadata 接管）。
   * - 活动相位带 executionId：本地无 record 或归属 id 与快照不同（重连到别的/新执行）时
   *   用快照值覆盖（合法 trigger 写入，无/非法清空）；归属 id 相同（同一唤醒执行刷新/重连）
   *   时合法 trigger 校正写入，快照未带回 trigger 也保留本地现值（审批/恢复窗口时序）。
   * - 活动快照不带 executionId：保留现值（审批/恢复帧无 id；初连本地为空也无需清）。
   */
  function applyWakeupTriggerSnapshotFrame(sid: string, data: any, isTerminal: boolean) {
    if (isTerminal) {
      sessionStore.setWakeupTrigger(sid, null)
      return
    }
    const rawExecId = data?.executionId
    const execId = rawExecId != null && rawExecId !== '' ? String(rawExecId) : null
    if (!execId) return
    const parsed = parseSubagentWakeupTrigger(data?.wakeupTrigger)
    const existing = sessionStore.getWakeupTriggerRecord(sid)
    if (!existing || existing.executionId !== execId) {
      if (parsed) sessionStore.setWakeupTrigger(sid, { executionId: execId, trigger: parsed })
      else sessionStore.setWakeupTrigger(sid, null)
      return
    }
    if (parsed) {
      sessionStore.setWakeupTrigger(sid, { executionId: execId, trigger: parsed })
    }
  }

  function reconcileTerminalDispatch(sid: string) {
    // 终态帧先于调度释放。给正常广播留出时间，仅对仍然矛盾的已订阅会话补读一次；
    // 不合成 IDLE，避免覆盖接力启动的新执行，也不重复 subscribe 重放工具。
    const socket = ws
    if (!subscribedSessionIds.has(sid) || !sessionStore.getSessionDispatch(sid)) return
    setTimeout(() => {
      const phase = sessionStore.getSessionPhase(sid)
      const snapshot = sessionStore.getSessionDispatch(sid)
      if (socket !== ws || !connected.value || !subscribedSessionIds.has(sid)
        || !phase || !['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'].includes(phase)
        || !snapshot || snapshot.mainState === 'IDLE') return
      send({ type: 'refresh_dispatch', sessionId: Number(sid) })
    }, 1000)
  }

  function routeEvent(msg: any) {
    const { type, sessionId: rawSid, data } = msg
    const sessionId = rawSid != null ? String(rawSid) : null

    // session_already_running 是对本端发送的同步拒绝回执：data.executionId 指向【占用方】，
    // 永远不会等于本端刚登记的 active id，按 stale 过滤会吞掉拒绝帧导致发送假成功
    // （乐观消息停在临时 ID、回调被占用方终态误 resolve）。故豁免于陈旧过滤，直达 reject。
    if (sessionId && type !== 'session_already_running' && STREAM_EVENT_TYPES.has(type) && isStaleExecution(sessionId, data)) {
      return
    }

    switch (type) {
      case 'connected':
        // 首帧 auth 的服务端确认：此刻连接才可收发业务帧
        handleAuthenticated(data)
        break

      case 'pong':
        // 直播 Tab 连接健康（方案 C）：只认 pong，任何服务端消息都续命会把「直播
        // 管线停了但会话流还在」误判为健康
        lastPongAt = Date.now()
        break

      // LOCAL 执行端上下线（用户级事件，sessionId=null）：刷新会话快照里的
      // targetDeviceOnline，让「在 xxx 上执行」横幅与发送前拦截实时跟随，
      // 不再只有刷新页面才纠正（技术方案 2026-11-05 §4.1-7 实时化）。
      case 'device_status': {
        const deviceId = typeof data?.deviceId === 'string' ? data.deviceId : ''
        if (deviceId && typeof data?.online === 'boolean') {
          const deviceName = typeof data?.deviceName === 'string' ? data.deviceName : null
          const clientType = data?.clientType === 'electron' || data?.clientType === 'cli'
            ? data.clientType
            : undefined
          // 执行端整体自动放行态（2026-12-30）：只接受布尔，其余 undefined（store 保留原值）
          const autoApprove = typeof data?.autoApprove === 'boolean' ? data.autoApprove : undefined
          // terminalHost 不在此预判：store.applyDeviceStatus 的白名单校验更严（脏值保持原值，OD-16）；
          // clientType 的枚举判断保留——它还定义下方 device_status CustomEvent 的 detail 契约
          sessionStore.applyDeviceStatus(deviceId, data.online, deviceName, clientType, data.terminalHost, autoApprove)
          // 持有本地快照的组件（边路面板的来源/边路会话设备态）按需订阅。
          // clientType / autoApprove 缺省时不放进 detail，旧帧与离线帧的形状保持不变。
          const detail: {
            deviceId: string
            deviceName: string | null
            online: boolean
            clientType?: 'electron' | 'cli'
            autoApprove?: boolean
          } = {
            deviceId, deviceName, online: data.online,
          }
          if (clientType) detail.clientType = clientType
          if (autoApprove !== undefined) detail.autoApprove = autoApprove
          window.dispatchEvent(new CustomEvent('device_status', { detail }))
        }
        break
      }

      case 'content_delta':
        if (sessionId) {
          sessionStore.appendDelta(sessionId, data.delta)
          sessionStore.clearLlmRetry(sessionId)
        }
        break

      case 'tool_call_start':
        if (sessionId) {
          sessionStore.setStreaming(sessionId, false)
          sessionStore.appendToolCallStart(sessionId, data)
          sessionStore.clearLlmRetry(sessionId)
          // 轨迹 tab 的进行中计时：实时事件以收包时刻起表（≈服务端发送时刻）；订阅重放的
          // 在途调用带 elapsed_ms（服务端已耗时），基座换算到真正的开始时刻，刷新/重连不从 0 计
          if (typeof data?.executionId === 'string') {
            sessionStore.applyLiveToolStart(sessionId, data.executionId, data.tool_call_id, data.tool_name, data.elapsed_ms)
          }
        }
        break

      case 'tool_call_args_delta':
        if (sessionId) sessionStore.updateToolCallArgs(sessionId, data)
        break

      case 'tool_call_result':
        if (sessionId) sessionStore.updateToolCallResult(sessionId, data)
        if (sessionId && typeof data?.executionId === 'string') {
          sessionStore.applyLiveToolEnd(sessionId, data.executionId, data.tool_call_id)
        }
        break

      case 'round_start':
        // 给流式时间段打轮次，供进展播报插回触发轮；轨迹 tab 的临时行仍以 REST seq 为准
        if (sessionId) sessionStore.setLiveRound(sessionId, Number(data.round))
        if (sessionId && typeof data?.executionId === 'string') {
          sessionStore.applyLiveRoundStart(sessionId, data.executionId, Number(data.round))
        }
        break

      case 'round_end':
        // round_end 在该轮落库完成后才发出：记录「最后已完成轮次」，供后台子代理
        // 完成通知卡片按落库顺序定位内联位置（与刷新后 REST 历史的顺序一致）
        if (sessionId) sessionStore.markRoundCompleted(sessionId, Number(data.round))
        if (sessionId && typeof data?.executionId === 'string') {
          sessionStore.applyLiveRoundEnd(sessionId, data.executionId, Number(data.round))
        }
        break

      case 'activity':
        if (sessionId) sessionStore.addActivity(sessionId, data)
        break

      case 'todo_updated':
        if (sessionId) sessionStore.setTodos(sessionId, data.todos || [])
        break

      case 'file_change':
        if (sessionId) {
          const workspace = resolveFileChangeWorkspace(sessionId, {
            getSession: (id) => sessionStore.getSessionEntity(id),
            findSideTaskRootKey: (id) => sessionStore.findSideTaskRootKey(id),
            findSubagentParentId: (id) => {
              for (const [parentId, list] of sessionStore.subagentCache) {
                if (list.some(item => item.id === id)) return parentId
              }
              return null
            },
          })
          sessionStore.appendFileChange(sessionId, {
            path: data.path,
            type: data.type,
            linesAdded: data.lines_added,
            linesDeleted: data.lines_deleted,
            toolCallId: data.tool_call_id,
            diffMode: data.diff_mode,
            beforeContent: data.before_content,
            afterContent: data.after_content,
            patchContent: data.patch_content,
            patchTruncated: Boolean(data.patch_truncated),
            diffUnavailableReason: data.diff_unavailable_reason
          }, workspace)
        }
        break

      case 'session_title_updated':
        if (sessionId && typeof data?.title === 'string') {
          // 子代理标题只进 subagentCache（右侧子代理列表）；落主会话实体会让托盘菜单 /
          // 未读角标把它当普通任务统计（无 sessionType 可过滤）。
          if (data.sessionType === 'SUBAGENT' || sessionStore.isSubagentSession(Number(sessionId))) {
            sessionStore.updateSubagentMeta(Number(sessionId), { title: data.title })
            break
          }
          // 边路任务标题只进 sideTaskCache：主会话实体不存在时补写会造出「未命名会话」。
          const isSideTask = data.sessionType === 'SIDE_TASK'
            || sessionStore.findSideTaskRootKey(Number(sessionId)) != null
          if (!isSideTask) {
            sessionStore.updateSession(sessionId, {
              title: data.title,
              ...(typeof data.titleMark === 'string' ? { titleMark: data.titleMark } : {}),
            })
          }
          if (data.sessionType === 'SIDE_TASK' && data.parentSessionId != null) {
            // 深层边路任务的事件只带直接父会话 id，而递归缓存 / Tab 状态都以根主会话 id 为键：
            // 按任务 id 反查所属根键，查不到（缓存未加载）回退直接父 id，兼容仅一级边路的旧数据
            const sid = Number(sessionId)
            const rootKey = sessionStore.findSideTaskRootKey(sid) ?? String(data.parentSessionId)
            sessionStore.updateSideTaskTitle(rootKey, sid, data.title)
            updateSideTaskTabTitleFor(rootKey, sid, data.title)
          }
        }
        break

      case 'session_status':
        if (sessionId) {
          const phase = data.phase as TaskPhase
          const terminalPhases = ['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE']
          const isTerminalPhase = terminalPhases.includes(phase)

          // 唤醒 live trigger 归属（设计 §3.2-3 / §3.3）：终态先记下此前是否有 live trigger
          // 与未接管实时气泡（供 COMPLETED 补偿拉取），再清空归属；非终态带 executionId 的
          // 归属切换在下方 CANCELLING 陈旧帧守卫之后处理；无 executionId 的审批/恢复帧不动。
          const wakeupHadTrigger = isTerminalPhase
            && sessionStore.getWakeupTriggerRecord(sessionId) != null
          // 唤醒广播帧标记（后端 broadcastBackgroundReviewStatus 仅唤醒 run 下发）：覆盖共享
          // 工作区晚加入/错过 RUNNING、本地无 trigger 记录的成员；普通执行终态帧无此标记。
          // 不能用「有未接管气泡」猜测唤醒——普通流式完成也有 finished 气泡，会误触发接管拉取。
          const wakeupTerminalFrame = isTerminalPhase && data.backgroundReview === true
          if (isTerminalPhase) {
            sessionStore.setWakeupTrigger(sessionId, null)
          }

          if (phase === 'RUNNING' && data.executionId) {
            rebindActiveExecution(sessionId, data.executionId)
          }
          // 其他端发起的重试 / 新一轮执行：桌面端靠相位帧同步清除上一轮错误横幅
          clearExecutionErrorOnPhase(sessionId, phase)
          const startedAt = phase === 'RUNNING' ? new Date().toISOString() : undefined

          // Ignore stale CANCELLING after local optimistic cancel
          if (phase === 'CANCELLING' && !activeExecutionIds.has(sessionId)) {
            break
          }

          // 非终态 live trigger 归属：带 executionId 的 RUNNING/RESUMING/CANCELLING 等相位帧
          // 按归属 id 写入/保留/清空；不带 id 的审批帧由 helper 内部直接放行不动。
          // 终态已在上方清空，不再走归属写入（终态帧不带 trigger，也不得重建）。
          if (!isTerminalPhase) {
            applyWakeupTriggerStatusFrame(sessionId, data)
          }

          // 子会话（子代理 / 边路任务）只更新相位水位与各自缓存，不建主会话实体：否则
          // 托盘菜单与未读角标会把一条无标题、无 sessionType 的「未命名会话」算进去。
          const isSubagent = data.sessionType === 'SUBAGENT' || sessionStore.isSubagentSession(Number(sessionId))
          const isChildSession = isSubagent
            || data.sessionType === 'SIDE_TASK'
            || sessionStore.findSideTaskRootKey(Number(sessionId)) != null
          if (isChildSession) sessionStore.markSessionPhaseOnly(sessionId, phase)
          else sessionStore.updateSessionPhase(sessionId, phase, startedAt)
          sessionStore.updateSideTaskPhase(Number(sessionId), phase, startedAt)
          sessionStore.updateSubagentPhase(Number(sessionId), phase)
          // Sync unread state — skip for active session (user is already viewing)
          if (data.unread !== undefined && !isSubagent) {
            if (sessionId === sessionStore.activeSessionId) {
              // 新的未读信号必须重新发 read：不能复用此前在途的旧 PUT（它可能早于这条消息提交，服务端仍会保持未读）
              sessionStore.markAsRead(sessionId, { fresh: data.unread === true })
            } else {
              if (!isChildSession) sessionStore.updateSession(sessionId, { unread: data.unread })
              // 边路任务会话不在主列表：unread 单独落到 SideTask 缓存（左侧任务栏圆点）
              const parentSessionId = sessionStore.updateSideTaskUnread(Number(sessionId), data.unread)
              if (data.unread === true) {
                const currentPhase = sessionStore.getSessionPhase(sessionId)
                if (currentPhase === 'RUNNING' || currentPhase === 'RESUMING' || currentPhase === 'WAITING_APPROVAL' || currentPhase === 'CANCELLING') {
                  void sessionStore.fetchSession(sessionId)
                }
                if (parentSessionId) {
                  void sessionStore.fetchSession(parentSessionId)
                  void sessionStore.refreshSideTasks(parentSessionId)
                }
              }
            }
          }
          if (terminalPhases.includes(phase)) {
            reconcileTerminalDispatch(sessionId)
            // 终态兜底：队列项可能在本次执行中被消费/失败滞留，事件丢失时靠这里收敛。
            refreshQueue(sessionId)
            releaseApprovalsOnTerminal(sessionId)
            // 服务端对被中止的轮次不会补发工具结果（agent-loop 命中 cancelFlag 后直接丢弃），
            // CANCELLED/FAILED 必须就地终结仍在 running 的工具，否则转圈永久残留
            if (phase === 'CANCELLED' || phase === 'FAILED') {
              sessionStore.finishInterruptedStreamingMessage(
                sessionId,
                phase === 'CANCELLED' ? '执行已被中止' : '执行失败中断'
              )
            } else if ((phase === 'COMPLETED' || phase === 'IDLE')
              && sessionStore.streamingAssistantMessageIds.has(sessionId)) {
              // message_end 可能因断线丢失；终态必须就地收回流式注册，否则下一次执行
              // 会复用上一执行的气泡，旧播报的高轮次会把新轮次持续压在它上面。
              sessionStore.markMessageComplete(sessionId, {})
            }
            // 正常终态清掉 message_end 暂存的气泡登记，避免下一次执行误把它当刚中断的气泡。
            sessionStore.clearFinishedStreamingMessage(sessionId)
            sessionStore.setStreaming(sessionId, false)
            sessionStore.setThinking(sessionId, false)
            sessionStore.setCompacting(sessionId, false)
            sessionStore.clearLlmRetry(sessionId)
            sessionStore.clearAskQuestions(sessionId)
            // 轨迹 tab：执行终止后丢掉临时轮 / 工具计时行，完成态以 REST 为准（面板自行重拉）
            sessionStore.clearLiveState(sessionId)
            if (phase === 'CANCELLED' || phase === 'COMPLETED' || phase === 'FAILED') {
              clearActiveExecution(sessionId)
            }
            // 浏览器租约（方案 2026-12-14 §3.2）：终态不再关浏览器——任务结束后浏览器与
            // 登录态留给下一轮，直播 Tab 保持可看可操作。LOCAL 收窗由 sidecar 空闲到期 /
            // 用户停止触发（browser_live_stopped），不再按任务相位收口。
            const cb = pendingCallbacks.get(sessionId)
            if (cb) {
              pendingCallbacks.delete(sessionId)
              cb.resolve?.()
            }
            // 唤醒回复终态补偿接管（设计 §3.3 规则3）：COMPLETED 且本执行曾带 live trigger，
            // 或本地仍有未被 REST 接管的实时/临时气泡（assistant_message_saved 丢失、共享工作区
            // 非属主成员错过 saved 帧、队列非空致 phase watcher 跳过重拉、晚加入错过 RUNNING 等），
            // 派发一次接管拉取事件，由 ChatPanel/SideChatPanel 匹配当前会话后 fetchMessages。
            // FAILED/CANCELLED 不派发：中断气泡是已流出内容的唯一副本，live trigger 已清，不画
            // 分隔条；IDLE 是空闲相位而非唤醒成功终态，同样不派发 COMPLETED 接管。
            if (phase === 'COMPLETED' && (wakeupHadTrigger || wakeupTerminalFrame)
              && typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('mao:background-review-saved', {
                detail: { sessionId },
              }))
            }
          } else if (phase === 'RUNNING' || phase === 'WAITING_APPROVAL') {
            // 接力开始（飞书→本地或反之）时纠正「当前执行来源」，否则「下一组」徽标会停在上一帧。
            refreshQueue(sessionId)
            if (!pendingCallbacks.has(sessionId)) {
              pendingCallbacks.set(sessionId, {
                resolve: () => {},
                reject: () => {}
              })
            }
          }
        }
        break

      case 'session_list_update':
        if (sessionId) {
          const phase = data.phase as TaskPhase
          const isChildSession = data.sessionType === 'SUBAGENT'
            || data.sessionType === 'SIDE_TASK'
            || sessionStore.isSubagentSession(Number(sessionId))
            || sessionStore.findSideTaskRootKey(Number(sessionId)) != null
          if (isChildSession) {
            sessionStore.markSessionPhaseOnly(sessionId, phase)
          } else {
            sessionStore.updateSessionPhase(sessionId, phase)
          }
          sessionStore.updateSideTaskPhase(Number(sessionId), phase)
          sessionStore.updateSubagentPhase(Number(sessionId), phase)
        }
        break

      // 任务面板偏好（分组头像 / 别名 / 折叠）被别端改写：CLI、另一台设备、飞书都可能写入，
      // 而偏好只在进入面板时拉一次。不处理这条帧，已打开的面板会一直显示旧工作区头像。
      case 'task_panel_updated':
        void applyRemoteTaskPanelUpdate(data?.version)
        break

      // 共享工作区改名 / 换头像：名称与头像归工作区所有、成员共用一份，
      // 管理员改完后服务端推给全部成员，在线成员立刻跟着变，不必等下次刷新。
      case 'shared_workspace_updated':
        applySharedWorkspaceUpdate(data)
        break

      case 'context_window':
        if (sessionId) sessionStore.setContextWindow(sessionId, data)
        break

      case 'compaction_start':
        if (sessionId) sessionStore.setCompacting(sessionId, true)
        break

      case 'compaction_end':
        if (sessionId) sessionStore.setCompacting(sessionId, false)
        break

      case 'progress_note':
        // 执行进展播报（2026-11-30 §3.5.2）：按 id upsert（与 REST 首屏天然去重）。
        // 载荷不带 executionId——后端 send() 统一盖章，上面的陈旧执行门禁按它比对。
        // allowEmptyId：落库失败的播报 id 为 null，实时通道必须照样显示（仅实时可见）。
        if (sessionId && data) {
          const notes = mapProgressNotes([data as Record<string, unknown>], true)
          if (notes[0]) sessionStore.upsertProgressNote(sessionId, notes[0])
        }
        break

      case 'compaction_marker':
        if (sessionId && data) {
          const events = mapCompactionEvents([data as Record<string, unknown>])
          if (events[0]) sessionStore.addCompactionEvent(sessionId, events[0])
        }
        break

      case 'compaction_queued':
        // 运行中手动压缩：本工具轮边界才执行，先回执排队态。后续 compaction_start/end/marker 由 loop 真实 listener 下发。
        ElMessage.info(data?.message ?? '已排队，将在本轮工具结束后整理上下文')
        break

      case 'compaction_result':
        // 空闲手动压缩的最终回执；compaction_start/end/marker 已驱动分隔线与水位，这里补一条结果提示。
        // 失败回执走压缩通道（compacted=false + failed=true），只提示、绝不影响会话执行状态。
        if (data?.failed) ElMessage.error(data?.message ?? '整理上下文失败，请稍后重试')
        else if (data?.compacted === false) ElMessage.info('当前上下文已足够精简，无需整理')
        else ElMessage.success('已整理上下文')
        break

      case 'thinking_start':
        if (sessionId) {
          sessionStore.setStreaming(sessionId, false)
          sessionStore.setThinking(sessionId, true)
          // 重试成功后首个事件可能是 thinking_start，清除过期重试提示
          sessionStore.clearLlmRetry(sessionId)
        }
        break

      case 'thinking_end':
        if (sessionId) {
          sessionStore.setStreaming(sessionId, false)
          sessionStore.setThinking(sessionId, false)
          sessionStore.clearLlmRetry(sessionId)
        }
        break

      case 'thinking_delta':
        if (sessionId) {
          sessionStore.appendThinkingDelta(sessionId, data.delta)
          sessionStore.clearLlmRetry(sessionId)
        }
        break

      case 'llm_waiting':
        if (sessionId && data) {
          sessionStore.setLlmRetry(sessionId, {
            phase: data.phase,
            elapsedSeconds: data.elapsedSeconds
          })
        }
        break

      case 'llm_stream_reset':
        if (sessionId) {
          sessionStore.resetStreamingAssistantMessage(sessionId)
        }
        break

      case 'llm_retry':
        if (sessionId && data) {
          sessionStore.setLlmRetry(sessionId, {
            reason: data.reason,
            statusCode: data.statusCode,
            attempt: data.attempt,
            maxRetries: data.maxRetries,
            delaySeconds: data.delaySeconds
          })
        }
        break

      case 'session_already_running':
        if (sessionId) {
          if (data?.queued === true) {
            // 广播回执：仅处理本端这次发送。不能清掉抢先取得执行权的另一轮回调或输出。
            const id = data.tempEventId
            if (!id) break
            const list = sessionStore.getMessages(sessionId)
            const index = list.findIndex(m => m.role === 'user' && (m.id === `msg_${id}_user` || m.id === `side_user_${id}`))
            if (index < 0) break
            const ownExecution = activeExecutionIds.get(sessionId) === id
            if (ownExecution) activeExecutionIds.delete(sessionId)
            if ((ownExecution || !activeExecutionIds.has(sessionId)) && index === list.length - 2) {
              sessionStore.removeTrailingEmptyAssistant(sessionId)
            }
            list.splice(index, 1)
            messageSavedCallbacks.forEach(callback => callback(sessionId, null, true))
            break
          }
          // 同为落库前拒绝：不发 user_message_saved，等待保存确认的发送方要立即失败，
          // 否则输入框卡「正在保存…」直到 60s 超时（与 error 帧同一口径）。
          failMessageSaved(sessionId)
          const cb = pendingCallbacks.get(sessionId)
          if (cb) {
            pendingCallbacks.delete(sessionId)
            cb.reject?.(new Error(data?.message || '该任务仍在运行'))
          }
        }
        break

      case 'message_end':
        if (sessionId) {
          sessionStore.markMessageComplete(sessionId, data)
          sessionStore.clearLlmRetry(sessionId)
        }
        break

      case 'user_message_saved': {
        // 本端发送：把乐观消息的临时 ID（msg_*）替换为服务端真实 ID；
        // 远端来源（微信/飞书/定时任务/其他端）：按内容回显新消息。
        // 判定不依赖 source 白名单——桌面端广播现在也带 source/content，其他端（多标签页/
        // Electron+浏览器/安卓）需要同样实时看到远端发来的消息；messageId 可能为 null（飞书）。
        if (sessionId) {
          const sid = sessionId
          const content = typeof data?.content === 'string' ? data.content : ''
          const images = Array.isArray(data?.images) && data.images.length > 0 ? data.images as string[] : undefined
          applySessionListUserPreview(sid, content, (images?.length ?? 0) > 0, {
            findSideTaskRootKey: (id) => sessionStore.findSideTaskRootKey(id),
            updateSession: (id, updates) => sessionStore.updateSession(id, updates),
          })
          const remoteMsgId = data?.messageId != null ? String(data.messageId) : null
          const hasRemoteEcho = content !== '' || (images != null && images.length > 0)

          // 本端刚发送的乐观消息：最后一条乐观用户消息（msg_/side_user_ 等临时 ID 前缀），
          // 其内容与本事件一致 → 只替换 ID。注意边路任务乐观 ID 是 side_user_ 前缀，
          // 不能只判 msg_，否则会误判为远端回显、追加出重复的用户消息。
          // 两侧都剥离图片 URL 注入行再比对：广播口径是剥离后的正文，而用户正文恰好
          // 命中注入行格式时（[图片 N] <无空格串>）广播端会被误剥，逐字比对会失配。
          // getMessages 恒返回数组（OD-15），无需兜底
          const list = sessionStore.getMessages(sid)
          const lastUser = [...list].reverse().find(m => m.role === 'user')
          const remoteText = content.trim()
          const remoteSenderUserId = data?.senderUserId != null ? Number(data.senderUserId) : undefined
          const isLocalOptimistic = lastUser != null
            && sessionStore.isOptimisticUserId(String(lastUser.id))
            && sameMessageSender(lastUser.senderUserId, remoteSenderUserId)
            && (stripImageUrlLines(lastUser.content) === stripImageUrlLines(content)
              || (lastUser.content.trim() === '' && remoteText === ''))

          if (isLocalOptimistic && remoteMsgId != null) {
            sessionStore.updateLastMessageId(sid, 'user', remoteMsgId)
            // 消息保存确认回调：仅本端发送链路使用，远端事件不得误配本端在途发送。
            messageSavedCallbacks.forEach((callback) => {
              callback(sid, remoteMsgId, true)
            })
          } else if (hasRemoteEcho) {
            // 远端消息（无本端乐观消息可匹配）：按内容回显新消息并占位流式 assistant 消息。
            // beforeLiveStream：这条消息在本端可能已由广播 delta 先建出本轮流式气泡，
            // 追加会把提问排到回复下面；插到气泡之前，随后的 ensureStreamingAssistantMessage
            // 才能认出尾部就是本轮气泡、继续往里追加。
            sessionStore.addUserMessage(sid, {
              id: remoteMsgId ?? `msg_${Date.now()}_user`,
              role: 'user',
              content,
              createdAt: nowDateTime(),
              images,
              senderUserId: data?.senderUserId != null ? Number(data.senderUserId) : undefined,
              sender: senderFromEvent(data),
            }, { beforeLiveStream: true })
            sessionStore.ensureStreamingAssistantMessage(sid)
          }
        }
        break
      }

      case 'assistant_message_saved': {
        // 后台子代理完成通知与子代理唤醒主代理回复：消息由服务端直接落库（不经本端发送链路），
        // 若不实时插入，用户盯屏期间看不到卡片/回复，只有刷新后 REST 历史才补出来。
        // messageId 为空（极端失败）时不插入：无 id 的气泡会在下次 fetchMessages 时变成
        // 无法去重的重复条目；此时靠会话终态的重拉兜底。
        if (sessionId && data?.messageId != null) {
          const noticeId = String(data.messageId)
          const metadata = parseNoticeMetadata(data.metadata)
          const isWakeupReply = metadata?.triggerSource != null || metadata?.backgroundReviewRunId != null
          // 子代理完成卡与主代理异步唤醒回复都是服务端直接落库的消息。
          if ((metadata?.backgroundSubagentCompletion != null || isWakeupReply)
            && !sessionStore.getMessages(sessionId).some(m => String(m.id) === noticeId)) {
            const content = typeof data.content === 'string' ? data.content : ''
            const thinkingContent = typeof data.thinkingContent === 'string' && data.thinkingContent
              ? data.thinkingContent
              : undefined
            // 唤醒回复且本地已有未接管的实时/临时气泡：实时流已呈现同一回复，再调
            // insertPersistedAssistantMessage 会把持久化消息插到临时气泡之前，useMessageRounds
            // 据此拆成两个连续回合（重复正文 + 持久化/实时两个分隔条）。改为不插入，派发一次
            // 接管拉取事件，由 ChatPanel/SideChatPanel 匹配当前会话后 fetchMessages，用 REST
            // 权威版本替换临时气泡。不再要求 hasToolRounds：纯文本无工具轮的唤醒回复同样并存。
            const hasLiveWakeupBubble = isWakeupReply
              && sessionStore.hasUnclaimedLiveAssistantBubble(sessionId)
            if (isWakeupReply) {
              sessionStore.clearExecutionError(sessionId)
            }
            if (hasLiveWakeupBubble) {
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('mao:background-review-saved', {
                  detail: { sessionId, messageId: noticeId },
                }))
              }
            } else {
              // 无实时气泡（IM/未注入、未订阅、断线补齐、或本端确实没有临时气泡）：保留原插入
              // 逻辑（外层已按 messageId 去重）；唤醒回复带工具轮时维持原刷新事件。
              // 插在本轮提问之后、流式气泡之前：通知到达时主线往往还在流式输出，append 到
              // 尾部会让下一个 delta 新建空气泡，把同一轮回复劈成两段；提问还没落地时
              // （广播不按 subscribe 过滤，进行中会话被打开就会这样）store 会先暂存，
              // 否则卡片会顶到时间线最前面。
              sessionStore.insertPersistedAssistantMessage(sessionId, {
                id: noticeId,
                role: 'assistant',
                content,
                ...(thinkingContent ? { thinkingContent } : {}),
                createdAt: nowDateTime(),
                metadata
              })
              if (isWakeupReply && data.hasToolRounds === true && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('mao:background-review-saved', {
                  detail: { sessionId, messageId: noticeId, hasToolRounds: true },
                }))
              }
            }
          }
        }
        break
      }

      case 'session_dispatch_updated':
        // 重连重发 subscribe 时服务端也用此帧下发初始态，不受单轮 executionId 过滤。
        if (sessionId) sessionStore.applySessionDispatch(sessionId, data)
        break

      case 'session_snapshot':
        if (sessionId && data?.dispatch) sessionStore.applySessionDispatch(sessionId, data.dispatch)
        // Subscribe also reconciles a terminal state missed while the socket was disconnected.
        if (sessionId && data?.phase) {
          if (data.executionId) rebindActiveExecution(sessionId, data.executionId)
          const phase = data.phase as TaskPhase
          const snapshotIsTerminal = ['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'].includes(phase)
          // live 唤醒 trigger 的快照归属（设计 §3.2-3）：终态清空；活动相位带 executionId 时
          // 按归属 id 覆盖（异 id/无 trigger）或保留校正（同 id）；活动快照不带 executionId
          // （审批 WAITING_APPROVAL / 恢复 RUNNING）由 helper 保留现值不清空。
          applyWakeupTriggerSnapshotFrame(sessionId, data, snapshotIsTerminal)
          // 与 session_status 同口径：断线期间其他端发起的重试已翻过失败相位，
          // 重连快照按当前相位清除残留横幅（FAILED 除外，见 clearExecutionErrorOnPhase）
          clearExecutionErrorOnPhase(sessionId, phase)
          const startedAt = phase === 'RUNNING' ? new Date().toISOString() : undefined
          const isChildSession = data.sessionType === 'SUBAGENT'
            || data.sessionType === 'SIDE_TASK'
            || sessionStore.isSubagentSession(Number(sessionId))
            || sessionStore.findSideTaskRootKey(Number(sessionId)) != null
          if (isChildSession) sessionStore.markSessionPhaseOnly(sessionId, phase)
          else sessionStore.updateSessionPhase(sessionId, phase, startedAt)
          sessionStore.updateSideTaskPhase(Number(sessionId), phase, startedAt)
          sessionStore.updateSubagentPhase(Number(sessionId), phase)
          if (['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'].includes(phase)) {
            reconcileTerminalDispatch(sessionId)
            releaseApprovalsOnTerminal(sessionId)
            // 与 session_status 终态分支一致：断线期间错过结果事件的工具需要就地终结
            if (phase === 'FAILED' || phase === 'CANCELLED') {
              sessionStore.finishInterruptedStreamingMessage(
                sessionId,
                phase === 'CANCELLED' ? '执行已被中止' : '执行失败中断'
              )
            }
            sessionStore.clearFinishedStreamingMessage(sessionId)
            sessionStore.setStreaming(sessionId, false)
            sessionStore.setThinking(sessionId, false)
            sessionStore.setCompacting(sessionId, false)
            sessionStore.clearLlmRetry(sessionId)
            sessionStore.clearAskQuestions(sessionId)
            // 轨迹 tab：与 session_status 终态分支对齐——重连补齐的终态同样要丢掉
            // 临时轮 / 工具计时行，否则残留键会让轨迹面板显示上一次执行的内容
            sessionStore.clearLiveState(sessionId)
            if (phase !== 'IDLE') clearActiveExecution(sessionId)
            // 与 session_status 终态分支对齐：唤醒等待本轮收敛的调用方。
            // 订阅快照是断线补齐通道——终态若只在断线期间发过一次 session_status，
            // 这帧就是本端见到的唯一终态，只写 phase 会让等待者（restoreSession 的
            // sending、发送后等待、停止后重试）永远悬挂，输入框停在「正在运行」。
            const cb = pendingCallbacks.get(sessionId)
            if (cb) {
              pendingCallbacks.delete(sessionId)
              cb.resolve?.()
            }
          } else if (data.thinking === true) {
            // 会话执行中恰好处于模型思考阶段：刷新/重连后恢复「思考中」，
            // 否则思考块会错误显示「思考完成」而内容仍在持续追加
            sessionStore.setThinking(sessionId, true)
          }
        }
        break

      case 'session_tree_status':
        // Side Task 状态变化后，父任务的任务树聚合信号（tree*）实时推送（聚焦模式重排）
        if (sessionId && data) {
          sessionStore.updateSessionTreeSignals(String(sessionId), {
            treePendingApprovalCount: data.treePendingApprovalCount,
            treePendingQuestionCount: data.treePendingQuestionCount,
            treeUnread: data.treeUnread,
            treeRunning: data.treeRunning,
            treeFailed: data.treeFailed,
          })
          if (data.treeRunning === false) {
            void sessionStore.fetchSession(String(sessionId))
            void sessionStore.refreshSideTasks(String(sessionId))
          }
        }
        break

      case 'session_created': {
        // 多端实时同步（2026-12-23）：其他端或发起端经 HTTP 新建会话后，服务端广播此事件。
        // 发起端本地已按 HTTP 响应写入列表，upsertSessionEntity + standardSessionIds 均幂等去重。
        const newSession = data?.session as Session | undefined
        if (newSession && newSession.id != null) {
          const sid = String(newSession.id)
          sessionStore.upsertSessionEntity(newSession)
          if (!sessionStore.standardSessionIds.includes(sid)) {
            sessionStore.standardSessionIds = [sid, ...sessionStore.standardSessionIds]
          }
          if (sessionStore.focusLoaded && !sessionStore.focusSessionIds.includes(sid)) {
            sessionStore.focusSessionIds = [sid, ...sessionStore.focusSessionIds]
          }
          sessionStore.bumpGroupMetaForSession(newSession, 1)
        }
        break
      }

      case 'side_session_created':
        // Side task session created — dispatch custom event for SideChatPanel to handle
        if (sessionId && data?.sideSessionId && data?.title) {
          window.dispatchEvent(new CustomEvent('side_session_created', {
            detail: {
              parentSessionId: sessionId,
              sideSessionId: data.sideSessionId,
              title: data.title
            }
          }))
          // 分屏 §7.6：不再隐式订阅新边路会话——由 SideChatPanel 的 owner
          //（'side:<sid>'）全权负责订阅生命周期，避免无 owner 的全局订阅。
        }
        break

      case 'subagent_session_created':
        if (sessionId && data?.childSessionId) {
          window.dispatchEvent(new CustomEvent('subagent_session_created', {
            detail: {
              parentSessionId: sessionId,
              childSessionId: data.childSessionId,
              title: data.title || '子代理',
              agentType: data.agentType || '',
              task: data.task || '',
              toolCallId: data.toolCallId || ''
            }
          }))
          // 分屏 §7.6：不再隐式订阅新子代理会话——由 SubagentChatPanel 的 owner
          //（'subagent:<sid>'）全权负责订阅生命周期。
        }
        break

      case 'subagent_followup_created':
        // 追问的 USER 消息由服务端直接落库，不会经过 user_message_saved 链路。
        // 必须在此补插：否则子代理面板 store 缓存的上轮 assistant 会与新轮流式增量直接续接，
        // 表现为看不到追问内容、输出接在上一回合尾部；真实 messageId 与历史拉取天然去重。
        if (sessionId && data?.childSessionId) {
          const followupChildSid = String(data.childSessionId)
          // 分屏 §7.6：不再隐式订阅追问子代理会话——面板 owner（'subagent:<sid>'）已覆盖
          // 在面板打开的整个生命周期；面板未打开的追问会话无需流式事件。
          if (data.messageId != null) {
            sessionStore.addUserMessage(followupChildSid, {
              id: String(data.messageId),
              role: 'user',
              content: typeof data.task === 'string' ? data.task : '',
              createdAt: nowDateTime()
            })
            // 新一轮尚未产生流事件时提前占位 assistant，保证面板进入正确的回合分组
            sessionStore.ensureStreamingAssistantMessage(followupChildSid)
          }
        }
        break

      case 'skill_sync_required': {
        // Server requests skill sync — trigger main process to download & extract zip
        const syncUrl = data?.syncUrl
        const workspace = data?.workspace
        const syncId = typeof data?.syncId === 'string' ? data.syncId : null
        if (sessionId && syncId) {
          activeSkillSyncIds.set(Number(sessionId), syncId)
        }
        if (sessionId && syncUrl && isElectronClient()) {
          void startSkillSync(Number(sessionId), syncUrl, workspace || '', syncId)
        } else {
          console.warn('[skill-sync] cannot sync:', { sessionId, syncUrl, hasElectronAPI: isElectronClient() })
        }
        break
      }

      case 'mcp_sync_required': {
        // Server requests MCP sync — main process connects to MCP servers and lists tools
        const servers = data?.servers
        const syncId = data?.syncId
        const reportToServer = (reports: Array<{ name: string; connected: boolean; tools: unknown[]; error: string | null }>) => {
          sendReliable({
            type: 'mcp_tools_report',
            sessionId: Number(sessionId),
            syncId: syncId || null,
            servers: reports
          }).catch((err: Error) => console.error('[mcp-sync] report failed:', err?.message))
        }
        if (sessionId && Array.isArray(servers) && isElectronClient()) {
          ;window.electronAPI
            ?.mcpSync?.(Number(sessionId), servers)
            ?.then((resp) => {
              reportToServer(resp?.reports || [])
            })
            .catch((err: Error) => {
              console.error('[mcp-sync] failed:', err)
              reportToServer((servers as Array<{ name: string }>).map((s) => ({
                name: s?.name,
                connected: false,
                tools: [],
                error: err instanceof Error ? err.message : 'MCP sync failed'
              })))
            })
        } else {
          console.warn('[mcp-sync] cannot sync:', { sessionId, hasServers: Array.isArray(servers), hasElectronAPI: isElectronClient() })
          if (sessionId) {
            // 非 Electron 或无法连接：上报全部失败，让服务端降级处理
            reportToServer((Array.isArray(servers) ? servers : []).map((s: { name: string }) => ({
              name: s?.name,
              connected: false,
              tools: [],
              error: 'Electron MCP client unavailable'
            })))
          }
        }
        break
      }

      case 'tool_execute': {
        if (!sessionId || !data) break
        const { requestId, toolName, arguments: toolArgs, workspace, needApproval, dangerReason, approvalHint, env: shellEnv } = data
        if (typeof window !== 'undefined' && window.electronAPI?.toolExecute) {
          // 无需审批的请求先回一条空 tool_approval 作为「执行端已接手」ack：服务端据此关闭
          // 60 秒 ack 窗口，长命令可正常等满总超时（900s）。需审批的请求不能发——
          // 空表态会被服务端当作无人决策直接摘掉审批卡。
          if (requestId && !needApproval) {
            void sendReliable({ type: 'tool_approval', sessionId: Number(sessionId), requestId })
          }
          ;window.electronAPI
            ?.toolExecute(toolName, toolArgs, requestId, workspace, Number(sessionId), !!needApproval, dangerReason || null, approvalHint || null, shellEnv || null)
            ?.then(async (response: { requestId: string; result: string | null; error: string | null }) => {
              if (response.error) {
                await sendReliable({
                  type: 'tool_error',
                  sessionId: Number(sessionId),
                  requestId: response.requestId,
                  error: response.error
                })
              } else {
                await sendReliable({
                  type: 'tool_result',
                  sessionId: Number(sessionId),
                  requestId: response.requestId,
                  result: response.result
                })
              }
            })
            .catch(async (err: Error) => {
              await sendReliable({
                type: 'tool_error',
                sessionId: Number(sessionId),
                requestId,
                error: err.message || 'IPC call failed'
              })
            })
        }
        // Non-Electron clients (browser tabs) silently ignore — let Electron handle it
        break
      }

      case 'file_fetch': {
        // LOCAL 正文图片按需委托读取（方案 2026-11-18）：浏览器标签页不会收到该帧
        // （服务端 LOCAL_ONLY 投递只发 electron/cli 连接），仍保留 electronAPI 存在性守卫。
        // fire-and-forget：routeEvent 是同步函数，20 片发送循环不得阻塞同连接后续帧。
        if (!sessionId || !data) break
        const electronForBytes = typeof window === 'undefined' ? undefined : window.electronAPI
        if (!electronForBytes?.localReadWorkspaceBytes) break
        const { localReadWorkspaceBytes: readLocalBytes } = electronForBytes
        void handleLocalFileFetch(data, Number(sessionId), {
          readBytes: (payload) => readLocalBytes(payload),
          send: sendReliable,
        })
        break
      }

      case 'delivery_read': {
        // LOCAL 发送字节委托读取（2026-11-25 send_file 1GB R2）：服务端按区间拉取，
        // open / read / close 三段。浏览器标签页不会收到该帧，保留 electronAPI 存在性守卫。
        // fire-and-forget：单片读取不得阻塞同连接后续帧。
        if (!sessionId || !data) break
        const { localDeliveryOpen, localDeliveryRead, localDeliveryDigest, localDeliveryClose } =
          (typeof window === 'undefined' ? undefined : window.electronAPI) ?? {}
        // 四段能力齐全才进入（旧壳可能缺段）：缺任一段等同无该能力，丢弃本帧
        if (!localDeliveryOpen || !localDeliveryRead || !localDeliveryDigest || !localDeliveryClose) break
        void handleDeliveryRead(data, Number(sessionId), {
          open: (payload) => localDeliveryOpen(payload),
          read: (payload) => localDeliveryRead(payload),
          digest: (payload) => localDeliveryDigest(payload),
          close: (payload) => localDeliveryClose(payload),
          send: sendReliable,
        })
        break
      }

      case 'file_op_request': {
        // LOCAL 会话文件树远程代理（技术方案 2026-11-17 §4.2）：服务端定向投给执行端设备的
        // Electron renderer 连接，D11 下浏览器 tab / CLI 连接不会被投递；保守回错优于静默。
        if (!sessionId || !data) break
        void executeLocalFileOp(Number(sessionId), data)
          .then((frame) => sendReliable(frame))
          .catch((err: Error) => sendReliable({
            type: 'file_op_result',
            sessionId: Number(sessionId),
            requestId: String(data?.requestId ?? ''),
            ok: false,
            error: err.message || '文件操作执行失败',
          }))
        break
      }

      case 'ask_user_questions': {
        if (sessionId && data) {
          // 同一轮可以并行多组提问，重连也会把全部 pending 逐条重推。
          // 按到达顺序追加；同 requestId 由 store 去重。清空留给终态、停止和 cancelled 事件。
          sessionStore.appendAskQuestion(sessionId, {
            requestId: data.requestId,
            questions: data.questions || [],
            metadata: data.metadata
          })
        }
        break
      }

      case 'ask_user_questions_cancelled': {
        if (sessionId && data?.requestId) {
          sessionStore.removeAskQuestion(sessionId, data.requestId)
        }
        break
      }

      // 多端审批（技术方案 2026-11-06）：服务端把待审批请求广播给该用户全部在线端
      case 'tool_approval_request': {
        if (sessionId && data && typeof data.requestId === 'string') {
          const toolName = typeof data.toolName === 'string' ? data.toolName : ''
          const rawArguments = typeof data.arguments === 'string' ? data.arguments : ''
          let parsedArguments: Record<string, unknown> | null = null
          try {
            const parsed = JSON.parse(rawArguments)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsedArguments = parsed as Record<string, unknown>
            }
          } catch {
            parsedArguments = null
          }
          // 截断 / 解析失败时展示截断原文（前缀），可解析时走与聊天区一致的参数摘要
          let description = parsedArguments
            ? getToolInputPreview(toolName, parsedArguments) || rawArguments
            : rawArguments
          if (data.argumentsTruncated === true) {
            description = `${description}（参数过长已截断，仅展示前缀）`
          }
          upsertApproval({
            requestId: data.requestId,
            toolName,
            description,
            sessionId,
            dangerReason: typeof data.dangerReason === 'string' ? data.dangerReason : undefined,
            approvalHint: data.approvalHint ?? undefined,
            source: 'remote',
            deviceName: typeof data.deviceName === 'string' ? data.deviceName : undefined,
          })
        }
        break
      }

      // 会话 shell 环境包按需拉取应答（技术方案 2026-12-04）：只结算发起连接自己的 requestId
      case 'shell_env_result': {
        const requestId = typeof data?.requestId === 'string' ? data.requestId : ''
        if (!requestId) break
        const pending = pendingShellEnvRequests.get(requestId)
        if (!pending) break
        pendingShellEnvRequests.delete(requestId)
        clearTimeout(pending.timer)
        pending.resolve(data?.env ?? null)
        break
      }

      // 多端审批：认领结果 / 撤卡；对执行端这就是唯一放行信号
      case 'tool_approval_resolved': {
        if (data && typeof data.requestId === 'string') {
          const requestId = data.requestId
          const released = wasLocallyReleased(requestId)
          removeApproval(requestId)
          clearApprovalVoted(requestId)
          resolveApprovalEcho(requestId)
          clearLocallyReleased(requestId)
          // Electron 主进程里可能还挂着 requestToolApproval 的 Promise：必须按回声解锁。
          // 不做「卡片是否存在」判断，否则决策早到（卡片还没渲染）会漏；主进程无对应 pending
          // 时由早到缓冲兜住。旧后端本地放行过的 id 不再回调，避免自己挡住自己。
          if (isElectronClient() && !released) {
            const electronAPI = window.electronAPI
            void electronAPI?.respondToolApprovalRemote?.(
              requestId,
              data.approved === true,
              data.alwaysAllow === true,
            )
          }
        }
        break
      }

      case 'error': {
        if (sessionId) {
          const message = (data?.message && String(data.message)) || 'Agent 执行异常'
          // 边路任务创建被拒（切点失效 / 模型不支持图片 / 本地端未连接等）：
          // 这不是父会话的执行失败，不能把它标成 FAILED，交给等待中的边路面板自行回滚。
          // 该帧的 sessionId 是父会话，且边路面板已按 side_session_rejected 自行中止
          // 保存等待，故不参与下面的保存确认结算（避免误结算父会话自己的在途发送）。
          if (data?.code === 'side_session_rejected') {
            window.dispatchEvent(new CustomEvent('side_session_rejected', {
              detail: { message, parentSessionId: sessionId },
            }))
            break
          }
          // 预算 BLOCK（P3，技术方案 §5.7）：错误态 / FAILED 相位照常翻转（横幅文案已含消耗/上限），
          // 只额外派发窗口事件，供 ChatPanel 给横幅加「查看我的预算」跳转——不改 store 与相位逻辑。
          if (data?.code === 'budget_exceeded') {
            window.dispatchEvent(new CustomEvent('budget_blocked', {
              detail: { sessionId },
            }))
          }
          sessionStore.setExecutionError(sessionId, message)
          if (sessionStore.isSubagentSession(Number(sessionId))) {
            sessionStore.markSessionPhaseOnly(sessionId, 'FAILED' as TaskPhase)
          } else {
            sessionStore.updateSessionPhase(sessionId, 'FAILED' as TaskPhase)
          }
          sessionStore.updateSideTaskPhase(Number(sessionId), 'FAILED' as TaskPhase)
          sessionStore.updateSubagentPhase(Number(sessionId), 'FAILED' as TaskPhase)
          // 与 session_status 终态分支（CANCELLED/FAILED）对称：error 帧由客户端自行翻
          // FAILED，phase watcher 会立即触发不带 preserveLiveStream 的终态重拉；必须先标记
          // 中断，否则已流出的部分回复（服务端不落库失败轮次，唯一副本）被当尾部残留删除，
          // 而迟到的终态 session_status 帧再调 finishInterruptedStreamingMessage 已空转
          sessionStore.finishInterruptedStreamingMessage(sessionId, '执行失败中断')
          resetSessionStreamState(sessionId)
          // 落库前拒绝（本地执行端未连接 / 模型不支持图片 / 预算 BLOCK 等）只回 error
          // 帧、永不会发 user_message_saved：结算保存确认，让等待中的发送立即失败
          // （输入框解锁、消息回滚），而不是干等 60s 超时。放在状态落定之后，保证
          // 等待方恢复时横幅/相位已就绪；消息已落库后的运行期错误没有等待者，是 no-op。
          failMessageSaved(sessionId)
          const cb = pendingCallbacks.get(sessionId)
          if (cb) {
            pendingCallbacks.delete(sessionId)
            // Banner already shows the error — skip ephemeral toast in useChat catch
            const err = toApiError(new Error(message))
            err.toastShown = true
            cb.reject?.(err)
          }
        }
        break
      }

      case 'queue_updated': {
        if (sessionId && data?.queue) {
          sessionStore.setQueueMessages(sessionId, data.queue)
          refreshQueue(sessionId)
        }
        // 两个队列共用「当前执行来源」：本地队列变化时同步刷新，避免接力后徽标停在旧值。
        if (sessionId && data && 'runningChannel' in data) {
          sessionStore.setRunningChannel(sessionId, (data.runningChannel as 'feishu' | 'local' | null) ?? null)
        }
        break
      }

      case 'inbound_queue_updated': {
        if (sessionId) {
          // 与 fetchSessionQueue 共用 readInboundQueueSnapshot 口径：缺字段/异常响应默认值不漂移（OD-15）
          const snapshot = readInboundQueueSnapshot(data)
          sessionStore.setInboundQueue(sessionId, snapshot.items)
          sessionStore.setRunningChannel(sessionId, snapshot.runningChannel)
          sessionStore.setLastRunFailed(sessionId, snapshot.lastRunFailed)
        }
        break
      }

      case 'queue_message_consumed': {
        if (sessionId && data) {
          const queuedText = typeof data.content === 'string' ? data.content : ''
          const queuedImages = data.images && data.images.length > 0 ? data.images : undefined
          sessionStore.addUserMessage(sessionId, {
            id: String(data.messageId),
            role: 'user',
            content: queuedText,
            createdAt: nowDateTime(),
            images: queuedImages,
            senderUserId: data?.senderUserId != null ? Number(data.senderUserId) : undefined,
            sender: senderFromEvent(data),
          })
          applySessionListUserPreview(sessionId, queuedText, (queuedImages?.length ?? 0) > 0, {
            findSideTaskRootKey: (id) => sessionStore.findSideTaskRootKey(id),
            updateSession: (id, updates) => sessionStore.updateSession(id, updates),
          })
          sessionStore.ensureStreamingAssistantMessage(sessionId)
          refreshQueue(sessionId)
        }
        break
      }

      // 浏览器直播（方案 2026-11-20 v2 D10）：Electron 下帧回灌主进程枢纽（画中画 + Tab
      // 统一消费，renderer 不自吃避免双份）；Web 下直喂 store（Tab 观看自然可用）。
      // browser_live_absent（订阅校准负向帧）：断线期间结束的直播靠它清除残留 isLive。
      case 'browser_live_started':
      case 'browser_frame':
      case 'browser_frame_meta':
      case 'browser_live_stopped':
      case 'browser_live_absent': {
        const payload = { sessionId: sessionId != null ? Number(sessionId) : null, type: msg.type, data }
        if (isElectronClient()) {
          ;window.electronAPI?.browserLive?.relayEvent(payload)
        } else {
          useBrowserLiveStore().ingest(payload)
        }
        break
      }
    }
  }

  /**
   * 直播二进制帧（方案 2026-11-28 §6.4）：`[u32 seq BE][u64 sessionId BE][jpeg]`，
   * contracts 解码器为单一事实源。与文本帧同范式分流——Electron 合成字节载荷回灌
   * hub（renderer 不自吃，直喂会与 hub 广播双份 ingest）；Web / 安卓直喂 store。
   * meta（browser_frame_meta 文本帧）先行到达并入 store 的按会话 meta 缓存。
   */
  function routeBrowserFrameBinary(buffer: ArrayBuffer) {
    const frame = decodeBrowserFrameBinary(buffer)
    if (!frame) return
    const payload = { sessionId: frame.sessionId, type: 'browser_frame', data: { seq: frame.seq, jpegBytes: frame.jpeg } }
    if (isElectronClient()) {
      ;window.electronAPI?.browserLive?.relayEvent(payload)
    } else {
      useBrowserLiveStore().ingest(payload)
    }
  }

  /**
   * 完成通知事件的 metadata：服务端下发的是 JSON 字符串（与 REST 消息行一致），
   * 解析成对象才匹配 MessageBubble 的 backgroundSubagentCompletion 判定。
   * 解析失败或形状不符时返回 null，调用方据此跳过插入。
   */
  function parseNoticeMetadata(raw: unknown): Record<string, unknown> | null {
    if (raw == null) return null
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
    if (typeof raw !== 'string') return null
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'object' && parsed != null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null
    } catch {
      return null
    }
  }

  // 消息保存确认的回调注册函数
  function onMessageSaved(callback: MessageSavedCallback): string {
    const callbackId = `callback_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`
    messageSavedCallbacks.set(callbackId, callback)
    return callbackId
  }

  function offMessageSaved(callbackId: string) {
    messageSavedCallbacks.delete(callbackId)
  }

  /**
   * 服务端落库前拒绝（本地执行端未连接 / 会话被占用 / 预算 BLOCK / 图片不支持等）时
   * 结算该会话仍在等待的保存确认：这些拒绝只回 error 帧、永不会发 user_message_saved，
   * 不结算的话等待方要干等 60s 超时，输入框一直转「正在保存…」。
   * 只调用不删除：会话不匹配的回调自行忽略并保持登记，匹配的由 waitForMessageSaved
   * 的 finish() 内 offMessageSaved 注销，避免误摘其他会话的等待者。
   */
  function failMessageSaved(sessionId: string) {
    for (const callback of [...messageSavedCallbacks.values()]) {
      callback(sessionId, null, false)
    }
  }

  /** 当前 WS readyState；未建立/已登出（ws 为 null）时返回 -1，供回前台恢复检测区分「从未连接」与「已断开」。 */
  function getReadyState(): number {
    return ws?.readyState ?? -1
  }

  // Don't disconnect on component unmount — WS is global

  return {
    connected,
    everConnected,
    reconnectFailed,
    manualReconnect,
    connect,
    disconnect,
    getReadyState,
    subscribe,
    unsubscribe,
    sendMessage,
    sendEditMessage,
    cancel,
    retryExecution,
    compactNow,
    sendAskUserQuestionsResult,
    requestSessionShellEnv,
    enqueueMessage,
    insertMessage,
    deleteQueueMessage,
    reorderQueueMessage,
    sendToolApproval,
    createSideSession,
    pendingCallbacks,
    setActiveExecution,
    clearActiveExecution,
    onMessageSaved,
    offMessageSaved,
    failMessageSaved
  }
}
