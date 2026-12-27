'use strict'

/**
 * 会话深链契约（技术方案 2026-12-26 §4.1）：只认 `mao://tasks/{sessionId}`。
 *
 * 整串匹配，不认 query / hash / 用户信息 / 尾斜杠 / 多段 / 大小写变体。三端各有一份实现
 * （本模块、渲染层 desktop/src/utils/appDeepLink.ts、安卓 AppDeepLinkPlugin.java），
 * 必须用字面相同的一条正则；DEEP_LINK_SAMPLES 是三端共用的对照样例，Electron 与渲染层
 * 各自逐条断言，渲染层用例还把本模块 require 进来对拍，防止两份实现漂移。
 * 安卓侧没有单测基建，同一组样例进手动验收矩阵。
 */

// 与 desktop/src/utils/appDeepLink.ts、android/.../AppDeepLinkPlugin.java 字面相同
const DEEP_LINK_PATTERN = /^mao:\/\/tasks\/([1-9][0-9]{0,15})$/

/** 三端对照样例：sessionId 为 null 表示不命中 */
const DEEP_LINK_SAMPLES = Object.freeze([
  { raw: 'mao://tasks/1', sessionId: '1' },
  { raw: 'mao://tasks/123', sessionId: '123' },
  { raw: 'mao://tasks/9007199254740991', sessionId: '9007199254740991' },
  { raw: 'mao://tasks/123456789012345', sessionId: '123456789012345' },
  { raw: 'mao://return', sessionId: null },
  { raw: 'mao://tasks', sessionId: null },
  { raw: 'mao://tasks/', sessionId: null },
  { raw: 'mao://tasks/012', sessionId: null },
  { raw: 'mao://tasks/0', sessionId: null },
  { raw: 'mao://tasks/123/', sessionId: null },
  { raw: 'mao://tasks/123?x=1', sessionId: null },
  { raw: 'mao://tasks/123#top', sessionId: null },
  { raw: 'mao://tasks/1/2', sessionId: null },
  { raw: 'mao://user@tasks/1', sessionId: null },
  { raw: 'MAO://TASKS/1', sessionId: null },
  { raw: 'https://x/tasks/1', sessionId: null },
  { raw: '', sessionId: null },
])

/**
 * 解析深链，命中返回数字会话 id，否则 null。
 * 捕获组最长 16 位、不超过 2^53，Number.isSafeInteger 只是兜底。
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseAppDeepLink(raw) {
  if (typeof raw !== 'string') return null
  const match = DEEP_LINK_PATTERN.exec(raw)
  if (!match) return null
  const sessionId = Number(match[1])
  return Number.isSafeInteger(sessionId) ? sessionId : null
}

/**
 * 在启动参数里找深链，返回第一个命中契约的**原串**（再交给 queueDeepLink 解析）。
 * Electron 文档：argv 顺序不保证，且可能附带 Chromium 额外参数（如 --original-process-start-time），
 * 因此不做下标假设。非数组直接返回 null（second-instance 回调在部分环境不带 argv）。
 * @param {unknown} argv
 * @returns {string | null}
 */
function findDeepLinkInArgv(argv) {
  if (!Array.isArray(argv)) return null
  for (const item of argv) {
    if (typeof item === 'string' && DEEP_LINK_PATTERN.test(item)) return item
  }
  return null
}

module.exports = { DEEP_LINK_PATTERN, DEEP_LINK_SAMPLES, parseAppDeepLink, findDeepLinkInArgv }
