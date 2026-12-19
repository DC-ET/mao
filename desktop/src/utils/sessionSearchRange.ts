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

/** 会话搜索可选历史区间的上限（含首尾），与后端 USER_SEARCH_DAYS 保持一致。 */
export const SESSION_SEARCH_MAX_DAYS = 90

/** 会话搜索默认最近 7 个自然日（含今天），用户仍可改选任意历史区间（上限见 SESSION_SEARCH_MAX_DAYS）。 */
export function defaultSessionSearchRange(now: Date = new Date()): [string, string] {
  const today = shanghaiToday(now)
  return [shiftDay(today, -6), today]
}

/** 快捷区间定义：days 为含今天的自然日跨度（1 = 仅今日），与 SESSION_SEARCH_MAX_DAYS 上限自洽。 */
export interface SessionSearchPresetRange {
  key: string
  label: string
  days: number
}

/** 快捷选择区间（今日/昨日/近3/7/30/90天），顺序即展示顺序。 */
export const SESSION_SEARCH_PRESET_RANGES: readonly SessionSearchPresetRange[] = [
  { key: 'today', label: '今日', days: 1 },
  { key: 'yesterday', label: '昨日', days: 1 },
  { key: 'last3', label: '近 3 天', days: 3 },
  { key: 'last7', label: '近 7 天', days: 7 },
  { key: 'last30', label: '近 30 天', days: 30 },
  { key: 'last90', label: '近 90 天', days: SESSION_SEARCH_MAX_DAYS },
] as const

/** 由快捷 key 解析出具体区间；未知 key 返回 null。「昨日」是平移一天的独立窗口。 */
export function presetSessionSearchRange(key: string, now: Date = new Date()): [string, string] | null {
  const preset = SESSION_SEARCH_PRESET_RANGES.find((item) => item.key === key)
  if (preset == null) return null
  const today = shanghaiToday(now)
  if (preset.key === 'yesterday') return [shiftDay(today, -1), shiftDay(today, -1)]
  return [shiftDay(today, -(preset.days - 1)), today]
}

/** 完整、真实、顺序正确且含首尾不超过 SESSION_SEARCH_MAX_DAYS 个自然日。 */
export function isValidSessionSearchRange(
  range: [string, string] | null,
): range is [string, string] {
  if (range == null || !isValidYmd(range[0]) || !isValidYmd(range[1])) return false
  const from = Date.parse(`${range[0]}T00:00:00Z`)
  const to = Date.parse(`${range[1]}T00:00:00Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return false
  const days = Math.round((to - from) / DAY_MS) + 1
  return days >= 1 && days <= SESSION_SEARCH_MAX_DAYS
}
