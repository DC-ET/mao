import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBrowserLiveStore, LIVE_HINT_PONG_TIMEOUT_MS } from './browserLive'
import { createBrowserReplayProvider } from '../composables/browserReplayProvider'
import type { BrowserInputBatch, BrowserQualityControl, BrowserQualityLevel, ReplaySummary } from '@mao/contracts'

vi.mock('../composables/browserReplayProvider', () => ({ createBrowserReplayProvider: vi.fn() }))

// 浏览器直播 store（方案 2026-11-20 v2 D10）：事件 ingest 序列、乱序帧丢弃、
// stopped 收窗态、停止动作只在 Electron 下走 IPC。
describe('browserLive store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('ingest 开始/帧/停止 完整序列', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 11, type: 'browser_live_started', data: { width: 1280, height: 720, pageUrl: 'https://example.com', cliSession: 'default' } })
    expect(store.sessions['11'].isLive).toBe(true)
    expect(store.activeSessionId).toBe(11)

    store.ingest({ sessionId: 11, type: 'browser_frame', data: { seq: 1, jpeg: 'A', pageUrl: 'https://example.com/a' } })
    expect(store.sessions['11'].frame).toBe('A')
    expect(store.sessions['11'].pageUrl).toBe('https://example.com/a')

    store.ingest({ sessionId: 11, type: 'browser_live_stopped', data: { reason: 'browser_exit' } })
    expect(store.sessions['11'].isLive).toBe(false)
    expect(store.sessions['11'].stoppedReason).toBe('browser_exit')
    expect(store.hasAnyLive).toBe(false)
  })

  it('乱序帧直接丢弃，不覆盖最新画面', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 5, type: 'browser_frame', data: { seq: 10, jpeg: 'new' } })
    store.ingest({ sessionId: 5, type: 'browser_frame', data: { seq: 7, jpeg: 'stale' } })
    expect(store.sessions['5'].frame).toBe('new')
    expect(store.sessions['5'].lastSeq).toBe(10)
  })

  it('同一会话二次直播：started 重置 lastSeq/frame/stoppedReason（2026-11-22 回归）', () => {
    const store = useBrowserLiveStore()
    // 第一场：started → 帧 → 停止
    store.ingest({ sessionId: 21, type: 'browser_live_started', data: { width: 1280, height: 720, pageUrl: 'https://a.com', cliSession: 'default' } })
    store.ingest({ sessionId: 21, type: 'browser_frame', data: { seq: 5, jpeg: 'first', pageUrl: 'https://a.com/x' } })
    store.ingest({ sessionId: 21, type: 'browser_live_stopped', data: { reason: 'browser_exit' } })
    expect(store.sessions['21'].isLive).toBe(false)
    expect(store.sessions['21'].stoppedReason).toBe('browser_exit')

    // 第二场：host 进程重启后 seq 从 1 重新计数——不清 lastSeq 整场帧都会被丢
    store.ingest({ sessionId: 21, type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://b.com', cliSession: 'default' } })
    expect(store.sessions['21'].isLive).toBe(true)
    expect(store.sessions['21'].stoppedReason).toBeNull()
    expect(store.sessions['21'].frame).toBeNull()
    expect(store.sessions['21'].lastSeq).toBe(0)

    store.ingest({ sessionId: 21, type: 'browser_frame', data: { seq: 1, jpeg: 'second', pageUrl: 'https://b.com/y' } })
    expect(store.sessions['21'].frame).toBe('second')
    expect(store.sessions['21'].lastSeq).toBe(1)
    expect(store.hasAnyLive).toBe(true)
  })

  it('连接健康（方案 C）：pong 超过 12s 未到才异常；无提供者/从未 pong 不提示', () => {
    const store = useBrowserLiveStore()
    const now = 1_000_000
    try {
      // 恰好 12s 不算超时，多 1ms 才算
      store.setPongAtProvider(() => now - LIVE_HINT_PONG_TIMEOUT_MS)
      expect(store.isTransportStale(now)).toBe(false)
      expect(store.isTransportStale(now + 1)).toBe(true)
      // 从未收到 pong（旧端 / 连接尚未建立）不提示
      store.setPongAtProvider(() => 0)
      expect(store.isTransportStale(now)).toBe(false)
      // 无提供者（PiP 窗 / 测试环境）不提示
      store.setPongAtProvider(null)
      expect(store.isTransportStale(now + 60_000)).toBe(false)
    } finally {
      store.setPongAtProvider(null)
    }
  })

  it('画面会话切换去抖：新会话需连续 3 帧接管；偶发/交替帧不翻转（2026-11-28）', () => {
    const store = useBrowserLiveStore()
    // 首个画面会话直通建立（activeSessionId 为空时不去抖）
    store.ingest({ sessionId: 1, type: 'browser_frame', data: { seq: 1, jpeg: 'a' } })
    expect(store.activeSessionId).toBe(1)
    // 新会话单帧不接管：此前一帧即翻 activeSessionId，多会话并行直播时画面来回跳
    store.ingest({ sessionId: 2, type: 'browser_frame', data: { seq: 1, jpeg: 'b' } })
    expect(store.activeSessionId).toBe(1)
    expect(store.activeSession?.frame).toBe('a')
    // 交替帧：候选被当前会话的帧反复重置，永远不接管
    store.ingest({ sessionId: 1, type: 'browser_frame', data: { seq: 2, jpeg: 'a2' } })
    store.ingest({ sessionId: 2, type: 'browser_frame', data: { seq: 2, jpeg: 'b2' } })
    store.ingest({ sessionId: 1, type: 'browser_frame', data: { seq: 3, jpeg: 'a3' } })
    expect(store.activeSessionId).toBe(1)
    // 同一会话连续 3 帧 → 第 3 帧接管（活跃 = 持续产帧而非偶发一帧）
    store.ingest({ sessionId: 2, type: 'browser_frame', data: { seq: 3, jpeg: 'b3' } })
    expect(store.activeSessionId).toBe(1)
    store.ingest({ sessionId: 2, type: 'browser_frame', data: { seq: 4, jpeg: 'b4' } })
    expect(store.activeSessionId).toBe(1)
    store.ingest({ sessionId: 2, type: 'browser_frame', data: { seq: 5, jpeg: 'b5' } })
    expect(store.activeSessionId).toBe(2)
    expect(store.activeSession?.frame).toBe('b5')
    // started（新直播开场）不受去抖：立即切换并清候选
    store.ingest({ sessionId: 3, type: 'browser_frame', data: { seq: 1, jpeg: 'c' } })
    expect(store.activeSessionId).toBe(2)
    store.ingest({ sessionId: 3, type: 'browser_live_started', data: { width: 800, height: 600 } })
    expect(store.activeSessionId).toBe(3)
    expect(store.livePendingSwitch).toBeNull()
    // 接管后当前会话自身的帧不再受去抖影响（pending 已清）
    store.ingest({ sessionId: 3, type: 'browser_frame', data: { seq: 2, jpeg: 'c2' } })
    expect(store.activeSessionId).toBe(3)
    expect(store.activeSession?.frame).toBe('c2')
  })

  it('订阅重放 started（replay）不清帧、不重置 seq，只校准元数据', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 61, type: 'browser_live_started', data: { width: 1280, height: 720, pageUrl: 'https://a.com', cliSession: 'ui2' } })
    store.ingest({ sessionId: 61, type: 'browser_frame', data: { seq: 42, jpeg: 'frame42', pageUrl: 'https://a.com/x' } })

    store.ingest({ sessionId: 61, type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://a.com/y', cliSession: 'ui2', replay: true } })
    // 画中画 / Tab 不闪白：帧与 seq 保持，只校准元数据
    expect(store.sessions['61'].frame).toBe('frame42')
    expect(store.sessions['61'].lastSeq).toBe(42)
    expect(store.sessions['61'].pageUrl).toBe('https://a.com/y')
    expect(store.sessions['61'].width).toBe(800)
    expect(store.sessions['61'].isLive).toBe(true)

    // seq 未重置，乱序保护仍生效
    store.ingest({ sessionId: 61, type: 'browser_frame', data: { seq: 41, jpeg: 'stale' } })
    expect(store.sessions['61'].frame).toBe('frame42')
  })

  it('刷新后 store 为空时收到 replay：按正常 started 建立直播态', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 62, type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://a.com', cliSession: 'ui2', replay: true } })
    expect(store.sessions['62'].isLive).toBe(true)
    expect(store.sessions['62'].stoppedReason).toBeNull()
    expect(store.hasAnyLive).toBe(true)
  })

  it('replay 的宽高为 0 也要生效（最小化 / 隐藏窗口的合法尺寸，不能被 falsy 判断吞掉）', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 63, type: 'browser_live_started', data: { width: 1280, height: 720, pageUrl: 'https://a.com', cliSession: 'ui2' } })
    // sidecar 对隐藏 / 最小化页面会报 0×0；重连重放时不能沿用刷新前的旧尺寸做布局
    store.ingest({ sessionId: 63, type: 'browser_live_started', data: { width: 0, height: 0, pageUrl: 'https://a.com', cliSession: 'ui2', replay: true } })
    expect(store.sessions['63'].isLive).toBe(true)
    expect(store.sessions['63'].width).toBe(0)
    expect(store.sessions['63'].height).toBe(0)
  })

  it('replay 的空串 pageUrl / cliSession 也要覆盖（与宽高同口径按类型判断）', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 64, type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://a.com/x', cliSession: 'ui2' } })
    // 空串是服务端重放的真实值；falsy 判断会让客户端一直显示刷新前的旧地址 / 旧会话名
    store.ingest({ sessionId: 64, type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: '', cliSession: '', replay: true } })
    expect(store.sessions['64'].pageUrl).toBe('')
    expect(store.sessions['64'].cliSession).toBe('')
  })

  it('stopBrowser 仅在 Electron 下走 IPC，且缺省用最近活跃会话', () => {
    // 非 Electron（node 测试环境无 electronAPI）：未注入停止通道时不抛错、不动作
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 9, type: 'browser_live_started', data: { width: 1, height: 1 } })
    expect(() => store.stopBrowser()).not.toThrow()

    // Electron 存在时：透传 sessionId（node 测试环境无 window，以 globalThis stub）
    const stopCalls: Array<number | undefined> = []
    const stubWindow = { electronAPI: { browserLive: { stop: (sid: number | undefined) => stopCalls.push(sid) } } }
    ;(globalThis as any).window = stubWindow
    try {
      store.stopBrowser()
      expect(stopCalls).toEqual([9])
      store.stopBrowser(3)
      expect(stopCalls).toEqual([9, 3])
    } finally {
      delete (globalThis as any).window
    }
  })

  it('Web 端（M2）：注入停止通道后 stopBrowser 走请求器，Electron 优先级更高', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 7, type: 'browser_live_started', data: { width: 1, height: 1 } })
    const requested: number[] = []
    store.setStopRequester((sid) => requested.push(sid))

    // 非 Electron：走注入的请求器（缺省最近活跃会话 / 显式 sessionId 均可）
    store.stopBrowser()
    expect(requested).toEqual([7])
    store.stopBrowser(4)
    expect(requested).toEqual([7, 4])

    // Electron 存在时：仍走 IPC，不走请求器
    const ipcCalls: number[] = []
    ;(globalThis as any).window = { electronAPI: { browserLive: { stop: (sid: number) => ipcCalls.push(sid) } } }
    try {
      store.stopBrowser(2)
      expect(ipcCalls).toEqual([2])
      expect(requested).toEqual([7, 4])
    } finally {
      delete (globalThis as any).window
    }

    // null 同 undefined：?? 语义回退到最近活跃会话
    store.stopBrowser(null)
    expect(requested).toEqual([7, 4, 7])
  })

  it('bindMainProcess 在非 Electron 下是空操作且可重复调用；syncFromSnapshot 同样安全', async () => {
    const store = useBrowserLiveStore()
    expect(() => {
      store.bindMainProcess()
      store.bindMainProcess()
    }).not.toThrow()
    // 幂等守卫已改模块级标记（$reset 不复位，杜绝二次注册双份 ingest），state 不再有 ipcBound
    await expect(store.syncFromSnapshot()).resolves.toBeUndefined()
  })
})

describe('browserLive store 协作输入（技术方案 2026-11-27）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const META = { targetId: 'T1', deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 }

  it('ingest：started.control → startedControl（manualQuality 同范式）；帧 meta / lastFrameAt；帧级 meta 缺失沿用上一个', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 11, type: 'browser_live_started', data: { width: 1280, height: 720, control: true, manualQuality: true } })
    expect(store.sessions['11'].startedControl).toBe(true)
    expect(store.sessions['11'].manualQuality).toBe(true)

    store.ingest({ sessionId: 11, type: 'browser_frame', data: { seq: 1, jpeg: 'A', meta: META } })
    expect(store.sessions['11'].frameMeta).toEqual(META)
    expect(store.sessions['11'].lastFrameAt).toBeGreaterThan(0)

    // 帧不带 meta（CDP 可选字段）：沿用上一个
    store.ingest({ sessionId: 11, type: 'browser_frame', data: { seq: 2, jpeg: 'B' } })
    expect(store.sessions['11'].frameMeta).toEqual(META)

    // stopped → 能力标记复位（交互入口随之失效）
    store.ingest({ sessionId: 11, type: 'browser_live_stopped', data: { reason: 'user_stop' } })
    expect(store.sessions['11'].startedControl).toBe(false)
    expect(store.sessions['11'].manualQuality).toBe(false)
  })

  it('browser_live_absent（订阅校准负向帧）：清残留 isLive / 从未直播 no-op（2026-11-28）', () => {
    const store = useBrowserLiveStore()
    // 残留场景：断线期间直播结束（错过的 stopped），重连后收到 absent
    store.ingest({ sessionId: 21, type: 'browser_live_started', data: { width: 800, height: 600 } })
    store.ingest({ sessionId: 21, type: 'browser_frame', data: { seq: 1, jpeg: 'frozen' } })
    store.replayAvailability['21'] = { available: false, checkedAt: Date.now() }
    store.ingest({ sessionId: 21, type: 'browser_live_absent', data: {} })
    expect(store.sessions['21'].isLive).toBe(false)
    expect(store.sessions['21'].stoppedReason).toBe('live_sync')
    expect(store.sessions['21'].frame).toBe('frozen') // 定格帧保留（上下文），由重放可用性重探驱动 chip
    expect(store.replayAvailability['21'].checkedAt).toBe(0) // 置过期：结束后 chip 转回放入口

    // 从未直播的会话：no-op——不动 stoppedReason，占位仍是「等待 Agent 打开浏览器…」
    store.ingest({ sessionId: 22, type: 'browser_live_absent', data: {} })
    expect(store.sessions['22'].isLive).toBe(false)
    expect(store.sessions['22'].stoppedReason).toBeNull()

    // 已正常结束（stopped 先到）再收 absent：isLive 已是 false，stoppedReason 不被覆盖
    store.ingest({ sessionId: 23, type: 'browser_live_started', data: { width: 1, height: 1 } })
    store.ingest({ sessionId: 23, type: 'browser_live_stopped', data: { reason: 'browser_exit' } })
    store.ingest({ sessionId: 23, type: 'browser_live_absent', data: {} })
    expect(store.sessions['23'].stoppedReason).toBe('browser_exit')
  })

  it('新一场 started 重置 frameMeta / startedControl / manualQuality / inputUnsupported；replay 只按类型校准', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 12, type: 'browser_live_started', data: { width: 800, height: 600, control: true, manualQuality: true } })
    store.ingest({ sessionId: 12, type: 'browser_frame', data: { seq: 1, jpeg: 'A', meta: META } })
    store.inputUnsupported['12'] = true
    expect(store.sessions['12'].manualQuality).toBe(true)

    // replay：control / manualQuality 按类型判断校准（旧 sidecar replay 不带 → 保留旧值）
    store.ingest({ sessionId: 12, type: 'browser_live_started', data: { width: 800, height: 600, replay: true } })
    expect(store.sessions['12'].startedControl).toBe(true)
    expect(store.sessions['12'].manualQuality).toBe(true)
    expect(store.sessions['12'].frameMeta).toEqual(META)

    // 新一场（非 replay）：meta 清空、unsupported 复位、能力标记以新值定
    store.ingest({ sessionId: 12, type: 'browser_live_started', data: { width: 640, height: 480 } })
    expect(store.sessions['12'].frameMeta).toBeNull()
    expect(store.sessions['12'].startedControl).toBe(false)
    expect(store.sessions['12'].manualQuality).toBe(false)
    expect(store.inputUnsupported['12']).toBeUndefined()
  })

  it('inputBrowser：Electron 走 IPC，unsupported 只记一次；Web 走注入请求器', async () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 9, type: 'browser_live_started', data: { width: 1, height: 1 } })
    const batch: BrowserInputBatch = { targetId: null, events: [{ type: 'char', text: 'a' }] }

    // Web（无 electronAPI）：未注入请求器时不抛错；注入后按 (sid, batch) 透传
    expect(() => store.inputBrowser(9, batch)).not.toThrow()
    const relayed: Array<[number, BrowserInputBatch]> = []
    store.setInputRequester((sid, data) => relayed.push([sid, data]))
    store.inputBrowser(9, batch)
    store.inputBrowser(null, batch) // 缺省回退最近活跃会话
    expect(relayed).toEqual([[9, batch], [9, batch]])

    // Electron：IPC 透传；'unsupported' 回执只记一次标记（高频批不重复提示）
    const calls: Array<[number, BrowserInputBatch]> = []
    let reply = 'ok'
    ;(globalThis as any).window = {
      electronAPI: { browserLive: { input: (sid: number, data: BrowserInputBatch) => { calls.push([sid, data]); return Promise.resolve(reply) } } },
    }
    try {
      await store.inputBrowser(9, batch)
      await store.inputBrowser(9, batch)
      expect(calls).toEqual([[9, batch], [9, batch]])
      expect(store.inputUnsupported['9']).toBeUndefined()

      reply = 'unsupported'
      await store.inputBrowser(9, batch)
      await store.inputBrowser(9, batch)
      expect(store.inputUnsupported['9']).toBe(true) // 标记置位（第二次不再置，视图据此禁用入口）
    } finally {
      delete (globalThis as any).window
    }
  })

  it('sendQuality：Web 走注入请求器（缺省回退活跃会话）；Electron 走 qualityControl 通道，旧壳回退 quality（常开协作方案 2026-11-28）', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 9, type: 'browser_live_started', data: { width: 1, height: 1 } })

    // Web（无 electronAPI）：未注入请求器时不抛错；注入后按 (sid, control) 透传
    expect(() => store.sendQuality({ level: 1 })).not.toThrow()
    const relayed: Array<[number, BrowserQualityControl]> = []
    store.setQualityRequester((sid, control) => relayed.push([sid, control]))
    store.sendQuality({ quality: 2, fps: 8 }, 9)
    store.sendQuality({ level: 1 }) // 缺省回退最近活跃会话
    store.sendQuality({ quality: 3, fps: 12 })
    expect(relayed).toEqual([[9, { quality: 2, fps: 8 }], [9, { level: 1 }], [9, { quality: 3, fps: 12 }]])

    // Electron 新壳：qualityControl 通道透传整个 control 对象
    const ctrlCalls: Array<{ sessionId: number; data: BrowserQualityControl }> = []
    ;(globalThis as any).window = {
      electronAPI: { browserLive: { qualityControl: (p: { sessionId: number; data: BrowserQualityControl }) => ctrlCalls.push(p) } },
    }
    try {
      store.sendQuality({ quality: 0, fps: 12 })
      expect(ctrlCalls).toEqual([{ sessionId: 9, data: { quality: 0, fps: 12 } }])
    } finally {
      delete (globalThis as any).window
    }

    // Electron 旧壳（无 qualityControl）：回退 quality(level)——载荷必须是 legacy 形态
    const legacyCalls: Array<[number, BrowserQualityLevel]> = []
    ;(globalThis as any).window = {
      electronAPI: { browserLive: { quality: (sid: number, level: BrowserQualityLevel) => legacyCalls.push([sid, level]) } },
    }
    try {
      store.sendQuality({ level: 0 })
      expect(legacyCalls).toEqual([[9, 0]])
    } finally {
      delete (globalThis as any).window
    }
  })
})

describe('browserLive store 回放入口（V202）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(createBrowserReplayProvider).mockReset()
  })

  it('requestReplayBrowse 记账递增；consumeReplayBrowse 只消费一次（记账在 store，Tab 新挂载不吞请求）', () => {
    const store = useBrowserLiveStore()
    expect(store.replayBrowse.seq).toBe(0)
    store.requestReplayBrowse(31)
    expect(store.replayBrowse).toEqual({ sessionId: 31, seq: 1, consumedSeq: 0 })
    expect(store.consumeReplayBrowse()).toEqual({ sessionId: 31 })
    expect(store.consumeReplayBrowse()).toBeNull() // 消费后回写 consumedSeq，重复调用返回 null
    store.requestReplayBrowse(null)
    expect(store.consumeReplayBrowse()).toEqual({ sessionId: null })
  })

  it('started/stopped 使回放可用性缓存置过期（保留上次结果、checkedAt=0 触发重探）', () => {
    const store = useBrowserLiveStore()
    store.replayAvailability['11'] = { available: true, checkedAt: Date.now() }
    store.ingest({ sessionId: 11, type: 'browser_live_started', data: {} })
    expect(store.replayAvailability['11']).toEqual({ available: true, checkedAt: 0 })
    store.ingest({ sessionId: 11, type: 'browser_live_stopped', data: { reason: 'user_stop' } })
    expect(store.replayAvailability['11']).toEqual({ available: true, checkedAt: 0 })
  })

  it('ensureReplayAvailability：无 provider（Web 看 LOCAL）标记不可用；有 provider 回填列表结果', async () => {
    const store = useBrowserLiveStore()
    vi.mocked(createBrowserReplayProvider).mockReturnValue(null)
    await store.ensureReplayAvailability(41, 'LOCAL')
    expect(store.replayAvailability['41'].available).toBe(false)

    vi.mocked(createBrowserReplayProvider).mockReturnValue({ list: async () => [{ liveId: 'L1', startedAt: 1, endedAt: 2, frameCount: 3, durationMs: 1, approxBytes: 0, truncated: false }], timeline: async () => null, frame: async () => null })
    await store.ensureReplayAvailability(42, 'CLOUD')
    expect(store.replayAvailability['42'].available).toBe(true)
  })

  it('过期缓存（checkedAt=0）在 30s 内也会重探：直播结束后 chip 才能恢复显示', async () => {
    const store = useBrowserLiveStore()
    const listFn = vi.fn(async () => [{ liveId: 'L1', startedAt: 1, endedAt: 2, frameCount: 1, durationMs: 1, approxBytes: 0, truncated: false }])
    vi.mocked(createBrowserReplayProvider).mockReturnValue({ list: listFn, timeline: async () => null, frame: async () => null })
    await store.ensureReplayAvailability(51, 'CLOUD')
    expect(listFn).toHaveBeenCalledTimes(1)
    // 直播结束 → 置过期；即便 30s 缓存窗口未过也立即重探
    store.ingest({ sessionId: 51, type: 'browser_live_stopped', data: { reason: 'user_stop' } })
    await store.ensureReplayAvailability(51, 'CLOUD')
    expect(listFn).toHaveBeenCalledTimes(2)
    expect(store.replayAvailability['51'].available).toBe(true)
  })

  it('在途探测完成不覆盖 invalidate 的过期标记（审计问题 24：chip 30s 旧状态）', async () => {
    const store = useBrowserLiveStore()
    // 探测在途（list 挂起）→ ingest stopped 触发 invalidate（checkedAt=0）→ 探测完成
    let resolveList: (v: ReplaySummary[]) => void = () => {}
    const listFn = vi.fn((): Promise<ReplaySummary[]> => new Promise((resolve) => { resolveList = resolve }))
    vi.mocked(createBrowserReplayProvider).mockReturnValue({ list: listFn, timeline: async () => null, frame: async () => null })
    const probing = store.ensureReplayAvailability(61, 'CLOUD')
    await Promise.resolve() // 占位写入
    expect(store.replayAvailability['61'].checkedAt).toBeGreaterThan(0)

    store.ingest({ sessionId: 61, type: 'browser_live_stopped', data: { reason: 'user_stop' } })
    expect(store.replayAvailability['61']).toEqual({ available: false, checkedAt: 0 })

    resolveList([{ liveId: 'L1', startedAt: 1, endedAt: 2, frameCount: 1, durationMs: 1, approxBytes: 0, truncated: false }])
    await probing
    // 修复前：回写 checkedAt=now 把过期标记覆盖掉，30s 内的下次探测直接 return
    // 修复后：只更新 available、保留 checkedAt=0，下一次探测穿透
    expect(store.replayAvailability['61']).toEqual({ available: true, checkedAt: 0 })
  })
})

// ---------- 二进制链路（方案 2026-11-28 §6.4） ----------

describe('browserLive store 二进制帧', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const bytesOf = (s: string) => new TextEncoder().encode(s)

  it('字节载荷 ingest：frame 存 Uint8Array、meta 取按会话缓存、空字节不覆盖画面', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 71, type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 640, height: 480, pageUrl: 'https://a.com/x', cliSession: 'ui1', meta: { targetId: 'T1', deviceWidth: 640, deviceHeight: 480, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } } })
    // meta 单独到达 ≠ 帧到达：不动 frame / lastFrameAt
    expect(store.sessions['71'].frame).toBeNull()

    store.ingest({ sessionId: 71, type: 'browser_frame', data: { seq: 1, jpegBytes: bytesOf('frame-one') } })
    const state = store.sessions['71']
    expect(state.frame).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(state.frame as Uint8Array)).toBe('frame-one')
    expect(state.lastSeq).toBe(1)
    expect(state.pageUrl).toBe('https://a.com/x')
    expect(state.cliSession).toBe('ui1')
    expect(state.frameMeta).toEqual(expect.objectContaining({ targetId: 'T1' }))
    expect(state.lastFrameAt).toBeGreaterThan(0)

    // 空字节：seq 推进但画面保持上一帧
    store.ingest({ sessionId: 71, type: 'browser_frame', data: { seq: 2, jpegBytes: new Uint8Array(0) } })
    expect(store.sessions['71'].lastSeq).toBe(2)
    expect(new TextDecoder().decode(store.sessions['71'].frame as Uint8Array)).toBe('frame-one')
  })

  it('多会话并行直播不串台：同 seq 各自路由、meta 各取所需（评审补充的核心回归）', () => {
    const store = useBrowserLiveStore()
    // 两会话同 seq 计数（各自从 1 开始）
    store.ingest({ sessionId: 81, type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 100, height: 50, pageUrl: 'https://main.com', cliSession: 'main', meta: { targetId: 'T-main', deviceWidth: 100, deviceHeight: 50, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } } })
    store.ingest({ sessionId: 82, type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 200, height: 60, pageUrl: 'https://side.com', cliSession: 'side', meta: { targetId: 'T-side', deviceWidth: 200, deviceHeight: 60, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } } })
    store.ingest({ sessionId: 82, type: 'browser_frame', data: { seq: 1, jpegBytes: bytesOf('side-frame') } })
    store.ingest({ sessionId: 81, type: 'browser_frame', data: { seq: 1, jpegBytes: bytesOf('main-frame') } })

    const main = store.sessions['81']
    const side = store.sessions['82']
    expect(new TextDecoder().decode(main.frame as Uint8Array)).toBe('main-frame')
    expect(new TextDecoder().decode(side.frame as Uint8Array)).toBe('side-frame')
    expect(main.frameMeta).toEqual(expect.objectContaining({ deviceWidth: 100 }))
    expect(side.frameMeta).toEqual(expect.objectContaining({ deviceWidth: 200 }))
    expect(main.cliSession).toBe('main')
    expect(side.cliSession).toBe('side')
  })

  it('字节帧乱序直接丢；meta 取不到沿用该会话 frameMeta（F9）', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 91, type: 'browser_frame_meta', data: { seq: 5, ts: 1, width: 10, height: 10, meta: { targetId: 'T5', deviceWidth: 10, deviceHeight: 10, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } } })
    store.ingest({ sessionId: 91, type: 'browser_frame', data: { seq: 5, jpegBytes: bytesOf('f5') } })
    store.ingest({ sessionId: 91, type: 'browser_frame', data: { seq: 4, jpegBytes: bytesOf('stale') } })
    expect(store.sessions['91'].lastSeq).toBe(5)
    expect(new TextDecoder().decode(store.sessions['91'].frame as Uint8Array)).toBe('f5')

    // seq 6 先到（无 meta 缓存）：沿用上一个 meta（T5）
    store.ingest({ sessionId: 91, type: 'browser_frame', data: { seq: 6, jpegBytes: bytesOf('f6') } })
    expect(new TextDecoder().decode(store.sessions['91'].frame as Uint8Array)).toBe('f6')
    expect(store.sessions['91'].frameMeta).toEqual(expect.objectContaining({ targetId: 'T5' }))
  })

  it('stopped 清按会话 meta 缓存：下一场不复活本场 meta', () => {
    const store = useBrowserLiveStore()
    store.ingest({ sessionId: 95, type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 10, height: 10, meta: { targetId: 'T-stale', deviceWidth: 10, deviceHeight: 10, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } } })
    store.ingest({ sessionId: 95, type: 'browser_live_stopped', data: { reason: 'user_stop' } })
    store.ingest({ sessionId: 95, type: 'browser_live_started', data: { width: 100, height: 50 } })
    store.ingest({ sessionId: 95, type: 'browser_frame', data: { seq: 1, jpegBytes: bytesOf('new-live') } })
    expect(store.sessions['95'].frameMeta).toBeNull()
  })
})

describe('browserLive store 按需推流观看意图（方案 2026-11-28 §6.4.2）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('setWatchIntent：Web 直发记账+请求器；Electron 走 hub IPC 不直接记账（等 watch-relay 回填）', () => {
    const store = useBrowserLiveStore()
    const sent: Array<{ sid: number; watching: boolean }> = []
    store.setWatchRequester((sid, watching) => sent.push({ sid, watching }))

    // Web：记账 + 直发；重复声明幂等
    store.setWatchIntent(5, true)
    store.setWatchIntent(5, true)
    expect(sent).toEqual([{ sid: 5, watching: true }])
    expect(store.watchIntents['5']).toBe(true)
    store.setWatchIntent(5, false)
    expect(sent).toEqual([{ sid: 5, watching: true }, { sid: 5, watching: false }])
    expect(store.watchIntents['5']).toBeUndefined()

    // Electron：hub 是聚合权威（Tab OR PiP），本动作只上报边沿不记账
    const ipcCalls: Array<{ sid: number; watching: boolean }> = []
    ;(globalThis as any).window = { electronAPI: { browserLive: { watchSet: (sid: number, watching: boolean) => ipcCalls.push({ sid, watching }) } } }
    try {
      store.setWatchIntent(7, true)
      expect(ipcCalls).toEqual([{ sid: 7, watching: true }])
      expect(store.watchIntents['7']).toBeUndefined()
    } finally {
      delete (globalThis as any).window
    }
  })

  it('replayWatchIntents：重连重放全部 watch=true，false/未记账条目不重放（方案 §4.1）', () => {
    const store = useBrowserLiveStore()
    store.recordWatchIntent(3, true)
    store.recordWatchIntent(4, true)
    store.recordWatchIntent(4, false)
    store.recordWatchIntent(5, false)
    const replayed: number[] = []
    store.replayWatchIntents((sid) => replayed.push(sid))
    expect(replayed).toEqual([3])
  })

  it('syncFromSnapshot R4：hub 聚合观看态随快照回填记账并重发（PiP-only 场景）', async () => {
    const store = useBrowserLiveStore()
    const sent: number[] = []
    store.setWatchRequester((sid) => sent.push(sid))
    ;(globalThis as any).window = {
      electronAPI: { browserLive: { getState: async () => ({
        activeSessionId: 8,
        sessions: { '8': { isLive: true, watching: true, pageUrl: '', width: 0, height: 0, cliSession: 'default', stoppedReason: null, lastSeq: 0, frame: null, frameMeta: null, lastFrameAt: 0, startedControl: false } },
      }) } },
    }
    try {
      await store.syncFromSnapshot()
      expect(store.watchIntents['8']).toBe(true)
      expect(sent).toEqual([8])
    } finally {
      delete (globalThis as any).window
    }
  })
})
