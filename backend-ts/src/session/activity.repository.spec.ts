import { describe, expect, it, vi } from 'vitest';
import { SessionActivityRepository } from './activity.repository.js';

function mockDb(query: unknown[] = [], queryOne: unknown = null) {
  return {
    query: vi.fn(async () => query),
    queryOne: vi.fn(async () => queryOne),
    execute: vi.fn(async () => ({ affectedRows: 1, insertId: 1 })),
    insert: vi.fn(async () => 42),
  };
}

describe('SessionActivityRepository trace queries', () => {
  it('selectBySessionWindow applies inclusive lower and exclusive upper bounds', async () => {
    const db = mockDb([{ id: 1 }]);
    const repo = new SessionActivityRepository(db as never);
    await repo.selectBySessionWindow(3, '2026-10-09 10:00:00', '2026-10-09 10:05:00');
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('created_at >= ?');
    expect(sql).toContain('created_at < ?');
    expect(sql).toContain('ORDER BY created_at ASC, id ASC');
    expect(params).toEqual([3, '2026-10-09 10:00:00', '2026-10-09 10:05:00']);

    await repo.selectBySessionWindow(3, null, null);
    const [openSql, openParams] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(openSql).not.toContain('created_at >=');
    expect(openSql).not.toContain('created_at <');
    expect(openParams).toEqual([3]);
  });

  it('selectBySessionAndToolCallIds matches detail_json.toolCallId against the wanted JSON array', async () => {
    const db = mockDb([{ id: 7 }]);
    const repo = new SessionActivityRepository(db as never);
    expect(await repo.selectBySessionAndToolCallIds(3, ['tc1', 'tc2'])).toEqual([{ id: 7 }]);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('JSON_TABLE(CAST(? AS JSON)');
    expect(sql).toContain("JSON_EXTRACT(a.detail_json, '$.toolCallId')");
    expect(sql).toContain('a.session_id = ?');
    expect(params).toEqual([JSON.stringify(['tc1', 'tc2']), 3]);

    db.query.mockClear();
    expect(await repo.selectBySessionAndToolCallIds(3, [])).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });
});
