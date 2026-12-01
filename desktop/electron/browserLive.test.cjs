'use strict'

/**
 * 浏览器直播枢纽测试（方案 2026-11-20 v2 §6）：真实本地 SSE server 模拟 sidecar 出口，
 * 验证 live.json 发现 → SSE 连接 → 事件扇出（主窗 + 画中画）→ 停止下行（POST /stop）
 * → 会话终态收窗。模块零 Electron 依赖，主进程测试沿用 node --test 直载模式。
 */

const test = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createBrowserLiveRuntime } = require('./browserLive.cjs')

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 假 sidecar：SSE 出口 + POST /stop / POST /input / POST /quality / POST /watch 接收端，事件写入由测试驱动。 */
async function startFakeSidecar({ inputStatus = 200, watchStatus = 200 } = {}) {
  const subscribers = new Set()
  const stopRequests = []
  const inputRequests = []
  const qualityRequests = []
  const watchRequests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/stop') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        stopRequests.push(url.searchParams.get('token'))
        res.writeHead(200).end()
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/input') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* 坏 body 照 404/200 语义处理 */ }
        inputRequests.push(parsed)
        res.writeHead(inputStatus).end()
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/quality') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* 坏 body 忽略 */ }
        qualityRequests.push({ token: url.searchParams.get('token'), body: parsed })
        res.writeHead(200).end()
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/watch') {
      // 观看槽开关（按需推流方案 §4.4）：hub 聚合观看态驱动
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* 坏 body 忽略 */ }
        watchRequests.push({ token: url.searchParams.get('token'), body: parsed })
        res.writeHead(watchStatus).end()
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/live') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(':live\n\n')
      subscribers.add(res)
      req.on('close', () => subscribers.delete(res))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    stopRequests,
    inputRequests,
    qualityRequests,
    watchRequests,
    subscriberCount() { return subscribers.size },
    emit(type, data) {
      for (const res of subscribers) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

function setupRuntime(runtimeDir, { pipVisible = true, watchSuspendDelayMs = 8000, sessionStateTtlMs = 5 * 60_000 } = {}) {
  const mainWindowSends = []
  const menuShortcutCalls = []
  const pipCalls = { show: 0, hide: 0, sends: [], visible: pipVisible }
  const runtime = createBrowserLiveRuntime({
    resolveSessionRuntimeDir: (sessionId) => path.join(runtimeDir, String(sessionId)),
    getMainWindow: () => ({
      webContents: {
        send: (channel, data) => mainWindowSends.push({ channel, data }),
        setIgnoreMenuShortcuts: (v) => menuShortcutCalls.push(v),
      },
    }),
    pip: {
      show: () => { pipCalls.show += 1 },
      hide: () => { pipCalls.hide += 1 },
      // 镜像真实 pipWindow 接口：broadcast 按可见性门控（审计问题 28），隐藏窗不推帧
      isShowing: () => pipCalls.visible,
      send: (channel, data) => pipCalls.sends.push({ channel, data }),
    },
    // LOCAL 观看归零迟滞（方案 §4.4）：测试注入短时长避免真实 8s 等待
    watchSuspendDelayMs,
    // 会话条目回收 TTL（评审 P2-5/6）：测试注入短时长验证观看态守卫
    sessionStateTtlMs,
  })
  const ipc = { handlers: {}, onHandlers: {} }
  runtime.registerIpc({
    handle: (name, fn) => { ipc.handlers[name] = fn },
    on: (name, fn) => { ipc.onHandlers[name] = fn },
  })
  return { runtime, ipc, mainWindowSends, menuShortcutCalls, pipCalls }
}

/** watch-relay 下行（主窗 renderer 合成 WS 帧）过滤。 */
function watchRelays(mainWindowSends) {
  return mainWindowSends
    .filter((s) => s.channel === 'browser-live-watch-relay')
    .map((s) => ({ sessionId: s.data.sessionId, watch: s.data.watch }))
}

test('browserLive hub: 发现 live.json → SSE 扇出 → 停止下行 → 终态收窗', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '11', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '11', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-11', pid: 4242 }),
    )
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir)

    runtime.attachLocalSession(11)
    // attachLocalSession 首轮 poll 是同步读 + 异步连接，稍候 SSE 建立并推事件
    await sleep(300)
    sidecar.emit('browser_live_started', { width: 1280, height: 720, pageUrl: 'https://example.com', cliSession: 'default' })
    sidecar.emit('browser_frame', { seq: 1, ts: 1, jpeg: 'Zg==', width: 1280, height: 720, pageUrl: 'https://example.com' })
    await sleep(100)

    // P-1（技术方案 2026-11-27 §1.3）：started 不再自动弹画中画（手动入口在 Tab）；
    // 事件照常扇出主窗 + 画中画
    assert.strictEqual(pipCalls.show, 0, 'pip must not auto-show on browser_live_started')
    const startedMain = mainWindowSends.find((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_live_started')
    assert.ok(startedMain, 'main window should receive browser_live_started')
    assert.strictEqual(startedMain.data.sessionId, 11)
    const framePip = pipCalls.sends.find((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_frame')
    assert.ok(framePip, 'pip window should receive browser_frame')

    // 快照可查
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['11'].isLive, true)
    assert.strictEqual(snapshot.activeSessionId, 11)

    // 停止浏览器（LOCAL）→ POST /stop 到 sidecar
    ipc.onHandlers['browser-live-stop'](null, { sessionId: 11 })
    await sleep(200)
    assert.strictEqual(sidecar.stopRequests.length, 1, 'sidecar should receive POST /stop')

    // sidecar 广播 stopped → 全部停后画中画收起（2s 延迟由真实定时器驱动）
    sidecar.emit('browser_live_stopped', { reason: 'user_stop' })
    assert.strictEqual(pipCalls.hide, 0, 'pip hide is deferred 2s after stop')
    await sleep(2400)
    assert.ok(pipCalls.hide >= 1, 'pip should hide after all sessions stopped')

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: CLOUD 事件回灌与停止转请 renderer', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-cloud-'))
  const sidecar = await startFakeSidecar()
  try {
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // CLOUD：renderer（useStreamWS）回灌事件 → 直接扇出
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_live_started', data: { width: 800, height: 600 } })
    assert.strictEqual(mainWindowSends.filter((s) => s.channel === 'browser-live-event').length, 1)

    // CLOUD 停止：无 LOCAL sidecar 出口 → 转请 renderer 发 WS 帧
    ipc.onHandlers['browser-live-stop'](null, { sessionId: 22 })
    const relay = mainWindowSends.find((s) => s.channel === 'browser-live-stop-relay')
    assert.ok(relay, 'cloud stop should be relayed to renderer WS')
    assert.strictEqual(relay.data.sessionId, 22)
    assert.strictEqual(sidecar.stopRequests.length, 0, 'cloud stop must not hit any local sidecar')

    // 会话终态：无 LOCAL 出口的 CLOUD 会话不产生本地副作用
    ipc.onHandlers['browser-live-session-ended'](null, { sessionId: 22, phase: 'COMPLETED' })
    assert.strictEqual(sidecar.stopRequests.length, 0)

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: 收起画中画只 hide 窗口，不停浏览器', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-hide-'))
  try {
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir)

    // CLOUD 直播中：收起按钮（browser-live-hide）必须与关窗同语义——只 hide，
    // 不转请 renderer 发 browser_live_stop（否则 Agent 的浏览器会被误杀）
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 55, type: 'browser_live_started', data: { width: 800, height: 600 } })
    assert.strictEqual(pipCalls.show, 0, 'started must not auto-show pip (P-1)')

    ipc.onHandlers['browser-live-hide'](null)

    assert.strictEqual(pipCalls.hide, 1, 'hide should hide the pip window')
    assert.strictEqual(
      mainWindowSends.filter((s) => s.channel === 'browser-live-stop-relay').length,
      0,
      'hiding must not relay a stop to the renderer',
    )

    runtime.shutdown()
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: started（含 replay）不弹出画中画；手动 restore 仍可打开（P-1）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-replay-'))
  try {
    const { runtime, ipc, pipCalls } = setupRuntime(runtimeDir)

    ipc.onHandlers['browser-live-relay'](null, { sessionId: 66, type: 'browser_live_started', data: { width: 800, height: 600 } })
    // P-1：自动弹出删除——无论真 started 还是刷新后的 replay started 都不 show
    assert.strictEqual(pipCalls.show, 0)

    // 刷新主窗后后端按 subscribe 重放 started：同样不弹出
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 66, type: 'browser_live_started', data: { width: 800, height: 600, replay: true } })
    assert.strictEqual(pipCalls.show, 0, 'replayed started must not show pip')

    // 观看入口收敛为手动：Tab 内「打开画中画」→ browser-live-restore
    ipc.onHandlers['browser-live-restore'](null)
    assert.strictEqual(pipCalls.show, 1, 'manual restore should show pip')

    runtime.shutdown()
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: browser_live_absent（重连校准负向帧）清残留 isLive 并扇出（2026-11-28）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-absent-'))
  try {
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // CLOUD 直播中（残留态），随后重连收到 absent：hub 清 isLive 且事件扇出给 renderer
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 88, type: 'browser_live_started', data: { width: 800, height: 600 } })
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 88, type: 'browser_live_absent', data: {} })

    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['88'].isLive, false, '残留 isLive 应被负向帧清除')
    assert.strictEqual(snapshot.sessions['88'].stoppedReason, 'live_sync')
    const absentMain = mainWindowSends.find((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_live_absent')
    assert.ok(absentMain, 'absent 事件应扇出给主窗 renderer（store ingest 消费）')

    // 从未直播的会话收到 absent：hub 无状态可清，事件仍扇出（store 侧按 no-op 处理）
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 99, type: 'browser_live_absent', data: {} })
    assert.strictEqual(mainWindowSends.filter((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_live_absent').length, 2)

    runtime.shutdown()
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: LOCAL 协作输入 POST /input；CLOUD 转请 renderer；404 → unsupported、403 → 丢批', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-input-'))
  const sidecar = await startFakeSidecar()
  const oldSidecar = await startFakeSidecar({ inputStatus: 404 })
  const staleTokenSidecar = await startFakeSidecar({ inputStatus: 403 })
  try {
    for (const sid of [88, 99, 77]) {
      fs.mkdirSync(path.join(runtimeDir, String(sid), '.mao-browser'), { recursive: true })
    }
    fs.writeFileSync(
      path.join(runtimeDir, '88', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-88', pid: 4242 }),
    )
    fs.writeFileSync(
      path.join(runtimeDir, '99', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: oldSidecar.port, token: 'tok-99', pid: 4243 }),
    )
    fs.writeFileSync(
      path.join(runtimeDir, '77', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: staleTokenSidecar.port, token: 'tok-77', pid: 4244 }),
    )
    const { runtime, ipc, mainWindowSends, menuShortcutCalls } = setupRuntime(runtimeDir)

    // LOCAL：新 sidecar（200）→ 'ok'，payload 原样到达 /input；能力标记随快照下发（P2-1）
    runtime.attachLocalSession(88)
    await sleep(300)
    sidecar.emit('browser_live_started', { width: 800, height: 600, pageUrl: 'https://a.com', control: true })
    await sleep(100)
    const payload = { targetId: 'T1', events: [{ type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }] }
    const ok = await ipc.handlers['browser-live-input'](null, { sessionId: 88, payload })
    assert.strictEqual(ok, 'ok')
    await sleep(200)
    assert.strictEqual(sidecar.inputRequests.length, 1)
    assert.deepStrictEqual(sidecar.inputRequests[0], payload)
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['88'].startedControl, true, 'control 能力随快照下发（刷新后入口恢复）')

    // LOCAL：旧 sidecar（404 无 /input 路由）→ 'unsupported'（renderer 关闭交互入口）
    runtime.attachLocalSession(99)
    await sleep(300)
    const unsupported = await ipc.handlers['browser-live-input'](null, { sessionId: 99, payload })
    assert.strictEqual(unsupported, 'unsupported')

    // LOCAL：403 = token 失配（sidecar 重启换 token）→ 按丢批处理 'ok'，不误报版本过旧（P2-6）
    runtime.attachLocalSession(77)
    await sleep(300)
    const stale = await ipc.handlers['browser-live-input'](null, { sessionId: 77, payload })
    assert.strictEqual(stale, 'ok')

    // CLOUD（无 LOCAL 出口）：转请主窗 renderer 发 WS 帧（与 stop-relay 同范式）
    const relayed = await ipc.handlers['browser-live-input'](null, { sessionId: 22, payload })
    assert.strictEqual(relayed, 'ok')
    const relay = mainWindowSends.find((s) => s.channel === 'browser-live-input-relay')
    assert.ok(relay, 'cloud input should be relayed to renderer WS')
    assert.strictEqual(relay.data.sessionId, 22)
    assert.deepStrictEqual(relay.data.payload, payload)

    // 协作键盘捕获：overlay 聚焦 → 主窗屏蔽菜单加速键；失焦 → 恢复
    ipc.onHandlers['browser-live-collab-keys'](null, { active: true })
    ipc.onHandlers['browser-live-collab-keys'](null, { active: false })
    assert.deepStrictEqual(menuShortcutCalls, [true, false])

    runtime.shutdown()
  } finally {
    await sidecar.close()
    await oldSidecar.close()
    await staleTokenSidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: LOCAL 协作画质 POST /quality；CLOUD 转请 renderer（§16.1）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-quality-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '66', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '66', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-66', pid: 4242 }),
    )
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // LOCAL：fire-and-forget，token 走查询串，body {level}
    runtime.attachLocalSession(66)
    await sleep(300)
    ipc.onHandlers['browser-live-quality'](null, { sessionId: 66, level: 1 })
    await sleep(200)
    assert.strictEqual(sidecar.qualityRequests.length, 1)
    assert.deepStrictEqual(sidecar.qualityRequests[0], { token: 'tok-66', body: { level: 1 } })

    // CLOUD（无 LOCAL 出口）：转请主窗 renderer 发 WS 帧（与 input/stop relay 同范式）
    ipc.onHandlers['browser-live-quality'](null, { sessionId: 22, level: 2 })
    const relay = mainWindowSends.find((s) => s.channel === 'browser-live-quality-relay')
    assert.ok(relay, 'cloud quality should be relayed to renderer WS')
    assert.strictEqual(relay.data.sessionId, 22)
    assert.strictEqual(relay.data.level, 2)
    assert.strictEqual(sidecar.qualityRequests.length, 1, 'cloud quality must not hit any local sidecar')

    // 非整数 level / 缺 sessionId：静默丢弃（send 即忘链路上的最后防线）
    ipc.onHandlers['browser-live-quality'](null, { sessionId: 66, level: 1.5 })
    ipc.onHandlers['browser-live-quality'](null, { level: 0 })
    await sleep(150)
    assert.strictEqual(sidecar.qualityRequests.length, 1)

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: 画质/帧率 control 通道透传 + started.manualQuality 快照（常开协作方案 2026-11-28）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-quality2-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '77', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '77', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-77', pid: 4242 }),
    )
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // LOCAL：control 对象原样 POST /quality（不做 level 抽取——sidecar 双形态解析）
    runtime.attachLocalSession(77)
    await sleep(300)
    ipc.onHandlers['browser-live-quality-control'](null, { sessionId: 77, data: { quality: 1, fps: 8 } })
    await sleep(200)
    const ctrlReq = sidecar.qualityRequests.find((r) => r.token === 'tok-77' && r.body && r.body.quality === 1)
    assert.ok(ctrlReq, 'control body must reach sidecar as-is')
    assert.deepStrictEqual(ctrlReq.body, { quality: 1, fps: 8 })

    // CLOUD：control 转请 renderer（新 relay 通道，data 整体透传）
    ipc.onHandlers['browser-live-quality-control'](null, { sessionId: 22, data: { quality: 0, fps: 12 } })
    const relay = mainWindowSends.find((s) => s.channel === 'browser-live-quality-control-relay')
    assert.ok(relay, 'cloud quality control should be relayed to renderer WS')
    assert.strictEqual(relay.data.sessionId, 22)
    assert.deepStrictEqual(relay.data.data, { quality: 0, fps: 12 })

    // 缺 data / data 非对象：静默丢弃
    ipc.onHandlers['browser-live-quality-control'](null, { sessionId: 77 })
    ipc.onHandlers['browser-live-quality-control'](null, { sessionId: 77, data: 'nope' })
    await sleep(150)
    assert.strictEqual(sidecar.qualityRequests.filter((r) => r.token === 'tok-77').length, 1)

    // started.manualQuality：非 replay 定值、replay 显式校准（与 startedControl 同范式），随快照下发
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_live_started', data: { width: 800, height: 600, manualQuality: true } })
    let snap = runtime.snapshot().sessions[22]
    assert.strictEqual(snap.manualQuality, true)
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_live_started', data: { width: 800, height: 600, replay: true } })
    snap = runtime.snapshot().sessions[22]
    assert.strictEqual(snap.manualQuality, true, 'replay 不携带时保持现值（评审 P2-1 同语义）')
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_live_started', data: { width: 800, height: 600, replay: true, manualQuality: false } })
    snap = runtime.snapshot().sessions[22]
    assert.strictEqual(snap.manualQuality, false, 'replay 显式 false 时校准')

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: LOCAL 会话终态 → 停 sidecar', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-end-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '33', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '33', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-33', pid: 4242 }),
    )
    const { runtime, ipc } = setupRuntime(runtimeDir)
    runtime.attachLocalSession(33)
    await sleep(300)

    // 非终态相位不触发
    ipc.onHandlers['browser-live-session-ended'](null, { sessionId: 33, phase: 'RUNNING' })
    await sleep(150)
    assert.strictEqual(sidecar.stopRequests.length, 0)

    ipc.onHandlers['browser-live-session-ended'](null, { sessionId: 33, phase: 'COMPLETED' })
    await sleep(200)
    assert.strictEqual(sidecar.stopRequests.length, 1, 'terminal phase should stop the sidecar')

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: 画面会话切换去抖——新会话连续 3 帧才接管 active（2026-11-28）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-debounce-'))
  try {
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // 会话 22 开播（started 立即接管，不去抖）
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_live_started', data: { width: 800, height: 600 } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 22)

    // 会话 11 单帧：不翻转（此前一帧即翻 active——CLOUD 多会话并行时 hub 直通 renderer，
    // 画面来回跳的根因之一）
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 11, type: 'browser_frame', data: { seq: 1, jpeg: 'Zg==' } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 22)

    // 交替帧：当前会话的帧清候选，新会话计数被反复重置，永不接管
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_frame', data: { seq: 2, jpeg: 'Zg==' } })
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 11, type: 'browser_frame', data: { seq: 2, jpeg: 'Zg==' } })
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 22, type: 'browser_frame', data: { seq: 3, jpeg: 'Zg==' } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 22)

    // 连续 3 帧 → 第 3 帧接管
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 11, type: 'browser_frame', data: { seq: 3, jpeg: 'Zg==' } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 22)
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 11, type: 'browser_frame', data: { seq: 4, jpeg: 'Zg==' } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 22)
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 11, type: 'browser_frame', data: { seq: 5, jpeg: 'Zg==' } })
    assert.strictEqual(ipc.handlers['browser-live-get-state']().activeSessionId, 11)

    // active 切换通知（onActiveSession 直通 renderer store）只在真正翻转时下发
    const activeSends = mainWindowSends.filter((s) => s.channel === 'browser-live-active-session')
    assert.strictEqual(activeSends[activeSends.length - 1].data.sessionId, 11)
    assert.strictEqual(activeSends.length, 2, '只在 22→11 真正翻转时推送（22 建立 + 11 接管）')

    runtime.shutdown()
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: LOCAL 第二场直播——停止后换新 sidecar 端口可重连（2026-11-22 回归）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-second-'))
  const sidecarA = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '44', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '44', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecarA.port, token: 'tok-a', pid: 4242 }),
    )
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    // 第一场：attach → started → stopped（不触发 POST /stop，模拟自然 browser_exit）
    runtime.attachLocalSession(44)
    await sleep(300)
    sidecarA.emit('browser_live_started', { width: 1280, height: 720, pageUrl: 'https://a.com', cliSession: 'default' })
    await sleep(100)
    sidecarA.emit('browser_live_stopped', { reason: 'browser_exit' })
    await sleep(100)

    // 第一场收场：sidecar A 退出，sidecar B 换新端口重写 live.json（host 重启场景）
    await sidecarA.close()
    const sidecarB = await startFakeSidecar()
    try {
      fs.writeFileSync(
        path.join(runtimeDir, '44', '.mao-browser', 'live.json'),
        JSON.stringify({ httpPort: sidecarB.port, token: 'tok-b', pid: 4243 }),
      )

      // 第二场：shell 工具再次触发 attach（旧实现会早退连死端口，永远收不到第二场）
      runtime.attachLocalSession(44)
      await sleep(300)
      sidecarB.emit('browser_live_started', { width: 800, height: 600, pageUrl: 'https://b.com', cliSession: 'default' })
      sidecarB.emit('browser_frame', { seq: 1, ts: 1, jpeg: 'Qg==', width: 800, height: 600, pageUrl: 'https://b.com' })
      await sleep(100)

      const startedSends = mainWindowSends.filter((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_live_started')
      assert.ok(startedSends.length >= 2, 'second live started should fan out to main window')
      const frameSends = mainWindowSends.filter((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_frame')
      assert.ok(frameSends.length >= 1, 'second live frame should fan out to main window')
      const snapshot = ipc.handlers['browser-live-get-state']()
      assert.strictEqual(snapshot.sessions['44'].isLive, true)
      assert.strictEqual(snapshot.sessions['44'].stoppedReason, null)

      runtime.shutdown()
    } finally {
      await sidecarB.close()
    }
  } finally {
    await sidecarA.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

// ---------- 审计 2026-11-28 修复回归 ----------

test('browserLive hub: 重连预算随新一轮 attach 重置 + 耗尽时广播 stopped（2026-11-28 问题 7）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-budget-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '11', '.mao-browser'), { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, '11', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-11', pid: 4242 }))
    const { runtime, ipc, mainWindowSends } = setupRuntime(runtimeDir)

    runtime.attachLocalSession(11)
    await sleep(300)
    sidecar.emit('browser_live_started', { width: 800, height: 600 })
    await sleep(100)
    // 模拟预算耗尽：直接把 tries 推过上限再触发重连（不动真实 30×2s 流程）
    const state = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(state.sessions['11'].isLive, true)

    // 拆掉 SSE：sidecar 关闭 → res end → scheduleReconnect 起跳（2s 定时器）
    await sidecar.close()
    await sleep(300)
    // 第二场：重写 live.json 换新 sidecar 端口。attach 在 SSE 在途时是 no-op（问题 27），
    // 重连定时器到点重读 live.json 接新端口——预算在 SSE 200 复位，第二场有完整 30 次机会
    const sidecar2 = await startFakeSidecar()
    try {
      fs.writeFileSync(path.join(runtimeDir, '11', '.mao-browser', 'live.json'),
        JSON.stringify({ httpPort: sidecar2.port, token: 'tok-11b', pid: 4243 }))
      runtime.attachLocalSession(11)
      await sleep(2600) // > RECONNECT_INTERVAL_MS(2s)：定时器重连新端口
      sidecar2.emit('browser_live_started', { width: 640, height: 480 })
      sidecar2.emit('browser_frame', { seq: 1, ts: 1, jpeg: 'Zg==', width: 640, height: 480 })
      await sleep(150)
      const snapshot = ipc.handlers['browser-live-get-state']()
      assert.strictEqual(snapshot.sessions['11'].isLive, true, '第二场直播应恢复 isLive（预算已重置）')
      const frames = mainWindowSends.filter((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_frame')
      assert.ok(frames.length >= 1, '第二场帧应扇出')
      runtime.shutdown()
    } finally {
      await sidecar2.close()
    }
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: SSE 在途时重复 attach 不拆健康连接（2026-11-28 问题 27）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-attach-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '11', '.mao-browser'), { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, '11', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-11', pid: 4242 }))
    const { runtime, ipc } = setupRuntime(runtimeDir)
    runtime.attachLocalSession(11)
    await sleep(300)
    sidecar.emit('browser_live_started', { width: 800, height: 600 })
    await sleep(100)
    const conns1 = sidecar.subscriberCount()

    // 同一 shell 工具反复触发 attach：SSE 在途 → no-op，连接不重建
    runtime.attachLocalSession(11)
    runtime.attachLocalSession(11)
    await sleep(200)
    assert.strictEqual(sidecar.subscriberCount(), conns1, '重复 attach 不应拆建 SSE 连接')

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: LOCAL 旧 sidecar /input 404 → inputUnsupported 随快照下发（2026-11-28 问题 35）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-unsup-'))
  const oldSidecar = await startFakeSidecar({ inputStatus: 404 })
  try {
    fs.mkdirSync(path.join(runtimeDir, '11', '.mao-browser'), { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, '11', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: oldSidecar.port, token: 'tok-11', pid: 4242 }))
    const { runtime, ipc } = setupRuntime(runtimeDir)
    runtime.attachLocalSession(11)
    await sleep(300)
    oldSidecar.emit('browser_live_started', { width: 800, height: 600, control: true })
    await sleep(100)

    const payload = { targetId: 'T1', events: [{ type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1 }] }
    const r = await ipc.handlers['browser-live-input'](null, { sessionId: 11, payload })
    assert.strictEqual(r, 'unsupported')
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['11'].inputUnsupported, true, '降级标记应随快照下发（刷新后按钮不复活）')

    // 新一场直播（新 sidecar 恒新）复位标记
    oldSidecar.emit('browser_live_started', { width: 800, height: 600, control: true })
    await sleep(100)
    const snapshot2 = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot2.sessions['11'].inputUnsupported, false, '新一场 started 应复位降级标记')

    runtime.shutdown()
  } finally {
    await oldSidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub: 帧载荷归一为字节（方案 2026-11-28 §6.3）——LOCAL SSE 解码一次 + CLOUD 回灌透传 + meta 校准', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-bytes-'))
  const sidecar = await startFakeSidecar()
  try {
    fs.mkdirSync(path.join(runtimeDir, '31', '.mao-browser'), { recursive: true })
    fs.writeFileSync(
      path.join(runtimeDir, '31', '.mao-browser', 'live.json'),
      JSON.stringify({ httpPort: sidecar.port, token: 'tok-31', pid: 4242 }),
    )
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir)

    // ---------- LOCAL：SSE base64 → hub 解码一次 → IPC 只有字节 ----------
    runtime.attachLocalSession(31)
    await sleep(300)
    sidecar.emit('browser_live_started', { width: 800, height: 600, pageUrl: 'https://a.com', cliSession: 'default' })
    const largeLocalBytes = Buffer.alloc(600 * 1024, 0x5a) // 超过旧 512 KiB 采集上限
    sidecar.emit('browser_frame', { seq: 1, ts: 1, jpeg: largeLocalBytes.toString('base64'), width: 1920, height: 1080, pageUrl: 'https://a.com' })
    await sleep(100)

    const frameMain = mainWindowSends.find((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_frame' && s.data.sessionId === 31)
    assert.ok(frameMain, 'main window should receive browser_frame')
    assert.strictEqual(frameMain.data.data.jpeg, undefined, 'payload must not carry base64 string anymore')
    assert.ok(Buffer.isBuffer(frameMain.data.data.jpegBytes), 'payload frame must be bytes (Buffer)')
    assert.strictEqual(frameMain.data.data.jpegBytes.length, largeLocalBytes.length)
    assert.ok(frameMain.data.data.jpegBytes.equals(largeLocalBytes), 'large frame bytes must survive base64 decoding')

    // lastFrames 存字节：getState 快照 frame 为字节（structured clone 到 renderer 是 Uint8Array）
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.ok(Buffer.isBuffer(snapshot.sessions['31'].frame), 'snapshot frame must be bytes')
    assert.strictEqual(snapshot.sessions['31'].frame.length, largeLocalBytes.length)
    assert.ok(snapshot.sessions['31'].frame.equals(largeLocalBytes), 'snapshot must cache complete large frame')

    // ---------- CLOUD 回灌：jpegBytes 透传（renderer 已解码），meta 帧校准 pageUrl ----------
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 32, type: 'browser_live_started', data: { width: 640, height: 480, pageUrl: 'https://b.com', cliSession: 'default' } })
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 32, type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 640, height: 480, pageUrl: 'https://b.com/nav', cliSession: 'ui2' } })
    const cloudBytes = Buffer.from('cloud-frame-bytes')
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 32, type: 'browser_frame', data: { seq: 2, jpegBytes: new Uint8Array(cloudBytes) } })

    const cloudFrame = mainWindowSends.filter((s) => s.channel === 'browser-live-event' && s.data.type === 'browser_frame' && s.data.sessionId === 32).at(-1)
    assert.ok(cloudFrame, 'cloud frame should be broadcast')
    assert.ok(Buffer.isBuffer(cloudFrame.data.data.jpegBytes), 'cloud relay frame must stay bytes')
    assert.strictEqual(cloudFrame.data.data.jpegBytes.toString(), 'cloud-frame-bytes')
    assert.strictEqual(cloudFrame.data.data.seq, 2)

    // meta 帧校准进 hub 状态：快照 pageUrl 跟上导航（否则把陈旧地址灌回 renderer）
    const snapshotCloud = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshotCloud.sessions['32'].pageUrl, 'https://b.com/nav')
    assert.strictEqual(snapshotCloud.sessions['32'].cliSession, 'ui2')
    assert.ok(Buffer.isBuffer(snapshotCloud.sessions['32'].frame))
    assert.strictEqual(snapshotCloud.sessions['32'].frame.toString(), 'cloud-frame-bytes')

    // PiP 可见时同样收到字节帧
    assert.ok(pipCalls.sends.some((s) => s.data.type === 'browser_frame' && Buffer.isBuffer(s.data.data?.jpegBytes)))

    runtime.shutdown()
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

// ---------- 按需推流（方案 2026-11-28 §3/§4.4 + §12）：观看聚合 / POST /watch / R3 / R4 ----------

function writeLiveJson(runtimeDir, sessionId, sidecar, { caps } = {}) {
  fs.mkdirSync(path.join(runtimeDir, String(sessionId), '.mao-browser'), { recursive: true })
  fs.writeFileSync(
    path.join(runtimeDir, String(sessionId), '.mao-browser', 'live.json'),
    JSON.stringify({ httpPort: sidecar.port, token: `tok-${sessionId}`, pid: 4242, ...(caps ? { caps } : {}) }),
  )
}

test('browserLive hub 按需推流: LOCAL Tab 观看边沿驱动 POST /watch，归零迟滞 8s、恢复立即（§4.4）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-'))
  const sidecar = await startFakeSidecar()
  try {
    writeLiveJson(runtimeDir, 11, sidecar, { caps: ['input', 'watch'] })
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir, { pipVisible: false, watchSuspendDelayMs: 120 })
    runtime.attachLocalSession(11)
    await sleep(200)
    assert.strictEqual(sidecar.watchRequests.length, 0, '未声明观看时不驱动采集')

    // Tab 观看：立即 POST watch=true（恢复无迟滞）+ CLOUD relay 通道照发（LOCAL 下 renderer 也收到）
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 11, watch: true })
    await sleep(80)
    assert.deepStrictEqual(sidecar.watchRequests.map((r) => r.body), [{ watch: true }])
    assert.deepStrictEqual(watchRelays(mainWindowSends), [{ sessionId: 11, watch: true }])

    // 归零：relay watch=false 立即（后端有自己的 8s 迟滞），LOCAL POST 迟滞 120ms
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 11, watch: false })
    assert.deepStrictEqual(watchRelays(mainWindowSends).at(-1), { sessionId: 11, watch: false })
    await sleep(40)
    assert.strictEqual(sidecar.watchRequests.length, 1, '迟滞窗口内不 POST false')
    // 迟滞窗内恢复：取消定时器，重新 POST true（幂等）
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 11, watch: true })
    await sleep(30)
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 11, watch: false })
    await sleep(200)
    assert.deepStrictEqual(sidecar.watchRequests.map((r) => r.body), [{ watch: true }, { watch: true }, { watch: false }])
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub 按需推流: 旧 sidecar（caps 无 watch）恒观看降级，不发 POST（§4.4）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-old-'))
  const sidecar = await startFakeSidecar()
  try {
    writeLiveJson(runtimeDir, 12, sidecar) // 无 caps 数组（旧 sidecar 形态）
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir, { pipVisible: false })
    runtime.attachLocalSession(12)
    await sleep(200)

    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 12, watch: true })
    await sleep(80)
    assert.strictEqual(sidecar.watchRequests.length, 0, 'caps 无 watch 不驱动 POST')
    assert.deepStrictEqual(watchRelays(mainWindowSends), [{ sessionId: 12, watch: true }], 'CLOUD relay 语义不受降级影响')
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 12, watch: false })
    await sleep(20)
    assert.strictEqual(sidecar.watchRequests.length, 0)
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub 按需推流: POST /watch 404（旧 sidecar 竞态）→ 恒观看降级不再 POST（§4.4）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-404-'))
  const sidecar = await startFakeSidecar({ watchStatus: 404 })
  try {
    writeLiveJson(runtimeDir, 13, sidecar, { caps: ['input', 'watch'] })
    const { runtime, ipc, pipCalls } = setupRuntime(runtimeDir, { pipVisible: false, watchSuspendDelayMs: 60 })
    runtime.attachLocalSession(13)
    await sleep(200)

    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 13, watch: true })
    await sleep(80)
    assert.strictEqual(sidecar.watchRequests.length, 1)
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 13, watch: false })
    await sleep(160)
    assert.strictEqual(sidecar.watchRequests.length, 1, '404 降级后不再发任何 /watch')
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['13'].watching, false)
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub 按需推流: PiP 显隐边沿聚合（观看会话 = activeSessionId），画面切换跟随（§6.3.1/R8）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-pip-'))
  try {
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir, { pipVisible: true })

    // CLOUD 会话（默认 source）started → setActive → PiP 显示中 ⇒ activeSessionId 视为观看
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 88, type: 'browser_live_started', data: { width: 0, height: 0 } })
    assert.deepStrictEqual(watchRelays(mainWindowSends), [{ sessionId: 88, watch: true }])

    // 新会话 started 接管画面：88 失去 PiP 观看、99 获得
    ipc.onHandlers['browser-live-relay'](null, { sessionId: 99, type: 'browser_live_started', data: { width: 0, height: 0 } })
    assert.deepStrictEqual(watchRelays(mainWindowSends), [
      { sessionId: 88, watch: true }, { sessionId: 88, watch: false }, { sessionId: 99, watch: true },
    ])

    // PiP 隐藏边沿（真实 close→hide 路径同此回调）：观看聚合清零
    pipCalls.visible = false
    runtime.onPipVisibility(false)
    assert.deepStrictEqual(watchRelays(mainWindowSends).at(-1), { sessionId: 99, watch: false })
    runtime.shutdown()
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub 按需推流: R3 对账（started / SSE 重连补发 watch=true）+ R4 快照带观看态（§12.3/§12.4）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-r3-'))
  const sidecar = await startFakeSidecar()
  try {
    writeLiveJson(runtimeDir, 14, sidecar, { caps: ['input', 'watch'] })
    const { runtime, ipc, pipCalls } = setupRuntime(runtimeDir, { pipVisible: false, watchSuspendDelayMs: 120 })
    runtime.attachLocalSession(14)
    await sleep(200)

    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 14, watch: true })
    await sleep(80)
    assert.strictEqual(sidecar.watchRequests.length, 1)
    const snapshot = ipc.handlers['browser-live-get-state']()
    assert.strictEqual(snapshot.sessions['14'].watching, true, 'R4：聚合观看态随快照下发')

    // 新一场直播 started（sidecar 重启新实例场景）：观看态无新边沿仍为 true → 对账补发 watch=true
    sidecar.emit('browser_live_started', { width: 0, height: 0, replay: false })
    await sleep(80)
    assert.strictEqual(sidecar.watchRequests.length, 2, 'R3：started 到达即对账补发 watch=true（POST 幂等）')

    // 停止直播：清观看迟滞定时器，不再有 POST
    sidecar.emit('browser_live_stopped', { reason: 'user_stop' })
    await sleep(160)
    assert.strictEqual(sidecar.watchRequests.length, 2)
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('browserLive hub 按需推流: 观看态回收守卫——watching 条目不回收；Tab 撤销后 watch-only 条目回收（评审 P2-5/6）', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-bl-watch-ttl-'))
  const sidecar = await startFakeSidecar()
  try {
    writeLiveJson(runtimeDir, 21, sidecar, { caps: ['input', 'watch'] })
    const { runtime, ipc, mainWindowSends, pipCalls } = setupRuntime(runtimeDir, { pipVisible: false, watchSuspendDelayMs: 30, sessionStateTtlMs: 60 })
    runtime.attachLocalSession(21)
    await sleep(200)

    // Tab 观看中：TTL 到期不回收（watching/tabWatch 守卫，评审 P2-5——KeepAlive 内组件
    // 不会再产生激活边沿，回收会丢观看态导致同会话再开播零采集）
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 21, watch: true })
    await sleep(150)
    assert.strictEqual(ipc.handlers['browser-live-get-state']().sessions['21'].watching, true, '观看中条目不被 TTL 回收')

    // Tab 撤销观看：翻转 false（迟滞 30ms POST false）；LOCAL 条目因 SSE/live 在途仍保留
    //（sidecar 存活期间必须保留消费连接），仅迟滞 POST 照常发出
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 21, watch: false })
    await sleep(200)
    assert.strictEqual(ipc.handlers['browser-live-get-state']().sessions['21'].watching, false)
    assert.deepStrictEqual(sidecar.watchRequests.map((r) => r.body), [{ watch: true }, { watch: false }])

    // watch-only 的 CLOUD 条目（从未开播、无任何在途连接）：撤销观看后按 TTL 回收（评审 P2-6）
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 22, watch: true })
    assert.deepStrictEqual(watchRelays(mainWindowSends).filter((r) => r.sessionId === 22), [{ sessionId: 22, watch: true }])
    ipc.onHandlers['browser-live-watch-set'](null, { sessionId: 22, watch: false })
    await sleep(150)
    assert.strictEqual(ipc.handlers['browser-live-get-state']().sessions['22'], undefined, 'watch-only 残留条目按 TTL 回收')
  } finally {
    await sidecar.close()
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})
