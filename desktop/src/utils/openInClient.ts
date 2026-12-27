/**
 * 浏览器任务页「在客户端中打开」提示条的纯函数部分（技术方案 2026-12-26 §4.6）。
 * 可见性判定与唤起地址构造都不碰 DOM，便于逐分支覆盖；组件见 OpenInClientBanner.vue。
 */
import { parseAppDeepLink } from './appDeepLink'
import type { ClientPlatform } from './client-download'

export type OpenInClientKind = 'desktop' | 'android'

export interface OpenInClientTarget {
  kind: OpenInClientKind
}

export interface OpenInClientInput {
  /** 当前客户端形态：Electron / 安卓壳内不渲染 */
  clientKind: 'electron' | 'android' | 'browser'
  loggedIn: boolean
  routeName: unknown
  sessionId: unknown
  /** detectClientPlatform() 的结果：移动端与无法识别的平台为 null */
  platform: ClientPlatform | null
  androidBrowser: boolean
  dismissed: boolean
}

/** 安卓壳 applicationId（android/capacitor.config.json 的 appId）；intent:// 用它限定目标应用，避免弹出选择器 */
const ANDROID_PACKAGE = 'cn.etarch.mao.app'

export function resolveOpenInClientTarget(input: OpenInClientInput): OpenInClientTarget | null {
  if (input.clientKind !== 'browser') return null
  if (!input.loggedIn || input.dismissed || input.routeName !== 'Task') return null
  if (parseAppDeepLink(`mao://tasks/${String(input.sessionId ?? '')}`) == null) return null
  // detectClientPlatform() 对安卓 UA 一律返回 null，必须先判安卓浏览器
  if (input.androidBrowser) return { kind: 'android' }
  // Linux 没有发布安装包，不提示
  if (input.platform === 'win' || input.platform === 'mac') return { kind: 'desktop' }
  return null
}

/**
 * 唤起地址。安卓走 intent:// 并带 S.browser_fallback_url：未安装 App 时 Chrome 会把标签页带走，
 * 没有 fallback 就停在浏览器错误页，提示条的失败态在原页面上根本渲染不出来。
 * currentUrl 传当前页完整地址，被带回本页后由尝试记录还原失败态。
 */
export function buildOpenInClientHref(input: { kind: OpenInClientKind; sessionId: string; currentUrl: string }): string {
  const sessionId = parseAppDeepLink(`mao://tasks/${input.sessionId}`)
  if (sessionId == null) return ''
  if (input.kind === 'android') {
    const fallback = encodeURIComponent(input.currentUrl)
    return `intent://tasks/${sessionId}#Intent;scheme=mao;package=${ANDROID_PACKAGE};S.browser_fallback_url=${fallback};end`
  }
  return `mao://tasks/${sessionId}`
}

/**
 * 触发唤起：整页导航到协议地址。
 * 单独成函数是为了让组件用例能替身——jsdom 不能真正导航，而 Vue 函数型 prop 的默认值语义容易踩坑。
 */
export function launchOpenInClient(href: string): void {
  window.location.href = href
}
