/**
 * 标准列表折叠组合：输入全量分组与折叠集合，输出可见组与折叠区入口行（位置 / 计数 / 待处理数）。
 * 纯函数（无 store / DOM 依赖），便于 vitest；pendingCount 口径由调用方注入（TaskIndexPanel 的 statusOf + isActionableStatus）。
 */

export interface FoldEntryView {
  /** 0-based 插入下标（在可见组行之间 / 末尾） */
  index: number
  /** 当前存在的折叠组数 n（死 key 不计） */
  count: number
  /** 折叠组内待处理会话数 m；副标题「m个待处理」与红点同源 */
  pendingCount: number
}

export interface FoldEntryInput {
  key: string
}

/** 入口行固定插在第 10 行（1-based）= 0-based 下标 9；未折叠组不足 10 个时放末尾。 */
const FOLD_ENTRY_1BASED_ROW = 10

export function composeStandardGroups<T extends FoldEntryInput>(
  groups: T[],
  folded: Set<string>,
  pendingOf?: (group: T) => number,
): { visible: T[]; foldEntry: FoldEntryView | null } {
  const visible = groups.filter((group) => !folded.has(group.key))
  const foldedExisting = groups.filter((group) => folded.has(group.key))
  if (foldedExisting.length === 0) {
    return { visible, foldEntry: null }
  }
  const pendingCount = pendingOf
    ? foldedExisting.reduce((sum, group) => sum + Math.max(0, pendingOf(group) || 0), 0)
    : 0
  const index = visible.length >= FOLD_ENTRY_1BASED_ROW ? FOLD_ENTRY_1BASED_ROW - 1 : visible.length
  return { visible, foldEntry: { index, count: foldedExisting.length, pendingCount } }
}
