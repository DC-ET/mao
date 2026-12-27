/**
 * 会话深链的渲染层处理（技术方案 2026-12-26 §4.4）。
 *
 * - Electron：主进程经专用通道 app-open-session 推送命中的 mao://tasks/{id}；推送在监听注册前
 *   到达会丢，所以先注册监听、再调一次 takePendingOpen 取回早到的链接。
 * - 安卓：AppDeepLink 插件的 openSession 事件；早于监听到达的链接由 Capacitor Bridge 保留，
 *   addListener 时补发，不需要单独的取暂存调用。旧 APK 没有该插件，整体空转。
 * - 画中画窗（/pip）与主窗共用 main.ts 与 preload，不参与深链。
 * - 已收到但尚未落到会话页的深链记入 sessionStorage：安卓回前台自愈 reload、前端版本更新
 *   reload 都可能抢在导航完成之前，新页面启动时补做一次。
 *
 * 全部静态 import：本模块随 main.ts 进 entry chunk，check-dynamic-imports.mjs 禁止跨 chunk
 * 动态 import entry，这里也没有按需加载的必要。
 */
import router from '../router'
import { getToken } from '../utils/auth-storage'
import { isAndroidCapacitor } from '../utils/capacitor'
import { parseAppDeepLink } from '../utils/appDeepLink'
import { navigateToSession } from '../utils/navigateToSession'
import { safeSessionGetItem, safeSessionRemoveItem, safeSessionSetItem } from '../utils/safe-storage'

/** 已收到、尚未落到会话页的深链（整页重载后补做）。带时间戳，过期视为陈旧 */
const PENDING_KEY = 'mao-pending-open-session'
const PENDING_TTL_MS = 10 * 60 * 1000

/** navigateToSession 的默认文案是「会话不存在或已删除」；深链不携带站点，多服务器下也可能是站错了 */
const MISSING_MESSAGE = '会话不存在、已删除，或不属于当前服务器'

interface PendingOpen {
  sessionId?: unknown
  at?: unknown
}

/** 读启动时应补做的深链；过期或非法时顺手清掉 */
function readPendingSessionId(): string | null {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(safeSessionGetItem(PENDING_KEY) ?? 'null')
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pending = parsed as PendingOpen
  const sessionId = parseAppDeepLink(`mao://tasks/${String(pending.sessionId ?? '')}`)
  if (sessionId == null) return null
  const age = Date.now() - Number(pending.at)
  if (!Number.isFinite(age) || age < 0 || age > PENDING_TTL_MS) {
    safeSessionRemoveItem(PENDING_KEY)
    return null
  }
  return sessionId
}

/**
 * 深链统一出口（推送、拉取、启动补做三条路都走这里）。
 * - 未登录：直接推路由，由守卫转登录并带回跳。navigateToSession 未登录时只会提示
 *   「会话不存在」而不进登录页，所以这里不能走它。
 * - 已登录：navigateToSession，与托盘同口径（边路任务 / 子代理回到根主会话并打开对应 Tab）。
 */
export async function openSessionFromDeepLink(sessionId: unknown): Promise<void> {
  const id = parseAppDeepLink(`mao://tasks/${String(sessionId ?? '')}`)
  if (id == null) return
  // 先落暂存再做任何异步的事：安卓回前台自愈 reload 可能抢在导航完成前
  safeSessionSetItem(PENDING_KEY, JSON.stringify({ sessionId: id, at: Date.now() }))
  try {
    if (!getToken()) {
      await router.push(`/tasks/${id}`).catch(() => undefined)
      return
    }
    await navigateToSession(router, id, { missingMessage: MISSING_MESSAGE })
  } catch {
    /* 导航异常不阻断：暂存照常清除，避免过期前每次刷新都重试并重复提示 */
  } finally {
    // 走到这里说明导航已有结果（成功 / 不存在 / 已被守卫接管为登录回跳），清除暂存。
    // 若中途页面被整页重载，finally 不会执行，暂存留给新页面补做
    safeSessionRemoveItem(PENDING_KEY)
  }
}

let initialized = false

/** main.ts 在 app.mount 之后调用一次 */
export function initAppDeepLink(): void {
  if (initialized) return
  initialized = true
  // 画中画窗（/pip）与主窗共用 main.ts 与 preload：不参与深链
  if (window.location.pathname === '/pip') return

  // 整页重载前已收到、但没落到会话页的深链：补做一次（Electron 与安卓共用）
  const pending = readPendingSessionId()
  if (pending != null) void openSessionFromDeepLink(pending)

  const api = window.electronAPI
  if (typeof api?.onAppOpenSession === 'function' && typeof api.takePendingOpen === 'function') {
    api.onAppOpenSession((data) => { void openSessionFromDeepLink(data?.sessionId) })
    // 先注册推送再拉取：两者之间到达的链接要么被推送、要么被取回，不会落在缝里
    void api.takePendingOpen()
      .then((result) => { if (result?.sessionId) return openSessionFromDeepLink(result.sessionId) })
      .catch(() => undefined)
    return
  }
  if (!isAndroidCapacitor()) return
  // @ts-ignore Capacitor 7 运行时注入；旧 APK 没有该插件
  const plugin = (window as any).Capacitor?.Plugins?.AppDeepLink
  if (typeof plugin?.addListener !== 'function') return
  try {
    // 壳内 addListener 同步返回 { remove }，与 TaskIndexPanel 的 BackNav 用法同口径
    void Promise.resolve(
      plugin.addListener('openSession', (data: { sessionId?: string }) => { void openSessionFromDeepLink(data?.sessionId) }),
    ).catch(() => undefined)
  } catch {
    /* 插件不可用时忽略 */
  }
}

/** 测试辅助：重置幂等标记。 */
export function resetAppDeepLinkForTest(): void {
  initialized = false
}
