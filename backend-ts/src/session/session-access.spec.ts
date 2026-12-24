import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../common/error-code.js';
import {
  accessibleSessionParams,
  accessibleSessionSql,
  assertSessionAccessible,
  canManageSharedSessionLifecycle,
  isSharedWorkspaceSession,
  resolveSharedSessionAccess,
} from './session-access.js';
import type { Session } from './types.js';

const personal: Session = { id: 1, userId: 7 };
const shared: Session = { id: 2, userId: 7, sharedWorkspaceId: 9 };

describe('session access', () => {
  it('个人会话仍要求属主', async () => {
    expect(isSharedWorkspaceSession(personal)).toBe(false);
    expect((await resolveSharedSessionAccess(7, personal, null)).allowed).toBe(true);
    expect((await resolveSharedSessionAccess(8, personal, null)).allowed).toBe(false);
  });

  it('共享会话按成员判定，非成员拒绝', async () => {
    const lookup = {
      findMembership: vi.fn(async (_w: number, userId: number) => (userId === 8 ? { workspaceId: 9, userId: 8, role: 'MEMBER' as const } : null)),
      listMemberUserIds: vi.fn(async () => [7, 8]),
      listWorkspaceIdsByUser: vi.fn(async () => [9]),
      findWorkspace: vi.fn(async () => null),
    };
    expect((await resolveSharedSessionAccess(8, shared, lookup)).allowed).toBe(true);
    expect((await resolveSharedSessionAccess(3, shared, lookup)).allowed).toBe(false);
    await expect(assertSessionAccessible(3, shared, lookup)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
  });

  it('共享会话归档删除：创建人或管理员', async () => {
    const lookup = {
      findMembership: vi.fn(async (_w: number, userId: number) => {
        if (userId === 8) return { workspaceId: 9, userId: 8, role: 'MEMBER' as const };
        if (userId === 9) return { workspaceId: 9, userId: 9, role: 'ADMIN' as const };
        return null;
      }),
      listMemberUserIds: vi.fn(async () => []),
      listWorkspaceIdsByUser: vi.fn(async () => []),
      findWorkspace: vi.fn(async () => null),
    };
    expect(await canManageSharedSessionLifecycle(7, shared, lookup)).toBe(true);
    expect(await canManageSharedSessionLifecycle(8, shared, lookup)).toBe(false);
    expect(await canManageSharedSessionLifecycle(9, shared, lookup)).toBe(true);
  });

  it('可见范围 SQL 同时绑定属主与成员', () => {
    expect(accessibleSessionSql('s').sql).toContain('s.user_id');
    expect(accessibleSessionParams(7)).toEqual([7, 7]);
  });
});
