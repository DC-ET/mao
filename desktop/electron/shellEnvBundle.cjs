'use strict'

/**
 * 会话 shell 环境包的桌面侧缓存（技术方案 2026-12-04-unified-local-shell-env）。
 *
 * 服务端随 `tool_execute` / 中继 `open` 帧下发 `SessionShellEnv`，桌面内嵌终端经
 * `shell_env_request` 按需拉取；本模块只管「按会话缓存 + token 绑定失效」，
 * env 合并与写入的纯逻辑在 `localShell.cjs`（与 mao-agent vendor 字节一致）。
 *
 * 失效口径：
 * - `isUsable` 判定 `expiresAt`（= MAO_TOKEN 的 exp），过期即弃；
 * - `invalidate(token)` 在登录态 / 服务器切换时调用：旧帐号的凭据包绝不复用；
 * - `scopeKey()` 把条目同时绑定到**站点**：sessionId 在各站点独立编号，只按 token
 *   绑定不足以区分「同一账号连 A 站」与「同一账号连 B 站」，同号会话会命中旧站点的
 *   凭据包。这条由缓存本身保证，不依赖调用方记得失效。
 */

const DEFAULT_MAX_ENTRIES = 32

function createSessionShellEnvCache({
  now = () => Date.now(),
  maxEntries = DEFAULT_MAX_ENTRIES,
  isUsable = () => true,
  /** 当前站点标识（main.cjs 传 getServerHostKey）；缺省视为单站点。 */
  scopeKey = () => '',
} = {}) {
  /** @type {Map<number, {bundle: object, token: string | null, scope: string}>} */
  let entries = new Map()
  let token = null

  function currentScope() {
    try {
      return String(scopeKey() || '')
    } catch {
      return ''
    }
  }

  function invalidate(nextToken) {
    entries = new Map()
    token = typeof nextToken === 'string' ? nextToken : null
  }

  function set(sessionId, bundle) {
    const id = Number(sessionId)
    if (!Number.isInteger(id) || id <= 0) return
    if (!isUsable(bundle, id, now())) {
      entries.delete(id)
      return
    }
    entries.set(id, { bundle, token, scope: currentScope() })
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest == null) break
      entries.delete(oldest)
    }
  }

  function get(sessionId) {
    const id = Number(sessionId)
    if (!Number.isInteger(id) || id <= 0) return null
    const entry = entries.get(id)
    if (!entry) return null
    // 登录态或站点已变：不返回旧身份的包（并顺手清掉）
    if (entry.token !== token || entry.scope !== currentScope()) {
      entries.delete(id)
      return null
    }
    if (!isUsable(entry.bundle, id, now())) {
      entries.delete(id)
      return null
    }
    return entry.bundle
  }

  function size() {
    return entries.size
  }

  return { set, get, invalidate, size }
}

module.exports = { createSessionShellEnvCache }
