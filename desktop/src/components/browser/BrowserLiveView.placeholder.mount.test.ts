// @vitest-environment jsdom
/**
 * 直播 Tab 占位文案（2026-11-30 会话 1351 反馈）：此前只要没有帧就一律显示
 * 「等待 Agent 打开浏览器…」，直播已开但暂无画面（页面未变化 / 采集刚恢复）时
 * 会误导用户以为 Agent 没打开浏览器。本用例挂载组件，覆盖三种占位分支：
 * - 直播中无帧 → 「直播已连接，等待画面…」
 * - 未开播 → 「等待 Agent 打开浏览器…」
 * - 已结束无帧 → 「直播已结束」
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import BrowserLiveView from './BrowserLiveView.vue'
import { useBrowserLiveStore, type BrowserLiveSessionState } from '../../stores/browserLive'

function liveState(overrides: Partial<BrowserLiveSessionState> = {}): BrowserLiveSessionState {
  return {
    isLive: false,
    pageUrl: '',
    width: 0,
    height: 0,
    cliSession: 'default',
    stoppedReason: null,
    lastSeq: 0,
    frame: null,
    frameMeta: null,
    lastFrameAt: 0,
    startedControl: false,
    manualQuality: false,
    ...overrides,
  }
}

async function mountWithState(
  state: BrowserLiveSessionState,
  opts: { lastPongAt?: number } = {},
): Promise<{ host: HTMLElement; errors: unknown[]; unmount: () => void }> {
  const pinia = createPinia()
  // 组件无 sessionId prop 时跟随 store.activeSessionId（与 CenterTabContainer 一致）
  const store = useBrowserLiveStore(pinia)
  // 连接健康（方案 C）：pong 提供者是模块级注入，测试按需给出时刻
  store.setPongAtProvider(opts.lastPongAt != null ? () => opts.lastPongAt! : null)
  store.sessions['11'] = state
  store.activeSessionId = 11
  const host = document.createElement('div')
  document.body.appendChild(host)
  const errors: unknown[] = []
  const app = createApp({ render: () => h(BrowserLiveView, { variant: 'tab' }) })
  app.use(pinia)
  app.use(ElementPlus)
  // 渲染期异常会被 Vue 吞进 console：显式收集，避免用例「看起来通过」
  app.config.errorHandler = (e) => { errors.push(e) }
  app.mount(host)
  await nextTick()
  await nextTick()
  return {
    host,
    errors,
    unmount: () => {
      app.unmount()
      host.remove()
    },
  }
}

describe('BrowserLiveView 占位文案（2026-11-30）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    // pong 提供者是模块级注入：每个用例从「无提供者」开始，避免串味
    setActivePinia(createPinia())
    useBrowserLiveStore().setPongAtProvider(null)
  })

  it('直播中但还没有帧：显示「直播已连接，等待画面…」，不再显示「等待 Agent 打开浏览器」', async () => {
    const { host, errors, unmount } = await mountWithState(liveState({ isLive: true, pageUrl: 'about:blank' }))
    expect(errors).toEqual([])
    expect(host.textContent).toContain('直播已连接，等待画面…')
    expect(host.textContent).not.toContain('等待 Agent 打开浏览器…')
    // 静态页无帧不再误报延迟（方案 C）：无 pong 提供者时不提示
    expect(host.textContent).not.toContain('画面延迟较高')
    expect(host.textContent).not.toContain('连接异常，画面可能已冻结')
    unmount()
  })

  it('WS pong 超时（方案 C）：显示「连接异常，画面可能已冻结」', async () => {
    const { host, errors, unmount } = await mountWithState(
      liveState({ isLive: true }),
      { lastPongAt: Date.now() - 13_000 },
    )
    expect(errors).toEqual([])
    expect(host.textContent).toContain('连接异常，画面可能已冻结')
    expect(host.textContent).not.toContain('画面延迟较高')
    unmount()
  })

  it('未开播（无直播态）：仍是「等待 Agent 打开浏览器…」', async () => {
    const { host, errors, unmount } = await mountWithState(liveState({ isLive: false }))
    expect(errors).toEqual([])
    expect(host.textContent).toContain('等待 Agent 打开浏览器…')
    expect(host.textContent).not.toContain('直播已连接，等待画面…')
    unmount()
  })

  it('直播已结束且无定格帧：显示「直播已结束」', async () => {
    const { host, errors, unmount } = await mountWithState(liveState({ isLive: false, stoppedReason: 'browser_exit' }))
    expect(errors).toEqual([])
    expect(host.textContent).toContain('直播已结束')
    expect(host.textContent).not.toContain('直播已连接，等待画面…')
    unmount()
  })
})
