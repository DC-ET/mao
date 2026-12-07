/** 解析多种时间字符串为 Date（兼容 ISO、空格分隔、斜杠分隔） */
export function parseDateTime(value?: string | Date | number | null): Date | null {
  if (value == null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date
  }

  const trimmed = value.trim()
  // yyyy-MM-dd HH:mm:ss → ISO-like，避免 Safari 解析失败
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : trimmed
  const date = new Date(normalized)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 将时间统一格式化为 yyyy-MM-dd HH:mm:ss */
export function formatDateTime(value?: string | Date | number | null): string {
  if (value == null || value === '') return ''
  const date = parseDateTime(value)
  if (!date) return String(value)

  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`
}

/** 当前本地时间，格式 yyyy-MM-dd HH:mm:ss */
export function nowDateTime(): string {
  return formatDateTime(new Date())
}

/**
 * 消息气泡用的精简时间：今天只给 HH:mm，昨天给「昨天 HH:mm」，本年给 MM-DD HH:mm，
 * 更早才给完整日期。原先一律 yyyy-MM-dd HH:mm:ss（19 字符），在气泡上方既占视线又和
 * 左侧任务栏的相对时间口径不一致。完整时间仍由调用方放进 title 供悬停查看。
 */
export function formatMessageTime(value?: string | Date | number | null): string {
  if (value == null || value === '') return ''
  const date = parseDateTime(value)
  if (!date) return String(value)

  const now = new Date()
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const clock = `${hh}:${mm}`

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return clock

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  if (isYesterday) return `昨天 ${clock}`

  const md = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  if (date.getFullYear() === now.getFullYear()) return `${md} ${clock}`
  return `${date.getFullYear()}-${md} ${clock}`
}
