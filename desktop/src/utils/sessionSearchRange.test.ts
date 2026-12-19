import { describe, expect, it } from 'vitest'
import {
  defaultSessionSearchRange,
  isValidSessionSearchRange,
  presetSessionSearchRange,
  SESSION_SEARCH_PRESET_RANGES,
} from './sessionSearchRange'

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

  it('resolves preset ranges as Shanghai calendar windows ending today', () => {
    // 2026-12-01T02:00:00Z = 上海 2026-12-01 10:00
    const now = new Date('2026-12-01T02:00:00Z')
    expect(presetSessionSearchRange('today', now)).toEqual(['2026-12-01', '2026-12-01'])
    expect(presetSessionSearchRange('last3', now)).toEqual(['2026-11-29', '2026-12-01'])
    expect(presetSessionSearchRange('last7', now)).toEqual(['2026-11-25', '2026-12-01'])
    expect(presetSessionSearchRange('last30', now)).toEqual(['2026-11-02', '2026-12-01'])
    expect(presetSessionSearchRange('last90', now)).toEqual(['2026-09-03', '2026-12-01'])
  })

  it('resolves yesterday as its own window, independent of today', () => {
    // 跨月；UTC 16:30 已是上海次日 00:30，「昨日」= 上海今天的前一天
    const now = new Date('2026-12-01T16:30:00Z')
    expect(presetSessionSearchRange('yesterday', now)).toEqual(['2026-12-01', '2026-12-01'])
    const sameDay = new Date('2026-12-01T02:00:00Z')
    expect(presetSessionSearchRange('yesterday', sameDay)).toEqual(['2026-11-30', '2026-11-30'])
  })

  it('rejects unknown preset keys and validates all presets against the 90-day cap', () => {
    const now = new Date('2026-12-01T02:00:00Z')
    expect(presetSessionSearchRange('nope', now)).toBeNull()
    for (const preset of SESSION_SEARCH_PRESET_RANGES) {
      const range = presetSessionSearchRange(preset.key, now)
      expect(range).not.toBeNull()
      expect(isValidSessionSearchRange(range)).toBe(true)
    }
  })
})
