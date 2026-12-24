import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../common/error-code.js';
import { SharedWorkspaceService } from './shared-workspace.service.js';
import type { SharedWorkspaceRepository } from './shared-workspace.repository.js';

function codeOf(error: unknown): number {
  return (error as { code: number }).code;
}

describe('SharedWorkspaceService', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'mao-shared-'));
    const workspaces = new Map<number, { id: number; name: string; creatorUserId: number; workspacePath: string }>();
    const members = new Map<string, { workspaceId: number; userId: number; role: 'ADMIN' | 'MEMBER' }>();
    let nextId = 1;
    const repo = {
      insertPending: vi.fn(async (name: string, creatorUserId: number, placeholderPath: string) => {
        const id = nextId++;
        workspaces.set(id, { id, name, creatorUserId, workspacePath: placeholderPath });
        return id;
      }),
      insertMember: vi.fn(async (workspaceId: number, userId: number, role: 'ADMIN' | 'MEMBER') => {
        members.set(`${workspaceId}:${userId}`, { workspaceId, userId, role });
      }),
      updatePath: vi.fn(async (id: number, workspacePath: string) => {
        const row = workspaces.get(id);
        if (row) row.workspacePath = workspacePath;
      }),
      findById: vi.fn(async (id: number) => workspaces.get(id) ?? null),
      deleteById: vi.fn(async (id: number) => {
        workspaces.delete(id);
        for (const key of [...members.keys()]) {
          if (key.startsWith(`${id}:`)) members.delete(key);
        }
      }),
      listByMember: vi.fn(async (userId: number) => {
        return [...members.values()]
          .filter((m) => m.userId === userId)
          .map((m) => ({ ...workspaces.get(m.workspaceId)!, role: m.role }));
      }),
      findMembership: vi.fn(async (workspaceId: number, userId: number) => members.get(`${workspaceId}:${userId}`) ?? null),
      updateName: vi.fn(async (id: number, name: string) => {
        const row = workspaces.get(id);
        if (row) row.name = name;
      }),
      listMembers: vi.fn(async (workspaceId: number) => {
        return [...members.values()]
          .filter((m) => m.workspaceId === workspaceId)
          .map((m) => ({ ...m, id: 1, username: `u${m.userId}`, displayName: `U${m.userId}`, avatarUrl: null, status: 1 }));
      }),
      updateMemberRole: vi.fn(async (workspaceId: number, userId: number, role: 'ADMIN' | 'MEMBER') => {
        const row = members.get(`${workspaceId}:${userId}`);
        if (row) row.role = role;
      }),
      searchCandidates: vi.fn(async () => [{ id: 2, username: 'bob', displayName: 'Bob', avatarUrl: null }]),
      listMemberUserIds: vi.fn(async () => []),
      listWorkspaceIdsByUser: vi.fn(async () => []),
    } as unknown as SharedWorkspaceRepository;
    const users = {
      findById: vi.fn(async (id: number) => {
        if (id === 2) return { id: 2, username: 'bob', displayName: 'Bob', avatarUrl: null, status: 1 };
        if (id === 3) return { id: 3, username: 'off', displayName: 'Off', avatarUrl: null, status: 0 };
        return null;
      }),
    };
    const service = new SharedWorkspaceService(repo, users, () => root);
    return { service, repo, root, members };
  }

  it('创建后写入管理员并建目录', async () => {
    const { service, root } = setup();
    const vo = await service.create(7, '  协作空间  ');
    expect(vo.name).toBe('协作空间');
    expect(vo.role).toBe('ADMIN');
    expect(vo.workspacePath).toBe(join(root, 'shared-workspaces', String(vo.id)));
    expect(existsSync(vo.workspacePath)).toBe(true);
  });

  it('拒绝空名称和超长名称', async () => {
    const { service } = setup();
    await expect(service.create(7, '   ')).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.create(7, 'x'.repeat(65))).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });

  it('普通成员不能改名或加人', async () => {
    const { service, members } = setup();
    const vo = await service.create(7, '协作');
    members.set(`${vo.id}:8`, { workspaceId: vo.id, userId: 8, role: 'MEMBER' });
    await expect(service.rename(8, vo.id, '新名')).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    await expect(service.addMember(8, vo.id, 2)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
  });

  it('管理员可添加启用用户，拒绝停用账号和重复成员', async () => {
    const { service } = setup();
    const vo = await service.create(7, '协作');
    const added = await service.addMember(7, vo.id, 2);
    expect(added.role).toBe('MEMBER');
    await expect(service.addMember(7, vo.id, 2)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.addMember(7, vo.id, 3)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });

  it('不能修改创建人角色', async () => {
    const { service } = setup();
    const vo = await service.create(7, '协作');
    await expect(service.updateMemberRole(7, vo.id, 7, 'MEMBER')).rejects.toMatchObject({
      code: ErrorCode.PARAM_INVALID.code,
    });
  });

  it('候选人关键字为空返回空列表', async () => {
    const { service, repo } = setup();
    expect(await service.searchCandidates('  ')).toEqual([]);
    expect(repo.searchCandidates).not.toHaveBeenCalled();
    expect(await service.searchCandidates('bo')).toHaveLength(1);
  });

  it('创建失败会回滚工作区行', async () => {
    const { service, repo } = setup();
    (repo.insertMember as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('db down'));
    await expect(service.create(7, '协作')).rejects.toThrow('db down');
    expect(repo.deleteById).toHaveBeenCalled();
  });
});

describe('normalize via create errors', () => {
  it('codeOf helper exists', () => {
    expect(codeOf({ code: 1 })).toBe(1);
  });
});
