import { describe, expect, it } from 'vitest'
import {
  defaultSessionSearchRange,
  isValidSessionSearchRange,
  presetSessionSearchRange,
  sessionSearchPresetRanges,
  SESSION_SEARCH_PRESET_RANGES,
} from './sessionSearchRange'

describe('sessionSearchRange', () => {
  it('defaults to the last 7 Shanghai calendar days, including today', () => {
    // 2026-12-01T02:00:00Z = 上海 2026-12-01 10:00
    expect(defaultSessionSearchRange(undefined, new Date('2026-12-01T02:00:00Z'))).toEqual(['2026-11-25', '2026-12-01'])
    // 跨月；UTC 16:30 已是上海次日 00:30
    expect(defaultSessionSearchRange(undefined, new Date('2026-12-01T16:30:00Z'))).toEqual(['2026-11-26', '2026-12-02'])
  })

  it('上限不足 7 天时默认区间收窄到上限档，保持合法', () => {
    expect(defaultSessionSearchRange(5, new Date('2026-12-01T02:00:00Z'))).toEqual(['2026-11-27', '2026-12-01'])
    expect(defaultSessionSearchRange(1, new Date('2026-12-01T02:00:00Z'))).toEqual(['2026-12-01', '2026-12-01'])
    const range = defaultSessionSearchRange(5, new Date('2026-12-01T02:00:00Z'))
    expect(isValidSessionSearchRange(range, 5)).toBe(true)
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

describe('sessionSearchRange 上限取自系统设置（技术方案 2026-12-20）', () => {
  it('校验与快捷档位跟随传入上限；缺省上限下与原行为一致', () => {
    // 91 天：缺省 90 上限不合法，放宽到 180 后合法
    expect(isValidSessionSearchRange(['2026-10-01', '2026-12-30'], 180)).toBe(true)
    // 收紧到 30：原本合法的 7 天区间仍合法，30 天以上不合法
    expect(isValidSessionSearchRange(['2026-12-01', '2026-12-07'], 30)).toBe(true)
    expect(isValidSessionSearchRange(['2026-10-01', '2026-12-29'], 30)).toBe(false)
    // 非法上限回落缺省
    expect(isValidSessionSearchRange(['2026-10-01', '2026-12-30'], 0)).toBe(false)
  })

  it('快捷档位：不高于上限的梯度档 + 上限档；上限正好落在梯度上时不重复', () => {
    expect(sessionSearchPresetRanges(90).map((item) => item.key)).toEqual(
      ['today', 'yesterday', 'last3', 'last7', 'last30', 'last90'],
    )
    expect(sessionSearchPresetRanges(180).map((item) => item.key)).toEqual(
      ['today', 'yesterday', 'last3', 'last7', 'last30', 'last90', 'last180'],
    )
    expect(sessionSearchPresetRanges(45).map((item) => [item.key, item.label])).toEqual([
      ['today', '今日'], ['yesterday', '昨日'], ['last3', '近 3 天'], ['last7', '近 7 天'],
      ['last30', '近 30 天'], ['last45', '近 45 天'],
    ])
    // 上限 1 天：「近 1 天」与「今日」是同一个窗口，不单列
    expect(sessionSearchPresetRanges(1).map((item) => item.key)).toEqual(['today', 'yesterday'])
    // 非法上限回落缺省
    expect(sessionSearchPresetRanges(Number.NaN)).toEqual([...SESSION_SEARCH_PRESET_RANGES])
  })

  it('超出当前上限的档位解析为 null', () => {
    const now = new Date('2026-12-01T02:00:00Z')
    expect(presetSessionSearchRange('last90', now, 45)).toBeNull()
    // 含今天共 45 个自然日：12-01 往前 44 天
    expect(presetSessionSearchRange('last45', now, 45)).toEqual(['2026-10-18', '2026-12-01'])
  })
})
