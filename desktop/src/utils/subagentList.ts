import { ACTIVE_PHASES, type SubagentItem, type TaskPhase } from '../stores/session/types'
import { clipByCodePoints } from './clip'

/** 默认收起态展示条数；活跃子代理不受此上限约束（全部露出） */
export const DEFAULT_SUBAGENT_PREVIEW = 5

/** 无 agentType 时的归类键 */
export const OTHER_SUBAGENT_ROLE = '__other__'

export interface SubagentRoleFilter {
  key: string
  label: string
  count: number
}

export interface SubagentSliceResult {
  visible: SubagentItem[]
  hiddenCount: number
  /** 当前列表超出默认展示条数时为 true（展开后仍保留收起按钮） */
  canToggle: boolean
}

function phaseSortRank(phase: TaskPhase): number {
  if (ACTIVE_PHASES.has(phase)) return 0
  if (phase === 'FAILED') return 1
  return 2
}

export function normalizeSubagentRole(agentType?: string): string {
  const normalized = (agentType ?? '').trim().toLowerCase()
  return normalized || OTHER_SUBAGENT_ROLE
}

/**
 * 排序规则：活跃中（RUNNING/RESUMING/WAITING_APPROVAL/CANCELLING）置顶，
 * 失败态次之，其余终态按原始顺序（服务端已按创建时间倒序）稳定保留。
 */
export function sortSubagents(tasks: readonly SubagentItem[]): SubagentItem[] {
  return [...tasks].sort((a, b) => phaseSortRank(a.phase) - phaseSortRank(b.phase))
}

/**
 * 构造角色筛选胶囊：仅在条目数超过默认预览数且存在至少 2 种角色分组时返回，
 * 条目少或单一角色时返回空数组，避免给窄侧栏增加冗余控件。
 */
export function buildSubagentRoleFilters(
  tasks: readonly SubagentItem[],
  previewLimit = DEFAULT_SUBAGENT_PREVIEW,
): SubagentRoleFilter[] {
  if (tasks.length <= previewLimit) return []

  const counts = new Map<string, number>()
  const order: string[] = []
  for (const task of tasks) {
    const key = normalizeSubagentRole(task.agentType)
    if (!counts.has(key)) order.push(key)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  if (counts.size < 2) return []

  const namedKeys = order
    .filter(key => key !== OTHER_SUBAGENT_ROLE)
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))

  const result: SubagentRoleFilter[] = [
    { key: 'ALL', label: '全部', count: tasks.length },
    ...namedKeys.map(key => ({ key, label: key, count: counts.get(key) ?? 0 })),
  ]

  const otherCount = counts.get(OTHER_SUBAGENT_ROLE) ?? 0
  if (otherCount > 0) {
    result.push({ key: OTHER_SUBAGENT_ROLE, label: '其他', count: otherCount })
  }

  return result
}

export function filterSubagentsByRole(
  tasks: readonly SubagentItem[],
  roleKey: string,
): SubagentItem[] {
  if (!roleKey || roleKey === 'ALL') return [...tasks]
  return tasks.filter(task => normalizeSubagentRole(task.agentType) === roleKey)
}

/**
 * 折展截取：活跃子代理始终全部露出（collapseLimit = max(limit, activeCount)），
 * 仅对超出上限的历史条目收起。
 */
export function sliceVisibleSubagents(
  sortedTasks: readonly SubagentItem[],
  expanded: boolean,
  limit = DEFAULT_SUBAGENT_PREVIEW,
): SubagentSliceResult {
  const activeCount = sortedTasks.filter(t => ACTIVE_PHASES.has(t.phase)).length
  const collapseLimit = Math.max(limit, activeCount)
  const canToggle = sortedTasks.length > collapseLimit
  if (expanded || !canToggle) {
    return {
      visible: [...sortedTasks],
      hiddenCount: 0,
      canToggle,
    }
  }
  return {
    visible: sortedTasks.slice(0, collapseLimit),
    hiddenCount: sortedTasks.length - collapseLimit,
    canToggle: true,
  }
}

export function subagentPhaseLabel(phase: TaskPhase): string {
  switch (phase) {
    case 'RUNNING': return '运行中'
    case 'RESUMING': return '恢复中'
    case 'WAITING_APPROVAL': return '待审批'
    case 'CANCELLING': return '取消中'
    case 'COMPLETED': return '已完成'
    case 'FAILED': return '已失败'
    case 'CANCELLED': return '已取消'
    default: return '空闲'
  }
}

/** 生成 hover tooltip 文案：标题 + 角色 + 状态 + 任务描述摘录 */
export function formatSubagentTooltip(task: SubagentItem): string {
  const headerParts = [task.title || '子代理']
  const role = (task.agentType ?? '').trim().toLowerCase()
  if (role) headerParts.push(role)
  headerParts.push(subagentPhaseLabel(task.phase))
  const header = headerParts.join(' · ')

  const desc = (task.taskDescription ?? '').replace(/\s+/g, ' ').trim()
  if (!desc) return header
  const excerpt = desc.length > 160 ? `${clipByCodePoints(desc, 160)}…` : desc
  return `${header}\n${excerpt}`
}

/** 判断前后子代理集合是否属于同一主会话（有任一重叠 ID 视为同会话增量更新） */
export function isDifferentSubagentDataset(
  prevIds: readonly number[],
  nextIds: readonly number[],
): boolean {
  if (prevIds.length === 0) return false
  if (nextIds.length === 0) return true
  const prevSet = new Set(prevIds)
  return !nextIds.some(id => prevSet.has(id))
}
