/**
 * 「在客户端中打开」提示条的纯函数（技术方案 2026-12-26 §4.6）：
 * 可见性判定逐分支 + 唤起地址构造（桌面 mao://、安卓 intent:// 带 fallback）。
 */
import { describe, expect, it } from 'vitest'
import { buildOpenInClientHref, resolveOpenInClientTarget } from './openInClient'
import type { OpenInClientInput } from './openInClient'

function input(overrides: Partial<OpenInClientInput> = {}): OpenInClientInput {
  return {
    clientKind: 'browser',
    loggedIn: true,
    routeName: 'Task',
    sessionId: '123',
    platform: 'win',
    androidBrowser: false,
    dismissed: false,
    ...overrides,
  }
}

describe('resolveOpenInClientTarget', () => {
  it('Windows / macOS 浏览器上的已登录任务页 → 桌面客户端', () => {
    expect(resolveOpenInClientTarget(input())).toEqual({ kind: 'desktop' })
    expect(resolveOpenInClientTarget(input({ platform: 'mac' }))).toEqual({ kind: 'desktop' })
  })

  it('Electron / 安卓壳内、未登录、非任务页、已「不再提示」 → 不渲染', () => {
    expect(resolveOpenInClientTarget(input({ clientKind: 'electron' }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ clientKind: 'android' }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ loggedIn: false }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ routeName: 'Home' }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ routeName: undefined }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ dismissed: true }))).toBeNull()
  })

  it('会话 id 不满足契约 → 不渲染（地址只由合法 id 拼出）', () => {
    for (const sessionId of ['', undefined, '0', '012', 'abc', '1/2', '123?x=1']) {
      expect(resolveOpenInClientTarget(input({ sessionId })), String(sessionId)).toBeNull()
    }
  })

  it('Linux 没有发布安装包、无法识别的平台 → 不渲染', () => {
    expect(resolveOpenInClientTarget(input({ platform: 'linux' }))).toBeNull()
    expect(resolveOpenInClientTarget(input({ platform: null }))).toBeNull()
  })

  it('安卓浏览器：detectClientPlatform() 返回 null，必须先判安卓', () => {
    expect(resolveOpenInClientTarget(input({ platform: null, androidBrowser: true }))).toEqual({ kind: 'android' })
    expect(resolveOpenInClientTarget(input({ platform: 'win', androidBrowser: true }))).toEqual({ kind: 'android' })
  })
})

describe('buildOpenInClientHref', () => {
  it('桌面：mao://tasks/{id}', () => {
    expect(buildOpenInClientHref({ kind: 'desktop', sessionId: '123', currentUrl: 'https://x.test/tasks/123' }))
      .toBe('mao://tasks/123')
  })

  it('安卓：intent:// 限定包名并带 S.browser_fallback_url（未装 App 时不至于停在错误页）', () => {
    const currentUrl = 'https://x.test/tasks/123?tab=a&b=1#x'
    const href = buildOpenInClientHref({ kind: 'android', sessionId: '123', currentUrl })
    expect(href).toBe(
      `intent://tasks/123#Intent;scheme=mao;package=cn.etarch.mao.app;S.browser_fallback_url=${encodeURIComponent(currentUrl)};end`,
    )
  })

  it('非法 id 拼不出地址（返回空串，调用方据此不导航）', () => {
    expect(buildOpenInClientHref({ kind: 'desktop', sessionId: 'abc', currentUrl: 'https://x.test/' })).toBe('')
    expect(buildOpenInClientHref({ kind: 'android', sessionId: '1/2', currentUrl: 'https://x.test/' })).toBe('')
  })
})
