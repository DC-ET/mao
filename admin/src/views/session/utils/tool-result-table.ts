/** 仅把严格的标量列表 JSON 转为表格；嵌套对象、歧义数组、空列表均保持原文。 */

const MAX_RESULT_TEXT_LENGTH = 1_000_000
const MAX_ROWS_INCLUDING_HEADER = 201
const MAX_COLUMNS = 30
const COMPANION_ARRAY_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['tasks', ['signal_watchers']],
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function isFlatRecord(value: unknown): value is Record<string, string | number | boolean | null> {
  return isPlainObject(value) && Object.values(value).every(isScalar)
}

export function tryParseTable(resultText: string): string[][] | null {
  if (typeof resultText !== 'string') return null
  const trimmed = resultText.trim()
  if (!trimmed || trimmed.length > MAX_RESULT_TEXT_LENGTH) return null
  if (trimmed[0] !== '[' && trimmed[0] !== '{') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  let records: unknown[]
  if (Array.isArray(parsed)) {
    records = parsed
  } else if (isPlainObject(parsed)) {
    const entries = Object.entries(parsed)
    const arrays = entries.filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
    if (arrays.length === 0) return null
    let selected = arrays[0]
    if (arrays.length > 1) {
      const primary = arrays.find(([key]) => {
        const companions = COMPANION_ARRAY_KEYS.get(key)
        return companions != null && arrays.every(([other]) => other === key || companions.includes(other))
      })
      if (!primary) return null
      selected = primary
    }
    for (const [key, value] of entries) {
      if (key === selected[0] || arrays.some(([arrayKey]) => arrayKey === key)) continue
      if (!isScalar(value)) return null
    }
    records = selected[1]
  } else {
    return null
  }

  if (records.length === 0 || records.length + 1 > MAX_ROWS_INCLUDING_HEADER) return null
  const keys: string[] = []
  const seen = new Set<string>()
  for (const item of records) {
    if (!isFlatRecord(item)) return null
    for (const key of Object.keys(item)) {
      if (!seen.has(key)) {
        seen.add(key)
        keys.push(key)
      }
    }
  }
  if (keys.length === 0 || keys.length > MAX_COLUMNS) return null
  return [keys, ...records.map(item => keys.map(key => {
    const value = (item as Record<string, unknown>)[key]
    return value === undefined ? '' : String(value)
  }))]
}

export function toCsv(rows: string[][]): string {
  return rows.map(row => row.map(field => /[",\r\n]/.test(field)
    ? `"${field.replace(/"/g, '""')}"`
    : field).join(',')).join('\r\n')
}
