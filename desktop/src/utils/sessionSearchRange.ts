const DAY_MS = 86_400_000

/** Asia/Shanghai 当天 YYYY-MM-DD（不随浏览器时区漂移）。 */
function shanghaiToday(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

function shiftDay(ymd: string, days: number): string {
  const [year, month, day] = ymd.split('-').map(Number)
  const utc = new Date(Date.UTC(year, month - 1, day + days))
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(utc.getUTCDate()).padStart(2, '0')
  return `${utc.getUTCFullYear()}-${mm}-${dd}`
}

function isValidYmd(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match == null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utc = new Date(Date.UTC(year, month - 1, day))
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day
}

/**
 * 会话搜索可选历史区间的缺省上限（含首尾）。
 * 实际上限是系统设置「会话搜索 → 时间范围上限」（管理员可改），各入口经
 * utils/sessionSearchLimits 取回后传给这里；接口不可用时回落到该值。
 */
export const DEFAULT_SESSION_SEARCH_MAX_DAYS = 90

function normalizeMaxDays(maxDays: number): number {
  return Number.isInteger(maxDays) && maxDays >= 1 ? maxDays : DEFAULT_SESSION_SEARCH_MAX_DAYS
}

/**
 * 会话搜索默认最近 7 个自然日（含今天），用户仍可改选任意历史区间（上限见系统设置）。
 * 上限被管理员调小于 7 天时收窄到上限档（如上限 5 → 近 5 天），默认区间不至于直接非法。
 */
export function defaultSessionSearchRange(
  maxDays: number = DEFAULT_SESSION_SEARCH_MAX_DAYS,
  now: Date = new Date(),
): [string, string] {
  const cap = normalizeMaxDays(maxDays)
  const today = shanghaiToday(now)
  return [shiftDay(today, -(Math.min(cap, 7) - 1)), today]
}

/** 快捷区间定义：days 为含今天的自然日跨度（1 = 仅今日）。 */
export interface SessionSearchPresetRange {
  key: string
  label: string
  days: number
}

/** 「近 N 天」梯度档；不高于上限的才展示，最后一档固定是上限本身。 */
const PRESET_LADDER: readonly SessionSearchPresetRange[] = [
  { key: 'last3', label: '近 3 天', days: 3 },
  { key: 'last7', label: '近 7 天', days: 7 },
  { key: 'last30', label: '近 30 天', days: 30 },
  { key: 'last90', label: '近 90 天', days: 90 },
  { key: 'last180', label: '近 180 天', days: 180 },
  { key: 'last365', label: '近 365 天', days: 365 },
]

/**
 * 快捷选择区间（今日 / 昨日 / 梯度档 / 上限档），顺序即展示顺序。
 * 上限正好落在梯度上（如 90）时梯度档就是最后一档，不重复出现两条「近 90 天」。
 */
export function sessionSearchPresetRanges(maxDays: number = DEFAULT_SESSION_SEARCH_MAX_DAYS): SessionSearchPresetRange[] {
  const cap = normalizeMaxDays(maxDays)
  const ranges: SessionSearchPresetRange[] = [
    { key: 'today', label: '今日', days: 1 },
    { key: 'yesterday', label: '昨日', days: 1 },
    ...PRESET_LADDER.filter((item) => item.days < cap),
  ]
  // 上限为 1 天时「近 1 天」与「今日」是同一个窗口，不再单列
  if (cap > 1) ranges.push({ key: `last${cap}`, label: `近 ${cap} 天`, days: cap })
  return ranges
}

/** 缺省上限下的快捷区间（上限取自系统设置的入口请改用 sessionSearchPresetRanges(maxDays)）。 */
export const SESSION_SEARCH_PRESET_RANGES: readonly SessionSearchPresetRange[] = sessionSearchPresetRanges()

/**
 * 由快捷 key 解析出具体区间；未知 key（含超出当前上限的档位）返回 null。
 * 「昨日」是平移一天的独立窗口。
 */
export function presetSessionSearchRange(
  key: string,
  now: Date = new Date(),
  maxDays: number = DEFAULT_SESSION_SEARCH_MAX_DAYS,
): [string, string] | null {
  const preset = sessionSearchPresetRanges(maxDays).find((item) => item.key === key)
  if (preset == null) return null
  const today = shanghaiToday(now)
  if (preset.key === 'yesterday') return [shiftDay(today, -1), shiftDay(today, -1)]
  return [shiftDay(today, -(preset.days - 1)), today]
}

/** 完整、真实、顺序正确且含首尾不超过 maxDays（缺省为缺省上限）个自然日。 */
export function isValidSessionSearchRange(
  range: [string, string] | null,
  maxDays: number = DEFAULT_SESSION_SEARCH_MAX_DAYS,
): range is [string, string] {
  if (range == null || !isValidYmd(range[0]) || !isValidYmd(range[1])) return false
  const from = Date.parse(`${range[0]}T00:00:00Z`)
  const to = Date.parse(`${range[1]}T00:00:00Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return false
  const days = Math.round((to - from) / DAY_MS) + 1
  return days >= 1 && days <= normalizeMaxDays(maxDays)
}
