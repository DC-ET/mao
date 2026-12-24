import { describe, expect, it, vi } from 'vitest';
import { SessionService } from './session.service.js';
import { SessionRepository } from './session.repository.js';
import type { Session } from './types.js';

function makeService() {
  const sessionRepo = {
    findById: vi.fn(async () => null),
    list: vi.fn(async () => []),
    updateFavorite: vi.fn(async () => 1),
  };
  const service = Object.create(SessionService.prototype) as SessionService & {
    sessionRepo: typeof sessionRepo;
  };
  service.sessionRepo = sessionRepo;
  return { service, sessionRepo };
}

const baseSession = (overrides: Partial<Session> = {}): Session => ({
  id: 5,
  userId: 7,
  agentId: 9,
  title: 't',
  status: 'ACTIVE',
  phase: 'IDLE',
  executionMode: 'CLOUD',
  sessionType: 'NORMAL',
  updatedAt: '2026-12-01 10:00:00',
  ...overrides,
}) as Session;

describe('SessionService 会话收藏（技术方案 2026-12-23）', () => {
  it('updateFavorite：主会话写收藏标记', async () => {
    const { service, sessionRepo } = makeService();
    sessionRepo.findById.mockResolvedValueOnce(baseSession() as never);
    await service.updateFavorite(5, true);
    expect(sessionRepo.updateFavorite).toHaveBeenCalledWith(5, true);
  });

  it('updateFavorite：子代理 / 边路任务拒绝收藏', async () => {
    const { service, sessionRepo } = makeService();
    sessionRepo.findById.mockResolvedValueOnce(baseSession({ sessionType: 'SUBAGENT' }) as never);
    await expect(service.updateFavorite(5, true)).rejects.toThrow(/仅主会话支持收藏/);
    expect(sessionRepo.updateFavorite).not.toHaveBeenCalled();

    sessionRepo.findById.mockResolvedValueOnce(baseSession({ sessionType: 'SIDE_TASK' }) as never);
    await expect(service.updateFavorite(5, true)).rejects.toThrow(/仅主会话支持收藏/);
    expect(sessionRepo.updateFavorite).not.toHaveBeenCalled();
  });

  it('updateFavorite：会话不存在抛 SESSION_NOT_FOUND', async () => {
    const { service, sessionRepo } = makeService();
    sessionRepo.findById.mockResolvedValueOnce(null);
    await expect(service.updateFavorite(5, true)).rejects.toThrow();
    expect(sessionRepo.updateFavorite).not.toHaveBeenCalled();
  });

  it('listFavoriteSessions：只查当前用户 ACTIVE 主会话的 is_favorite = 1，按 updated_at 倒序', async () => {
    const { service, sessionRepo } = makeService();
    await service.listFavoriteSessions(7);
    expect(sessionRepo.list).toHaveBeenCalledTimes(2);
    const [personalSql, personalParams, orderSql] = sessionRepo.list.mock.calls[0] as unknown as [string, unknown[], string];
    expect(personalSql).toContain('user_id = ?');
    expect(personalSql).toContain("session_type NOT IN ('SUBAGENT', 'SIDE_TASK')");
    expect(personalSql).toContain('status = ?');
    expect(personalSql).toContain('is_favorite = 1');
    expect(personalSql).toContain('shared_workspace_id IS NULL');
    expect(personalParams).toEqual([7, 7, 'ACTIVE']);
    expect(orderSql).toBe('ORDER BY updated_at DESC, id DESC');
    const [sharedSql, sharedParams] = sessionRepo.list.mock.calls[1] as unknown as [string, unknown[]];
    expect(sharedSql).toContain('session_user_state');
    expect(sharedParams).toEqual([7, 7, 'ACTIVE', 7]);
  });
});

describe('SessionRepository.updateFavorite', () => {
  it('写 is_favorite 且显式保持 updated_at 不变（阻止 ON UPDATE 自动刷新）', async () => {
    const db = {
      execute: vi.fn(async () => ({ affectedRows: 1 })),
    };
    const repo = new SessionRepository(db as never);
    expect(await repo.updateFavorite(5, true)).toBe(1);
    const [sql, params] = db.execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('`is_favorite` = ?');
    expect(sql).toContain('`updated_at` = `updated_at`');
    expect(sql).toContain('deleted = 0');
    expect(params).toEqual([1, 5]);

    await repo.updateFavorite(5, false);
    const [sql2, params2] = db.execute.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql2).toContain('`is_favorite` = ?');
    expect(params2).toEqual([0, 5]);
  });
});
