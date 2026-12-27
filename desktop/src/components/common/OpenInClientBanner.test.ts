// @vitest-environment jsdom
/**
 * 「在客户端中打开」提示条组件（技术方案 2026-12-26 §4.6）。
 *
 * 覆盖：渲染条件的逐分支、点击后的三种结局（失焦 → 收起 / 隐藏 → 收起 / 3 秒超时 → 失败态）、
 * 「不再提示」的永久关闭、被安卓 fallback 带回本页后的失败态还原、切换会话复位。
 * 唤起动作经 launchOpenInClient 替身，jsdom 不能真正导航。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'

const mocks = vi.hoisted(() => ({
  route: null as unknown,
  clientKind: vi.fn(() => 'browser'),
  detectClientPlatform: vi.fn((): string | null => 'win'),
  isAndroidBrowser: vi.fn(() => false),
  getToken: vi.fn((): string | null => 'token'),
  launch: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRoute: () => mocks.route }))
vi.mock('../../utils/platform', () => ({ clientKind: mocks.clientKind }))
vi.mock('../../utils/client-download', () => ({ detectClientPlatform: mocks.detectClientPlatform }))
vi.mock('../../utils/app-return', () => ({ isAndroidBrowser: mocks.isAndroidBrowser }))
vi.mock('../../utils/auth-storage', () => ({ getToken: mocks.getToken }))
vi.mock('../../utils/openInClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/openInClient')>()),
  launchOpenInClient: mocks.launch,
}))

import OpenInClientBanner from './OpenInClientBanner.vue'

const DISMISS_KEY = 'aw-open-in-client-dismissed'
const ATTEMPT_KEY = 'aw-open-in-client-attempt'
const failureText = '未检测到客户端响应'

let app: ReturnType<typeof createApp> | null = null
let host: HTMLDivElement | null = null

async function mount(): Promise<HTMLElement> {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({ render: () => h(OpenInClientBanner) })
  app.mount(host)
  await nextTick()
  return host
}

function unmount(): void {
  app?.unmount()
  app = null
  host?.remove()
  host = null
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(host?.querySelectorAll('button') ?? []).find((b) => b.textContent?.trim() === text)
}

async function click(el: Element | undefined | null): Promise<void> {
  ;(el as HTMLElement).click()
  await nextTick()
}

describe('OpenInClientBanner', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    mocks.route = reactive({ name: 'Task', params: { sessionId: '123' } })
    mocks.clientKind.mockReset().mockReturnValue('browser')
    mocks.detectClientPlatform.mockReset().mockReturnValue('win')
    mocks.isAndroidBrowser.mockReset().mockReturnValue(false)
    mocks.getToken.mockReset().mockReturnValue('token')
    mocks.launch.mockReset()
    vi.useFakeTimers()
  })

  afterEach(() => {
    unmount()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    vi.useRealTimers()
  })

  it('Windows / macOS 浏览器的已登录任务页：渲染提示与「在客户端中打开」', async () => {
    const el = await mount()
    expect(el.textContent).toContain('已安装 Mao 客户端？')
    expect(button('在客户端中打开')).toBeTruthy()
    expect(el.querySelector('.open-in-client-banner')?.getAttribute('role')).toBe('status')
    // 无可见文本的图标按钮必须带可访问名称（规范：与按钮实际行为一致）
    const close = el.querySelector('.open-in-client-close')
    expect(close?.getAttribute('aria-label')).toBe('关闭提示')
    expect(close?.getAttribute('title')).toBe('关闭提示')

    unmount()
    mocks.detectClientPlatform.mockReturnValue('mac')
    expect((await mount()).textContent).toContain('在客户端中打开')
  })

  it('Electron / 安卓壳内、未登录、非任务页、Linux、无法识别平台、已不再提示 → 不渲染', async () => {
    const cases: Array<() => void> = [
      () => mocks.clientKind.mockReturnValue('electron'),
      () => mocks.clientKind.mockReturnValue('android'),
      () => mocks.getToken.mockReturnValue(null),
      () => { mocks.route = reactive({ name: 'Home', params: {} }) },
      () => mocks.detectClientPlatform.mockReturnValue('linux'),
      () => mocks.detectClientPlatform.mockReturnValue(null),
      () => localStorage.setItem(DISMISS_KEY, '1'),
    ]
    for (const apply of cases) {
      apply()
      const el = await mount()
      expect(el.textContent, cases.indexOf(apply).toString()).toBe('')
      unmount()
      localStorage.clear()
    }
  })

  it('点击：唤起 mao://tasks/{id} 并记下尝试；页面失焦 → 收起、清记录、不写关闭记忆', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    expect(mocks.launch).toHaveBeenCalledTimes(1)
    expect(mocks.launch).toHaveBeenCalledWith('mao://tasks/123')
    expect(JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? '{}').sessionId).toBe('123')
    expect(button('正在打开…')).toBeTruthy()
    // 正在打开期间不重复触发
    await click(button('正在打开…'))
    expect(mocks.launch).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(el.textContent).toBe('')
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull()
    expect(localStorage.getItem(DISMISS_KEY)).toBeNull()
  })

  it('点击后页面转为隐藏同样视为已唤起', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(el.textContent).toBe('')
  })

  it('3 秒内页面未失焦 → 失败态并提供「不再提示」；记录清除、监听撤除', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    expect(el.textContent).not.toContain(failureText)
    await vi.advanceTimersByTimeAsync(3000)
    expect(el.textContent).toContain(failureText)
    expect(button('不再提示')).toBeTruthy()
    expect(button('在客户端中打开')).toBeFalsy()
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull()
    // 超时后监听已撤：再来的失焦不会把失败态当成「已唤起」收起
    window.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(el.textContent).toContain(failureText)
  })

  it('不到 3 秒不误报：客户端冷启动需要时间', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    await vi.advanceTimersByTimeAsync(2999)
    expect(el.textContent).not.toContain(failureText)
  })

  it('唤起动作抛错 → 失败态', async () => {
    mocks.launch.mockImplementation(() => { throw new Error('blocked') })
    const el = await mount()
    await click(button('在客户端中打开'))
    expect(el.textContent).toContain(failureText)
  })

  it('「不再提示」：写入永久关闭记忆，之后不再渲染', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    await vi.advanceTimersByTimeAsync(3000)
    await click(button('不再提示'))
    expect(localStorage.getItem(DISMISS_KEY)).toBe('1')
    expect(el.textContent).toBe('')
    unmount()
    expect((await mount()).textContent).toBe('')
  })

  it('关闭按钮只收起本次，不写关闭记忆', async () => {
    const el = await mount()
    await click(el.querySelector('.open-in-client-close'))
    expect(el.textContent).toBe('')
    expect(localStorage.getItem(DISMISS_KEY)).toBeNull()
    unmount()
    expect((await mount()).textContent).toContain('在客户端中打开')
  })

  it('被安卓 fallback 带回本页：挂载即失败态', async () => {
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ sessionId: '123', at: Date.now() - 2000 }))
    const el = await mount()
    expect(el.textContent).toContain(failureText)
    expect(button('不再提示')).toBeTruthy()
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull()
  })

  it('过期或别的会话留下的尝试记录：忽略并清除', async () => {
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ sessionId: '123', at: Date.now() - 60_000 }))
    expect((await mount()).textContent).not.toContain(failureText)
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull()
    unmount()

    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ sessionId: '999', at: Date.now() }))
    expect((await mount()).textContent).not.toContain(failureText)
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull()
    unmount()

    sessionStorage.setItem(ATTEMPT_KEY, '{bad json')
    expect((await mount()).textContent).not.toContain(failureText)
  })

  it('安卓浏览器：intent:// 限定包名并带回退到当前页', async () => {
    mocks.detectClientPlatform.mockReturnValue(null) // detectClientPlatform() 对安卓 UA 返回 null
    mocks.isAndroidBrowser.mockReturnValue(true)
    window.history.replaceState({}, '', '/tasks/123')
    await mount()
    await click(button('在客户端中打开'))
    const fallback = encodeURIComponent(window.location.href)
    expect(mocks.launch).toHaveBeenCalledWith(
      `intent://tasks/123#Intent;scheme=mao;package=cn.etarch.mao.app;S.browser_fallback_url=${fallback};end`,
    )
  })

  it('切换会话：失败态 / 收起态复位', async () => {
    const el = await mount()
    await click(button('在客户端中打开'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(el.textContent).toContain(failureText)
    ;(mocks.route as { params: { sessionId: string } }).params.sessionId = '456'
    await nextTick()
    expect(el.textContent).not.toContain(failureText)
    expect(button('在客户端中打开')).toBeTruthy()
  })

  it('卸载时撤除监听：卸载后的失焦不影响新实例', async () => {
    await mount()
    await click(button('在客户端中打开'))
    unmount()
    const el = await mount()
    window.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(el.textContent).toContain('在客户端中打开')
  })
})
