/**
 * 会话深链契约（技术方案 2026-12-26 §4.1）：只认 `mao://tasks/{sessionId}`。
 *
 * 整串匹配，不认 query / hash / 用户信息 / 尾斜杠 / 多段 / 大小写变体。三端各有一份实现
 * （本文件、electron/appDeepLink.cjs、安卓 AppDeepLinkPlugin.java），必须用字面相同的一条正则；
 * 对照样例以 Electron 模块的 DEEP_LINK_SAMPLES 为准，本目录的用例把两份实现逐条对拍。
 */

// 与 electron/appDeepLink.cjs、android/.../AppDeepLinkPlugin.java 字面相同（用例断言 source 一致）
export const DEEP_LINK_PATTERN = /^mao:\/\/tasks\/([1-9][0-9]{0,15})$/

/**
 * 解析深链，命中返回数字会话 id 字符串，否则 null。
 * 跳转路径由数字串拼出，不存在注入面；捕获组最长 16 位、不超过 2^53，Number.isSafeInteger 只是兜底。
 */
export function parseAppDeepLink(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const match = DEEP_LINK_PATTERN.exec(raw)
  if (!match) return null
  return Number.isSafeInteger(Number(match[1])) ? match[1] : null
}
