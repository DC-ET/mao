import type { Session, SideTaskItem, TaskPhase } from '../stores/session'

/**
 * 聚焦模式排序的通用输入。
 * 主任务用 Session（tree* 聚合字段），边路任务用 SideTaskItem（自身字段），
 * 统一转换为 FocusCandidate 后调用 {@link sortByFocusPriority}。
 */
export interface FocusCandidate {
  id: string
  phase: TaskPhase
  unread: boolean
  updatedAt?: string
  createdAt?: string
  /** 整树最近活跃时间（主任务 = 主会话 + 边路任务）：与标准模式/行内展示同一口径 */
  treeLastActivityAt?: string | null
  pendingApprovalCount: number
  pendingQuestionCount: number
  /** 任务树聚合信号（主任务 = 自身 + 边路任务；边路任务无此字段） */
  treeRunning?: boolean
  treeFailed?: boolean
}

const RUNNING_PHASES = new Set<TaskPhase>(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])

/** 优先级：0=待审批/待回答，1=失败，2=运行中，3=未读，4=空闲/已完成（同档沉底）。 */
function focusPriority(c: FocusCandidate): number {
  // 先判定待用户处理（待审批/待回答），再判定失败/运行（WAITING_APPROVAL 同时属两者时按待审批）
  if (c.phase === 'WAITING_APPROVAL' || c.pendingApprovalCount > 0 || c.pendingQuestionCount > 0) return 0
  if (c.phase === 'FAILED' || c.treeFailed) return 1
  if (RUNNING_PHASES.has(c.phase) || c.treeRunning) return 2
  if (c.unread) return 3
  // 空闲与已完成统一为最低档；同档内按更新时间 DESC、ID DESC 排序
  return 4
}

function timeOf(c: FocusCandidate): number {
  // 与行内展示（sidebarVisual.sessionActivityTime）同口径：treeLastActivityAt 优先、
  // 缺省回落 updatedAt / createdAt。不得只看 updatedAt——边路任务活跃不会刷新主会话的
  // updatedAt，两口径分叉会让显示新时间的任务排在旧任务后面（同 taskGroupSort 2026-12-05 修复）。
  const raw = c.treeLastActivityAt || c.updatedAt || c.createdAt
  if (!raw) return 0
  const t = new Date(raw).getTime()
  return Number.isFinite(t) ? t : 0
}

/**
 * 聚焦模式排序：priority ASC → 整树活跃时间/updatedAt/createdAt DESC → id DESC。
 * 纯函数，供左侧主任务列表与右侧边路任务列表共用。
 */
export function sortByFocusPriority(sessions: FocusCandidate[]): FocusCandidate[] {
  return [...sessions].sort((a, b) => {
    const pa = focusPriority(a)
    const pb = focusPriority(b)
    if (pa !== pb) return pa - pb
    const tb = timeOf(b)
    const ta = timeOf(a)
    if (tb !== ta) return tb - ta
    return Number(b.id) - Number(a.id)
  })
}

/** 主任务适配器：使用服务端下发的任务树聚合字段（tree*）。 */
export function sessionToFocusCandidate(s: Session): FocusCandidate {
  return {
    id: String(s.id),
    phase: s.phase,
    unread: !!s.unread || !!s.treeUnread,
    updatedAt: s.updatedAt,
    createdAt: s.createdAt,
    treeLastActivityAt: s.treeLastActivityAt,
    pendingApprovalCount: s.treePendingApprovalCount ?? (s.pendingApprovalCount ?? 0),
    pendingQuestionCount: s.treePendingQuestionCount ?? (s.pendingQuestionCount ?? 0),
    treeRunning: s.treeRunning,
    treeFailed: s.treeFailed,
  }
}

/**
 * 聚焦「待查看」的展示顺序。
 * 点开一条未读后它已不再算未读，但只要还在 pinnedIds 里就留在原位置，避免列表跳走。
 * 新出现的未读插到最前（保持 liveUnreadIds 的活跃时间倒序），让刚完成的任务排第一位。
 */
export function retainFocusUnreadOrder(
  previous: readonly string[],
  liveUnreadIds: readonly string[],
  pinnedIds: ReadonlySet<string>,
): string[] {
  const live = new Set(liveUnreadIds)
  const kept: string[] = []
  const seen = new Set<string>()
  for (const id of previous) {
    if (!live.has(id) && !pinnedIds.has(id)) continue
    if (seen.has(id)) continue
    kept.push(id)
    seen.add(id)
  }
  const fresh: string[] = []
  for (const id of liveUnreadIds) {
    if (seen.has(id)) continue
    fresh.push(id)
    seen.add(id)
  }
  return [...fresh, ...kept]
}

/** 边路任务适配器：使用自身字段（updatedAt / pending 计数来自服务端 VO）。 */
export function sideTaskToFocusCandidate(t: SideTaskItem): FocusCandidate {
  return {
    id: String(t.id),
    phase: t.phase,
    unread: !!t.unread,
    updatedAt: t.updatedAt,
    createdAt: t.createdAt,
    pendingApprovalCount: t.pendingApprovalCount ?? 0,
    pendingQuestionCount: t.pendingQuestionCount ?? 0,
  }
}

/**
 * 历史折叠判定：已完成且超过 {@code days} 天无整树更新时自动折叠进「历史」区。
 * 时间口径与排序/行内展示一致：treeLastActivityAt 优先（边路任务昨日仍活跃 → 不折叠），
 * 缺省回落 updatedAt / createdAt。纯函数（now 可注入），便于边界单测。
 */
export function isHistoryEligible(s: Session, days = 3, now = Date.now()): boolean {
  if (s.phase !== 'COMPLETED') return false
  const raw = s.treeLastActivityAt || s.updatedAt || s.createdAt
  if (!raw) return false
  const t = new Date(raw).getTime()
  return Number.isFinite(t) && t < now - days * 24 * 60 * 60 * 1000
}
