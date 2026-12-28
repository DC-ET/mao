import { describe, expect, it } from 'vitest'
import {
  MAX_CUSTOM_DAYS,
  customRangeFromQuery,
  isValidYmd,
  periodDays,
  periodFromQueryValue,
} from './views/analytics/composables/useAnalyticsPeriod'

/**
 * 2026-12-28 逻辑评审回归用例（管理后台用量分析自定义周期）：
 * isValidYmd 原先仅靠 Date.parse 判合法，V8 会把 2026-02-30 归一化为 2026-03-02 而非 NaN，
 * 非法日历日被接受，随后 periodDays 算出 0 天、查询带着非法日期发给后端；
 * 修复后按 UTC 回读年月日校验真实日历日。
 */
const THU = '2026-10-29'

describe('isValidYmd：日历上不存在的日期必须拒绝', () => {
  // 2026-12-28 已修复：真实日历日校验，保留为回归用例。
  it('2026-02-30 不是合法日期', () => {
    expect(isValidYmd('2026-02-30')).toBe(false)
  })

  it('2025-02-29（平年）不是合法日期', () => {
    expect(isValidYmd('2025-02-29')).toBe(false)
  })

  it('2026-02-28 正常通过', () => {
    expect(isValidYmd('2026-02-28')).toBe(true)
  })
})

describe('非法日历日不得进入自定义区间', () => {
  it('customRangeFromQuery 对 2026-02-30 回落默认 7 天区间', () => {
    expect(customRangeFromQuery('2026-02-30', '2026-03-01', THU)).toEqual({
      start: '2026-10-23',
      end: '2026-10-29',
    })
  })

  it('periodFromQueryValue 对 2026-02-30 回落 today', () => {
    expect(periodFromQueryValue('custom', '2026-02-30', '2026-03-01')).toBe('today')
  })

  it('periodDays 对非法自定义区间按最长窗口兜底', () => {
    expect(periodDays('custom', { start: '2026-02-30', end: '2026-03-01' }, THU)).toBe(MAX_CUSTOM_DAYS)
  })
})
