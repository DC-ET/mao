import type { SharedWorkspaceRole } from '@mao/contracts'

/** 共享工作区角色汉化：Record 穷尽契约联合，漏项编译失败。 */
export const SHARED_WORKSPACE_ROLE_LABELS: Record<SharedWorkspaceRole, string> = {
  ADMIN: '管理员',
  MEMBER: '成员',
}
