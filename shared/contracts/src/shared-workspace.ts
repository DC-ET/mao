/**
 * 共享工作区契约。角色枚举下沉本文件：desktop 汉化表用 `Record<SharedWorkspaceRole, 文案>`
 * 声明，漏项编译期即失败。
 */

export type SharedWorkspaceRole = 'ADMIN' | 'MEMBER';

export interface SharedWorkspaceVO {
  id: number;
  name: string;
  workspacePath: string;
  creatorUserId: number;
  role: SharedWorkspaceRole;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SharedWorkspaceMemberVO {
  userId: number;
  role: SharedWorkspaceRole;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface SharedWorkspaceMemberCandidateVO {
  id: number;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface SessionActorVO {
  id: number;
  displayName: string | null;
  avatarUrl: string | null;
}
