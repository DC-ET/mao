import { ACTIVE_PHASES, type SideTaskItem } from '../stores/session/types'

/** 默认收起态展示条数；活跃边路任务不受此上限约束（全部露出） */
export const DEFAULT_SIDE_TASK_PREVIEW = 5

export interface SideTaskSliceResult {
  visible: SideTaskItem[]
  hiddenCount: number
  /** 当前列表超出默认展示条数时为 true（展开后仍保留收起按钮） */
  canToggle: boolean
}

/**
 * 边路任务折展截取：
 * - 活跃边路任务（RUNNING / RESUMING / WAITING_APPROVAL / CANCELLING）始终全部露出；
 * - 其余名额按当前列表顺序从头补齐至 limit 条，并在输出中保持原相对顺序；
 * - 不足或等于可展示上限时返回全量，canToggle 为 false。
 */
export function sliceVisibleSideTasks(
  tasks: readonly SideTaskItem[],
  expanded: boolean,
  limit = DEFAULT_SIDE_TASK_PREVIEW,
): SideTaskSliceResult {
  const activeIndices = new Set<number>()
  tasks.forEach((task, index) => {
    if (ACTIVE_PHASES.has(task.phase)) activeIndices.add(index)
  })

  const collapseLimit = Math.max(limit, activeIndices.size)
  const canToggle = tasks.length > collapseLimit
  if (expanded || !canToggle) {
    return {
      visible: [...tasks],
      hiddenCount: 0,
      canToggle,
    }
  }

  const picked = new Set<number>(activeIndices)
  for (let i = 0; i < tasks.length && picked.size < collapseLimit; i++) {
    picked.add(i)
  }

  const visible = tasks.filter((_, index) => picked.has(index))
  return {
    visible,
    hiddenCount: tasks.length - visible.length,
    canToggle: true,
  }
}

/** 判断前后边路任务集合是否属于不同主会话（有任一重叠 ID 视为同会话增量更新） */
export function isDifferentSideTaskDataset(
  prevIds: readonly number[],
  nextIds: readonly number[],
): boolean {
  if (prevIds.length === 0) return false
  if (nextIds.length === 0) return true
  const prevSet = new Set(prevIds)
  return !nextIds.some(id => prevSet.has(id))
}
