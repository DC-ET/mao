import { decodeBase64Utf8 } from './base64'

/**
 * JWT access token 的到期时间（epoch 毫秒）。
 *
 * 桌面端的 WS 只在连接首帧鉴权一次，服务端不会在连接存活期间重新校验 token；
 * 因此「token 什么时候过期」只在**重连**这一刻有意义。这里只做本地读表，不验签
 * （验签是服务端的事）：解析失败 / 非 JWT（如 MAO_TOKEN 这类不透明凭据）一律返回 null，
 * 调用方据此把判定权交回服务端，绝不因为读不出 exp 就臆断过期。
 */
export function getTokenExpiryMs(token: string | null | undefined): number | null {
  if (!token) return null
  const payload = token.split('.')[1]
  if (!payload) return null
  // JWT 用 base64url：先还原成 base64 并补齐 padding，再按 UTF-8 解码载荷
  const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const json = decodeBase64Utf8(padded)
  if (!json) return null
  try {
    const claims = JSON.parse(json) as { exp?: unknown }
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp * 1000 : null
  } catch {
    return null
  }
}

/**
 * token 已过期，或将在 leewayMs 内过期（默认提前 5 分钟）。
 * exp 不可读时返回 false：无法判定的凭据不预判，仍交给服务端裁决。
 */
export function isTokenExpiring(
  token: string | null | undefined,
  now = Date.now(),
  leewayMs = 5 * 60_000
): boolean {
  const expiry = getTokenExpiryMs(token)
  if (expiry === null) return false
  return expiry - now <= leewayMs
}
