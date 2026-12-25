import { describe, expect, it, vi } from 'vitest';
import { MemorySnapshotRepository } from './memory-snapshot.repository.js';

function mockDb() {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(async () => ({ affectedRows: 1, insertId: 0 })),
  };
}

describe('MemorySnapshotRepository', () => {
  it('selectBySessionId 命中与 miss', async () => {
    const db = mockDb();
    const repo = new MemorySnapshotRepository(db as never);

    expect(await repo.selectBySessionId(811)).toBeNull();
    expect(db.queryOne).toHaveBeenCalledWith(
      expect.stringContaining('FROM session_memory_snapshot WHERE session_id = ?'),
      [811],
    );

    db.queryOne.mockResolvedValueOnce({ sessionId: 811, userId: 7 });
    expect(await repo.selectBySessionId(811)).toEqual({ sessionId: 811, userId: 7 });
  });

  it('upsert 首次插入', async () => {
    const db = mockDb();
    const repo = new MemorySnapshotRepository(db as never);

    await repo.upsert({
      sessionId: 811,
      userId: 7,
      projectKey: 'mao',
      memoriesJson: '[]',
      memoriesHash: 'h',
    });

    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO session_memory_snapshot'),
      [811, 7, 'mao', '[]', 'h'],
    );
  });

  it('upsert 冲突键时整列覆盖写回（不是 no-op）', async () => {
    const db = mockDb();
    const repo = new MemorySnapshotRepository(db as never);

    await repo.upsert({
      sessionId: 811,
      userId: 67,
      projectKey: '',
      memoriesJson: '[{"scope":"USER","projectKey":null,"content":"x"}]',
      memoriesHash: 'h2',
    });

    const [sql] = db.execute.mock.calls[0] as [string];
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(sql).toContain('user_id = VALUES(user_id)');
    expect(sql).toContain('project_key = VALUES(project_key)');
    expect(sql).toContain('memories_json = VALUES(memories_json)');
    expect(sql).toContain('memories_hash = VALUES(memories_hash)');
    expect(sql).not.toContain('session_id = VALUES(session_id)');
  });

  it('deleteBySessionId 返回影响行数', async () => {
    const db = mockDb();
    const repo = new MemorySnapshotRepository(db as never);

    expect(await repo.deleteBySessionId(811)).toBe(1);
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM session_memory_snapshot WHERE session_id = ?'),
      [811],
    );

    db.execute.mockResolvedValueOnce({ affectedRows: 0, insertId: 0 });
    expect(await repo.deleteBySessionId(812)).toBe(0);
  });
});
