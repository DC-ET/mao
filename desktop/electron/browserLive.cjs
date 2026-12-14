'use strict'

/**
 * 浏览器直播枢纽（方案 2026-11-20 v2 D10）：browser-use 技能 sidecar 采到的帧在此汇聚、
 * 扇出给主窗口 renderer 与画中画窗口。
 *
 * 数据面两条来源：
 * - LOCAL：本会话运行时 `.mao-browser/live.json` 发现 sidecar 的 SSE 出口（http.get 直连，
 *   不绕云端），由 tool-execute(shell) 触发发现。
 * - CLOUD：帧经后端 /api/ws/stream 送达主窗 renderer（useStreamWS），再经 IPC 回灌本枢纽。
 *
 * 停止路径统一走这里：LOCAL 直接 POST sidecar /stop；CLOUD 请主窗 renderer 发
 * browser_live_stop WS 帧（WS 连接在 renderer 侧）。浏览器租约（方案 2026-12-14 §3.2）：
 * 任务终态不再关浏览器——LOCAL 任务的浏览器由 sidecar 空闲到期（30 分钟）或用户停止
 * 收口，直播 Tab 在终态后仍可看可操作。sessionEnded 只承载「会话已删除」的显式停止。
 *
 * 按需推流（方案 2026-11-28 §3/§4.4）：hub 是观看聚合的权威——观看源 = 主窗直播 Tab
 * 上报（IPC browser-live-watch-set）OR PiP 显示中（isShowing 边沿，观看会话 =
 * activeSessionId）。态翻转分流：CLOUD 立即转请主窗 renderer 发 WS watch 帧（迟滞 8s
 * 在后端）；LOCAL 立即 watch=true（恢复无迟滞）、归零迟滞 8s 后 POST /watch=false。
 * SSE 恒连语义不变（控制面 started/stopped 照收），SSE 连接不再自动成为帧 consumer。
 */

const http = require('http')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const RECONNECT_MAX_TRIES = 30
const RECONNECT_INTERVAL_MS = 2000
const LIVE_FILE_POLL_INTERVAL_MS = 1500
const LIVE_FILE_POLL_MAX_TRIES = 12
const PIP_HIDE_AFTER_STOP_MS = 2000
/** LOCAL 观看归零的迟滞（方案 §4.4，2026-11-28 拍板 8s；CLOUD 侧迟滞在后端）。 */
const WATCH_SUSPEND_DELAY_MS = 8000
/** 会话状态条目终态后的延迟回收（审计问题 30；评审 P2-5/6 扩展观看态守卫）。 */
const SESSION_STATE_TTL_MS = 5 * 60_000
/** 跨会话本机回放扫描的单次返回上限（技术方案 2026-11-27 §6.3，与服务端 manifest 读取上限同量级） */
const REPLAY_LIST_ALL_CAP = 2000
/** 单次扫描枚举的会话目录上限：主进程同步 IO 不随会话总数无界增长（超限报 truncated） */
const REPLAY_SCAN_SESSION_CAP = 2000

function createBrowserLiveRuntime({
  resolveSessionRuntimeDir,
  resolveLocalRuntimeRoot,
  getMainWindow,
  pip,
  /** LOCAL 观看归零迟滞（ms）：生产 8000；测试注入短时长避免真实等待（方案 §4.4） */
  watchSuspendDelayMs = WATCH_SUSPEND_DELAY_MS,
  /** 会话条目终态回收 TTL（ms）：生产 5min；测试注入短时长验证观看态守卫（评审 P2-5/6） */
  sessionStateTtlMs = SESSION_STATE_TTL_MS,
}) {
  /**
   * sessionId -> {
   *   source: 'local' | 'cloud',
   *   live: { httpPort, token } | null,   // LOCAL sidecar 出口
   *   sseReq, reconnectTimer, liveFileTimer, reconnectTries,
   *   live: boolean, pageUrl, width, height, cliSession, stoppedReason, lastSeq,
   *   startedControl: boolean,            // sidecar 能力协商（D6）：协作输入入口开关
   *   buf: string,                        // SSE 半块缓冲
   * }
   */
  const sessions = new Map()
  let activeSessionId = null

  function stateOf(sessionId) {
    let state = sessions.get(sessionId)
    if (!state) {
      state = {
        source: 'cloud', live: null, sseReq: null, reconnectTimer: null, liveFileTimer: null,
        reconnectTries: 0, isLive: false, pageUrl: '', width: 0, height: 0,
        cliSession: 'default', stoppedReason: null, lastSeq: 0, startedControl: false, buf: '',
        // sidecar 支持「画质+帧率」双旋钮手动档（常开协作方案 2026-11-28，与 startedControl
        // 同范式 D6）：快照下发，renderer 据此决定 quality 载荷形态（control / legacy level）
        manualQuality: false,
        // LOCAL 旧 sidecar 无 /input 的降级标记（审计问题 35）：随快照下发——renderer
        // 刷新后 inputUnsupported 丢失会让已禁用的协作按钮复活、再弹一次同样的警告
        inputUnsupported: false,
        // 终态后的延迟回收定时器（审计问题 30）
        cleanupTimer: null,
        // 按需推流（方案 §4.4）：观看聚合态与来源
        tabWatch: false,        // 主窗直播 Tab 挂载且激活（IPC 边沿上报）
        watching: false,        // 聚合后的当前观看态（Tab OR PiP）
        watchTimer: null,       // LOCAL 观看归零的 8s 迟滞定时器
        liveCaps: [],           // live.json caps（'watch' ∈ caps 才驱动 POST /watch）
        watchUnsupported: false,// POST /watch 404（旧 sidecar 竞态）→ 恒观看降级
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  function snapshot() {
    const result = { activeSessionId, sessions: {} }
    for (const [sessionId, s] of sessions) {
      result.sessions[sessionId] = {
        isLive: s.isLive, pageUrl: s.pageUrl, width: s.width, height: s.height,
        cliSession: s.cliSession, stoppedReason: s.stoppedReason, lastSeq: s.lastSeq,
        source: s.source, startedControl: s.startedControl, manualQuality: s.manualQuality, inputUnsupported: s.inputUnsupported,
        // 聚合观看态随快照下发（§12.4 R4）：主窗 renderer 刷新后据此重放 CLOUD watch 声明
        //（PiP-only 场景 Tab 未挂载，重载后的 renderer 只有从快照才能知道 hub 聚合态）
        watching: s.watching,
        frame: s.isLive ? lastFrames.get(String(sessionId)) ?? null : null,
      }
    }
    return result
  }

  function sendToMainWindow(channel, data) {
    const main = typeof getMainWindow === 'function' ? getMainWindow() : null
    if (main) main.webContents.send(channel, data)
  }

  /**
   * 会话状态条目终态后延迟回收（审计 2026-11-28 问题 30）：hub 是长驻进程，CLOUD 每
   * 会话每条事件 relay 都会建条目且永不删除——snapshot（PiP 打开 / 主窗刷新必调）把
   * 全部历史会话状态全量拷进 IPC payload，随会话数线性膨胀。终态 5 分钟后且无任何
   * 在途连接（SSE/重连/轮询/live）即删；同会话重新开播（started 到达）取消回收。
   */
  function scheduleStateCleanup(sessionId) {
    const state = sessions.get(Number(sessionId))
    if (!state) return
    if (state.cleanupTimer) clearTimeout(state.cleanupTimer)
    state.cleanupTimer = setTimeout(() => {
      state.cleanupTimer = null
      const cur = sessions.get(Number(sessionId))
      if (cur !== state || cur.isLive) return
      // 观看态保留守卫（评审 P2-5）：Tab/PiP 仍在观看（watching/tabWatch=true）或观看
      // 迟滞在途（watchTimer）的条目不回收——回收会丢观看态且 KeepAlive 内组件不会
      // 再产生新的激活边沿，同会话再开播时 LOCAL 零采集、CLOUD 记账漂移
      if (cur.sseReq || cur.reconnectTimer || cur.liveFileTimer || cur.live || cur.watchTimer
        || cur.watching || cur.tabWatch) return
      sessions.delete(Number(sessionId))
      lastFrames.delete(String(sessionId))
    }, sessionStateTtlMs)
    state.cleanupTimer.unref?.()
  }

  /** sessionId -> 最新帧 JPEG 字节（Buffer）：画中画窗等迟到消费者在 getState 快照里取画面 */
  const lastFrames = new Map()

  function broadcast(sessionId, evt) {
    if (evt.type === 'browser_frame') {
      // 帧载荷统一归一为字节（方案 2026-11-28 §6.3）：LOCAL SSE（sidecar 仍发 base64）
      // 在主进程解码一次；CLOUD 回灌的 Uint8Array（renderer 结构化克隆）归一为 Buffer
      // 零拷贝视图——此后对 renderer 的 IPC / 快照只有字节，不再有 base64 字符串
      const d = evt.data ?? {}
      if (typeof d.jpeg === 'string' && d.jpeg) {
        const bytes = Buffer.from(d.jpeg, 'base64')
        delete d.jpeg
        d.jpegBytes = bytes
      } else if (d.jpegBytes instanceof Uint8Array && !Buffer.isBuffer(d.jpegBytes)) {
        d.jpegBytes = Buffer.from(d.jpegBytes.buffer, d.jpegBytes.byteOffset, d.jpegBytes.byteLength)
      }
      if (d.jpegBytes != null) lastFrames.set(String(sessionId), d.jpegBytes)
    }
    const payload = { sessionId, ...evt }
    sendToMainWindow('browser-live-event', payload)
    // 隐藏的 PiP 不再推帧（审计问题 28）：隐藏窗 DOM 仍活、drawFrame 照跑，每帧
    // 解码 + 绘制空烧 CPU 到重新显示；isShowing 由 pipWindow 暴露
    if (pip?.isShowing?.()) pip.send('browser-live-event', payload)
  }

  function setActive(sessionId) {
    if (activeSessionId !== sessionId) {
      const previous = activeSessionId
      activeSessionId = sessionId
      pendingLiveSwitch = null
      sendToMainWindow('browser-live-active-session', { sessionId })
      pip?.send('browser-live-active-session', { sessionId })
      // PiP 观看跟随 activeSessionId（方案 §6.3.1）：PiP 显示中切换画面会话时，
      // 两侧会话的观看聚合都可能翻转（旧会话失去 PiP 观看、新会话获得）
      if (pip?.isShowing?.()) {
        evaluateWatch(previous)
        evaluateWatch(sessionId)
      }
    }
  }

  /**
   * 画面会话切换去抖（2026-11-28）：activeSessionId 此前被每一帧翻转——多个会话并行
   * 直播（主线 + 边路）时直播 Tab 在两套画面间来回跳。新会话需连续 3 帧才接管；
   * started（新直播开场）仍立即切换（dispatchEvent 的 started 分支直呼 setActive）。
   * 与 renderer store 的 trackLiveFrameSource 同口径（Electron 下 hub 的 active 直通
   * renderer store，两侧必须一致去抖，否则单侧仍会翻转）。
   */
  const LIVE_SWITCH_FRAMES = 3
  let pendingLiveSwitch = null
  function trackLiveFrameSource(sessionId) {
    if (activeSessionId == null || sessionId === activeSessionId) {
      // 当前会话自己的帧清候选（setActive 对同值是 no-op 不会清 pending，须显式置空——
      // 否则交替帧仍可在 hub 侧累积接管，与 renderer store 口径不一致）
      pendingLiveSwitch = null
      setActive(sessionId)
      return
    }
    if (pendingLiveSwitch == null || pendingLiveSwitch.sessionId !== sessionId) {
      pendingLiveSwitch = { sessionId, frames: 1 }
      return
    }
    pendingLiveSwitch.frames += 1
    if (pendingLiveSwitch.frames >= LIVE_SWITCH_FRAMES) {
      setActive(sessionId)
      pendingLiveSwitch = null
    }
  }

  function dispatchEvent(sessionId, evt) {
    const state = stateOf(sessionId)
    if (evt.type === 'browser_live_started') {
      console.log(`[browser-live] session ${sessionId}: live started (${evt.data?.pageUrl ?? ''})`)
      // P-1（技术方案 2026-11-27 §1.3）：画中画不再自动弹出——自动弹出打扰工作且
      // 误触「停止浏览器」杀掉 Agent 浏览器；观看入口收敛为 Tab 内「打开画中画」
      // 手动按钮（isLive 门控）。replay 守卫随自动弹出一并删除（无意义）。
      state.isLive = true
      state.stoppedReason = null
      state.width = evt.data?.width ?? 0
      state.height = evt.data?.height ?? 0
      state.pageUrl = evt.data?.pageUrl ?? ''
      state.cliSession = evt.data?.cliSession ?? 'default'
      // 能力协商（D6）：非 replay started 以 data 定值；replay（CLOUD 订阅重放）只在
      // 显式携带 boolean 时校准——刷新靠 getState 快照恢复直播态，control 必须随快照
      // 下发，否则刷新后「协作操作」入口消失到下一场（评审 P2-1）
      if (evt.data?.replay === true) {
        if (typeof evt.data?.control === 'boolean') state.startedControl = evt.data.control
        if (typeof evt.data?.manualQuality === 'boolean') state.manualQuality = evt.data.manualQuality
      } else {
        state.startedControl = evt.data?.control === true
        state.manualQuality = evt.data?.manualQuality === true
        state.inputUnsupported = false // 新 sidecar 恒新（审计问题 35）：降级标记不再成立
      }
      if (state.cleanupTimer) { clearTimeout(state.cleanupTimer); state.cleanupTimer = null }
      setActive(sessionId)
      // R3（§12.3）：新一场直播（含 sidecar 重启后新实例）——hub 聚合观看态可能仍是
      // 观看中而无新边沿，补发 watch=true（POST 幂等，sidecar 槽位守卫去重）
      reconcileLocalWatch(sessionId)
    } else if (evt.type === 'browser_frame_meta') {
      // 二进制链路的元数据帧（方案 2026-11-28 §6.3）：CLOUD 二进制帧载荷不带 pageUrl，
      // hub 的 pageUrl/cliSession 只能从 meta 帧校准（随后置 broadcast 转发给 renderer store），
      // 否则快照会把陈旧地址灌回 renderer（跳过 falsy 与 renderer store 同口径）
      if (evt.data?.pageUrl) state.pageUrl = evt.data.pageUrl
      if (evt.data?.cliSession) state.cliSession = evt.data.cliSession
    } else if (evt.type === 'browser_frame') {
      state.lastSeq = evt.data?.seq ?? state.lastSeq
      state.pageUrl = evt.data?.pageUrl ?? state.pageUrl
      state.cliSession = evt.data?.cliSession ?? state.cliSession
      state.width = evt.data?.width ?? state.width
      state.height = evt.data?.height ?? state.height
      trackLiveFrameSource(sessionId)
    } else if (evt.type === 'browser_live_absent') {
      // 订阅校准负向帧（重连）：服务器确认无直播——清除残留 isLive（断线期间错过的
      // stopped 广播）；从未直播的会话是 no-op（不动 stoppedReason）
      if (state.isLive) {
        state.isLive = false
        state.stoppedReason = 'live_sync'
        state.startedControl = false
      }
      scheduleStateCleanup(sessionId)
    } else if (evt.type === 'browser_live_stopped') {
      state.isLive = false
      state.stoppedReason = evt.data?.reason ?? 'unknown'
      state.startedControl = false
      // 断开残留 SSE/重连定时器并清 live（旧端口/token 已死）：不清的话下一场
      // attachLocalSession 会早退去连死端口，scheduleReconnect 又被 stoppedReason
      // 拦截，同会话第二场直播永远连不上（「已结束」卡死）
      stopSse(state)
      state.live = null
      lastFrames.delete(String(sessionId))
      scheduleStateCleanup(sessionId)
      // 全部会话都已停：画中画稍后自动收起（让「已结束」状态可见片刻）
      const anyLive = [...sessions.values()].some((s) => s.isLive)
      if (!anyLive) {
        setTimeout(() => {
          const stillLive = [...sessions.values()].some((s) => s.isLive)
          if (!stillLive) pip?.hide()
        }, PIP_HIDE_AFTER_STOP_MS).unref?.()
      }
    }
    broadcast(sessionId, evt)
  }

  // ---------- LOCAL：sidecar SSE 消费 ----------

  function readLiveFile(sessionId) {
    try {
      const raw = fs.readFileSync(path.join(resolveSessionRuntimeDir(sessionId), '.mao-browser', 'live.json'), 'utf8')
      const parsed = JSON.parse(raw)
      if (Number.isInteger(parsed.httpPort) && typeof parsed.token === 'string') {
        // caps（D6 能力协商，方案 §4.4）：'watch' ∈ caps 才驱动 POST /watch；旧 sidecar
        // 缺省数组 → 恒观看降级
        return {
          httpPort: parsed.httpPort,
          token: parsed.token,
          caps: Array.isArray(parsed.caps) ? parsed.caps : [],
        }
      }
    } catch { /* 尚未就绪 / 会话目录不存在 */ }
    return null
  }

  function stopSse(state) {
    if (state.sseReq) {
      try { state.sseReq.destroy() } catch { /* ignore */ }
      state.sseReq = null
    }
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null }
  }

  function startSse(sessionId) {
    const state = stateOf(sessionId)
    stopSse(state)
    if (!state.live) return
    const req = http.get({
      host: '127.0.0.1',
      port: state.live.httpPort,
      path: `/live?token=${encodeURIComponent(state.live.token)}`,
      headers: { Accept: 'text/event-stream' },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        scheduleReconnect(sessionId)
        return
      }
      state.reconnectTries = 0
      state.buf = ''
      // R3（§12.3）：SSE（重）连成功即对账观看态——sidecar 重启后新实例默认无观看槽，
      // 聚合观看态仍为观看中时补发 watch=true（POST 幂等）
      reconcileLocalWatch(sessionId)
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        state.buf += chunk
        let idx
        while ((idx = state.buf.indexOf('\n\n')) >= 0) {
          const block = state.buf.slice(0, idx)
          state.buf = state.buf.slice(idx + 2)
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '))
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
          if (!eventLine || !dataLine) continue
          try {
            dispatchEvent(sessionId, {
              type: eventLine.slice(7).trim(),
              data: JSON.parse(dataLine.slice(6)),
            })
          } catch { /* 坏块跳过 */ }
        }
      })
      res.on('end', () => scheduleReconnect(sessionId))
      res.on('error', () => scheduleReconnect(sessionId))
    })
    req.on('error', () => scheduleReconnect(sessionId))
    state.sseReq = req
  }

  function scheduleReconnect(sessionId) {
    const state = stateOf(sessionId)
    if (state.stoppedReason || state.reconnectTimer) return
    state.reconnectTries += 1
    if (state.reconnectTries > RECONNECT_MAX_TRIES) {
      // 耗尽必须广播终态（审计问题 7）：此前静默置 live=null，renderer 的 isLive 卡真、
      // 画面定格在最后一帧、chip 恒绿，直到下一场直播。dispatchEvent 的 stopped 分支
      // 自带 stopSse/置 stoppedReason/广播，后续 scheduleReconnect 被守卫拦下
      dispatchEvent(sessionId, { type: 'browser_live_stopped', data: { reason: 'reconnect_exhausted' } })
      return
    }
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      // sidecar 可能已重启（端口/令牌变了）：重连前重读 live.json
      const fresh = readLiveFile(sessionId)
      if (!fresh) {
        scheduleReconnect(sessionId)
        return
      }
      state.live = fresh
      // 新实例的能力/降级标记重置：旧 sidecar 的 watch 404 降级不再适用于新实例
      state.liveCaps = fresh.caps ?? []
      state.watchUnsupported = false
      startSse(sessionId)
    }, RECONNECT_INTERVAL_MS)
    state.reconnectTimer.unref?.()
  }

  /**
   * tool-execute(shell) 触发：该会话可能出现直播。轮询 live.json（sidecar 由 wrapper
   * 在命令内拉起，监听有毫秒级延迟），就绪即连 SSE。
   */
  function attachLocalSession(sessionId) {
    const state = stateOf(sessionId)
    if (state.source === 'local' && state.live) {
      // SSE 在途（健康连接或已排重连定时器）：no-op（审计问题 27）——此前每条 shell
      // 工具执行都 stopSse 拆健康连接重建，browser-use 每步一次帧间隙；间隙内 sidecar
      // 广播的 stopped 只发给当前订阅者，hub 会漏收 → isLive 卡真
      if (state.sseReq) return
      startSse(sessionId)
      return
    }
    if (state.source === 'local' && state.liveFileTimer) {
      // 轮询在途时被再次挂载（审批通过路径）：重置计数延长窗口而非空操作早退。
      // 真机时序：eager attach 的窗口可能烧在审批等待里，批准后 wrapper 再过数秒才落盘
      // live.json，在途早退会两头落空（2026-11-21 Windows 真机 smoke）
      state.pollTries = 0
      return
    }
    state.source = 'local'
    // 新一轮浏览器尝试（shell 工具触发）：上一场的停止状态不再拦截本轮
    // poll（L243 守卫）与 scheduleReconnect（L196 守卫），第二场直播才能连上；
    // 重连预算一并重置（审计问题 7）——预算只在 SSE 200 复位不够：耗尽态（31）下
    // 第二场首连失败一次（live.json 落盘与端口可连之间的毫秒竞态）即再超限静默失联
    state.stoppedReason = null
    state.reconnectTries = 0
    if (state.live) { startSse(sessionId); return }
    state.pollTries = 0
    const poll = () => {
      state.liveFileTimer = null
      const fresh = readLiveFile(sessionId)
      if (fresh) {
        console.log(`[browser-live] session ${sessionId}: live.json found (port ${fresh.httpPort}), connecting SSE`)
        state.live = fresh
        state.liveCaps = fresh.caps ?? []
        state.watchUnsupported = false
        startSse(sessionId)
        return
      }
      state.pollTries += 1
      if (state.pollTries <= LIVE_FILE_POLL_MAX_TRIES && !state.stoppedReason) {
        state.liveFileTimer = setTimeout(poll, LIVE_FILE_POLL_INTERVAL_MS)
        state.liveFileTimer.unref?.()
      }
    }
    poll()
  }

  function postStop(state, sessionId) {
    if (!state.live) return false
    const body = JSON.stringify({ sessionId })
    const req = http.request({
      host: '127.0.0.1', port: state.live.httpPort,
      path: `/stop?token=${encodeURIComponent(state.live.token)}`,
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 3000,
    }, (res) => res.resume())
    req.on('error', () => { /* sidecar 已退出：无需再停 */ })
    req.end(body)
    void sessionId
    return true
  }

  /**
   * 协作输入（技术方案 2026-11-27 §8）：POST sidecar /input。
   * 旧 sidecar 无 /input 路由 → 404 → 'unsupported'，renderer 据此关闭交互入口并提示
   * 「采集端版本过旧」；403 是 token 失配（sidecar 重启换 token，SSE 重连会拿到新
   * live.json），按丢批处理返回 'ok'（评审 P2-6：403 误报「版本过旧」会误导排障）；
   * 其余情况一律 'ok'（输入丢了就丢了，交互语义）。
   */
  function postInput(state, payload) {
    if (!state.live) return Promise.resolve('ok')
    return new Promise((resolve) => {
      const body = JSON.stringify(payload ?? {})
      const req = http.request({
        host: '127.0.0.1', port: state.live.httpPort,
        path: `/input?token=${encodeURIComponent(state.live.token)}`,
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 3000,
      }, (res) => {
        res.resume()
        res.on('end', () => {
          if (res.statusCode === 404) {
            state.inputUnsupported = true // 快照下发（审计问题 35）：刷新后按钮不复活
            resolve('unsupported')
          } else {
            resolve('ok')
          }
        })
      })
      req.on('error', () => resolve('ok'))
      req.on('timeout', () => { req.destroy(); resolve('ok') })
      req.end(body)
    })
  }

  // ---------- 按需推流（方案 2026-11-28 §3/§4.4）：观看聚合与 POST /watch ----------

  /** sidecar 是否具备观看槽能力：caps 含 'watch' 且未因 404 降级。否则视作恒观看（恒采）。 */
  function watchCapable(state) {
    return Array.isArray(state.liveCaps) && state.liveCaps.includes('watch') && state.watchUnsupported !== true
  }

  /**
   * POST sidecar /watch（LOCAL 观看槽开关，与 /quality 同防洪水姿势）。404（竞态：旧
   * sidecar / 重启换端口窗口）→ watchUnsupported 置位视作已开启（恒采），与 /input 404
   * 降级同思路；错误 / 超时按「丢了等下一个边沿」处理。
   */
  function postWatch(state, sessionId, watch) {
    if (!state.live) return
    const body = JSON.stringify({ watch: watch === true })
    const req = http.request({
      host: '127.0.0.1', port: state.live.httpPort,
      path: `/watch?token=${encodeURIComponent(state.live.token)}`,
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 3000,
    }, (res) => {
      res.resume()
      res.on('end', () => {
        if (res.statusCode === 404) state.watchUnsupported = true
      })
    })
    req.on('error', () => { /* sidecar 已退出：无需开关采集 */ })
    req.on('timeout', () => { req.destroy() })
    req.end(body)
    void sessionId
  }

  /**
   * 观看聚合评估（方案 §6.3.2）：观看态 = Tab 上报 OR PiP 显示中（PiP 观看的会话 =
   * activeSessionId）。翻转分流——CLOUD 立即转请主窗 renderer 发 WS watch 帧（迟滞 8s
   * 在后端）；LOCAL watch=true 立即（恢复无迟滞）、watch=false 迟滞 8s 后 POST。
   * 旧 sidecar（caps 无 'watch' / 404 降级）不发 POST，视作恒观看。
   */
  function evaluateWatch(sessionId) {
    const state = sessions.get(Number(sessionId))
    if (!state) return
    const aggregated = state.tabWatch === true
      || (Number(sessionId) === activeSessionId && pip?.isShowing?.() === true)
    if (aggregated === state.watching) return
    state.watching = aggregated
    if (aggregated) {
      if (state.watchTimer) { clearTimeout(state.watchTimer); state.watchTimer = null }
      sendToMainWindow('browser-live-watch-relay', { sessionId: Number(sessionId), watch: true })
      if (state.source === 'local' && watchCapable(state)) postWatch(state, sessionId, true)
    } else {
      sendToMainWindow('browser-live-watch-relay', { sessionId: Number(sessionId), watch: false })
      if (state.source === 'local' && watchCapable(state)) {
        if (state.watchTimer) clearTimeout(state.watchTimer)
        state.watchTimer = setTimeout(() => {
          state.watchTimer = null
          const cur = sessions.get(Number(sessionId))
          // 迟滞窗内观看恢复（evaluateWatch 翻转回 true）会清掉本定时器，此处复核防竞态
          if (cur && cur.watching === false) postWatch(cur, sessionId, false)
        }, watchSuspendDelayMs)
        state.watchTimer.unref?.()
      }
      // 观看归零后条目若无直播在途可回收（评审 P2-6）：cleanup 守卫兜住仍在途的连接 /
      // 迟滞定时器 / 再次观看；回收后 Tab 再激活会经 stateOf 重建并重新翻转
      scheduleStateCleanup(Number(sessionId))
    }
  }

  /** 主窗直播 Tab 观看边沿（IPC browser-live-watch-set，方案 §6.3.1）。 */
  function setTabWatch(sessionId, watch) {
    const state = stateOf(Number(sessionId))
    state.tabWatch = watch === true
    evaluateWatch(Number(sessionId))
  }

  /** PiP 显隐边沿（pipWindow 回调，§12.8 R8 含 close→hide 路径）：重估全部会话的观看聚合。 */
  function onPipVisibility() {
    for (const id of sessions.keys()) evaluateWatch(id)
  }

  /**
   * R3 对账（§12.3）：SSE（重）连成功 / 收到 started（含 sidecar 重启新实例）时，聚合
   * 观看态仍为观看中而无新边沿 → 补发 watch=true（POST 幂等，sidecar 槽位守卫去重）。
   * 仅 LOCAL：CLOUD 的挂起态由后端在 runner connected 时对齐（R2），hub 不越权。
   */
  function reconcileLocalWatch(sessionId) {
    const state = sessions.get(Number(sessionId))
    if (!state || state.source !== 'local' || state.watching !== true || !watchCapable(state)) return
    postWatch(state, sessionId, true)
  }

  // ---------- 回放读取（V202，技术方案 2026-11-22 §4.2）：主进程 fs 直读本机 runtime 目录 ----------

  const LIVE_ID_PATTERN = /^L\d+$/

  /** liveId 白名单 + containment 断言：resolve 后必须仍在该会话的 replay 目录内（renderer 传入必须防穿越）。 */
  function resolveLiveDir(root, liveId) {
    if (!LIVE_ID_PATTERN.test(liveId)) return null
    const resolved = path.resolve(root, liveId)
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null
    return resolved
  }

  function readManifestSafe(liveDir, liveId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(liveDir, 'manifest.json'), 'utf8'))
      if (parsed?.liveId !== liveId || typeof parsed?.startedAt !== 'number') return null
      return parsed
    } catch { return null }
  }

  function readTimelineSafe(liveDir) {
    let raw = ''
    try { raw = fs.readFileSync(path.join(liveDir, 'timeline.ndjson'), 'utf8') } catch { return [] }
    const frames = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const row = JSON.parse(trimmed)
        if (typeof row?.seq !== 'number' || typeof row?.ts !== 'number' || typeof row?.file !== 'string') continue
        frames.push(row)
      } catch { /* 崩溃留下的尾部半行：跳过 */ }
    }
    return frames
  }

  /** 场次列表（含 endedAt=null 的未结算场），按 startedAt 倒序；与 CLOUD API 同结构。 */
  function replayList(sessionId) {
    const sid = Number(sessionId)
    if (!Number.isSafeInteger(sid) || sid <= 0) return []
    const replayRoot = path.join(resolveSessionRuntimeDir(sid), '.mao-browser', 'replay')
    let names = []
    try {
      names = fs.readdirSync(replayRoot)
    } catch { return [] } // 目录不存在 = 从未录制
    const summaries = []
    for (const name of names) {
      if (!LIVE_ID_PATTERN.test(name)) continue
      const manifest = readManifestSafe(path.join(replayRoot, name), name)
      if (!manifest) continue
      summaries.push({
        liveId: manifest.liveId,
        startedAt: manifest.startedAt,
        endedAt: manifest.endedAt ?? null,
        frameCount: manifest.frameCount ?? 0,
        durationMs: manifest.durationMs ?? null,
        approxBytes: manifest.approxBytes ?? 0,
        truncated: manifest.truncated === true,
      })
    }
    summaries.sort((a, b) => b.startedAt - a.startedAt)
    return summaries
  }

  /** 时间窗命中判定：from/to 为 epoch ms，闭区间；null = 该侧无界。 */
  function inReplayWindow(startedAt, fromMs, toMs) {
    if (fromMs != null && startedAt < fromMs) return false
    if (toMs != null && startedAt > toMs) return false
    return true
  }

  /**
   * 跨会话本机回放扫描（技术方案 2026-11-27 §6.3）：扫 localRuntimeRoot 下各会话目录的
   * .mao-browser/replay，只取 L\d+ 场次；只覆盖当前服务器 hostKey 的会话目录（避免跨服务器 sessionId 撞号）。
   * 入参只接受数字时间窗（epoch ms）：非有限数字按无界处理；from > to 直接空列表。
   * 会话目录名必须为数字；manifest.sessionId 落盘是字符串（host 侧 String(args.session)），
   * 与目录名按字符串比对，不一致即跳过。
   * 单次返回上限 REPLAY_LIST_ALL_CAP 场：目录名 / liveId 均按时间戳倒序扫，达到上限即停，
   * 因此截断时保留的是较新的场次。坏 manifest / 空目录 / 目录不存在一律跳过。
   * 另设会话目录枚举上限 REPLAY_SCAN_SESSION_CAP：主进程同步 IO 不随会话总数无界增长。
   * 返回 { rows, truncated }：任一上限触顶都置 truncated（与后端 truncatedCandidates 同口径），
   * 由渲染层提示「结果可能不完整」；旧主进程没有本函数，渲染层按特性探测降级。
   */
  function replayListAll(from, to) {
    if (typeof resolveLocalRuntimeRoot !== 'function') return { rows: [], truncated: false }
    const fromMs = Number.isFinite(from) ? from : null
    const toMs = Number.isFinite(to) ? to : null
    if (fromMs != null && toMs != null && fromMs > toMs) return { rows: [], truncated: false }
    const runtimeRoot = resolveLocalRuntimeRoot()
    let sessionNames = []
    try {
      sessionNames = fs.readdirSync(runtimeRoot)
    } catch { return { rows: [], truncated: false } } // 本机从未录制
    sessionNames = sessionNames
      .filter((name) => /^\d+$/.test(name))
      .sort((a, b) => Number(b) - Number(a))
    let scannedSessions = 0
    let truncated = false
    const rows = []
    for (const name of sessionNames) {
      if (scannedSessions >= REPLAY_SCAN_SESSION_CAP) {
        truncated = true
        break
      }
      scannedSessions += 1
      const replayRoot = path.join(runtimeRoot, name, '.mao-browser', 'replay')
      let liveNames = []
      try {
        liveNames = fs.readdirSync(replayRoot)
      } catch { continue } // 该会话从未录制
      liveNames = liveNames
        .filter((liveId) => LIVE_ID_PATTERN.test(liveId))
        .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
      for (const liveId of liveNames) {
        if (!inReplayWindow(Number(liveId.slice(1)), fromMs, toMs)) continue
        const manifest = readManifestSafe(path.join(replayRoot, liveId), liveId)
        if (!manifest) continue
        if (String(manifest.sessionId) !== name) continue
        rows.push({
          sessionId: Number(name),
          liveId: manifest.liveId,
          startedAt: manifest.startedAt,
          endedAt: manifest.endedAt ?? null,
          durationMs: manifest.durationMs ?? null,
          frameCount: manifest.frameCount ?? 0,
          approxBytes: manifest.approxBytes ?? 0,
          truncated: manifest.truncated === true,
          pageUrl: Array.isArray(manifest.urls) ? manifest.urls[0] ?? '' : '',
        })
        if (rows.length >= REPLAY_LIST_ALL_CAP) {
          truncated = true
          break
        }
      }
      if (rows.length >= REPLAY_LIST_ALL_CAP) break
    }
    rows.sort((a, b) => b.startedAt - a.startedAt)
    return { rows, truncated }
  }

  function replayTimeline(sessionId, liveId) {
    const sid = Number(sessionId)
    if (!Number.isSafeInteger(sid) || sid <= 0) return null
    const liveDir = resolveLiveDir(path.join(resolveSessionRuntimeDir(sid), '.mao-browser', 'replay'), String(liveId ?? ''))
    if (!liveDir) return null
    const manifest = readManifestSafe(liveDir, String(liveId))
    if (!manifest) return null
    return { manifest, frames: readTimelineSafe(liveDir) }
  }

  /** 单帧 JPEG 字节（Buffer，structured clone 直达 renderer）；非法/缺失返回 null。 */
  function replayFrame(sessionId, liveId, seq) {
    const sid = Number(sessionId)
    if (!Number.isSafeInteger(sid) || sid <= 0) return null
    const liveDir = resolveLiveDir(path.join(resolveSessionRuntimeDir(sid), '.mao-browser', 'replay'), String(liveId ?? ''))
    if (!liveDir) return null
    if (!Number.isSafeInteger(seq) || seq < 0) return null
    const file = path.resolve(liveDir, `f${seq}.jpg`)
    if (!file.startsWith(liveDir + path.sep)) return null
    try {
      if (!fs.statSync(file).isFile()) return null
      return fs.readFileSync(file)
    } catch { return null }
  }

  // ---------- 公共控制入口 ----------

  /** renderer → 主进程：CLOUD 帧回灌 / 一切来源的事件注入 */
  function relayRendererEvent(sessionId, evt) {
    if (!evt || typeof evt.type !== 'string') return
    dispatchEvent(Number(sessionId), evt)
  }

  /** 停止浏览器：LOCAL 直停 sidecar；CLOUD 请 renderer 发 WS 帧（browser_live_stop）。 */
  function stopBrowser(sessionId) {
    const state = sessions.get(Number(sessionId))
    if (state && state.source === 'local' && state.live) {
      postStop(state, sessionId)
      return
    }
    sendToMainWindow('browser-live-stop-relay', { sessionId: Number(sessionId) })
  }

  /**
   * 协作输入（技术方案 2026-11-27 §7.3）：LOCAL 直 POST sidecar /input；CLOUD 转请主窗
   * renderer 发 WS 帧（WS 连接在 renderer 侧，与 stop 同范式）。返回 Promise<'ok' |
   * 'unsupported'>——renderer 不区分模式，'unsupported' 只可能来自 LOCAL 旧 sidecar。
   */
  function inputBrowser(sessionId, payload) {
    const state = sessions.get(Number(sessionId))
    if (state && state.source === 'local') {
      return postInput(state, payload)
    }
    sendToMainWindow('browser-live-input-relay', { sessionId: Number(sessionId), payload })
    return Promise.resolve('ok')
  }

  /**
   * 画质/帧率控制（常开协作方案 2026-11-28）：LOCAL 直 POST sidecar /quality；
   * CLOUD 转请主窗 renderer 发 WS 帧（与 input 同范式）。低频控制帧，无回执语义。
   * 双通道并存（发布倾斜防护）：legacy 通道载荷恒为 {level}（旧 renderer + 新 hub 的
   * 线上形态，不得改形——旧 renderer 的 relay 处理读 payload.level）；control 通道透传
   * 整个 control 对象（{quality,fps} 或 {level}，由 renderer 按 sidecar 能力决定）。
   */
  function postQuality(state, body) {
    if (!state.live) return
    const payload = JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port: state.live.httpPort,
      path: `/quality?token=${encodeURIComponent(state.live.token)}`,
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 3000,
    }, (res) => res.resume())
    req.on('error', () => { /* sidecar 已退出：档位随进程消失，无需重试 */ })
    // 半死 sidecar（进程在、事件循环阻塞）会让请求无限挂起（评审 P2-2）：超时即销毁
    req.on('timeout', () => { req.destroy() })
    req.end(payload)
  }
  function sendQualityLegacy(sessionId, level) {
    const state = sessions.get(Number(sessionId))
    if (state && state.source === 'local') {
      postQuality(state, { level })
      return
    }
    sendToMainWindow('browser-live-quality-relay', { sessionId: Number(sessionId), level })
  }
  function sendQualityControl(sessionId, data) {
    const state = sessions.get(Number(sessionId))
    if (state && state.source === 'local') {
      postQuality(state, data)
      return
    }
    sendToMainWindow('browser-live-quality-control-relay', { sessionId: Number(sessionId), data })
  }

  /** 收起画中画（仅停止观看）：只隐藏窗口，不停浏览器、不断帧流，Agent 继续执行。 */
  function hidePip() {
    pip?.hide()
  }

  /**
   * 协作键盘捕获开关（技术方案 2026-11-27 §7.1）：overlay 聚焦时屏蔽主窗应用菜单加速键
   * （Cmd+W/Q/R 等会被菜单先吃掉，到不了 overlay 也到不了远端）。用 webContents
   * setIgnoreMenuShortcuts（Electron 官方口径：只屏蔽菜单快捷键，页面 keydown 照常派发）。
   * 失焦 / 退出协作 / 停止直播时由 renderer 回置 false；主窗重建默认也是 false。
   */
  function setCollabKeys(active) {
    const main = typeof getMainWindow === 'function' ? getMainWindow() : null
    try { main?.webContents?.setIgnoreMenuShortcuts?.(Boolean(active)) } catch { /* 旧版本无此 API */ }
  }

  /**
   * 会话已删除（renderer 侧删除成功后透传）：LOCAL 停 sidecar（杀浏览器、收窗）。
   * 浏览器租约（2026-12-14 §3.2/D7）：任务终态不再走这里；删除是最后的显式收口点——
   * 运行时目录（含 .mao-browser）将随之清理，必须先停浏览器，否则 sidecar 判死退出
   * 后 `--idle-timeout=0` 的 Chrome 无人管。phase 参数保留兼容旧 renderer 调用形态。
   */
  function sessionEnded(sessionId, phase) {
    const state = sessions.get(Number(sessionId))
    if (!state) return
    if (state.source === 'local' && state.live) {
      postStop(state, sessionId)
    }
    scheduleStateCleanup(sessionId)
  }

  /** 画中画双击放大：收起小窗并请主窗打开直播 Tab。 */
  function expandToTab() {
    pip?.hide()
    sendToMainWindow('browser-live-expand', { sessionId: activeSessionId })
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('browser-live-get-state', () => snapshot())
    ipcMain.on('browser-live-relay', (_e, payload) => {
      if (payload && typeof payload === 'object') relayRendererEvent(payload.sessionId, payload)
    })
    ipcMain.on('browser-live-stop', (_e, payload) => {
      if (payload?.sessionId != null) stopBrowser(Number(payload.sessionId))
    })
    ipcMain.on('browser-live-session-ended', (_e, payload) => {
      if (payload?.sessionId != null) sessionEnded(Number(payload.sessionId), payload.phase)
    })
    ipcMain.on('browser-live-expand', () => expandToTab())
    // 协作输入（技术方案 2026-11-27 §8）：高频小包，invoke 逐批回执 'ok' / 'unsupported'
    ipcMain.handle('browser-live-input', (_e, payload) => {
      if (payload?.sessionId != null) return inputBrowser(Number(payload.sessionId), payload.payload)
      return Promise.resolve('ok')
    })
    // 协作画质反馈（§16.1 legacy 通道）：低频控制帧，send 即忘。载荷恒为 {level}
    //（旧 renderer 的线上形态，新 renderer 在 qualityControl 通道可用时不再走此路）
    ipcMain.on('browser-live-quality', (_e, payload) => {
      if (payload?.sessionId != null && Number.isInteger(payload?.level)) {
        sendQualityLegacy(Number(payload.sessionId), payload.level)
      }
    })
    // 画质/帧率控制（常开协作方案 2026-11-28）：透传整个 control 对象
    //（{quality,fps} 双旋钮或 {level} legacy 回退，由 renderer 按 sidecar 能力决定）
    ipcMain.on('browser-live-quality-control', (_e, payload) => {
      if (payload?.sessionId != null && payload?.data && typeof payload.data === 'object') {
        sendQualityControl(Number(payload.sessionId), payload.data)
      }
    })
    // 按需推流（方案 §6.3.1）：主窗直播 Tab 观看边沿上报，hub 聚合（Tab OR PiP）后分流
    ipcMain.on('browser-live-watch-set', (_e, payload) => {
      if (payload?.sessionId != null) setTabWatch(Number(payload.sessionId), payload.watch)
    })
    // 协作键盘捕获（§7.1）：overlay 聚焦 → 屏蔽菜单加速键；失焦 → 恢复
    ipcMain.on('browser-live-collab-keys', (_e, payload) => setCollabKeys(Boolean(payload?.active)))
    ipcMain.on('browser-live-restore', () => { pip?.show() })
    // 收起画中画：与关窗同语义（仅停止观看），不触 stopBrowser
    ipcMain.on('browser-live-hide', () => hidePip())
    // 回放读取（V202）：renderer 传入的 liveId/seq 经白名单 + containment 断言后 fs 直读
    ipcMain.handle('browser-live-replay-list', (_e, payload) => replayList(payload?.sessionId))
    // 跨会话本机扫描（技术方案 2026-11-27 §6.3）：renderer 只传数字时间窗，根目录固定本机 runtime
    ipcMain.handle('browser-live-replay-list-all', (_e, payload) => replayListAll(payload?.from, payload?.to))
    ipcMain.handle('browser-live-replay-timeline', (_e, payload) => replayTimeline(payload?.sessionId, payload?.liveId))
    ipcMain.handle('browser-live-replay-frame', (_e, payload) => replayFrame(payload?.sessionId, payload?.liveId, payload?.seq))
  }

  function shutdown() {
    const liveLocal = [...sessions.entries()]
      .filter(([, s]) => s.source === 'local' && (s.live || s.isLive))
      .map(([id]) => id)
    console.log(`[browser-live] shutdown: ${sessions.size} session(s), live local: [${liveLocal.join(',')}]`)
    for (const [sessionId, state] of sessions) {
      stopSse(state)
      if (state.liveFileTimer) { clearTimeout(state.liveFileTimer); state.liveFileTimer = null }
      if (state.cleanupTimer) { clearTimeout(state.cleanupTimer); state.cleanupTimer = null }
      if (state.watchTimer) { clearTimeout(state.watchTimer); state.watchTimer = null }
      // 退出前对 LOCAL 会话补发 /stop：sidecar 与浏览器是 detached 孤儿，不补发则应用
      // 退出后存活到 2h 硬上限（方案 D4 兜底链缺口；2026-11-21 Windows 真机 smoke：
      // 优雅退出后 sidecar/chrome 均存活实证）。同步 spawn curl：退出流里异步 http 可能
      // 来不及 flush，同步执行保证请求在进程退出前确实发出。
      // 以 live.json 现读为准（审计问题 31）：isLive 过滤会漏「live.json 已落盘、SSE 未
      // 连上 / 重连耗尽（live=null）但 sidecar 活着」的窗口——孤儿照样等到 2h
      if (state.source === 'local') {
        const live = state.live ?? readLiveFile(sessionId)
        if (live) {
          try {
            spawnSync('curl', [
              '-s', '-m', '2', '-X', 'POST',
              `http://127.0.0.1:${live.httpPort}/stop?token=${encodeURIComponent(live.token)}`,
              '-H', 'Content-Type: application/json',
              '-d', JSON.stringify({ sessionId }),
            ], { windowsHide: true, timeout: 3000 })
          } catch { /* 尽力而为：sidecar 有 2h 硬上限兜底 */ }
        }
      }
    }
    sessions.clear()
  }

  return {
    attachLocalSession, relayRendererEvent, stopBrowser, inputBrowser, sendQualityLegacy, sendQualityControl, sessionEnded, hidePip, registerIpc, shutdown, snapshot,
    replayList, replayListAll, replayTimeline, replayFrame,
    setTabWatch, onPipVisibility,
  }
}

module.exports = { createBrowserLiveRuntime }
