import { describe, expect, it } from 'vitest';
import type { SessionDispatchSnapshot } from '@mao/contracts';
import { splitFocusBuckets, type FocusBucketRow } from './focus-bucket.js';

function dispatch(sessionId: number, patch: Partial<SessionDispatchSnapshot> = {}): SessionDispatchSnapshot {
  return {
    sessionId, revision: 1, mainState: 'IDLE', activeChildren: 0, unhandledResults: 0,
    queuePausedReason: null, queuedCount: 0, canSendNow: true, canStopTask: false,
    ...patch,
  };
}

function row(overrides: Partial<FocusBucketRow> & { id: number }): FocusBucketRow {
  return {
    phase: 'IDLE',
    unread: 0,
    updatedAt: '2026-12-01 10:00:00',
    createdAt: '2026-12-01 09:00:00',
    ...overrides,
  };
}

describe('splitFocusBuckets', () => {
  it('按相位 / 未读 / 待审批 / 待回答分桶，其余进已完成', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'RUNNING' }),
      row({ id: 2, phase: 'WAITING_APPROVAL' }),
      row({ id: 3, phase: 'FAILED' }),
      row({ id: 4, unread: 1 }),
      row({ id: 5, phase: 'COMPLETED' }),
      row({ id: 6, phase: 'CANCELLED' }),
      row({ id: 7, phase: 'IDLE' }),
    ];
    const { activeIds, done } = splitFocusBuckets(rows, new Map(), new Map(), new Map());
    expect(new Set(activeIds)).toEqual(new Set([1, 2, 3, 4]));
    expect(done.map((d) => d.id).sort((a, b) => a - b)).toEqual([5, 6, 7]);
  });

  it('待审批 / 待回答计数（含边路会话）把主会话抬进非已完成区', () => {
    const rows: FocusBucketRow[] = [row({ id: 1, phase: 'COMPLETED' }), row({ id: 2, phase: 'COMPLETED' })];
    const sides = new Map<number, FocusBucketRow[]>([
      [2, [row({ id: 22, phase: 'COMPLETED' })]],
    ]);
    const approvals = new Map([[1, 1], [22, 1]]);
    const questions = new Map<number, number>();
    const { activeIds, done } = splitFocusBuckets(rows, sides, approvals, questions);
    // 1 自身待审批；2 的边路 22 待审批 → 两条都不进已完成
    expect(activeIds.sort((a, b) => a - b)).toEqual([1, 2]);
    expect(done).toEqual([]);
  });

  it('边路任务的活跃相位 / 失败 / 未读聚合到主会话', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'COMPLETED' }),
      row({ id: 2, phase: 'COMPLETED' }),
      row({ id: 3, phase: 'COMPLETED' }),
      row({ id: 4, phase: 'COMPLETED' }),
    ];
    const sides = new Map<number, FocusBucketRow[]>([
      [1, [row({ id: 11, phase: 'CANCELLING' })]],
      [2, [row({ id: 21, phase: 'FAILED' })]],
      [3, [row({ id: 31, unread: 1 })]],
    ]);
    const { activeIds } = splitFocusBuckets(rows, sides, new Map(), new Map());
    expect(activeIds.sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it('已完成区按任务树活跃时间倒序、同刻 id 倒序', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'COMPLETED', updatedAt: '2026-12-01 10:00:00' }),
      row({ id: 2, phase: 'COMPLETED', updatedAt: '2026-12-03 10:00:00' }),
      row({ id: 3, phase: 'COMPLETED', updatedAt: '2026-12-03 10:00:00' }),
    ];
    const { done } = splitFocusBuckets(rows, new Map(), new Map(), new Map());
    expect(done.map((d) => d.id)).toEqual([3, 2, 1]);
  });

  it('主轮次已完成但后台子代理仍在跑 / 结果待处理 / 需人工处理时留在非已完成区', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'COMPLETED' }),
      row({ id: 2, phase: 'COMPLETED' }),
      row({ id: 3, phase: 'COMPLETED' }),
      row({ id: 4, phase: 'COMPLETED' }),
    ];
    const dispatches = new Map<number, SessionDispatchSnapshot>([
      [1, dispatch(1, { activeChildren: 2, queuePausedReason: 'CHILDREN_ACTIVE', canStopTask: true })],
      [2, dispatch(2, { unhandledResults: 1, queuePausedReason: 'RESULTS_PENDING', canStopTask: true })],
      [3, dispatch(3, { queuePausedReason: 'RECOVERY_REQUIRED' })],
    ]);
    const { activeIds, done } = splitFocusBuckets(rows, new Map(), new Map(), new Map(), dispatches);
    expect(activeIds.sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(done.map((d) => d.id)).toEqual([4]);
  });

  it('边路任务更新更晚时以任务树活跃时间排序（与列表右侧时间同口径）', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'COMPLETED', updatedAt: '2026-12-01 10:00:00' }),
      row({ id: 2, phase: 'COMPLETED', updatedAt: '2026-12-02 10:00:00' }),
    ];
    const sides = new Map<number, FocusBucketRow[]>([
      [1, [row({ id: 11, phase: 'COMPLETED', updatedAt: '2026-12-04 10:00:00' })]],
    ]);
    const { done } = splitFocusBuckets(rows, sides, new Map(), new Map());
    expect(done.map((d) => d.id)).toEqual([1, 2]);
  });

  it('没有活跃时间的会话排在末尾，不抛错', () => {
    const rows: FocusBucketRow[] = [
      row({ id: 1, phase: 'COMPLETED', updatedAt: null, createdAt: null }),
      row({ id: 2, phase: 'COMPLETED', updatedAt: '2026-12-01 10:00:00' }),
    ];
    const { done } = splitFocusBuckets(rows, new Map(), new Map(), new Map());
    expect(done.map((d) => d.id)).toEqual([2, 1]);
  });
});
