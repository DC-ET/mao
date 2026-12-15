import { describe, expect, it, vi } from 'vitest';
import { MysqlUserAgentModelRepository } from './user-agent-model.repository.js';

function mockDb() {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(async () => ({ affectedRows: 1, insertId: 1 })),
  };
}

describe('MysqlUserAgentModelRepository', () => {
  it('findEffective 用一次联表查询同时校验 Agent 有效性与偏好', async () => {
    const db = mockDb();
    const repo = new MysqlUserAgentModelRepository(db as never);
    await repo.findEffective(7, 5);
    expect(db.queryOne).toHaveBeenCalledTimes(1);
    const [sql, params] = db.queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM `user_agent_model_preference` p');
    expect(sql).toContain('JOIN `agent` a');
    expect(sql).toContain('a.`deleted` = 0');
    expect(sql).toContain('a.`enabled` = 1');
    expect(params).toEqual([7, 5]);
  });

  it('upsert 依赖唯一键覆盖写', async () => {
    const db = mockDb();
    const repo = new MysqlUserAgentModelRepository(db as never);
    await repo.upsert(7, 5, 20);
    const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(params).toEqual([7, 5, 20]);
  });

  it('delete 按 user_id + agent_id 删除', async () => {
    const db = mockDb();
    const repo = new MysqlUserAgentModelRepository(db as never);
    await repo.delete(7, 5);
    const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('DELETE FROM `user_agent_model_preference`');
    expect(params).toEqual([7, 5]);
  });

  it('listByUser 按 agent_id 排序', async () => {
    const db = mockDb();
    const repo = new MysqlUserAgentModelRepository(db as never);
    await repo.listByUser(7);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ORDER BY `agent_id` ASC');
    expect(params).toEqual([7]);
  });
});
