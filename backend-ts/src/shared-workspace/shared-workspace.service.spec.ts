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
    const workspaces = new Map<number, { id: number; name: string; avatarUrl: string | null; creatorUserId: number; workspacePath: string }>();
    const members = new Map<string, { workspaceId: number; userId: number; role: 'ADMIN' | 'MEMBER' }>();
    let nextId = 1;
    const repo = {
      insertPending: vi.fn(async (name: string, creatorUserId: number, placeholderPath: string) => {
        const id = nextId++;
        workspaces.set(id, { id, name, avatarUrl: null, creatorUserId, workspacePath: placeholderPath });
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
      updateProfile: vi.fn(async (id: number, patch: { name?: string; avatarUrl?: string | null }) => {
        const row = workspaces.get(id);
        if (!row) return;
        if (patch.name !== undefined) row.name = patch.name;
        if (patch.avatarUrl !== undefined) row.avatarUrl = patch.avatarUrl;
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

  it('普通成员不能改名、换头像或加人', async () => {
    const { service, members } = setup();
    const vo = await service.create(7, '协作');
    members.set(`${vo.id}:8`, { workspaceId: vo.id, userId: 8, role: 'MEMBER' });
    await expect(service.update(8, vo.id, { name: '新名' })).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    await expect(service.update(8, vo.id, { avatarUrl: '/uploads/8/a.png' })).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    await expect(service.addMember(8, vo.id, 2)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
  });

  it('管理员可改名和换头像，成员共用同一份', async () => {
    const { service } = setup();
    const vo = await service.create(7, '协作');
    expect(vo.avatarUrl).toBeNull();

    const renamed = await service.update(7, vo.id, { name: '  新名字  ' });
    expect(renamed.name).toBe('新名字');
    expect(renamed.avatarUrl).toBeNull();

    const withAvatar = await service.update(7, vo.id, { avatarUrl: ' /uploads/7/logo.png ' });
    expect(withAvatar.name).toBe('新名字');
    expect(withAvatar.avatarUrl).toBe('/uploads/7/logo.png');

    // 列表（成员视角）读到的是同一份
    const [mine] = await service.listMine(7);
    expect(mine.name).toBe('新名字');
    expect(mine.avatarUrl).toBe('/uploads/7/logo.png');
  });

  it('头像传 null 或空串恢复默认；非法地址与空 patch 被拒', async () => {
    const { service } = setup();
    const vo = await service.create(7, '协作');
    await service.update(7, vo.id, { avatarUrl: 'https://cdn.example.com/a.png' });
    expect((await service.update(7, vo.id, { avatarUrl: null })).avatarUrl).toBeNull();
    expect((await service.update(7, vo.id, { avatarUrl: '   ' })).avatarUrl).toBeNull();

    await expect(service.update(7, vo.id, { avatarUrl: 'javascript:alert(1)' })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.update(7, vo.id, { avatarUrl: '/uploads/../../etc/passwd' })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.update(7, vo.id, { avatarUrl: 123 })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.update(7, vo.id, {})).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    // 被拒的请求不能落库
    expect((await service.listMine(7))[0].avatarUrl).toBeNull();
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

  it('列表带最近使用时间，从未使用为 null', async () => {
    const { service, repo } = setup();
    const vo = await service.create(7, '协作');
    const baseRow = await repo.findById(vo.id);
    (repo.listByMember as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { ...baseRow, role: 'ADMIN', lastUsedAt: '2026-12-24 10:00:00' },
    ]);
    expect((await service.listMine(7))[0].lastUsedAt).toBe('2026-12-24 10:00:00');
    expect((await service.listMine(7))[0].lastUsedAt).toBeNull();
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
