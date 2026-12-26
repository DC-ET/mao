import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/db.js';
import { SessionDispatchCoordinator } from './session-dispatch-coordinator.js';

function setup() {
  const row = { activeRunId: null as string | null, phase: 'COMPLETED', userId: 8, dispatchPaused: 0, dispatchRevision: 0, dispatchWaiting: 0 };
  let active = 1;
  let pending = false;
  const ledger = {
    counts: async () => ({ activeChildren: active, unhandledResults: Number(pending), held: false }),
    countsMany: async (sids: number[]) => new Map(sids.map(sid => [sid, { activeChildren: active, unhandledResults: Number(pending), held: false }])),
    pendingWake: async () => pending,
    hasOutstanding: async () => pending || active > 0,
    resumeHeld: vi.fn().mockResolvedValue(undefined),
    finishRun: vi.fn().mockResolvedValue(undefined),
    listWakeable: async () => [],
  };
  let lock = Promise.resolve<unknown>(null);
  const db = {
    queryOne: async (sql: string) => sql.includes('COUNT') ? { n: 2 } : { ...row },
    transaction: (fn: (tx: unknown) => Promise<unknown>) => (lock = lock.catch(() => null).then(() => fn(db))),
    query: async (sql: string) => sql.includes('GROUP BY session_id') ? [{ sessionId: 1, n: 2 }] : [],
    execute: async (sql: string, params: unknown[]) => {
      if (sql.includes('dispatch_waiting=GREATEST')) row.dispatchWaiting += Number(params[0]);
      if (sql.includes('SET active_run_id=?')) row.activeRunId = String(params[0]);
      if (sql.includes('SET active_run_id=NULL')) { row.activeRunId = null; row.dispatchPaused = Number(params[0]); }
      row.dispatchRevision++;
      return { affectedRows: 1 };
    },
  };
  const service = new SessionDispatchCoordinator(db as unknown as Db, ledger);
  return { service, row, ledger, done: () => { active = 0; pending = true; }, ack: () => { pending = false; } };
}

describe('parent dispatch admission', () => {
  it.each(['FRESH_USER', 'FRESH_SCHEDULE', 'FRESH_SIGNAL', 'MANUAL_PROMOTE'] as const)('%s can run but cannot drain old work', async source => {
    const { service, row } = setup();
    expect(await service.canAutoDrain(1)).toBe(false);
    expect(await service.tryStart(1, 'AUTO_DRAIN')).toBeNull();
    const run = await service.tryStart(1, source);
    expect(run).toBeTruthy();
    await service.finish(1, 'expired', 'COMPLETED');
    expect(row.activeRunId).toBe(run);
    await service.finish(1, run!, 'COMPLETED');
    expect(await service.snapshot(1)).toMatchObject({ mainState: 'IDLE', canSendNow: true, queuedCount: 2, queuePausedReason: 'CHILDREN_ACTIVE' });
  });

  it('serializes concurrent entrants and prohibits dequeue until final result is acknowledged', async () => {
    const { service, done, ack } = setup();
    done();
    const ids = await Promise.all([service.tryStart(1, 'AUTO_DRAIN'), service.tryStart(1, 'RESULT_WAKE'), service.tryStart(1, 'FRESH_USER')]);
    expect(ids).toEqual([null, expect.any(String), null]);
    ack();
    expect(await service.canAutoDrain(1)).toBe(false);
    await service.finish(1, ids[1]!, 'COMPLETED');
    expect(await service.canAutoDrain(1)).toBe(true);
  });

  it('merges completion signals, wakes before queue relay and rechecks after release', async () => {
    const { service, done, ack } = setup();
    const calls: string[] = [];
    service.attach({
      wake: async () => { calls.push('wake'); ack(); service.signal(1); return 'COMPLETED'; },
      drain: async () => { calls.push('drain'); },
      notify: async () => {}, isLeader: () => true, cancel: vi.fn(),
    });
    try {
      service.start(); done();
      for (let i = 0; i < 10; i++) service.signal(1);
      await vi.waitFor(() => expect(calls).toEqual(['wake', 'drain']));
    } finally { service.close(); }
  });

  it('does not renew a finished run when the release transaction fails transiently', async () => {
    const { service, ledger } = setup();
    const run = await service.tryStart(1, 'FRESH_USER');
    ledger.finishRun.mockRejectedValueOnce(new Error('deadlock'));
    await service.finish(1, run!, 'COMPLETED');
    expect(ledger.finishRun).toHaveBeenCalledTimes(2);
    expect(await service.isReserved(1)).toBe(false);
  });

  it('keeps the wait visible until both overlapping waits end', async () => {
    const { service } = setup();
    await service.tryStart(1, 'FRESH_USER');
    await Promise.all([service.setWaiting(1, true), service.setWaiting(1, true)]);
    await service.setWaiting(1, false);
    expect((await service.snapshot(1))?.mainState).toBe('WAITING_SUBAGENTS');
    await service.setWaiting(1, false);
    expect((await service.snapshot(1))?.mainState).toBe('RUNNING');
  });

  it('does not treat a scheduled retry as an old queue item', async () => {
    const { service, row, done, ack } = setup();
    done(); ack(); row.phase = 'FAILED'; row.dispatchPaused = 1;
    expect(await service.tryStart(1, 'AUTO_DRAIN')).toBeNull();
    expect(await service.tryStart(1, 'SCHEDULE_RETRY')).toBeTruthy();
  });

  it('忽略后即便保留旧队列门禁，重连也不再提示恢复', async () => {
    const { service, row, done, ack } = setup();
    done(); row.dispatchPaused = 1;
    expect(await service.snapshot(1)).toMatchObject({ queuePausedReason: 'RECOVERY_REQUIRED', canStopTask: true });
    ack(); // stop 抑制本批未确认事件，dispatch_paused 仍为 1
    for (let i = 0; i < 2; i++) {
      expect(await service.snapshot(1)).toMatchObject({ mainState: 'IDLE', canSendNow: true,
        queuePausedReason: 'QUEUE_PAUSED', queuedCount: 2, canStopTask: false });
    }
    expect(await service.tryStart(1, 'AUTO_DRAIN')).toBeNull();
    const run = await service.tryStart(1, 'FRESH_USER');
    await service.finish(1, run!, 'COMPLETED');
    expect(await service.canAutoDrain(1)).toBe(true);
  });

  it('手动恢复在执行中不再提示恢复，失败仍可重试，成功解除暂停', async () => {
    const { service, row, ledger, done, ack } = setup();
    done(); row.dispatchPaused = 1;
    const run = await service.tryStart(1, 'FRESH_USER');
    expect(ledger.resumeHeld).toHaveBeenCalledTimes(1);
    expect(await service.snapshot(1)).toMatchObject({ mainState: 'RUNNING', queuePausedReason: 'QUEUE_PAUSED' });
    await service.finish(1, run!, 'FAILED');
    expect(await service.snapshot(1)).toMatchObject({ mainState: 'IDLE', queuePausedReason: 'RECOVERY_REQUIRED' });
    const next = await service.tryStart(1, 'FRESH_USER');
    ack();
    await service.finish(1, next!, 'COMPLETED');
    expect(await service.snapshot(1)).toMatchObject({ mainState: 'IDLE', queuePausedReason: null });
  });

  it('a failed review cannot schedule itself repeatedly or consume pending messages', async () => {
    const { service, done } = setup();
    done();
    const run = await service.tryStart(1, 'RESULT_WAKE');
    await service.finish(1, run!, 'FAILED');
    expect(await service.tryStart(1, 'RESULT_WAKE')).toBeNull();
    expect(await service.canAutoDrain(1)).toBe(false);
    expect(await service.snapshot(1)).toMatchObject({ queuePausedReason: 'RECOVERY_REQUIRED' });
  });

  it('snapshotsFor 批量只读回填：同口径快照、不自增 revision', async () => {
    const { service, row } = setup();
    const map = await service.snapshotsFor([
      { id: 1, phase: 'COMPLETED', activeRunId: null, dispatchPaused: 0, dispatchRevision: 5, dispatchKind: null, dispatchWaiting: 0 },
      { id: 2, phase: 'RUNNING', activeRunId: 'run-2', dispatchPaused: 0, dispatchRevision: 9, dispatchKind: 'FRESH_USER', dispatchWaiting: 1 },
    ]);
    expect(map.get(1)).toMatchObject({
      sessionId: 1, revision: 5, mainState: 'IDLE', activeChildren: 1, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 2, canSendNow: true, canStopTask: true,
    });
    expect(map.get(2)).toMatchObject({ sessionId: 2, revision: 9, mainState: 'WAITING_SUBAGENTS', canSendNow: false });
    // 只读快照不能触发 dispatch_revision 自增（mock execute 才会改 row.dispatchRevision）
    expect(row.dispatchRevision).toBe(0);
  });
});
