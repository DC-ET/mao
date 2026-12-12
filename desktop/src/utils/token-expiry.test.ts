import { describe, expect, it } from 'vitest'
import { getTokenExpiryMs, isTokenExpiring } from './token-expiry'
import { encodeBase64Utf8 } from './base64'

function makeJwt(claims: Record<string, unknown>): string {
  const encode = (value: Record<string, unknown>) =>
    encodeBase64Utf8(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.sig`
}

describe('token-expiry', () => {
  const now = 1_700_000_000_000

  it('从 base64url 载荷读出 exp（秒 → 毫秒）', () => {
    const token = makeJwt({ sub: '5', exp: now / 1000 + 3600 })
    expect(getTokenExpiryMs(token)).toBe((now + 3_600_000))
  })

  it('非 JWT / 无 exp / 空值一律返回 null，不臆断过期', () => {
    expect(getTokenExpiryMs('test-token')).toBeNull()
    expect(getTokenExpiryMs(makeJwt({ sub: '5' }))).toBeNull()
    expect(getTokenExpiryMs(null)).toBeNull()
    expect(getTokenExpiryMs('a.%%%.c')).toBeNull()
    expect(isTokenExpiring('test-token', now)).toBe(false)
  })

  it('过期与 5 分钟内即将过期都算需要换票，留足余量的不算', () => {
    expect(isTokenExpiring(makeJwt({ exp: Math.floor((now - 1000) / 1000) }), now)).toBe(true)
    expect(isTokenExpiring(makeJwt({ exp: Math.floor((now + 60_000) / 1000) }), now)).toBe(true)
    expect(isTokenExpiring(makeJwt({ exp: Math.floor((now + 30 * 60_000) / 1000) }), now)).toBe(false)
  })

  it('载荷里有非 ASCII 字段也能解析（UTF-8 解码，不因乱码抛错）', () => {
    const token = makeJwt({ username: '毛豆', exp: Math.floor((now + 60_000) / 1000) })
    expect(isTokenExpiring(token, now)).toBe(true)
  })
})
