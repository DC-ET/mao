import { defineStore } from 'pinia'
import { ElMessage } from 'element-plus'
import { isElectronClient } from '../utils/platform'
import { createBrowserReplayProvider } from '../composables/browserReplayProvider'
import type { BrowserFrameData, BrowserFrameMeta, BrowserFrameMetaEventData, BrowserInputBatch, BrowserLiveStartedData, BrowserLiveStoppedData, BrowserQualityControl } from '@mao/contracts'

/**
 * 浏览器直播状态（方案 2026-11-20 v2 D10）。
 *
 * Electron 下每条 renderer（主窗 / 画中画窗）只吃主进程枢纽一路 IPC（useStreamWS 收到
 * CLOUD 帧后 relayEvent 回灌主进程，不自吃，避免双份）；非 Electron（Web）直接吃
 * useStreamWS 的 WS 帧——Tab 观看在 Web 端自然可用。
 */

export interface BrowserLiveSessionState {
  isLive: boolean
  pageUrl: string
  width: number
  height: number
  cliSession: string
  stoppedReason: string | null
  lastSeq: number
  /**
   * 最新帧画面（只保留最新，旧帧直接覆盖）。载荷两态（方案 2026-11-28 §6.4.2）：
   * CLOUD 二进制 / LOCAL hub IPC = Uint8Array 字节；legacy JSON（老壳 hub 的
   * browser-live-event IPC、后端原样转发老 CLI sidecar 的 runner JSON 帧）= base64 字符串。
   */
  frame: string | Uint8Array | null
  /** 最新帧元数据（方案 2026-11-27 §7.2）：协作坐标映射依据；帧未带 meta 沿用上一个（CDP 可选） */
  frameMeta: BrowserFrameMeta | null
  /** 最新帧到达时刻（epoch ms）：诊断/测试用；「延迟较高」提示已改为 WS pong 判定（方案 C） */
  lastFrameAt: number
  /** 能力协商（D6）：sidecar 声明 control=true 时「协作操作」入口可用 */
  startedControl: boolean
  /** 能力协商（D6）：sidecar 声明 manualQuality=true 时「画质+帧率」双旋钮手动档可用（常开协作方案 2026-11-28） */
  manualQuality: boolean
}

export interface BrowserLiveEventPayload {
  sessionId: number | null
  type: string
  data?: BrowserLiveStartedData | BrowserFrameData | BrowserFrameMetaEventData | BrowserLiveStoppedData | Record<string, unknown>
}

/** CLOUD 二进制链路的帧载荷（useStreamWS 合成 / hub 回灌）：seq + 字节，无 base64。 */
interface BrowserFrameBytesPayload {
  seq: number
  jpegBytes: Uint8Array
  pageUrl?: string
  cliSession?: string
}

function isBrowserFrameBytesPayload(data: unknown): data is BrowserFrameBytesPayload {
  return data != null && typeof data === 'object'
    && typeof (data as BrowserFrameBytesPayload).seq === 'number'
    && (data as BrowserFrameBytesPayload).jpegBytes instanceof Uint8Array
}

/**
 * 二进制链路的按会话 meta 缓存（方案 2026-11-28 §6.4.2）：browser_frame_meta（信封含
 * sessionId）到达入缓存，同 seq 的二进制帧按头内 sessionId 取用（取不到沿用该会话
 * frameMeta）。按 sessionId 键、不用 seq——多会话并行直播（主线 + 边路）时 seq 跨会话
 * 必然重叠，seq 键会串台。容量 8 LRU（活跃会话数远低于此）。
 */
const META_CACHE_LIMIT = 8
const metaBySession = new Map<number, BrowserFrameMetaEventData>()
function noteFrameMeta(sessionId: number, meta: BrowserFrameMetaEventData) {
  if (metaBySession.has(sessionId)) metaBySession.delete(sessionId)
  metaBySession.set(sessionId, meta)
  if (metaBySession.size > META_CACHE_LIMIT) {
    const oldest = metaBySession.keys().next().value
    if (oldest != null) metaBySession.delete(oldest)
  }
}

function emptySession(): BrowserLiveSessionState {
  return {
    isLive: false, pageUrl: '', width: 0, height: 0,
    cliSession: 'default', stoppedReason: null, lastSeq: 0, frame: null,
    frameMeta: null, lastFrameAt: 0, startedControl: false, manualQuality: false,
  }
}

/**
 * 直播画面会话切换去抖（2026-11-28）：新会话需连续 LIVE_SWITCH_FRAMES 帧才接管画面。
 * 此前 activeSessionId 被每一帧翻转——多个会话并行直播（主线 + 边路任务）时，直播 Tab
 * 在两套浏览器画面间来回跳；去抖后偶发帧不再把画面拽走，持续产帧（agent 正在操作）
 * 的会话照常接管（「用户看到最近活跃的画面」语义收敛为活跃 = 持续操作而非偶发一帧）。
 */
const LIVE_SWITCH_FRAMES = 3

/** Web 端停止通道注入点：useStreamWS 注册后，stopBrowser 走 WS 帧（Electron 仍走主进程 IPC）。 */
/** Electron 事件监听是否已注册（模块级单例而非 store state：$reset（登出）后仍保持
 * true——监听闭包指向同一 store 实例、复位后照常工作，重复注册反而会造成双份 ingest） */
let ipcListenerBound = false
let stopRequester: ((sessionId: number) => void) | null = null

/** Web 端协作输入通道注入点（方案 2026-11-27 §7.3）：useStreamWS 注册后走 WS 普通发帧。 */
let inputRequester: ((sessionId: number, data: BrowserInputBatch) => void) | null = null

/** Web 端画质/帧率控制通道注入点（常开协作方案 2026-11-28）：useStreamWS 注册后走 WS 普通发帧。 */
let qualityRequester: ((sessionId: number, control: BrowserQualityControl) => void) | null = null

/** Web 端观看意图通道注入点（按需推流方案 §6.4.2）：useStreamWS 注册后，setWatchIntent 走 WS 帧。 */
let watchRequester: ((sessionId: number, watching: boolean) => void) | null = null

/**
 * 直播 Tab 连接健康判定（方案 C，2026-12-09）：useStreamWS 注入「最近 pong 时刻」。
 * 不能再用帧龄——浏览器直播帧是 CDP 画面变化才出，静态页本来就没有新帧，帧龄
 * >1.5s 会把正常静态页误报成「延迟较高」。pong 是 WS 链路存活的直接证据：ping 5s
 * 一次，连续两次没回 + 抖动余量取 12s。无提供者（PiP 窗不实例化 useStreamWS、
 * 测试环境）返回 false——宁可不提示，也不误报。
 */
let pongAtProvider: (() => number) | null = null
/** pong 超时阈值（ms）：5s 一次 ping，12s ≈ 连续两次未回 + 抖动余量。 */
export const LIVE_HINT_PONG_TIMEOUT_MS = 12_000

export const useBrowserLiveStore = defineStore('browserLive', {
  state: () => ({
    activeSessionId: null as number | null,
    sessions: {} as Record<string, BrowserLiveSessionState>,
    /** 无直播时点状态条 chip → 直播 Tab 落在回放列表模式（seq 全局记账、consumedSeq 由视图消费后回写，
     *  记账在 store 而非组件实例：Tab 在 chip 点击后才创建，实例本地基线会吞掉未消费的请求） */
    replayBrowse: { sessionId: null as number | null, seq: 0, consumedSeq: 0 },
    /** 会话 → LOCAL 旧 sidecar（POST /input 404）标记：协作入口转禁用态 + 升级提示（D6 降级） */
    inputUnsupported: {} as Record<string, boolean>,
    /** 画面切换去抖（2026-11-28）：候选会话与连续帧计数，见 LIVE_SWITCH_FRAMES */
    livePendingSwitch: null as { sessionId: number; frames: number } | null,
    /** 会话是否存在已结算回放（chip 显示条件）；30s 惰性缓存，直播开始/结束即失效 */
    replayAvailability: {} as Record<string, { available: boolean; checkedAt: number }>,
    /**
     * 观看意图记账（按需推流方案 §6.4.2，键=会话 id，只存 watch=true 条目）：
     * Web 直发时本动作维护；Electron 由 hub watch-relay / 快照（R4）回填——
     * WS 重连重放（replayWatchIntents）的数据源。
     */
    watchIntents: {} as Record<string, boolean>,
  }),
  getters: {
    activeSession(state): BrowserLiveSessionState | null {
      return state.activeSessionId != null ? state.sessions[String(state.activeSessionId)] ?? null : null
    },
    hasAnyLive(state): boolean {
      return Object.values(state.sessions).some((s) => s.isLive)
    },
  },
  actions: {
    ensure(sessionId: number): BrowserLiveSessionState {
      const key = String(sessionId)
      if (!this.sessions[key]) this.sessions[key] = emptySession()
      return this.sessions[key]
    },
    ingest(msg: BrowserLiveEventPayload) {
      const sessionId = Number(msg.sessionId)
      if (!Number.isFinite(sessionId)) return
      const state = this.ensure(sessionId)
      if (msg.type === 'browser_live_started') {
        const data = msg.data as BrowserLiveStartedData | undefined
        // 订阅 / 重连重放（replay）：客户端已持有直播态时只校准元数据，保留当前帧与 seq，
        // 避免画中画 / Tab 闪白；真正的 started（新一场直播）仍走完整重置。
        const replay = data?.replay === true && state.isLive
        state.isLive = true
        state.stoppedReason = null
        if (!replay) {
          // 新一场直播：host 进程重启后 seq 从 1 重新计数（不清则整场帧被乱序丢弃），
          // 上一场的冻结帧也要清掉，让「等待 Agent 打开浏览器…」占位正常出现
          state.lastSeq = 0
          state.frame = null
          state.frameMeta = null
          state.width = data?.width ?? 0
          state.height = data?.height ?? 0
          state.pageUrl = data?.pageUrl ?? ''
          state.cliSession = data?.cliSession ?? 'default'
          // 能力协商（D6）：新 sidecar 恒置 true；旧 sidecar 缺省 → 协作入口不可开；
          // manualQuality 同范式（常开协作方案 2026-11-28）：缺省 → 画质档走 legacy {level}
          state.startedControl = data?.control === true
          state.manualQuality = data?.manualQuality === true
          // 新一场可能换了新版 sidecar：旧 sidecar 的 unsupported 记号不再成立
          delete this.inputUnsupported[String(sessionId)]
          // 新一场清二进制链路的按会话 meta 缓存（与后端 started 清 pendingFrameMeta 对称）：
          // 漏收 stopped 直接进下一场时，上一场 meta 不允许套到新品帧上
          metaBySession.delete(sessionId)
        } else if (data != null) {
          // replay 只校准元数据：宽高 0 是合法值（最小化 / 隐藏窗口），空串也是服务端真实状态，
          // 一律按类型判断是否下发，不能用 falsy 跳过，否则重连后一直沿用刷新前的旧值
          if (typeof data.width === 'number') state.width = data.width
          if (typeof data.height === 'number') state.height = data.height
          if (typeof data.pageUrl === 'string') state.pageUrl = data.pageUrl
          if (typeof data.cliSession === 'string') state.cliSession = data.cliSession
          if (typeof data.control === 'boolean') state.startedControl = data.control
          if (typeof data.manualQuality === 'boolean') state.manualQuality = data.manualQuality
        }
        this.activeSessionId = sessionId
        this.livePendingSwitch = null
      } else if (msg.type === 'browser_frame') {
        if (isBrowserFrameBytesPayload(msg.data)) {
          // 二进制链路载荷（方案 2026-11-28 §6.4）：字节直存，meta 取按会话缓存
          this.ingestBinaryFrame(sessionId, msg.data)
          return
        }
        const data = msg.data as BrowserFrameData | undefined
        if (data?.seq != null && data.seq < state.lastSeq) return // 乱序直接丢
        state.lastSeq = data?.seq ?? state.lastSeq
        if (data?.jpeg) state.frame = data.jpeg
        if (data?.pageUrl) state.pageUrl = data.pageUrl
        if (data?.cliSession) state.cliSession = data.cliSession
        // meta 帧级缺失沿用上一个（CDP metadata 可选，三级降级见 utils/browserLiveInput）
        if (data?.meta) state.frameMeta = data.meta
        state.lastFrameAt = Date.now()
        this.trackLiveFrameSource(sessionId)
      } else if (msg.type === 'browser_frame_meta') {
        // 二进制链路元数据帧（方案 2026-11-28 §6.4.2）：入按会话缓存（meta 单独到达 ≠ 帧
        // 到达，不动 frame/lastFrameAt）；pageUrl/cliSession 校准显示态（跳过 falsy，与
        // legacy 帧分支同口径）
        const meta = msg.data as BrowserFrameMetaEventData | undefined
        if (meta && typeof meta.seq === 'number' && Number.isSafeInteger(meta.seq) && meta.seq >= 0) {
          noteFrameMeta(sessionId, meta)
          if (meta.pageUrl) state.pageUrl = meta.pageUrl
          if (meta.cliSession) state.cliSession = meta.cliSession
        }
      } else if (msg.type === 'browser_live_stopped') {
        const data = msg.data as BrowserLiveStoppedData | undefined
        state.isLive = false
        state.stoppedReason = data?.reason ?? 'unknown'
        state.startedControl = false
        state.manualQuality = false
        // 本场已收窗：暂存 meta 不允许跨场复活（下一场由新的 meta 帧重新暂存）
        metaBySession.delete(sessionId)
      } else if (msg.type === 'browser_live_absent') {
        // 订阅校准负向帧：服务器确认该会话当前无直播——本地 isLive 是断线期间错过的
        // stopped（Web/安卓后台断连典型）。从未直播的会话 no-op：不动 stoppedReason，
        // 避免「等待 Agent 打开浏览器…」占位被误标为已结束
        if (state.isLive) {
          state.isLive = false
          state.startedControl = false
          state.manualQuality = false
          if (!state.stoppedReason) state.stoppedReason = 'live_sync'
          this.invalidateReplayAvailability(sessionId)
        }
      }
      // 直播状态翻转 → 回放可用性缓存置过期（保留上次结果供 chip 平滑显示，
      // 组件侧 watch isLive 会立即重探，新一场结束后列表才会出现该场）
      if (msg.type === 'browser_live_started' || msg.type === 'browser_live_stopped') {
        this.invalidateReplayAvailability(sessionId)
      }
    },
    /**
     * 二进制帧 ingest（方案 2026-11-28 §6.4.2）：CLOUD 二进制 / hub IPC 字节载荷统一入口。
     * 乱序丢、字节直存 frame；meta 取按会话缓存（取不到沿用该会话 frameMeta——F9 既有语义）。
     */
    ingestBinaryFrame(sessionId: number, data: BrowserFrameBytesPayload) {
      const state = this.ensure(sessionId)
      if (data.seq < state.lastSeq) return // 乱序直接丢（与 legacy JSON 分支同口径）
      state.lastSeq = data.seq
      if (data.jpegBytes.length > 0) state.frame = data.jpegBytes
      if (data.pageUrl) state.pageUrl = data.pageUrl
      if (data.cliSession) state.cliSession = data.cliSession
      const pending = metaBySession.get(sessionId)
      if (pending?.meta) state.frameMeta = pending.meta
      state.lastFrameAt = Date.now()
      this.trackLiveFrameSource(sessionId)
    },
    /** Electron：绑定主进程枢纽一路（幂等）。App.vue 挂载时调用；画中画窗同样生效。
     *  幂等守卫用模块级标记：登出 $reset 把 state.ipcBound 复位为 false 是双份 ingest
     *  的地雷（审查 🟡2），监听闭包本就指向同一 store 实例、复位后照常工作。 */
    bindMainProcess() {
      if (ipcListenerBound || !isElectronClient()) return
      const api = window.electronAPI?.browserLive
      if (!api?.onEvent) return
      ipcListenerBound = true
      api.onEvent((payload: BrowserLiveEventPayload) => this.ingest(payload))
      api.onActiveSession((payload: { sessionId: number | null }) => {
        this.activeSessionId = payload?.sessionId ?? null
      })
      void this.syncFromSnapshot()
    },
    /**
     * 从主进程枢纽快照灌入全量状态（可重入）。初始快照：画中画窗晚于 started 事件创建
     * （showInactive + renderer 加载有延迟），只吃增量会永远停在等待态（静态页无新帧）；
     * 挂载即灌入（2026-11-21 Windows 真机 smoke）。登出 $reset 后重登（不刷新页面）
     * 也必须重灌（审查 🟡2）：否则残留 LOCAL 直播的 isLive 停留 false——帧照画、chip 不亮。
     */
    async syncFromSnapshot() {
      if (!isElectronClient()) return
      const api = window.electronAPI?.browserLive
      if (!api?.getState) return
      const snapshot: BrowserLiveStateSnapshot | null = await api.getState()
      if (!snapshot?.sessions) return
      for (const [sessionId, s] of Object.entries(snapshot.sessions)) {
        const state = this.ensure(Number(sessionId))
        Object.assign(state, s, { frame: s.frame ?? state.frame })
        // LOCAL 旧 sidecar 的降级标记随快照恢复（审计问题 35）：renderer 内存态刷新
        // 即丢，不恢复的话已禁用的协作按钮复活、用户再点一次才再弹同样的警告
        if (s.inputUnsupported === true) this.inputUnsupported[String(sessionId)] = true
        if (s.isLive) this.activeSessionId = Number(sessionId)
        // 按需推流 R4（方案 §12.4）：hub 聚合观看态随快照恢复——主窗 renderer 重载后
        // PiP-only 场景无人重发 CLOUD watch 声明，据快照回填记账并尽力重发（WS 未就绪时
        // 由重连重放兜底；PiP 窗无 WS，requester 为空只记账不发送）
        if (s.watching === true) {
          this.recordWatchIntent(Number(sessionId), true)
          watchRequester?.(Number(sessionId), true)
        }
      }
      if (snapshot.activeSessionId != null) {
        this.activeSessionId = snapshot.activeSessionId
      }
    },
    /** Web 端注入停止通道（幂等，useStreamWS 调用一次）。 */
    setStopRequester(cb: (sessionId: number) => void) {
      stopRequester = cb
    },
    /** useStreamWS 注入 pong 时刻提供者（方案 C，2026-12-09；测试可传 null 复位）。 */
    setPongAtProvider(provider: (() => number) | null) {
      pongAtProvider = provider
    },
    /**
     * 直播连接是否异常（方案 C，2026-12-09）：WS pong 超过 LIVE_HINT_PONG_TIMEOUT_MS
     * 未到才为 true。没有提供者 / 从未收到 pong 返回 false——旧客户端、PiP 窗与测试
     * 环境都不误报；直播帧是画面变化才出，静态页无帧不等于连接异常。
     */
    isTransportStale(now = Date.now()): boolean {
      const lastPongAt = pongAtProvider?.()
      return lastPongAt != null && lastPongAt > 0 && now - lastPongAt > LIVE_HINT_PONG_TIMEOUT_MS
    },
    /**
     * 画面会话切换去抖（2026-11-28）：新会话连续 LIVE_SWITCH_FRAMES 帧才接管 activeSessionId。
     * 单帧 / 交替帧不再翻转画面；当前会话自己的帧直通。started（新直播开场）不受去抖。
     */
    trackLiveFrameSource(sessionId: number) {
      if (this.activeSessionId == null || sessionId === this.activeSessionId) {
        this.activeSessionId = sessionId
        this.livePendingSwitch = null
        return
      }
      const pending = this.livePendingSwitch
      if (pending == null || pending.sessionId !== sessionId) {
        this.livePendingSwitch = { sessionId, frames: 1 }
        return
      }
      pending.frames += 1
      if (pending.frames >= LIVE_SWITCH_FRAMES) {
        this.activeSessionId = sessionId
        this.livePendingSwitch = null
      }
    },
    /** Web 端注入协作输入通道（幂等，useStreamWS 调用一次；方案 2026-11-27 §7.3）。 */
    setInputRequester(cb: (sessionId: number, data: BrowserInputBatch) => void) {
      inputRequester = cb
    },
    /** Web 端注入画质/帧率控制通道（幂等，useStreamWS 调用一次；常开协作方案 2026-11-28）。 */
    setQualityRequester(cb: (sessionId: number, control: BrowserQualityControl) => void) {
      qualityRequester = cb
    },
    /** Web 端注入观看意图通道（幂等，useStreamWS 调用一次；按需推流方案 §6.4.2）。 */
    setWatchRequester(cb: (sessionId: number, watching: boolean) => void) {
      watchRequester = cb
    },
    /**
     * 观看意图声明（按需推流方案 §6.4.2）：直播 Tab 挂载/激活边沿入口。
     * Web/安卓直发 WS 帧（本动作记账 + 发送）；Electron 走 hub IPC——hub 是聚合权威
     *（Tab OR PiP），翻转后经 watch-relay 回填本 store（recordWatchIntent）并转请发 WS 帧，
     * 本动作不直接记账，避免与 hub 聚合态漂移（PiP 已在观看时 Tab 挂载不产生新边沿）。
     */
    setWatchIntent(sessionId: number, watching: boolean) {
      const sid = Number(sessionId)
      if (!Number.isSafeInteger(sid) || sid <= 0) return
      if (isElectronClient()) {
        ;window.electronAPI?.browserLive?.watchSet?.(sid, watching)
        return
      }
      // Web 直发前查重：状态未变化的重复声明 no-op（后端幂等，省限速桶；重连重放已覆盖
      // 断线场景，此处只对真实边沿负责）
      const key = String(sid)
      if ((this.watchIntents[key] === true) === watching) return
      this.recordWatchIntent(sid, watching)
      watchRequester?.(sid, watching)
    },
    /** 观看意图记账（重连重放的数据源）：hub watch-relay / 快照回填 / Web 直发共用。幂等。 */
    recordWatchIntent(sessionId: number, watching: boolean) {
      const sid = Number(sessionId)
      if (!Number.isSafeInteger(sid) || sid <= 0) return
      if (watching) this.watchIntents[String(sid)] = true
      else delete this.watchIntents[String(sid)]
    },
    /** WS 重连重放（方案 §4.1）：后端断开即清账，重发 store 持有的全部 watch=true，否则用户看着却断流。 */
    replayWatchIntents(send: (sessionId: number) => void) {
      for (const key of Object.keys(this.watchIntents)) {
        if (this.watchIntents[key] !== true) continue
        const sid = Number(key)
        if (Number.isSafeInteger(sid) && sid > 0) send(sid)
      }
    },
    /**
     * 画质/帧率控制上报（常开协作方案 2026-11-28）：低频控制帧。Electron 经主进程
     * qualityControl 通道（LOCAL POST /quality，CLOUD 转请 renderer 发 WS 帧）；旧壳
     * 无该通道时回退 quality(level)（发布倾斜防护，载荷必须为 legacy 形态）；Web 直接
     * WS 普通发帧。
     */
    sendQuality(control: BrowserQualityControl, sessionId?: number | null) {
      const sid = sessionId ?? this.activeSessionId
      if (sid == null) return
      if (isElectronClient()) {
        const api = window.electronAPI?.browserLive
        if (typeof api?.qualityControl === 'function') api.qualityControl({ sessionId: sid, data: control })
        else api?.quality?.(sid, 'level' in control ? control.level : 0)
      } else {
        qualityRequester?.(sid, control)
      }
    },
    /**
     * 协作输入上行（§7.3）：Electron 经主进程（LOCAL 直 POST sidecar /input，CLOUD 转请
     * renderer 发 WS 帧——与 stop 同范式）；Web 直接 WS 普通发帧（输入丢了就丢了，不重试）。
     * 'unsupported'（LOCAL 旧 sidecar 无 /input）→ 记 inputUnsupported 并提示，视图关闭入口。
     */
    inputBrowser(sessionId?: number | null, data?: BrowserInputBatch) {
      const sid = sessionId ?? this.activeSessionId
      if (sid == null || !data) return
      if (isElectronClient()) {
        void window.electronAPI?.browserLive?.input?.(sid, data)
          .then((r: string) => {
            if (r === 'unsupported' && !this.inputUnsupported[String(sid)]) {
              this.inputUnsupported[String(sid)] = true
              ElMessage.warning('采集端版本过旧，暂不支持协作操作')
            }
          })
          .catch(() => { /* IPC 失败等同丢批：交互语义容忍 */ })
      } else {
        inputRequester?.(sid, data)
      }
    },
    /** 停止浏览器（停止观看不受影响）：Electron LOCAL 走主进程直停 sidecar，CLOUD 由主进程转请 WS；Web 直接发 WS 帧。 */
    stopBrowser(sessionId?: number | null) {
      const sid = sessionId ?? this.activeSessionId
      if (sid == null) return
      if (isElectronClient()) {
        ;window.electronAPI?.browserLive?.stop(sid)
      } else {
        stopRequester?.(sid)
      }
    },
    /** Tab 内「还原画中画」。 */
    restorePip() {
      if (isElectronClient()) window.electronAPI?.browserLive?.restore()
    },
    /** 收起画中画（仅停止观看）：只隐藏窗口，不停浏览器；再次开播或 Tab 内还原可重新出现。 */
    hidePip() {
      if (isElectronClient()) window.electronAPI?.browserLive?.hide()
    },
    /** chip 无直播时点击：直播 Tab 打开后落在回放列表模式（sessionId=null 跟随激活会话）。 */
    requestReplayBrowse(sessionId: number | null) {
      this.replayBrowse = { ...this.replayBrowse, sessionId, seq: this.replayBrowse.seq + 1 }
    },
    /** 视图消费待处理的回放入口请求：取走后回写 consumedSeq，重复调用 / 新挂载实例不会重复消费。 */
    consumeReplayBrowse(): { sessionId: number | null } | null {
      const request = this.replayBrowse
      if (request.seq <= request.consumedSeq) return null
      this.replayBrowse.consumedSeq = request.seq
      return { sessionId: request.sessionId }
    },
    /** 直播状态翻转后置过期：保留上次 available 供 chip 平滑显示，checkedAt=0 触发重探。 */
    invalidateReplayAvailability(sessionId: number) {
      const cached = this.replayAvailability[String(sessionId)]
      this.replayAvailability[String(sessionId)] = { available: cached?.available ?? false, checkedAt: 0 }
    },
    /**
     * 惰性探测当前会话是否已有回放（chip 的「有历史回放」显示条件）。
     * 30s 缓存 + started/stopped 失效；CLOUD 走 API，LOCAL 走主进程 IPC（§4 双路分流）。
     */
    async ensureReplayAvailability(sessionId: number, executionMode: string | null | undefined) {
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) return
      const key = String(sessionId)
      const cached = this.replayAvailability[key]
      if (cached && Date.now() - cached.checkedAt < 30_000) return
      // 占位时间戳 = 本次探测的身份（审计问题 24）：完成回写前对账——探测在途时
      // ingest 收到 started/stopped 会 invalidateReplayAvailability（checkedAt=0，
      // 语义是「下一次探测必须穿透」），若直接回写 checkedAt=now 会把过期标记覆盖掉，
      // chip 最长 30s 显示旧状态。被 invalidate 过的探测只更新 available、保留 0，
      // 下一次探测重新穿透
      const probeAt = Date.now()
      this.replayAvailability[key] = { available: cached?.available ?? false, checkedAt: probeAt }
      const provider = createBrowserReplayProvider(executionMode)
      if (!provider) return
      try {
        const list = await provider.list(sessionId)
        const current = this.replayAvailability[key]
        if (current?.checkedAt === probeAt) {
          this.replayAvailability[key] = { available: list.length > 0, checkedAt: Date.now() }
        } else {
          this.replayAvailability[key] = { available: list.length > 0, checkedAt: 0 }
        }
      } catch {
        /* 查询失败保留上次结果 */
      }
    },
  },
})
