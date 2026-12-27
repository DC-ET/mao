'use strict'

/**
 * 会话深链（技术方案 2026-12-26）主进程用例：契约解析 + main.cjs 三个入口与暂存握手。
 *
 * 握手的几条约束都来自评审确认的问题，这里逐条锁死：
 *   1. 就绪标记只在「主框架 + 产生新文档」的导航上复位（isSameDocument），pushState 不复位；
 *   2. 取暂存只认主窗 webContents（同一 preload 还挂在画中画窗 / 服务器选择页上）；
 *   3. second-instance 不带 argv 时不得抛异常（既有用例的调用形态）；
 *   4. 协议只在打包态注册（或显式 MAO_DEV_REGISTER_PROTOCOL=1）。
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('./mainShellHarness.cjs')
const { DEEP_LINK_SAMPLES, parseAppDeepLink, findDeepLinkInArgv } = require('./appDeepLink.cjs')

const CHANNEL = 'app-open-session'
const pushed = (h) => h.state.sent.filter((s) => s.channel === CHANNEL)

// ─── 契约解析 ───

test('parseAppDeepLink：三端对照样例全表（与渲染层、安卓共用）', () => {
  for (const { raw, sessionId } of DEEP_LINK_SAMPLES) {
    assert.equal(
      parseAppDeepLink(raw),
      sessionId == null ? null : Number(sessionId),
      `样例 ${JSON.stringify(raw)}`,
    )
  }
})

test('parseAppDeepLink：非字符串与超出契约长度的输入不命中', () => {
  for (const raw of [null, undefined, 123, {}, ['mao://tasks/1'], Symbol('x')]) {
    assert.equal(parseAppDeepLink(raw), null)
  }
  // 16 位仍可能落在安全整数内（合法），17 位被长度上限直接挡住
  assert.equal(parseAppDeepLink('mao://tasks/1234567890123456'), 1234567890123456)
  assert.equal(parseAppDeepLink('mao://tasks/12345678901234567'), null)
})

test('findDeepLinkInArgv：不做下标假设、返回第一个命中的原串；非数组返回 null', () => {
  assert.equal(findDeepLinkInArgv(undefined), null)
  assert.equal(findDeepLinkInArgv(null), null)
  assert.equal(findDeepLinkInArgv('mao://tasks/1'), null)
  assert.equal(findDeepLinkInArgv([]), null)
  assert.equal(findDeepLinkInArgv(['Mao.exe', 123, null]), null)
  assert.equal(
    findDeepLinkInArgv(['Mao.exe', '--original-process-start-time=1735000000000', 'mao://return', 'mao://tasks/456']),
    'mao://tasks/456',
  )
  // Chromium 会往 argv 里追加参数，深链不一定在第二个位置
  assert.equal(findDeepLinkInArgv(['Mao.exe', '--allow-file-access-from-files', 'mao://tasks/1', 'mao://tasks/2']), 'mao://tasks/1')
  // 必须返回原串而不是解析结果：queueDeepLink 内部会对入参再做一次契约解析
  assert.equal(parseAppDeepLink(findDeepLinkInArgv(['Mao.exe', 'mao://tasks/456'])), 456)
})

// ─── 冷启动 / 热启动 ───

test('冷启动：协议链接在启动参数里，渲染层首次拉取取回，再拉为空', async () => {
  const h = await loadMain({ platform: 'win32', argv: ['C:\\Apps\\Mao.exe', 'mao://tasks/123'] })
  assert.equal(pushed(h).length, 0, '未握手前不得推送')
  assert.deepEqual(await h.invokeFromMain('desktop-take-pending-open'), { sessionId: '123' })
  assert.equal(await h.invokeFromMain('desktop-take-pending-open'), null)
})

test('热启动：已握手时 second-instance 立即推送并唤起窗口', async () => {
  const h = await loadMain({})
  await h.invokeFromMain('desktop-take-pending-open') // 握手（无暂存）
  h.win().hide()
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/456'])
  assert.equal(h.win().isVisible(), true)
  assert.equal(h.win().isFocused(), true)
  assert.equal(pushed(h).length, 1)
  assert.deepEqual(pushed(h)[0].data, { sessionId: '456' })
})

test('热启动：未握手时 second-instance 只唤起窗口、不推送，等渲染层来拉', async () => {
  const h = await loadMain({})
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/789'])
  assert.equal(pushed(h).length, 0)
  assert.deepEqual(await h.invokeFromMain('desktop-take-pending-open'), { sessionId: '789' })
})

test('回归：second-instance 不带 argv 时不抛异常、不产生推送', async () => {
  const pending = await loadMain({ holdReady: true })
  assert.doesNotThrow(() => pending.emitApp('second-instance'))
  assert.equal(pending.windows().length, 0, '未 ready 时不应创建窗口')

  const ready = await loadMain({})
  await ready.invokeFromMain('desktop-take-pending-open')
  assert.doesNotThrow(() => ready.emitApp('second-instance'))
  assert.equal(pushed(ready).length, 0)
})

test('握手后先到两条深链：后到覆盖先到，各推送一次', async () => {
  const h = await loadMain({})
  await h.invokeFromMain('desktop-take-pending-open')
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/1'])
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/2'])
  assert.deepEqual(pushed(h).map((s) => s.data.sessionId), ['1', '2'])
})

// ─── 就绪复位 ───

test('主框架产生新文档的导航复位就绪：其后先暂存，不向加载中的文档推送', async () => {
  const h = await loadMain({})
  await h.invokeFromMain('desktop-take-pending-open')
  h.win().emitWebContentsOn('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://x/' })
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/3'])
  assert.equal(pushed(h).length, 0, '整页重载间隙的推送会落进正在卸载的文档')
  assert.deepEqual(await h.invokeFromMain('desktop-take-pending-open'), { sessionId: '3' })
})

test('同文档导航（pushState）与子框架导航不复位就绪', async () => {
  const h = await loadMain({})
  await h.invokeFromMain('desktop-take-pending-open')
  // 打包态是 web history：路由内跳转同样触发 did-start-navigation，只是 isSameDocument=true
  h.win().emitWebContentsOn('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: 'https://x/tasks/9' })
  h.win().emitWebContentsOn('did-start-navigation', { isMainFrame: false, isSameDocument: false, url: 'https://x/ad' })
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/4'])
  assert.deepEqual(pushed(h).map((s) => s.data.sessionId), ['4'])
})

test('窗口销毁后复位就绪：重建的新窗口要重新握手', async () => {
  const h = await loadMain({ prefs: { closeToTray: 'quit' } })
  await h.invokeFromMain('desktop-take-pending-open')
  h.win().close() // 退出模式：窗口真正销毁
  assert.equal(h.windows().filter((w) => !w.isDestroyed()).length, 0)
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/5'])
  assert.equal(h.windows().filter((w) => !w.isDestroyed()).length, 1, 'second-instance 重建窗口')
  assert.equal(pushed(h).length, 0, '旧文档已销毁，不得把链接推进新窗口加载中的文档')
  assert.deepEqual(await h.invokeFromMain('desktop-take-pending-open'), { sessionId: '5' })
})

// ─── 来源校验 ───

test('非主窗拉取被拒：不取走暂存、也不替它置就绪', async () => {
  const h = await loadMain({ platform: 'win32', argv: ['Mao.exe', 'mao://tasks/123'] })
  // 画中画窗 / 服务器选择页：sender 不是主窗 webContents
  assert.equal(await h.state.ipcHandlers['desktop-take-pending-open']({ sender: { id: 999 } }), null)
  assert.equal(await h.invoke('desktop-take-pending-open'), null, '无来源（event 为空）同样拒绝')
  // 就绪标记未被置位：随后的热启动链接仍等待主窗来拉
  h.emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/124'])
  assert.equal(pushed(h).length, 0)
  assert.deepEqual(await h.invokeFromMain('desktop-take-pending-open'), { sessionId: '124' }, '主窗仍能取到暂存')
})

// ─── macOS open-url ───

test('macOS：open-url 早于 app ready 到达不抛异常、不建窗；ready 后由渲染层拉取', async () => {
  const h = await loadMain({ platform: 'darwin', holdReady: true })
  assert.doesNotThrow(() => h.emitApp('open-url', {}, 'mao://tasks/1'))
  assert.equal(h.windows().length, 0)
})

test('macOS：已握手时 open-url 推送并唤起；非契约链接只是把窗口带到前台', async () => {
  const h = await loadMain({ platform: 'darwin' })
  h.win().hide()
  await h.invokeFromMain('desktop-take-pending-open')
  h.emitApp('open-url', {}, 'mao://return')
  assert.equal(pushed(h).length, 0)
  assert.equal(h.win().isVisible(), true, '与现状一致：非契约链接只还原窗口')
  h.emitApp('open-url', {}, 'mao://tasks/7')
  assert.deepEqual(pushed(h).map((s) => s.data.sessionId), ['7'])
})

// ─── 非契约输入 ───

test('非契约链接在三个入口均无副作用', async () => {
  const cold = await loadMain({ platform: 'win32', argv: ['Mao.exe', 'mao://return'] })
  assert.equal(await cold.invokeFromMain('desktop-take-pending-open'), null)

  const warm = await loadMain({ platform: 'darwin' })
  await warm.invokeFromMain('desktop-take-pending-open')
  for (const raw of ['mao://return', 'https://x/tasks/1', 'mao://tasks/123/', 'MAO://TASKS/1', '', undefined]) {
    warm.emitApp('second-instance', {}, ['Mao.exe', raw])
    warm.emitApp('open-url', {}, raw)
  }
  assert.equal(pushed(warm).length, 0)
  assert.equal(await warm.invokeFromMain('desktop-take-pending-open'), null)
})

// ─── 协议注册 ───

test('协议注册：仅打包态注册；开发模式默认不抢占系统协议', async () => {
  const dev = await loadMain({})
  assert.deepEqual(dev.state.defaultProtocolClients, [])

  // packaged 会让 whenReady 里 3 秒后的自动更新检查一起排队：把这一档定时器短路，不拖慢套件
  const realSetTimeout = global.setTimeout
  global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 3000 ? 0 : ms, ...rest)
  let packaged
  try {
    packaged = await loadMain({ packaged: true })
  } finally {
    global.setTimeout = realSetTimeout
  }
  assert.deepEqual(packaged.state.defaultProtocolClients, [{ protocol: 'mao', exePath: null, args: null }])
  await packaged.tick()
})

test('协议注册：开发联调开关下带上应用路径（裸 electron.exe 唤起后起不来应用）', async () => {
  process.env.MAO_DEV_REGISTER_PROTOCOL = '1'
  let h
  try {
    h = await loadMain({ appPath: '/dev/app' })
  } finally {
    delete process.env.MAO_DEV_REGISTER_PROTOCOL
  }
  assert.deepEqual(h.state.defaultProtocolClients, [{
    protocol: 'mao',
    exePath: process.execPath,
    args: ['/dev/app'],
  }])
})
