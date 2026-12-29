import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from './common/error-code.js';
import { SharedWorkspaceService } from './shared-workspace/shared-workspace.service.js';
import { SharedWorkspaceRepository } from './shared-workspace/shared-workspace.repository.js';
import type { SharedWorkspaceRepository as RepoType } from './shared-workspace/shared-workspace.repository.js';

/**
 * 2026-12-29 逻辑 BUG 评审复现锚点（backend-ts shared-workspace）。
 * 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-3。
 *
 * user.status 是三态：0=停用，1=启用，NULL=未设置（SSO/ECP 默认，按活跃处理，
 * 见 permission.isActiveAccount / auth.service / user.repository）。shared-workspace
 * 的 addMember 用 `target.status !== 1` 把 NULL 当停用拒绝，searchCandidates SQL 也只认
 * `status = 1`。已修复：统一走 isActiveAccount 与 (status = 1 OR status IS NULL)。
 */

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mao-shared-bug-'));
  const workspaces = new Map<number, {
    id: number; name: string; avatarUrl: string | null; creatorUserId: number; workspacePath: string;
  }>();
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
    findMembership: vi.fn(async (workspaceId: number, userId: number) => members.get(`${workspaceId}:${userId}`) ?? null),
  } as unknown as RepoType;

  const users = {
    findById: vi.fn(async (id: number) => {
      if (id === 4) return { id: 4, username: 'sso-user', displayName: 'SSO', avatarUrl: null, status: null };
      if (id === 3) return { id: 3, username: 'disabled', displayName: 'Off', avatarUrl: null, status: 0 };
      return null;
    }),
  };
  const service = new SharedWorkspaceService(repo, users, () => root);
  return { service, root, members };
}

describe('2026-12-29 共享工作区 status=NULL 三态口径', () => {
  it('status=NULL 的活跃用户应可加入共享工作区', async () => {
    const { service, root } = setup();
    try {
      const vo = await service.create(7, '协作');
      const added = await service.addMember(7, vo.id, 4);
      expect(added).toMatchObject({ userId: 4, role: 'MEMBER' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('对照：status=0 的停用用户仍应被拒绝', async () => {
    const { service, root } = setup();
    try {
      const vo = await service.create(7, '协作');
      await expect(service.addMember(7, vo.id, 3)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('候选人搜索的 SQL 同时包含 status = 1 与 status IS NULL', async () => {
    const query = vi.fn(async () => []);
    const repo = new SharedWorkspaceRepository({ query } as never);
    await repo.searchCandidates('sso', 20);
    const sql = query.mock.calls[0]?.[0] as string;
    expect(sql).toContain('(status = 1 OR status IS NULL)');
    expect(sql).not.toContain('deleted = 0 AND status = 1');
  });
});
