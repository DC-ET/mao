import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemorySnapshotService } from './memory-snapshot.service.js';
import type { SessionMemorySnapshotRow, MemorySnapshotRepository } from './memory-snapshot.repository.js';
import type { MemoryHint } from './types.js';

const HINTS: MemoryHint[] = [
  { id: 11, scope: 'USER', projectKey: null, content: '输出报告用中文' },
  { id: 12, scope: 'PROJECT', projectKey: 'mao', content: '该仓库测试用 Vitest' },
];
const HINTS_JSON = JSON.stringify(HINTS);
const HINTS_HASH = createHash('sha256').update(HINTS_JSON).digest('hex');

function row(overrides: Partial<SessionMemorySnapshotRow> = {}): SessionMemorySnapshotRow {
  return {
    sessionId: 811,
    userId: 7,
    projectKey: 'mao',
    memoriesJson: HINTS_JSON,
    memoriesHash: HINTS_HASH,
    createdAt: '2026-12-25 10:00:00.000',
    updatedAt: '2026-12-25 10:00:00.000',
    ...overrides,
  };
}

function setup(initial: SessionMemorySnapshotRow | null = null) {
  const repo = {
    selectBySessionId: vi.fn(async () => initial),
    upsert: vi.fn(async () => {}),
    deleteBySessionId: vi.fn(async () => 1),
  } as unknown as MemorySnapshotRepository;
  const service = new MemorySnapshotService(repo);
  return { repo, service };
}

const identity = { userId: 7, projectKey: 'mao' };

describe('MemorySnapshotService resolve', () => {
  it('无快照时查库并落库', async () => {
    const { repo, service } = setup();
    const load = vi.fn(async () => HINTS);

    const hints = await service.resolve(811, identity, load);

    expect(hints).toEqual(HINTS);
    expect(load).toHaveBeenCalledOnce();
    expect(repo.upsert).toHaveBeenCalledOnce();
    const [arg] = vi.mocked(repo.upsert).mock.calls[0];
    expect(arg).toMatchObject({ sessionId: 811, userId: 7, projectKey: 'mao', memoriesJson: HINTS_JSON });
    expect(arg.memoriesHash).toBe(HINTS_HASH);
  });

  it('有快照且身份一致时用快照，不再查库（记忆库已变也不影响本会话）', async () => {
    const { repo, service } = setup(row());
    const load = vi.fn(async () => [{ id: 99, scope: 'USER' as const, projectKey: null, content: '新记忆' }]);

    const hints = await service.resolve(811, identity, load);

    expect(hints).toEqual(HINTS);
    expect(load).not.toHaveBeenCalled();
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('空记忆会话同样冻结：无快照时查库为空也落 []，后续不重复查库', async () => {
    const { repo, service } = setup();
    const load = vi.fn(async () => [] as MemoryHint[]);

    expect(await service.resolve(811, identity, load)).toEqual([]);
    expect(load).toHaveBeenCalledOnce();
    const [arg] = vi.mocked(repo.upsert).mock.calls[0];
    expect(arg).toMatchObject({ sessionId: 811, userId: 7, projectKey: 'mao', memoriesJson: '[]' });
  });

  it('快照为空数组时命中后不再查库', async () => {
    const { repo, service } = setup(row({ memoriesJson: '[]', memoriesHash: 'h' }));
    const load = vi.fn(async () => HINTS);

    expect(await service.resolve(811, identity, load)).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('projectKey 为 null 时按空串比较并落库', async () => {
    const { repo, service } = setup(row({ projectKey: '' }));
    const load = vi.fn(async () => HINTS);

    expect(await service.resolve(811, { userId: 7, projectKey: null }, load)).toEqual(HINTS);
    expect(load).not.toHaveBeenCalled();

    const fresh = setup();
    await fresh.service.resolve(811, { userId: 7, projectKey: null }, vi.fn(async () => HINTS));
    expect(vi.mocked(fresh.repo.upsert).mock.calls[0][0]).toMatchObject({ projectKey: '' });
  });

  it('运行身份变化（群聊换发言者）时重查并覆盖写回，不把旧身份记忆注给新身份', async () => {
    const { repo, service } = setup(row({ userId: 7 }));
    const other: MemoryHint[] = [{ id: 21, scope: 'USER', projectKey: null, content: '别人的记忆' }];
    const load = vi.fn(async () => other);

    const hints = await service.resolve(811, { userId: 67, projectKey: 'mao' }, load);

    expect(hints).toEqual(other);
    expect(load).toHaveBeenCalledOnce();
    expect(repo.upsert).toHaveBeenCalledOnce();
    expect(vi.mocked(repo.upsert).mock.calls[0][0]).toMatchObject({ userId: 67, memoriesJson: JSON.stringify(other) });
  });

  it('projectKey 变化时重查并覆盖写回', async () => {
    const { repo, service } = setup(row({ projectKey: 'old' }));
    const load = vi.fn(async () => HINTS);

    const hints = await service.resolve(811, { userId: 7, projectKey: 'new' }, load);

    expect(hints).toEqual(HINTS);
    expect(load).toHaveBeenCalledOnce();
    expect(vi.mocked(repo.upsert).mock.calls[0][0]).toMatchObject({ projectKey: 'new' });
  });

  it('快照 JSON 损坏时按未命中处理并覆盖修复', async () => {
    const { repo, service } = setup(row({ memoriesJson: '{bad json', memoriesHash: 'h' }));

    const hints = await service.resolve(811, identity, vi.fn(async () => HINTS));

    expect(hints).toEqual(HINTS);
    expect(vi.mocked(repo.upsert).mock.calls[0][0]).toMatchObject({ memoriesJson: HINTS_JSON });
  });

  it('快照结构非法（缺 content / 未知 scope）时同样重查修复', async () => {
    for (const bad of ['[{"scope":"USER"}]', '[{"scope":"OTHER","content":"x"}]', '{"a":1}']) {
      const { repo, service } = setup(row({ memoriesJson: bad, memoriesHash: 'h' }));
      const hints = await service.resolve(811, identity, vi.fn(async () => HINTS));
      expect(hints).toEqual(HINTS);
      expect(repo.upsert).toHaveBeenCalledOnce();
    }
  });

  it('查询失败向上抛出，由调用方降级到实时查询', async () => {
    const { service } = setup();
    const load = vi.fn(async () => { throw new Error('memory db down'); });
    await expect(service.resolve(811, identity, load)).rejects.toThrow('memory db down');
  });
});

describe('MemorySnapshotService invalidate / delete', () => {
  it('invalidate 删除快照行', async () => {
    const { repo, service } = setup(row());
    await service.invalidate(811);
    expect(repo.deleteBySessionId).toHaveBeenCalledWith(811);
  });

  it('deleteBySessionId 删除快照行', async () => {
    const { repo, service } = setup(row());
    await service.deleteBySessionId(812);
    expect(repo.deleteBySessionId).toHaveBeenCalledWith(812);
  });
});
