import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { SharedWorkspaceRole } from '@mao/contracts';
import type { Session } from './types.js';

export interface SharedWorkspaceMembership {
  workspaceId: number;
  userId: number;
  role: SharedWorkspaceRole;
}

export interface SharedWorkspaceAccessLookup {
  findMembership(workspaceId: number, userId: number): Promise<SharedWorkspaceMembership | null>;
  listMemberUserIds(workspaceId: number): Promise<number[]>;
  listWorkspaceIdsByUser(userId: number): Promise<number[]>;
  findWorkspace(workspaceId: number): Promise<{ id: number; name: string; creatorUserId: number; workspacePath: string } | null>;
}

export function isSharedWorkspaceSession(session: { sharedWorkspaceId?: number | null } | null | undefined): boolean {
  return session?.sharedWorkspaceId != null && session.sharedWorkspaceId > 0;
}

/**
 * 共享会话只判工作区成员身份；个人会话和通道会话仍要求 session.user_id === userId。
 * 边路 / 子代理沿父链找到主会话后仍走同一判定（调用方传入已解析的会话行即可，
 * 因为创建时已复制 shared_workspace_id）。
 */
export async function resolveSharedSessionAccess(
  userId: number,
  session: Session,
  lookup: SharedWorkspaceAccessLookup | null | undefined,
): Promise<{ allowed: boolean; membership: SharedWorkspaceMembership | null }> {
  if (!isSharedWorkspaceSession(session)) {
    return { allowed: session.userId === userId, membership: null };
  }
  if (lookup == null) {
    return { allowed: false, membership: null };
  }
  const membership = await lookup.findMembership(session.sharedWorkspaceId!, userId);
  return { allowed: membership != null, membership };
}

export async function assertSessionAccessible(
  userId: number,
  session: Session,
  lookup: SharedWorkspaceAccessLookup | null | undefined,
  deniedMessage = '无权操作该会话',
): Promise<SharedWorkspaceMembership | null> {
  const access = await resolveSharedSessionAccess(userId, session, lookup);
  if (!access.allowed) {
    throw new BusinessException(ErrorCode.FORBIDDEN, deniedMessage);
  }
  return access.membership;
}

export async function canManageSharedSessionLifecycle(
  userId: number,
  session: Session,
  lookup: SharedWorkspaceAccessLookup | null | undefined,
): Promise<boolean> {
  if (!isSharedWorkspaceSession(session)) {
    return session.userId === userId;
  }
  if (session.userId === userId) return true;
  const membership = lookup == null ? null : await lookup.findMembership(session.sharedWorkspaceId!, userId);
  return membership?.role === 'ADMIN';
}

/** 列表 / 搜索可见范围：个人属主会话 ∪ 自己是成员的共享会话。 */
export function accessibleSessionSql(alias = ''): { sql: string; paramCount: 2 } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return {
    sql: `(${col('user_id')} = ? OR ${col('shared_workspace_id')} IN (SELECT workspace_id FROM shared_workspace_member WHERE user_id = ?))`,
    paramCount: 2,
  };
}

export function accessibleSessionParams(userId: number): [number, number] {
  return [userId, userId];
}

type SessionAccessRow = { userId?: number | null };

type SessionAccessService<T extends SessionAccessRow = Session> = {
  getSession(id: number): Promise<T>;
  requireAccessibleSession?(sessionId: number, userId: number, deniedMessage?: string): Promise<T>;
  requireLifecycleSession?(sessionId: number, userId: number): Promise<T>;
};

/** 生产走成员判定；单测桩只有 getSession 时回落属主校验，避免把缺方法打成 500。 */
export async function requireAccessibleSessionCompat<T extends SessionAccessRow>(
  sessionService: SessionAccessService<T>,
  sessionId: number,
  userId: number,
  deniedMessage = '无权操作该会话',
): Promise<T> {
  if (typeof sessionService.requireAccessibleSession === 'function') {
    return sessionService.requireAccessibleSession(sessionId, userId, deniedMessage);
  }
  const session = await sessionService.getSession(sessionId);
  if (session.userId !== userId) {
    throw new BusinessException(ErrorCode.FORBIDDEN, deniedMessage);
  }
  return session;
}

export async function requireLifecycleSessionCompat<T extends SessionAccessRow>(
  sessionService: SessionAccessService<T>,
  sessionId: number,
  userId: number,
): Promise<T> {
  if (typeof sessionService.requireLifecycleSession === 'function') {
    return sessionService.requireLifecycleSession(sessionId, userId);
  }
  const session = await requireAccessibleSessionCompat(sessionService, sessionId, userId);
  if (session.userId !== userId) {
    throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
  }
  return session;
}
