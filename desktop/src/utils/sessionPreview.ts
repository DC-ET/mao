import type { Session, TaskPhase } from '../stores/session/types'
import { isChildSessionType } from './sessionOpenTarget'

/** 切会话乐观预提交要写入 TaskView 的六个 refs（整组覆盖，不保留旧会话值）。 */
export interface SessionPreviewPatch {
  agentId: string
  executionMode: Session['executionMode']
  permissionLevel: string
  projectKey: string
  workspace: string
  currentPhase: TaskPhase
}

/**
 * 会话切换乐观预提交的取数（技术方案 2026-12-29 §3.3 / D3）：
 * 列表实体（groups / 列表与详情同源 enrichSessions → toSessionVO）存在、目标不是当前 active、
 * 不是子会话、身份字段（executionMode / agentId / permissionLevel）齐全时返回完整补丁；
 * 任一条件不满足返回 null（调用方退回等 detail，不用列表实体回写已确认字段）。
 */
export function sessionPreviewFromEntity(
  entity: Session | null | undefined,
  activeSessionId: string | null | undefined,
  livePhase?: TaskPhase | null,
): SessionPreviewPatch | null {
  if (!entity) return null
  if (String(entity.id) === String(activeSessionId ?? '')) return null
  if (isChildSessionType(entity.sessionType)) return null
  const executionMode = entity.executionMode
  const agentId = entity.agentId
  const permissionLevel = entity.permissionLevel
  if (!executionMode || !agentId || !permissionLevel) return null
  return {
    agentId: String(agentId),
    executionMode,
    permissionLevel,
    projectKey: entity.projectKey || '',
    workspace: entity.workspace || '',
    currentPhase: livePhase || (entity.phase as TaskPhase) || 'IDLE',
  }
}

/**
 * detail 快照合并前的 unread 处理（技术方案 2026-12-29 D14）：
 * 点开未读会话时 PUT read 与 detail 并行，detail 可能带回 read 提交前的旧 unread=true；
 * 本地实体已明确 unread=false 时强制快照为已读（不闪回圆点、不触发第二条 PUT），否则保留快照值。
 */
export function detailSnapshotForMerge<T extends { unread?: boolean }>(
  data: T,
  localUnread: boolean | undefined,
): T {
  if (localUnread === false && data.unread) return { ...data, unread: false }
  return data
}
