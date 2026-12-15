import { describe, expect, it, vi } from 'vitest';
import { SubagentRecoveryCoordinator } from './subagent-recovery-coordinator.js';

describe('SubagentRecoveryCoordinator', () => {
  it('recovers async children individually without blocking or rerunning a completed parent', async () => {
    const jobs: (() => Promise<void>)[] = [];
    const recover = vi.fn();
    const deliver = vi.fn();
    const parent = vi.fn();
    const rows = [{ id: 8, parentSessionId: 1, childSessionId: 2, status: 'RUNNING', invocationType: 'BACKGROUND' },
      { id: 9, parentSessionId: 1, childSessionId: 3, status: 'FAILED', invocationType: 'FOLLOWUP' }];
    const service = new SubagentRecoveryCoordinator(
      { listRecoveryCandidates: async () => rows } as never, { recover } as never, { deliver } as never,
      {} as never, {} as never, {} as never, { submit: fn => jobs.push(fn) },
    );
    expect(await service.schedule(parent)).toEqual(new Set([2,3]));
    await jobs[1]();
    expect(deliver).toHaveBeenCalledWith(9, rows[1]);
    await jobs[0]();
    expect(recover).toHaveBeenCalledWith(rows[0]);
    expect(deliver).toHaveBeenCalledWith(8, rows[0]);
    expect(parent).not.toHaveBeenCalled();
  });

  it('蓝绿延迟扫描和巡检只在失租后排队，同一实例的重叠任务去重', async () => {
    const jobs: (() => Promise<void>)[] = [];
    const recover = vi.fn();
    const row = { id: 7, parentSessionId: 1, childSessionId: 2, status: 'RECOVERING', invocationType: 'BACKGROUND', leaseLive: 1 };
    const service = new SubagentRecoveryCoordinator(
      { listRecoveryCandidates: async () => [{ ...row }] } as never, { recover } as never, { deliver: vi.fn() } as never,
      {} as never, {} as never, {} as never, { submit: fn => jobs.push(fn) },
    );
    expect(await service.schedule(vi.fn())).toEqual(new Set([2]));
    expect(await service.listBlockedSessionIds()).toEqual(new Set([2]));
    expect(jobs).toHaveLength(0);
    row.leaseLive = 0;
    await service.listBlockedSessionIds();
    await service.schedule(vi.fn());
    expect(jobs).toHaveLength(1);
    await jobs[0]();
    expect(recover).toHaveBeenCalledOnce();
    await service.listBlockedSessionIds();
    expect(jobs).toHaveLength(2);
  });

  it('delivers delegate results before filling missing tool placeholders', async () => {
    const order: string[] = [];
    const coordinator = new SubagentRecoveryCoordinator(
      {} as never,
      { recover: vi.fn() } as never,
      { deliver: vi.fn(async () => { order.push('deliver'); }), suppressForParent: vi.fn() } as never,
      { selectById: vi.fn(async () => ({ id: 1, phase: 'RUNNING' })) } as never,
      { cleanupIncompleteTailAfterId: vi.fn(async () => { order.push('cleanup'); }), updatePhase: vi.fn() } as never,
      { loadValidated: vi.fn(async () => null), boundaryOf: vi.fn(() => 0) } as never,
      { submit: (fn) => { void fn(); } },
    );
    await (coordinator as unknown as {
      recoverGroup: (parentId: number, executions: unknown[], recoverParent: () => Promise<void>) => Promise<void>;
    }).recoverGroup(1, [{ id: 9, parentSessionId: 1, childSessionId: 2, status: 'COMPLETED' }], async () => undefined);
    expect(order).toEqual(['deliver', 'cleanup']);
  });

  it('cancels still-running child sessions when the parent is already terminal', async () => {
    const updatePhase = vi.fn(async () => undefined);
    const suppressForParent = vi.fn(async () => undefined);
    const recover = vi.fn();
    const coordinator = new SubagentRecoveryCoordinator(
      {} as never,
      { recover } as never,
      { deliver: vi.fn(), suppressForParent } as never,
      {
        selectById: vi.fn(async (id: number) => ({
          id, phase: id === 1 ? 'CANCELLED' : 'RUNNING',
        })),
      } as never,
      { updatePhase, cleanupIncompleteTailAfterId: vi.fn() } as never,
      { loadValidated: vi.fn(), boundaryOf: vi.fn(() => 0) } as never,
      { submit: (fn) => { void fn(); } },
    );
    await (coordinator as unknown as {
      recoverGroup: (parentId: number, executions: unknown[], recoverParent: () => Promise<void>) => Promise<void>;
    }).recoverGroup(1, [{ id: 9, parentSessionId: 1, childSessionId: 2, status: 'RUNNING' }], async () => undefined);
    expect(recover).not.toHaveBeenCalled();
    expect(suppressForParent).toHaveBeenCalledWith(1);
    expect(updatePhase).toHaveBeenCalledWith(2, 'CANCELLED');
  });
});
