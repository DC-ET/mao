import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_RANGE_DEFAULT,
  activityRangeParams,
  defaultCustomRange,
  isActivityRangeValue,
  isCustomRangeAllowedForKeyword,
  isKeywordDateDisabled,
  KEYWORD_ACTIVITY_MAX_DAYS,
  keywordActivityRangeHint,
  localDateYmd,
  shanghaiToday,
  shiftDate
} from './sessionActivityRange'

describe('session activity range', () => {
  it('defaults to the 7-day preset', () => {
    expect(ACTIVITY_RANGE_DEFAULT).toBe('7D')
    expect(activityRangeParams('1D', null)).toEqual({ range: '1D' })
    expect(activityRangeParams('3D', null)).toEqual({ range: '3D' })
    expect(activityRangeParams('7D', null)).toEqual({ range: '7D' })
    expect(activityRangeParams('30D', null)).toEqual({ range: '30D' })
    // 非法档位回落默认，避免地址栏拼错就把时间窗关掉
    expect(activityRangeParams('5Y', null)).toEqual({ range: '7D' })
    expect(isActivityRangeValue('1D')).toBe(true)
    expect(isActivityRangeValue('3D')).toBe(true)
    expect(isActivityRangeValue('90D')).toBe(true)
    expect(isActivityRangeValue('all')).toBe(false)
  })

  it('sends ALL to bypass the window', () => {
    expect(activityRangeParams('ALL', null)).toEqual({ range: 'ALL' })
  })

  it('sends explicit dates for the custom preset', () => {
    expect(activityRangeParams('CUSTOM', ['2026-11-01', '2026-11-06'])).toEqual({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-06'
    })
    // 未选日期时不发参数，由后端默认窗口兜底
    expect(activityRangeParams('CUSTOM', null)).toEqual({})
    expect(activityRangeParams('CUSTOM', ['', ''])).toEqual({})
  })

  it('requires complete custom dates and allows arbitrary history up to 90 inclusive days', () => {
    const now = new Date('2026-11-30T02:00:00Z')
    expect(KEYWORD_ACTIVITY_MAX_DAYS).toBe(90)
    expect(isCustomRangeAllowedForKeyword(null, now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['', ''], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', ''], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['', '2026-11-30'], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2020-01-01', '2020-01-07'], now)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2026-11-24', '2026-11-30'], now)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', '2026-11-30'], now)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2026-09-02', '2026-11-30'], now)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2020-01-01', '2020-03-31'], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', '2026-12-01'], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', '2026-11-01'], now)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-02-30', '2026-11-30'], now)).toBe(false)
  })

  it('follows a configured day cap instead of the default ninety days', () => {
    const now = new Date('2026-11-30T02:00:00Z')
    // 管理员调小到 30：91 天照旧拒绝，31 天也被拒绝，30 天通过
    expect(isCustomRangeAllowedForKeyword(['2026-10-31', '2026-11-30'], now, 30)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-11-01', '2026-11-30'], now, 30)).toBe(true)
    // 管理员调大到 180：91 天通过
    expect(isCustomRangeAllowedForKeyword(['2026-09-02', '2026-11-30'], now, 180)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2026-06-04', '2026-11-30'], now, 180)).toBe(true)
    expect(isCustomRangeAllowedForKeyword(['2026-06-03', '2026-11-30'], now, 180)).toBe(false)
    // 上限变化不影响「不晚于今天」「起止有序」两条
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', '2026-12-01'], now, 180)).toBe(false)
    expect(isCustomRangeAllowedForKeyword(['2026-11-30', '2026-11-01'], now, 180)).toBe(false)
  })

  it('renders the keyword range hint with the given day cap', () => {
    expect(keywordActivityRangeHint()).toContain('单次最多 90 个自然日')
    expect(keywordActivityRangeHint(180)).toContain('单次最多 180 个自然日')
    expect(keywordActivityRangeHint(180)).not.toContain('90')
  })

  it('computes the default custom range as the last 7 shanghai calendar days', () => {
    // 2026-11-06T02:00:00Z = 上海 2026-11-06 10:00
    expect(defaultCustomRange(new Date('2026-11-06T02:00:00Z'))).toEqual(['2026-10-31', '2026-11-06'])
    // 跨月与跨年
    expect(shiftDate('2026-11-01', -1)).toBe('2026-10-31')
    expect(shiftDate('2026-12-31', 1)).toBe('2027-01-01')
    // 上海日历日：UTC 16:30 已是次日 00:30
    expect(shanghaiToday(new Date('2026-11-06T16:30:00Z'))).toBe('2026-11-07')
  })

  it('formats calendar cells as local YYYY-MM-DD', () => {
    expect(localDateYmd(new Date(2026, 0, 5))).toBe('2026-01-05')
    expect(localDateYmd(new Date(2026, 11, 28))).toBe('2026-12-28')
  })

  it('only caps the span while picking the second endpoint and always blocks future dates', () => {
    const today = '2026-12-28'
    const date = (y: number, m: number, d: number) => new Date(y, m - 1, d)
    // 没在选区间：只禁未来日期，任意历史日期可点（已有完整区间时也能直接重选，不被旧区间锁死）
    expect(isKeywordDateDisabled(date(2026, 12, 29), { pendingStart: null, today })).toBe(true)
    expect(isKeywordDateDisabled(date(2026, 12, 28), { pendingStart: null, today })).toBe(false)
    expect(isKeywordDateDisabled(date(2020, 1, 1), { pendingStart: null, today })).toBe(false)
    // 已点第一个端点：前后 maxDays 个自然日内可选，超出禁用
    const start = '2026-11-10'
    expect(isKeywordDateDisabled(date(2026, 11, 4), { pendingStart: start, maxDays: 7, today })).toBe(false)
    expect(isKeywordDateDisabled(date(2026, 11, 3), { pendingStart: start, maxDays: 7, today })).toBe(true)
    expect(isKeywordDateDisabled(date(2026, 11, 16), { pendingStart: start, maxDays: 7, today })).toBe(false)
    expect(isKeywordDateDisabled(date(2026, 11, 17), { pendingStart: start, maxDays: 7, today })).toBe(true)
    // 未来日期即使落在跨度内也禁用
    expect(isKeywordDateDisabled(date(2026, 12, 29), { pendingStart: '2026-12-20', today })).toBe(true)
    // 默认上限 90 天（含首尾）：起点 2026-09-30 → 最早 07-03、最晚 12-28
    expect(isKeywordDateDisabled(date(2026, 7, 3), { pendingStart: '2026-09-30', today: '2027-03-01' })).toBe(false)
    expect(isKeywordDateDisabled(date(2026, 7, 2), { pendingStart: '2026-09-30', today: '2027-03-01' })).toBe(true)
    expect(isKeywordDateDisabled(date(2026, 12, 28), { pendingStart: '2026-09-30', today: '2027-03-01' })).toBe(false)
    expect(isKeywordDateDisabled(date(2026, 12, 29), { pendingStart: '2026-09-30', today: '2027-03-01' })).toBe(true)
    // maxDays=1：只有起点当天可选
    expect(isKeywordDateDisabled(date(2026, 11, 10), { pendingStart: start, maxDays: 1, today })).toBe(false)
    expect(isKeywordDateDisabled(date(2026, 11, 11), { pendingStart: start, maxDays: 1, today })).toBe(true)
  })
})
