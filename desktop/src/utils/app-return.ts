/**
 * 飞书 OAuth 授权在外部系统浏览器完成后，回调页把 Mao 安卓壳拉回前台用的 deep link。
 * 登录本身由 App 内登录页轮询完成，这个链接只负责把任务带回前台
 * （MainActivity singleTask，VIEW intent 经 onNewIntent 复用现有实例）。
 * AndroidManifest 的 intent-filter 只声明 mao scheme，任意 mao:// 路径都命中；
 * 壳只解析 mao://tasks/{sessionId}（见 composables/useAppDeepLink.ts），mao://return 不在其中。
 */
export const APP_RETURN_DEEP_LINK = 'mao://return'

/**
 * 是否运行在安卓系统浏览器。授权回调页据此决定：
 * 安卓 → 登录成功后停在「返回 App」提示卡片（外部浏览器标签页关不掉自己）；
 * 桌面 → 维持原有 window.close() + 页内跳转的弹窗回收逻辑。
 */
export function isAndroidBrowser(userAgent: string = navigator.userAgent): boolean {
  return /Android/i.test(userAgent)
}
