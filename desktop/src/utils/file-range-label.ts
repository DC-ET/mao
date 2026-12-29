/** 文件引用标签的展示文案：`名字` / `名字:N` / `名字:N-M`（过期时带「内容可能已变化」）。
 *  tiptap 节点渲染 HTML 与队列 / 气泡里的 FileReferenceTag 共用这一份——
 *  两处各写一遍，改格式时漏一边就对不上。与 selection-quote.ts 的
 *  `第 N-M 行：` 序列化格式是两套口径：一个给人看，一个进发送文本。 */

export function fileReferenceName(filePath: string): string {
  if (!filePath) return ''
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] || filePath
}

/** 长文件名中间省略并保留扩展名：`2026-12-29-recov…release-tech-spec.md`。
 *  气泡里胶囊宽度有限：尾部截断会切掉扩展名，中间截断头尾都保留。
 *  maxLength 按 Unicode 码点计（含省略号与扩展名）；不超长原样返回。 */
export function truncateFileNameMiddle(name: string, maxLength = 32): string {
  const chars = Array.from(name)
  if (chars.length <= maxLength) return name
  const dot = name.lastIndexOf('.')
  let ext = dot > 0 && dot < name.length - 1 ? name.slice(dot) : ''
  let stemChars = ext ? Array.from(name.slice(0, dot)) : chars
  let budget = maxLength - 1 - Array.from(ext).length
  if (budget < 8) {
    // 扩展名过长（或整体很短）时放弃保留扩展名，整名中间省略
    ext = ''
    stemChars = chars
    budget = maxLength - 1
  }
  const headLen = Math.ceil(budget / 2)
  const tailLen = budget - headLen
  const head = stemChars.slice(0, headLen).join('')
  const tail = stemChars.slice(stemChars.length - tailLen).join('')
  return `${head}…${tail}${ext}`
}

export interface FileReferenceDisplay {
  /** 文件名（气泡窄时中间省略） */
  name: string
  /** 行号与过期提示，如 `:3-4 · 内容可能已变化`；没有行号时为空串 */
  meta: string
}

/** 气泡 / 队列胶囊用：把文件名与行号-过期后缀拆开，方便只截文件名、后缀始终完整。 */
export function fileReferenceDisplay(
  attrs: { filePath?: string | null; lineStart?: number | null; lineEnd?: number | null; stale?: string | null },
  maxNameLength = 32,
): FileReferenceDisplay {
  const name = truncateFileNameMiddle(fileReferenceName(attrs.filePath || ''), maxNameLength)
  if (attrs.lineStart == null) return { name, meta: '' }
  const end = attrs.lineEnd ?? attrs.lineStart
  const range = end === attrs.lineStart ? `:${attrs.lineStart}` : `:${attrs.lineStart}-${end}`
  return { name, meta: attrs.stale === '1' ? `${range} · 内容可能已变化` : range }
}

export function fileReferenceLabel(attrs: {
  filePath?: string | null
  lineStart?: number | null
  lineEnd?: number | null
  stale?: string | null
}): string {
  const name = fileReferenceName(attrs.filePath || '')
  if (attrs.lineStart == null) return name
  const end = attrs.lineEnd ?? attrs.lineStart
  const ranged = end === attrs.lineStart ? `${name}:${attrs.lineStart}` : `${name}:${attrs.lineStart}-${end}`
  return attrs.stale === '1' ? `${ranged} · 内容可能已变化` : ranged
}
