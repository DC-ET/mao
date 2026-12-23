/** 左侧任务列表过滤（技术方案 2026-12-20）用到的纯函数：文案、可见性、高亮。 */

export type TaskListMode = 'standard' | 'focus' | 'folded' | 'favorite'

/**
 * 搜索框只在看得到会话行的层出现：聚焦模式第一层，以及任意模式的工作区第二层
 * （从折叠页进入的第二层同样是工作区任务列表，照常可搜）。总览层与折叠页第一层不放。
 */
export function isListFilterVisible(listMode: TaskListMode, isDetail: boolean): boolean {
  return listMode === 'focus' || isDetail
}

export function listFilterPlaceholder(scoped: boolean): string {
  return scoped ? '搜索本工作区的任务' : '搜索所有工作区的任务'
}

/** 结果数说明：聚焦（全部工作区）下正文只搜最近 maxDays 天内活跃的任务，标题不限。 */
export function listFilterScopeNote(scoped: boolean, maxDays: number): string {
  if (scoped) return ''
  return `标题不限时间，消息正文限最近 ${maxDays} 天`
}

/** 正文没扫完时的提示：如实说明覆盖范围，不谎称「没有匹配」。 */
export function listFilterPartialHint(scannedSessions: number): string {
  return scannedSessions > 0
    ? `消息正文只检查了最近活跃的 ${scannedSessions} 个任务，结果可能不全`
    : '消息正文没有检查完，结果可能不全'
}

export interface ListFilterPart {
  text: string
  hit: boolean
}

/**
 * 关键词高亮切分：整串按字面量匹配（与服务端单串 LIKE 同口径），忽略大小写。
 * 空关键词或没命中时返回单段原文，调用方无需分支。
 */
export function listFilterParts(text: string, keyword: string): ListFilterPart[] {
  const needle = keyword.trim()
  if (!text || !needle) return [{ text: text || '', hit: false }]
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const parts: ListFilterPart[] = []
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > cursor) parts.push({ text: text.slice(cursor, index), hit: false })
    parts.push({ text: match[0], hit: true })
    cursor = index + match[0].length
  }
  if (parts.length === 0) return [{ text, hit: false }]
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts
}
