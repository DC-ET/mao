/**
 * 按 UTF-16 码元上限截取字符串，切点落在代理对（emoji 等）中间时回退 1 个码元。
 * 与后端 `common/utf8.clipByCodePoints` 同口径：码元硬切会留下孤立高代理，
 * 渲染成 U+FFFD 乱码字形（列表预览 / tooltip 摘录 / 分组别名共用）。
 */
export function clipByCodePoints(source: string, maxLength: number): string {
  if (source.length <= maxLength) return source
  let end = Math.max(0, maxLength)
  // 结果末位（index end-1）是高代理（0xD800-0xDBFF）时，低代理恰好在切点上被切断
  const last = end > 0 ? source.charCodeAt(end - 1) : 0
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1
  }
  return source.slice(0, end)
}
