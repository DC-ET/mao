import { rememberSharedWorkspaceAvatar } from './sharedWorkspaceAvatars'
import { rememberSharedWorkspaceName } from './sharedWorkspaceNames'

/**
 * 套用服务端推来的「共享工作区改名 / 换头像」事件（shared_workspace_updated）。
 *
 * 名称与头像归工作区所有、成员共用一份：管理员改完后服务端推给全部成员，
 * 在线成员的任务栏 / 工作区选择器 / 成员抽屉立刻跟着变，不必等下次刷新。
 * 载荷非法（缺 workspaceId）时静默忽略，保留当前显示。
 */
export function applySharedWorkspaceUpdate(data: unknown): void {
  const payload = data as { workspaceId?: unknown; name?: unknown; avatarUrl?: unknown } | null | undefined
  const id = Number(payload?.workspaceId)
  if (!Number.isSafeInteger(id) || id <= 0) return
  rememberSharedWorkspaceName(id, typeof payload?.name === 'string' ? payload.name : null)
  rememberSharedWorkspaceAvatar(id, typeof payload?.avatarUrl === 'string' ? payload.avatarUrl : null)
}
