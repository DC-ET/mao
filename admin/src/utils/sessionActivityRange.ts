/**
 * 管理后台会话列表「活跃时间」筛选（技术方案 2026-11-06「会话列表关键词搜索超时」）。
 *
 * 语义：会话按 last_activity_at、关键词消息按 created_at 同窗过滤；默认最近 7 天，
 * 后端在缺省参数时同样兜底 7 天（见 backend-ts session/message-search.ts resolveActivityWindow）。
 * 预设档位只把档位名发给后端，由后端按 Asia/Shanghai 日历计算窗口，避免浏览器时区造成边界漂移。
 */
export type ActivityRangeValue = '1D' | '3D' | '7D' | '30D' | '90D' | 'CUSTOM' | 'ALL'

export const ACTIVITY_RANGE_DEFAULT: ActivityRangeValue = '7D'

export const ACTIVITY_RANGE_OPTIONS: Array<{ value: ActivityRangeValue; label: string }> = [
  { value: '1D', label: '最近 1 天' },
  { value: '3D', label: '最近 3 天' },
  { value: '7D', label: '最近 7 天' },
  { value: '30D', label: '最近 30 天' },
  { value: '90D', label: '最近 90 天' },
  { value: 'CUSTOM', label: '自定义' },
  { value: 'ALL', label: '全部时间' }
]

/** 默认档位对应的天数，用于「自定义」切过来时的初始区间。 */
const DEFAULT_ACTIVITY_DAYS = 7

/**
 * 关键词搜索天数上限的默认值：读不到系统设置（旧后端 / 断网）时回落。
 * 真实上限由后端 system_setting 的 session.searchMaxDays 决定，经 GET /sessions/search-limits 下发。
 */
export const KEYWORD_ACTIVITY_MAX_DAYS = 90

/** 关键词搜索的时间范围提示；maxDays 取当前生效的上限。 */
export function keywordActivityRangeHint(maxDays: number = KEYWORD_ACTIVITY_MAX_DAYS): string {
  return `关键词搜索默认最近 7 天，可改选任意历史区间，单次最多 ${maxDays} 个自然日（含首尾）；查看无时间限制的历史请清空关键词`
}

/** 关键词搜索必须使用自定义区间，最长 maxDays 个自然日（含首尾，默认 90），不限制起始日期。 */
export function isCustomRangeAllowedForKeyword(
  customRange: [string, string] | null,
  now: Date = new Date(),
  maxDays: number = KEYWORD_ACTIVITY_MAX_DAYS
): boolean {
  if (!customRange) return false
  const [from, to] = customRange
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return false
  // 同时拦住 2026-02-30 这类格式合法但真实日期不存在的输入。
  if (shiftDate(from, 0) !== from || shiftDate(to, 0) !== to) return false
  return from <= to && to <= shanghaiToday(now) && shiftDate(from, maxDays - 1) >= to
}

export function isActivityRangeValue(value: string): value is ActivityRangeValue {
  return ACTIVITY_RANGE_OPTIONS.some((option) => option.value === value)
}

/** 上海时区当天 YYYY-MM-DD（与后端窗口口径一致）。 */
export function shanghaiToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now)
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** YYYY-MM-DD 按日历加减天数（不做时区换算）。 */
export function shiftDate(ymd: string, days: number): string {
  const [year, month, day] = ymd.split('-').map(Number)
  const utc = new Date(Date.UTC(year!, month! - 1, day! + days))
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(utc.getUTCDate()).padStart(2, '0')
  return `${utc.getUTCFullYear()}-${mm}-${dd}`
}

/** 「自定义」档位的初始区间：最近 N 天（含今天）。 */
export function defaultCustomRange(now: Date = new Date()): [string, string] {
  const today = shanghaiToday(now)
  return [shiftDate(today, -(DEFAULT_ACTIVITY_DAYS - 1)), today]
}

/** 日历格子的本地日期，格式 YYYY-MM-DD（与日期选择器 value-format 口径一致）。 */
export function localDateYmd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export interface KeywordDateDisabledContext {
  /** 面板里已点第一个端点、尚未点第二个端点时的起始日；未在选区间时为 null */
  pendingStart: string | null
  /** 单次最多可选的自然日数（含首尾） */
  maxDays?: number
  /** 上海时区今天（YYYY-MM-DD），测试可注入 */
  today?: string
}

/**
 * 关键词搜索时自定义日期面板的日期禁用规则：
 * - 未来日期永远禁用；
 * - 正在选第二个端点（已有 pendingStart）时，禁用离起点超过 maxDays 个自然日的日期；
 * - 未在选区间或已选完整区间时不限制跨度——用户可以随时点任意历史日期重新起选，
 *   不能被已有区间锁死到只能点清除。
 */
export function isKeywordDateDisabled(date: Date, ctx: KeywordDateDisabledContext): boolean {
  const { pendingStart, maxDays = KEYWORD_ACTIVITY_MAX_DAYS, today = shanghaiToday() } = ctx
  const ymd = localDateYmd(date)
  if (ymd > today) return true
  if (!pendingStart) return false
  return ymd < shiftDate(pendingStart, -(maxDays - 1)) || ymd > shiftDate(pendingStart, maxDays - 1)
}

/**
 * 把筛选状态翻译成请求参数：
 * - 预设档位 → `range=1D|3D|7D|30D|90D`（窗口由后端计算）；
 * - 全部时间 → `range=ALL`（后端不做时间过滤）；
 * - 自定义 → `dateFrom` / `dateTo`（都为空时不发，交后端默认兜底）。
 */
export function activityRangeParams(
  range: string,
  customRange: [string, string] | null
): Record<string, string> {
  if (range === 'ALL') return { range: 'ALL' }
  if (range === 'CUSTOM') {
    const params: Record<string, string> = {}
    if (customRange?.[0]) params.dateFrom = customRange[0]
    if (customRange?.[1]) params.dateTo = customRange[1]
    return params
  }
  return { range: isActivityRangeValue(range) ? range : ACTIVITY_RANGE_DEFAULT }
}
