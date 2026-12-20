import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../common/error-code.js';
import {
  buildSnippet,
  calendarDaysInclusive,
  DEFAULT_SESSION_SEARCH_LIMITS,
  escapeLike,
  isSearchTimeoutError,
  normalizeMessageScope,
  normalizeUserSearchParams,
  resolveActivityWindow,
  resolveRecentDaysWindow,
  resolveSessionSearchLimits,
  resolveUserSearchWindow,
  SESSION_SEARCH_LIMIT_RULES,
  sessionSearchLimitFieldByKey,
  shanghaiYmd,
  shiftCalendarDay,
  validateKeywordSearchWindow,
  validateSessionSearchLimitValue,
} from './message-search.js';

describe('user search parameters', () => {
  const range = { dateFrom: '2026-10-01', dateTo: '2026-10-07' };

  it.each([
    {},
    { dateFrom: '2026-10-01' },
    { dateTo: '2026-10-07' },
    { dateFrom: ' ', dateTo: '2026-10-07' },
    { dateFrom: '2026-10-01', dateTo: '' },
  ])('requires both explicit dates: %j', (input) => {
    expect(() => normalizeUserSearchParams(input)).toThrow(expect.objectContaining({ code: ErrorCode.PARAM_MISSING.code }));
  });

  it('accepts a single natural day, including both boundaries', () => {
    expect(normalizeUserSearchParams({ dateFrom: '2026-10-01', dateTo: '2026-10-01' })).toEqual({
      agentId: null,
      sessionType: null,
      dateFrom: '2026-10-01',
      dateTo: '2026-10-01',
    });
    expect(resolveUserSearchWindow('2026-10-01', '2026-10-01')).toEqual({
      from: '2026-10-01 00:00:00',
      toExclusive: '2026-10-02 00:00:00',
    });
  });

  it('accepts arbitrary historical ranges of exactly seven inclusive days', () => {
    expect(calendarDaysInclusive(range.dateFrom, range.dateTo)).toBe(7);
    expect(normalizeUserSearchParams(range)).toEqual({ agentId: null, sessionType: null, ...range });
    expect(resolveUserSearchWindow(range.dateFrom, range.dateTo)).toEqual({
      from: '2026-10-01 00:00:00',
      toExclusive: '2026-10-08 00:00:00',
    });
  });

  it('accepts a ninety-day inclusive range and rejects ninety-one days', () => {
    expect(calendarDaysInclusive('2026-10-01', '2026-12-29')).toBe(90);
    expect(normalizeUserSearchParams({ dateFrom: '2026-10-01', dateTo: '2026-12-29' }))
      .toEqual({ agentId: null, sessionType: null, dateFrom: '2026-10-01', dateTo: '2026-12-29' });
    expect(calendarDaysInclusive('2026-10-01', '2026-12-30')).toBe(91);
    expect(() => normalizeUserSearchParams({ dateFrom: '2026-10-01', dateTo: '2026-12-30' }))
      .toThrow(expect.objectContaining({ code: ErrorCode.PARAM_INVALID.code }));
  });

  it('applies a configured day cap instead of the default ninety days', () => {
    const thirtyDays = { dateFrom: '2026-10-01', dateTo: '2026-10-30' };
    const thirtyOneDays = { dateFrom: '2026-10-01', dateTo: '2026-10-31' };
    expect(normalizeUserSearchParams(thirtyDays, 30)).toEqual({ agentId: null, sessionType: null, ...thirtyDays });
    expect(() => normalizeUserSearchParams(thirtyOneDays, 30))
      .toThrow('时间范围不能超过 30 个自然日');
    // 缺省上限仍是 90：31 天在默认口径下合法
    expect(normalizeUserSearchParams(thirtyOneDays).dateTo).toBe('2026-10-31');
    expect(() => normalizeUserSearchParams({ dateFrom: ' ', dateTo: '2026-10-07' }, 14))
      .toThrow('请选择时间范围（最多 14 个自然日）');
  });

  it.each([
    '2026-2-01', '2026-02-30', '2026-13-01', '2026-00-01', '2026-10-00', 'not-a-date',
  ])('rejects malformed or nonexistent date %s', (dateFrom) => {
    expect(() => normalizeUserSearchParams({ dateFrom, dateTo: '2026-10-07' }))
      .toThrow(expect.objectContaining({ code: ErrorCode.PARAM_INVALID.code }));
    expect(() => normalizeUserSearchParams({ dateFrom: '2026-10-01', dateTo: dateFrom }))
      .toThrow(expect.objectContaining({ code: ErrorCode.PARAM_INVALID.code }));
  });

  it('rejects reversed dates and trims valid dates', () => {
    expect(() => normalizeUserSearchParams({ dateFrom: '2026-10-08', dateTo: '2026-10-01' }))
      .toThrow('开始日期不能晚于结束日期');
    expect(normalizeUserSearchParams({ dateFrom: ' 2026-10-01 ', dateTo: ' 2026-10-01 ' }).dateFrom).toBe('2026-10-01');
  });

  it('validates agent and session type without silently widening the search', () => {
    for (const agentId of [0, -1, 1.5, Number.NaN]) {
      expect(() => normalizeUserSearchParams({ ...range, agentId }))
        .toThrow(expect.objectContaining({ code: ErrorCode.PARAM_INVALID.code }));
    }
    expect(() => normalizeUserSearchParams({ ...range, sessionType: 'SUBAGENT' })).toThrow('会话类型不合法');
    expect(normalizeUserSearchParams({ ...range, agentId: 9, sessionType: 'SIDE_TASK' }))
      .toEqual({ ...range, agentId: 9, sessionType: 'SIDE_TASK' });
    expect(normalizeUserSearchParams({ ...range, agentId: null, sessionType: '' }).sessionType).toBeNull();
  });

  it('escapes every LIKE wildcard and backslash as a literal', () => {
    expect(escapeLike('100%_\\path')).toBe('100\\%\\_\\\\path');
    expect(escapeLike('部署脚本 回滚 + - "')).toBe('部署脚本 回滚 + - "');
  });
});

describe('admin keyword search windows', () => {
  it('accepts an explicit arbitrary historical range of at most ninety days', () => {
    const window = { from: '2026-01-01 00:00:00', toExclusive: '2026-04-01 00:00:00' };
    expect(validateKeywordSearchWindow(window)).toBe(window);
    expect(validateKeywordSearchWindow({ from: '2026-01-01 00:00:00', toExclusive: '2026-01-02 00:00:00' }))
      .toEqual({ from: '2026-01-01 00:00:00', toExclusive: '2026-01-02 00:00:00' });
  });

  it.each([
    null,
    { from: null, toExclusive: '2026-01-08 00:00:00' },
    { from: '2026-01-01 00:00:00', toExclusive: null },
    { from: '2026-01-01 00:00:00', toExclusive: '2026-04-02 00:00:00' },
    { from: '2026-01-01 00:00:00', toExclusive: '2026-01-01 00:00:00' },
  ])('rejects unbounded, overlong or empty keyword window %j', (window) => {
    expect(() => validateKeywordSearchWindow(window))
      .toThrow(expect.objectContaining({ code: ErrorCode.PARAM_INVALID.code }));
  });

  it('follows a configured day cap in both directions', () => {
    const quarter = { from: '2026-01-01 00:00:00', toExclusive: '2026-04-01 00:00:00' };
    // 管理员调小：91 天的窗口被拒，报错文案带当前上限
    expect(() => validateKeywordSearchWindow(quarter, 30)).toThrow('关键词搜索时间范围不能超过 30 个自然日');
    // 管理员调大：91 天的窗口通过
    expect(validateKeywordSearchWindow(quarter, 180)).toBe(quarter);
    expect(() => validateKeywordSearchWindow({ from: null, toExclusive: null }, 180))
      .toThrow('关键词搜索请选择不超过 180 天的时间范围');
  });
});

describe('session search limits（V245「会话搜索」卡片）', () => {
  it('falls back to the previous hard-coded defaults when nothing is configured', () => {
    expect(DEFAULT_SESSION_SEARCH_LIMITS).toEqual({
      maxDays: 90,
      scanSessions: 500,
      timeoutMs: 1500,
      concurrencyPerUser: 3,
      concurrencyGlobal: 5,
    });
    expect(resolveSessionSearchLimits({})).toEqual(DEFAULT_SESSION_SEARCH_LIMITS);
    expect(resolveSessionSearchLimits({
      maxDays: '', scanSessions: null, timeoutMs: 'abc', concurrencyPerUser: undefined, concurrencyGlobal: '1.5',
    })).toEqual(DEFAULT_SESSION_SEARCH_LIMITS);
  });

  it('takes configured values that are inside their range', () => {
    expect(resolveSessionSearchLimits({
      maxDays: '180', scanSessions: '1000', timeoutMs: '3000', concurrencyPerUser: '2', concurrencyGlobal: '8',
    })).toEqual({ maxDays: 180, scanSessions: 1000, timeoutMs: 3000, concurrencyPerUser: 2, concurrencyGlobal: 8 });
  });

  it('falls back per field on out-of-range or malformed values', () => {
    expect(resolveSessionSearchLimits({ maxDays: '0', scanSessions: '5001', timeoutMs: '199', concurrencyGlobal: '51' }))
      .toEqual(DEFAULT_SESSION_SEARCH_LIMITS);
    expect(resolveSessionSearchLimits({ maxDays: ' 30 ' })).toMatchObject({ maxDays: 30 });
  });

  it('never lets the global concurrency drop below the per-user limit', () => {
    expect(resolveSessionSearchLimits({ concurrencyPerUser: '6', concurrencyGlobal: '2' }))
      .toMatchObject({ concurrencyPerUser: 6, concurrencyGlobal: 6 });
    expect(resolveSessionSearchLimits({ concurrencyPerUser: '1', concurrencyGlobal: '20' }))
      .toMatchObject({ concurrencyPerUser: 1, concurrencyGlobal: 20 });
  });

  it('maps every setting key back to its field and rejects the rest', () => {
    expect(sessionSearchLimitFieldByKey('session.searchMaxDays')).toBe('maxDays');
    expect(sessionSearchLimitFieldByKey('session.searchScanSessions')).toBe('scanSessions');
    expect(sessionSearchLimitFieldByKey('session.searchTimeoutMs')).toBe('timeoutMs');
    expect(sessionSearchLimitFieldByKey('session.searchConcurrencyPerUser')).toBe('concurrencyPerUser');
    expect(sessionSearchLimitFieldByKey('session.searchConcurrencyGlobal')).toBe('concurrencyGlobal');
    expect(sessionSearchLimitFieldByKey('signal.checkRetentionDays')).toBeNull();
  });

  it('validates saved values against the range and lets blanks through', () => {
    for (const [field, rule] of Object.entries(SESSION_SEARCH_LIMIT_RULES) as Array<[keyof typeof SESSION_SEARCH_LIMIT_RULES, { min: number; max: number; label: string }]>) {
      expect(() => validateSessionSearchLimitValue(field, String(rule.min))).not.toThrow();
      expect(() => validateSessionSearchLimitValue(field, String(rule.max))).not.toThrow();
      expect(() => validateSessionSearchLimitValue(field, '')).not.toThrow();
      expect(() => validateSessionSearchLimitValue(field, null)).not.toThrow();
      for (const bad of [String(rule.min - 1), String(rule.max + 1), '1.5', 'abc', '-3']) {
        expect(() => validateSessionSearchLimitValue(field, bad))
          .toThrow(`${rule.label}必须为 ${rule.min}-${rule.max} 之间的整数`);
      }
    }
  });

  it('resolves the recent-days window on the Shanghai calendar', () => {
    // 固定「当前时刻」= 上海 2026-11-06 10:00
    const now = new Date('2026-11-06T02:00:00Z');
    expect(resolveRecentDaysWindow(7, now)).toEqual({ from: '2026-10-31 00:00:00', toExclusive: '2026-11-07 00:00:00' });
    expect(resolveRecentDaysWindow(1, now)).toEqual({ from: '2026-11-06 00:00:00', toExclusive: '2026-11-07 00:00:00' });
    // 2026-11-06T16:30Z = 上海 2026-11-07 00:30
    expect(resolveRecentDaysWindow(3, new Date('2026-11-06T16:30:00Z')).from).toBe('2026-11-05 00:00:00');
  });
});

describe('message search helpers', () => {
  it('recognizes search timeout errors only', () => {
    for (const error of [
      { name: 'DbTimeoutError' },
      { code: 'PROTOCOL_SEQUENCE_TIMEOUT' },
      { code: 'ER_QUERY_TIMEOUT' },
      { errno: 3024 },
      new Error('Query execution was interrupted (max_execution_time)'),
      new Error('数据库查询超时'),
    ]) {
      expect(isSearchTimeoutError(error)).toBe(true);
    }
    expect(isSearchTimeoutError(new Error('connection reset'))).toBe(false);
    expect(isSearchTimeoutError(new Error(
      "You have an error in your SQL syntax near 'UNION ALL SELECT /*+ MAX_EXECUTION_TIME(1500) */'",
    ))).toBe(false);
    expect(isSearchTimeoutError(null)).toBe(false);
  });

  it('centers the first visible term', () => {
    const snippet = buildSnippet(`${'x'.repeat(100)}数据库${'y'.repeat(100)}`, '数据库', ['数据库']);
    expect(snippet).toContain('数据库');
    expect(snippet!.startsWith('…')).toBe(true);
    expect(snippet!.length).toBeLessThanOrEqual(200);
    expect(buildSnippet('[{"type":"image_url"}]', 'image_url', ['image_url'])).toContain('image_url');
    expect(buildSnippet(null, '关键词')).toBeNull();
  });

  it('normalizes message scope and rejects unknown values', () => {
    expect(normalizeMessageScope(undefined)).toBe('CONVERSATION');
    expect(normalizeMessageScope(' ')).toBe('CONVERSATION');
    expect(normalizeMessageScope('all')).toBe('ALL');
    expect(normalizeMessageScope(' Conversation ')).toBe('CONVERSATION');
    expect(() => normalizeMessageScope('TOOL')).toThrow();
  });
});

describe('activity window', () => {
  // 固定「当前时刻」= 上海 2026-11-06 10:00，窗口按上海日历切分
  const now = new Date('2026-11-06T02:00:00Z');

  it('defaults to the last 7 calendar days in Asia/Shanghai', () => {
    expect(resolveActivityWindow({ now })).toEqual({
      from: '2026-10-31 00:00:00',
      toExclusive: '2026-11-07 00:00:00',
    });
  });

  it('supports 1D / 3D / 7D / 30D / 90D presets', () => {
    expect(resolveActivityWindow({ range: '7D', now })).toEqual({ from: '2026-10-31 00:00:00', toExclusive: '2026-11-07 00:00:00' });
    expect(resolveActivityWindow({ range: '1D', now })).toEqual({ from: '2026-11-06 00:00:00', toExclusive: '2026-11-07 00:00:00' });
    expect(resolveActivityWindow({ range: '3D', now })).toEqual({ from: '2026-11-04 00:00:00', toExclusive: '2026-11-07 00:00:00' });
    expect(resolveActivityWindow({ range: '30D', now })!.from).toBe('2026-10-08 00:00:00');
    expect(resolveActivityWindow({ range: '90d', now })!.from).toBe('2026-08-09 00:00:00');
  });

  it('range=ALL disables the window even when dates are present', () => {
    expect(resolveActivityWindow({ range: 'all', now })).toBeNull();
    expect(resolveActivityWindow({ range: 'ALL', dateFrom: '2026-11-01', now })).toBeNull();
  });

  it('explicit dates win over the preset and allow a single side', () => {
    expect(resolveActivityWindow({ range: '30D', dateFrom: '2026-11-01', dateTo: '2026-11-06', now })).toEqual({
      from: '2026-11-01 00:00:00',
      toExclusive: '2026-11-07 00:00:00',
    });
    expect(resolveActivityWindow({ dateFrom: '2026-11-01', now })).toEqual({ from: '2026-11-01 00:00:00', toExclusive: null });
    expect(resolveActivityWindow({ dateTo: '2026-11-06', now })).toEqual({ from: null, toExclusive: '2026-11-07 00:00:00' });
  });

  it('rejects malformed ranges and dates', () => {
    expect(() => resolveActivityWindow({ range: '5Y' })).toThrow('时间范围不合法');
    expect(() => resolveActivityWindow({ dateFrom: '2026-13-01' })).toThrow('日期不合法');
    expect(() => resolveActivityWindow({ dateFrom: '2026-11-07', dateTo: '2026-11-01' })).toThrow('开始日期不能晚于结束日期');
  });

  it('uses the Shanghai calendar day instead of the host timezone', () => {
    // 2026-11-06T16:30Z = 上海 2026-11-07 00:30
    expect(shanghaiYmd(new Date('2026-11-06T16:30:00Z'))).toBe('2026-11-07');
    expect(shiftCalendarDay('2026-11-01', -1)).toBe('2026-10-31');
    expect(shiftCalendarDay('2026-12-31', 1)).toBe('2027-01-01');
  });
});
