import { describe, expect, it, vi } from 'vitest';
import { Db } from '../db/db.js';
import { fakeDbPool } from '../testing/fake-db-pool.js';
import { BrowserReplayArchiveRepository } from './browser-replay-archive.repository.js';

function setup(rows: unknown[] = [], affectedRows = 1) {
  const query = vi.fn(async (options: { sql: string }) => options.sql.trimStart().startsWith('SELECT') ? [rows, []] : [{ affectedRows }, []]);
  const execute = vi.fn(async (..._args: unknown[]) => [{ affectedRows }, []]);
  const executeText = vi.fn(async (..._args: unknown[]) => [{ affectedRows }, []]);
  const db = new Db(fakeDbPool({ query, execute, executeText }));
  return { repo: new BrowserReplayArchiveRepository(db), query, execute, executeText };
}

function sqlOf(fn: { mock: { calls: unknown[][] } }): string {
  return (fn.mock.calls[0][0] as { sql: string }).sql;
}

describe('BrowserReplayArchiveRepository', () => {
  it('可读记录只认 archived 且未过期，并按 session/live 查询', async () => {
    const { repo, query } = setup([{ id: 1 }]);
    await repo.getReadableBySessionLive(9, 'L1');
    expect(sqlOf(query)).toContain("status = 'archived' AND archive_expires_at > NOW()");
    expect((query.mock.calls[0][0] as unknown as { values: unknown[] }).values).toEqual([9, 'L1']);
  });

  it('claim 只回收 pending/failed 或过期 archiving，并更换 token', async () => {
    const row = { id: 1, sessionId: 9, liveId: 'L1' };
    const { repo, query } = setup([{ ...row, generation: 2, claimToken: 'new' }]);
    const claimed = await repo.claim(row as never, new Date('2026-01-01'));
    expect(claimed?.claimToken).toBe('new');
    expect(sqlOf(query)).toContain("status = 'archiving' AND claim_expires_at < ?");
  });

  it('markArchived 使用 token+generation CAS', async () => {
    const row = { id: 1, claimToken: 't', generation: 2 };
    const { repo, query } = setup([], 0);
    expect(await repo.markArchived(row as never, new Date())).toBe(false);
    expect(sqlOf(query)).toContain("status = 'archiving' AND claim_token = ? AND generation = ?");
  });

  it('fence 删除保留旧租约到期时间，避免仍在途的 PUT 与删除交错', async () => {
    const { repo, query } = setup();
    await repo.fenceAndMarkDeleting(9);
    expect(sqlOf(query)).toContain('generation = generation + 1');
    expect(sqlOf(query)).not.toContain('claim_expires_at = NULL');
  });

  it('owner 列表按 session.user_id 收敛，而非归档写入身份', async () => {
    const { repo, query } = setup();
    await repo.listForUserPage(7, {}, null, null, 2001);
    expect(sqlOf(query)).toContain('s.user_id = ?');
    expect(sqlOf(query)).toContain('s.deleted = 0');
  });

  it('JOIN 列表完整限定归档列，避免 id/status 等歧义', async () => {
    const { repo, query } = setup();
    await repo.listForAdminPage({}, null, null, 20);
    const sql = sqlOf(query);
    expect(sql).toContain('a.id, a.user_id AS userId');
    expect(sql).toContain('a.status, a.generation');
    expect(sql).not.toMatch(/SELECT\s+id\s*,/);
  });

  it('dateStrings 行在仓库边界还原为 Date', async () => {
    const { repo } = setup([{
      id: 1, claimExpiresAt: '2026-11-30 12:00:00', archiveExpiresAt: '2026-12-01 12:00:00',
      createdAt: '2026-11-30 10:00:00', updatedAt: '2026-11-30 11:00:00',
    }]);
    const row = await repo.findBySessionLive(9, 'L1');
    expect(row?.claimExpiresAt).toBeInstanceOf(Date);
    expect(row?.archiveExpiresAt).toBeInstanceOf(Date);
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it('首次 upsert 锁 session 行，已删会话不会补建归档', async () => {
    const { query, execute } = setup();
    query.mockImplementation(async (options: { sql: string }) => (
      options.sql.includes('FROM session') ? [[], []] : [[{ id: 1 }], []]
    ));
    const conn = {
      query, execute, release: vi.fn(), destroy: vi.fn(),
      beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    };
    const db = new Db({ getConnection: vi.fn(async () => conn) } as never);
    const transactionalRepo = new BrowserReplayArchiveRepository(db);
    const row = await transactionalRepo.upsertPending({
      userId: 7, sessionId: 99, liveId: 'L1', startedAt: 1, endedAt: 2,
      frameCount: 0, durationMs: 0, approxBytes: 0, truncated: false, pageUrl: null,
    }, { storage: 'oss', bucket: 'bucket', objectPrefix: 'browser-replays/7/99/L1/' });
    expect(row).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([options]) => String((options as { sql: string }).sql).includes('FOR SHARE'))).toBe(true);
  });

  it('活跃会话首次 upsert 在同一事务内锁会话并写入索引', async () => {
    const { query, execute } = setup();
    query.mockImplementation(async (options: { sql: string }) => {
      if (options.sql.includes('FROM session')) return [[{ id: 99 }], []];
      if (options.sql.includes('FROM browser_replay_archive')) return [[{ id: 1, sessionId: 99, liveId: 'L1' }], []];
      return [[], []];
    });
    const commit = vi.fn(async () => undefined);
    const conn = {
      query, execute, release: vi.fn(), destroy: vi.fn(), commit,
      beginTransaction: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    };
    const db = new Db({ getConnection: vi.fn(async () => conn) } as never);
    const row = await new BrowserReplayArchiveRepository(db).upsertPending({
      userId: 7, sessionId: 99, liveId: 'L1', startedAt: 1, endedAt: 2,
      frameCount: 0, durationMs: 0, approxBytes: 0, truncated: false, pageUrl: null,
    }, { storage: 'oss', bucket: 'bucket', objectPrefix: 'browser-replays/7/99/L1/' });
    expect(row?.id).toBe(1);
    expect(commit).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ sql: expect.stringContaining('INSERT INTO browser_replay_archive') }));
  });

  it('删除认领使用 CAS 并推进 generation', async () => {
    const { repo, query } = setup();
    await repo.claimDeleting({ id: 1, sessionId: 9, liveId: 'L1' } as never);
    const sql = sqlOf(query);
    expect(sql).toContain("status = 'deleting'");
    expect(sql).toContain('generation = generation + 1');
    expect(sql).toContain('claim_expires_at <= NOW()');
    expect(sql).not.toContain('claim_token IS NULL');
  });

  it('删除队列不占用其它进程有效租约的扫描窗口', async () => {
    const { repo, query } = setup();
    await repo.listDeleting(200);
    expect(sqlOf(query)).toContain('claim_expires_at IS NULL OR claim_expires_at <= NOW()');
    expect(sqlOf(query)).not.toContain('claim_token IS NULL');
  });

  it('删除失败释放租约并后移 updated_at，避免失败行饿死后续任务', async () => {
    const { repo, query } = setup();
    await repo.releaseDeleting({ id: 1, claimToken: 't', generation: 3 } as never);
    expect(sqlOf(query)).toContain('claim_token = NULL, claim_expires_at = NULL, updated_at = NOW()');
  });
});
