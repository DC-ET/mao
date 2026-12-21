/**
 * 会话待处理信号（待审批 / 待回答）的判定：左侧任务栏与中心会话 Tab 角标同源消费。
 *
 * 状态来源（与 TaskIndexPanel 的橙点 / 紫点一致）：
 * - 实时 Map：sessionPendingApprovals（计数）、sessionPendingQuestions（列表），
 *   仅存内存，刷新后丢失；
 * - 会话实体 VO 兜底：pendingApprovalCount / pendingQuestionCount（会话自身）、
 *   treePendingApprovalCount / treePendingQuestionCount（任务树聚合，刷新后恢复）；
 * - 边路任务缓存 VO 兜底：SideTaskItem.pendingApprovalCount / pendingQuestionCount。
 *
 * 优先级沿用 resolveSidebarStatus：待审批 > 待回答。
 */

/** 判定依赖的最小 store 面：不直接依赖 Pinia store 类型，便于纯函数测试。 */
export interface PendingSignalsStoreLike {
  sessionPendingApprovals?: Map<string, number>
  sessionPendingQuestions?: Map<string, unknown[]>
  getSessionEntity?: (sid: string) => {
    pendingApprovalCount?: number
    pendingQuestionCount?: number
    treePendingApprovalCount?: number
    treePendingQuestionCount?: number
  } | null | undefined
  getSideTasks?: (parentSessionId: string) => Array<{
    id: number
    pendingApprovalCount?: number
    pendingQuestionCount?: number
  }>
  /** 按边路任务 id 反查其缓存键（根主会话 id 字符串）；查不到返回 null。 */
  findSideTaskRootKey?: (sideSessionId: number) => string | null
}

export type SessionPendingKind = 'approval' | 'question'

/** 会话自身（不含边路聚合）是否有待审批：实时计数优先，VO 自身字段兜底（刷新后）。 */
export function hasOwnPendingApproval(store: PendingSignalsStoreLike, sessionId: string): boolean {
  const sid = String(sessionId)
  if ((store.sessionPendingApprovals?.get(sid) ?? 0) > 0) return true
  const session = store.getSessionEntity?.(sid)
  return (session?.pendingApprovalCount ?? 0) > 0
}

/** 会话自身（不含边路聚合）是否有待回答：实时列表优先，VO 自身字段兜底（刷新后）。 */
export function hasOwnPendingQuestion(store: PendingSignalsStoreLike, sessionId: string): boolean {
  const sid = String(sessionId)
  if ((store.sessionPendingQuestions?.get(sid)?.length ?? 0) > 0) return true
  const session = store.getSessionEntity?.(sid)
  return (session?.pendingQuestionCount ?? 0) > 0
}

/** 树聚合口径（原 TaskIndexPanel.hasPendingApproval）：实时计数 + tree 字段 + 边路缓存聚合。 */
export function hasTreePendingApproval(store: PendingSignalsStoreLike, sessionId: string): boolean {
  const sid = String(sessionId)
  if (hasOwnPendingApproval(store, sid)) return true
  const session = store.getSessionEntity?.(sid)
  if ((session?.treePendingApprovalCount ?? session?.pendingApprovalCount ?? 0) > 0) return true
  return (store.getSideTasks?.(sid) ?? []).some(
    t => (store.sessionPendingApprovals?.get(String(t.id)) ?? 0) > 0
      || (t.pendingApprovalCount ?? 0) > 0,
  )
}

/** 树聚合口径（原 TaskIndexPanel.hasPendingQuestion）：实时列表 + tree 字段 + 边路缓存聚合。 */
export function hasTreePendingQuestion(store: PendingSignalsStoreLike, sessionId: string): boolean {
  const sid = String(sessionId)
  if (hasOwnPendingQuestion(store, sid)) return true
  const session = store.getSessionEntity?.(sid)
  if ((session?.treePendingQuestionCount ?? session?.pendingQuestionCount ?? 0) > 0) return true
  return (store.getSideTasks?.(sid) ?? []).some(
    t => (store.sessionPendingQuestions?.get(String(t.id))?.length ?? 0) > 0
      || (t.pendingQuestionCount ?? 0) > 0,
  )
}

/** 会话自身口径下取待处理信号种类（审批优先）；无则 null。主会话 / 边路 Tab 角标用。 */
export function sessionPendingKind(store: PendingSignalsStoreLike, sessionId: string): SessionPendingKind | null {
  if (hasOwnPendingApproval(store, sessionId)) return 'approval'
  if (hasOwnPendingQuestion(store, sessionId)) return 'question'
  return null
}

/** 边路任务缓存里的 VO 计数兜底：主会话缓存按边路 id 精确查找。 */
function sideTaskVoKind(
  store: PendingSignalsStoreLike,
  parentSessionId: string,
  sideSessionId: number,
): SessionPendingKind | null {
  const item = store.getSideTasks?.(parentSessionId)?.find(t => t.id === sideSessionId)
  if (!item) return null
  if ((item.pendingApprovalCount ?? 0) > 0) return 'approval'
  if ((item.pendingQuestionCount ?? 0) > 0) return 'question'
  return null
}

/**
 * 中心 Tab 的角标信号：chat 主页签按会话自身口径（树聚合的边路信号由边路自己的
 * Tab 呈现，聚合到主页签会重复且误导）；side_task / subagent 页签精确匹配其
 * sideSessionId。文件 / diff / 轨迹等无会话归属的页签恒为 null。
 */
export function tabPendingKind(
  store: PendingSignalsStoreLike,
  tab: { type: string; sideSessionId?: number },
  sessionKey: string | null | undefined,
): SessionPendingKind | null {
  if (tab.type === 'chat') {
    // 新建态（sessionKey 为空）没有真实会话，实时表不可能有它的键，直接不判
    if (!sessionKey) return null
    return sessionPendingKind(store, String(sessionKey))
  }
  if (tab.type === 'side_task' || tab.type === 'subagent') {
    const sid = tab.sideSessionId
    if (sid != null && sid > 0) {
      // 实时表按子会话 id 直查；子代理刷新后本就不重建 Tab，实时态即全部
      if ((store.sessionPendingApprovals?.get(String(sid)) ?? 0) > 0) return 'approval'
      if ((store.sessionPendingQuestions?.get(String(sid))?.length ?? 0) > 0) return 'question'
      // 边路缓存的 VO 计数按根主会话键组织，反查根键后精确匹配该边路条目（刷新后兜底）
      const root = store.findSideTaskRootKey?.(sid)
      return root ? sideTaskVoKind(store, root, sid) : null
    }
    return null
  }
  return null
}
