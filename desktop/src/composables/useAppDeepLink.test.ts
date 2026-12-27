// @vitest-environment jsdom
/**
 * 会话深链的渲染层处理（技术方案 2026-12-26 §4.4）。
 *
 * 锁住评审确认的几条约束：
 *   - 未登录必须直接推路由（守卫转登录带回跳），不能走 navigateToSession（它未登录时只提示不进登录页）；
 *   - 已登录走 navigateToSession，与托盘同口径；
 *   - 已收到、未落地的深链落 sessionStorage，导航有结果后清除（整页重载后由新页面补做）；
 *   - 画中画窗（/pip）不初始化；旧安装包 / 旧 APK 按接口存在性探测，整体空转。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const push = vi.fn()
  // 渲染层实际拿到的 router 替身：push 与 currentRoute 都是可控的
  const router = { push, currentRoute: { value: { name: 'Task', path: '/', fullPath: '/' } } }
  return {
    push,
    router,
    getToken: vi.fn<() => string | null>(() => 'token'),
    navigateToSession: vi.fn(),
    isAndroidCapacitor: vi.fn(() => false),
  }
})

vi.mock('../router', () => ({ default: mocks.router }))
vi.mock('../utils/auth-storage', () => ({ getToken: mocks.getToken }))
vi.mock('../utils/navigateToSession', () => ({ navigateToSession: mocks.navigateToSession }))
vi.mock('../utils/capacitor', () => ({ isAndroidCapacitor: mocks.isAndroidCapacitor }))

import { initAppDeepLink, openSessionFromDeepLink, resetAppDeepLinkForTest } from './useAppDeepLink'

const PENDING_KEY = 'mao-pending-open-session'

function pending(): { sessionId: string; at: number } | null {
  const raw = sessionStorage.getItem(PENDING_KEY)
  return raw ? JSON.parse(raw) : null
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

beforeEach(() => {
  resetAppDeepLinkForTest()
  sessionStorage.clear()
  delete (window as any).electronAPI
  delete (window as any).Capacitor
  window.history.replaceState({}, '', '/')
  mocks.push.mockReset().mockResolvedValue(undefined)
  mocks.getToken.mockReset().mockReturnValue('token')
  mocks.navigateToSession.mockReset().mockResolvedValue(true)
  mocks.isAndroidCapacitor.mockReset().mockReturnValue(false)
})

describe('openSessionFromDeepLink', () => {
  it('未登录：直接推 /tasks/{id}，由守卫转登录带回跳；不走 navigateToSession', async () => {
    mocks.getToken.mockReturnValue(null)
    await openSessionFromDeepLink('123')
    expect(mocks.push).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledWith('/tasks/123')
    expect(mocks.navigateToSession).not.toHaveBeenCalled()
    expect(pending()).toBeNull()
  })

  it('已登录：走 navigateToSession（边路任务 / 子代理回到根主会话并打开对应 Tab）', async () => {
    await openSessionFromDeepLink('123')
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.navigateToSession).toHaveBeenCalledTimes(1)
    expect(mocks.navigateToSession.mock.calls[0][0]).toBe(mocks.router)
    expect(mocks.navigateToSession.mock.calls[0][1]).toBe('123')
    expect(mocks.navigateToSession.mock.calls[0][2]).toEqual({
      missingMessage: '会话不存在、已删除，或不属于当前服务器',
    })
    expect(pending()).toBeNull()
  })

  it('导航在途时暂存已写入；页面若在此时整页重载，暂存留给新页面补做', async () => {
    let release: () => void = () => undefined
    mocks.navigateToSession.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const opening = openSessionFromDeepLink('456')
    await flush()
    expect(pending()?.sessionId).toBe('456')
    release()
    await opening
    expect(pending()).toBeNull()
  })

  it('导航抛错时不向外冒泡，暂存照样清除', async () => {
    mocks.navigateToSession.mockRejectedValue(new Error('boom'))
    await expect(openSessionFromDeepLink('456')).resolves.toBeUndefined()
    expect(pending()).toBeNull()
  })

  it('非契约 id 什么都不做（数字会先转成字符串，123 这类合法 id 不在此列）', async () => {
    for (const bad of [null, undefined, '', '0', '012', 'abc', '1/2', {}, 'mao://tasks/1']) {
      await openSessionFromDeepLink(bad)
    }
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.navigateToSession).not.toHaveBeenCalled()
    expect(sessionStorage.length).toBe(0)
  })
})

describe('initAppDeepLink · Electron', () => {
  it('新安装包：先注册推送再拉取暂存，两条路都能打开会话', async () => {
    // 监听回调在闭包里赋值，用对象承载以免 TS 把变量收窄成 never
    const sink: { pushed: ((data: { sessionId: string }) => void) | null } = { pushed: null }
    const order: string[] = []
    ;(window as any).electronAPI = {
      onAppOpenSession: (cb: (data: { sessionId: string }) => void) => {
        order.push('listen')
        sink.pushed = cb
        return () => undefined
      },
      takePendingOpen: vi.fn(async () => {
        order.push('take')
        return { sessionId: '5' }
      }),
    }
    initAppDeepLink()
    expect(order).toEqual(['listen', 'take'])
    await flush()
    expect(mocks.navigateToSession).toHaveBeenCalledWith(mocks.router, '5', expect.anything())
    sink.pushed?.({ sessionId: '6' })
    await flush()
    expect(mocks.navigateToSession).toHaveBeenLastCalledWith(mocks.router, '6', expect.anything())
  })

  it('旧安装包（没有这两个桥接方法）：空转、不抛异常', () => {
    ;(window as any).electronAPI = { getAppVersion: () => Promise.resolve('0.0.1') }
    expect(() => initAppDeepLink()).not.toThrow()
  })

  it('画中画窗（/pip）不初始化：不注册、不拉取', () => {
    const onAppOpenSession = vi.fn()
    const takePendingOpen = vi.fn()
    ;(window as any).electronAPI = { onAppOpenSession, takePendingOpen }
    window.history.replaceState({}, '', '/pip')
    initAppDeepLink()
    expect(onAppOpenSession).not.toHaveBeenCalled()
    expect(takePendingOpen).not.toHaveBeenCalled()
  })
})

describe('initAppDeepLink · 安卓', () => {
  it('新 APK：只注册 openSession 监听（早到的链接由 Bridge 保留并在注册时补发）', async () => {
    const sink: { listener: ((data: { sessionId?: string }) => void) | null } = { listener: null }
    const addListener = vi.fn((_name: string, cb: (data: { sessionId?: string }) => void) => {
      sink.listener = cb
      return { remove: () => undefined } // 壳内同步返回 { remove }（非 Promise）
    })
    ;(window as any).Capacitor = { Plugins: { AppDeepLink: { addListener } } }
    mocks.isAndroidCapacitor.mockReturnValue(true)
    initAppDeepLink()
    expect(addListener).toHaveBeenCalledWith('openSession', expect.any(Function))
    sink.listener?.({ sessionId: '9' })
    await flush()
    expect(mocks.navigateToSession).toHaveBeenCalledWith(mocks.router, '9', expect.anything())
  })

  it('旧 APK（没有 AppDeepLink 插件）：空转、不抛异常', () => {
    ;(window as any).Capacitor = { Plugins: {} }
    mocks.isAndroidCapacitor.mockReturnValue(true)
    expect(() => initAppDeepLink()).not.toThrow()
  })
})

describe('initAppDeepLink · 启动时补做', () => {
  it('存在未过期的暂存：补做一次', async () => {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ sessionId: '77', at: Date.now() - 1000 }))
    initAppDeepLink()
    await flush()
    expect(mocks.navigateToSession).toHaveBeenCalledTimes(1)
    expect(mocks.navigateToSession.mock.calls[0][1]).toBe('77')
    expect(pending()).toBeNull()
  })

  it('过期 / 非法的暂存：丢弃且不打开', async () => {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ sessionId: '77', at: Date.now() - 11 * 60 * 1000 }))
    initAppDeepLink()
    await flush()
    expect(mocks.navigateToSession).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()

    resetAppDeepLinkForTest()
    sessionStorage.setItem(PENDING_KEY, '{not json')
    initAppDeepLink()
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ sessionId: 'abc', at: Date.now() }))
    resetAppDeepLinkForTest()
    initAppDeepLink()
    expect(mocks.navigateToSession).not.toHaveBeenCalled()
  })

  it('幂等：重复调用不重复注册', () => {
    const onAppOpenSession = vi.fn(() => () => undefined)
    ;(window as any).electronAPI = { onAppOpenSession, takePendingOpen: vi.fn(async () => null) }
    initAppDeepLink()
    initAppDeepLink()
    expect(onAppOpenSession).toHaveBeenCalledTimes(1)
  })
})
