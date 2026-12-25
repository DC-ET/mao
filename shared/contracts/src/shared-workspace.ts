/**
 * 共享工作区契约。角色枚举下沉本文件：desktop 汉化表用 `Record<SharedWorkspaceRole, 文案>`
 * 声明，漏项编译期即失败。
 */

export type SharedWorkspaceRole = 'ADMIN' | 'MEMBER';

export interface SharedWorkspaceVO {
  id: number;
  name: string;
  /** 自定义头像 URL；null 表示未设置，客户端回落默认头像。名称与头像都归工作区所有，成员共用一份。 */
  avatarUrl: string | null;
  workspacePath: string;
  creatorUserId: number;
  role: SharedWorkspaceRole;
  createdAt?: string | null;
  updatedAt?: string | null;
  /** 最近使用时间：工作区内未删除会话最晚的 updated_at；从未使用为 null。 */
  lastUsedAt?: string | null;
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
