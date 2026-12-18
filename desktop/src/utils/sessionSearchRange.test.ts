import { describe, expect, it } from 'vitest'
import { defaultSessionSearchRange, isValidSessionSearchRange } from './sessionSearchRange'

describe('sessionSearchRange', () => {
  it('defaults to the last 7 Shanghai calendar days, including today', () => {
    // 2026-12-01T02:00:00Z = 上海 2026-12-01 10:00
    expect(defaultSessionSearchRange(new Date('2026-12-01T02:00:00Z'))).toEqual(['2026-11-25', '2026-12-01'])
    // 跨月；UTC 16:30 已是上海次日 00:30
    expect(defaultSessionSearchRange(new Date('2026-12-01T16:30:00Z'))).toEqual(['2026-11-26', '2026-12-02'])
  })

  it('accepts arbitrary history up to 90 inclusive calendar days', () => {
    expect(isValidSessionSearchRange(['2020-01-01', '2020-01-07'])).toBe(true)
    expect(isValidSessionSearchRange(['2026-11-30', '2026-11-30'])).toBe(true)
    expect(isValidSessionSearchRange(['2026-12-01', '2026-12-07'])).toBe(true)
    expect(isValidSessionSearchRange(['2026-10-01', '2026-12-29'])).toBe(true)
  })

  it('rejects missing, malformed, reversed, and over-90-day ranges', () => {
    expect(isValidSessionSearchRange(null)).toBe(false)
    expect(isValidSessionSearchRange(['2026-02-30', '2026-03-01'])).toBe(false)
    expect(isValidSessionSearchRange(['2026-11-30', '2026-11-29'])).toBe(false)
    expect(isValidSessionSearchRange(['2026-10-01', '2026-12-30'])).toBe(false)
  })
})
