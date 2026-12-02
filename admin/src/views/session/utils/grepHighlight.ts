export interface HighlightSegment {
  text: string
  hit: boolean
}

/** 正则非法时退化为字面量子串匹配，避免工具错误影响展示。 */
export function highlightPattern(text: string, pattern: string, ignoreCase: boolean): HighlightSegment[] {
  if (!pattern || text === '') return [{ text, hit: false }]

  let regex: RegExp | null = null
  try {
    regex = new RegExp(pattern, ignoreCase ? 'gi' : 'g')
  } catch {
    regex = null
  }
  if (!regex) return literalSegments(text, pattern, ignoreCase)

  const segments: HighlightSegment[] = []
  let last = 0
  for (const match of text.matchAll(regex)) {
    const index = match.index ?? 0
    if (match[0] === '') continue
    if (index > last) segments.push({ text: text.slice(last, index), hit: false })
    segments.push({ text: match[0], hit: true })
    last = index + match[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last), hit: false })
  return segments.length > 0 ? segments : [{ text, hit: false }]
}

function literalSegments(text: string, pattern: string, ignoreCase: boolean): HighlightSegment[] {
  const haystack = ignoreCase ? text.toLowerCase() : text
  const needle = ignoreCase ? pattern.toLowerCase() : pattern
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (;;) {
    const at = haystack.indexOf(needle, cursor)
    if (at < 0) break
    if (at > cursor) segments.push({ text: text.slice(cursor, at), hit: false })
    segments.push({ text: text.slice(at, at + needle.length), hit: true })
    cursor = at + needle.length
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false })
  return segments.length > 0 ? segments : [{ text, hit: false }]
}
