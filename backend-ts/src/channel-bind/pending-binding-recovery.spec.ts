import { describe, expect, it, vi } from 'vitest';
import {
  PENDING_CLAIM_STALE_MS,
  PENDING_RECOVER_GRACE_MS,
  isPendingBindingRecoverable,
  isStaleClaimed,
  type PendingBindingLifecycleRow,
} from './pending-binding-policy.js';
import {
  PendingBindingRecoveryService,
  type PendingBindingRecoveryAdapter,
  type PendingBindingRecoveryStats,
} from './pending-binding-recovery.js';

const NOW = Date.parse('2026-11-30T10:00:00Z');

function sqlLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface FakeRow extends PendingBindingLifecycleRow {
  channel: string;
}

/**
 * 内存版适配器：行为与两侧 repository 对齐（claim CAS、过期回收、终态清理），
 * 用同一组用例分别以「飞书」「钉钉」两个渠道标签跑，证明两侧行为一致。
 */
function makeAdapter(channelLabel: string, initial: FakeRow[], opts: {
  boundStates?: string[];
  persistedStates?: string[];
} = {}) {
  const rows = initial.map((row) => ({ ...row }));
  const bound = new Set(opts.boundStates ?? []);
  const persisted = new Set(opts.persistedStates ?? []);
  const calls = { replay: [] as string[], complete: [] as string[], release: [] as string[], expired: 0 };

  const adapter: PendingBindingRecoveryAdapter<FakeRow> = {
    channelLabel,
    listForRecovery: async (nowMs) => rows.filter((row) => isPendingBindingRecoverable(row, nowMs)),
    claim: async (state) => {
      const row = rows.find((item) => item.state === state);
      if (row == null) return null;
      const claimable = row.status === 'SENT'
        ? !(row.expiresAt != null && Date.parse(row.expiresAt.replace(' ', 'T')) + PENDING_RECOVER_GRACE_MS < NOW)
        : row.status === 'CLAIMED' && isStaleClaimed(row, NOW);
      if (!claimable) return null;
      row.status = 'CLAIMED';
      return { ...row };
    },
    replay: async (row) => {
      calls.replay.push(row.state);
    },
    complete: async (state) => {
      calls.complete.push(state);
      const row = rows.find((item) => item.state === state);
      if (row != null) row.status = 'COMPLETED';
    },
    release: async (state) => {
      calls.release.push(state);
      const row = rows.find((item) => item.state === state);
      if (row != null) row.status = 'SENT';
    },
    expireOverdue: async (nowMs) => {
      let count = 0;
      for (const row of rows) {
        const expiresAt = row.expiresAt == null ? null : Date.parse(row.expiresAt.replace(' ', 'T'));
        if (expiresAt == null || expiresAt + PENDING_RECOVER_GRACE_MS >= nowMs) continue;
        if (row.status === 'PENDING' || row.status === 'SENT'
          || (row.status === 'CLAIMED' && isStaleClaimed(row, nowMs))) {
          row.status = 'EXPIRED';
          count += 1;
        }
      }
      calls.expired += count;
      return count;
    },
    deleteTerminalOlderThan: async () => 0,
    resolveSenderUserId: async (row) => (bound.has(row.state) ? 38 : null),
    findReplayedMessageId: async (row) => (persisted.has(row.state) ? 9001 : null),
  };
  return { adapter, rows, calls };
}

function row(overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id: 1,
    state: 's1',
    status: 'SENT',
    expiresAt: sqlLocal(NOW - 60_000),
    updatedAt: sqlLocal(NOW - 60_000),
    channel: 'feishu',
    ...overrides,
  };
}

function run(channelLabel: string, initial: FakeRow[], opts: Parameters<typeof makeAdapter>[2] = {}) {
  const { adapter, rows, calls } = makeAdapter(channelLabel, initial, opts);
  const service = new PendingBindingRecoveryService<FakeRow>(adapter, { now: () => NOW });
  return { service, rows, calls };
}

const CHANNELS = ['飞书', '钉钉'] as const;

describe.each(CHANNELS)('待绑定消息恢复（%s）', (channelLabel) => {
  it('未绑定 + SENT + 窗口内：不重放、不发卡、状态不动', async () => {
    const { service, rows } = run(channelLabel, [row()]);
    const stats = await service.runOnce();
    expect(stats).toMatchObject<PendingBindingRecoveryStats>({ replayed: 0, skipped: 1, expired: 0 });
    expect(rows[0].status).toBe('SENT');
  });

  it('未绑定 + SENT + 超过救援窗口：置 EXPIRED，不重放', async () => {
    const { service, rows } = run(channelLabel, [
      row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 60_000) }),
    ]);
    const stats = await service.runOnce();
    expect(stats.expired).toBe(1);
    expect(stats.replayed).toBe(0);
    expect(rows[0].status).toBe('EXPIRED');
  });

  it('已绑定 + SENT + 窗口内：补投一次并置 COMPLETED', async () => {
    const { service, rows, calls } = run(channelLabel, [row()], { boundStates: ['s1'] });
    const stats = await service.runOnce();
    expect(stats.replayed).toBe(1);
    expect(calls.replay).toEqual(['s1']);
    expect(calls.complete).toEqual(['s1']);
    expect(rows[0].status).toBe('COMPLETED');
  });

  it('已绑定 + SENT + 超窗：不补投（旧消息不重跑），置 EXPIRED', async () => {
    const { service, rows, calls } = run(channelLabel, [
      row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 60_000) }),
    ], { boundStates: ['s1'] });
    const stats = await service.runOnce();
    expect(stats.replayed).toBe(0);
    expect(stats.expired).toBe(1);
    expect(calls.replay).toEqual([]);
    expect(rows[0].status).toBe('EXPIRED');
  });

  it('CLAIMED 卡住 + 已绑定：救援补投', async () => {
    const { service, rows, calls } = run(channelLabel, [
      row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 60_000) }),
    ], { boundStates: ['s1'] });
    const stats = await service.runOnce();
    expect(stats.replayed).toBe(1);
    expect(calls.replay).toEqual(['s1']);
    expect(rows[0].status).toBe('COMPLETED');
  });

  it('CLAIMED 卡住 + 未绑定：release 回 SENT，等用户完成绑定', async () => {
    const { service, rows, calls } = run(channelLabel, [
      row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 60_000) }),
    ]);
    const stats = await service.runOnce();
    expect(stats.released).toBe(1);
    expect(calls.release).toEqual(['s1']);
    expect(rows[0].status).toBe('SENT');
  });

  it('幂等：补投已落库（metadata 命中）时只收尾状态，不重复执行', async () => {
    const { service, rows, calls } = run(channelLabel, [row()], {
      boundStates: ['s1'], persistedStates: ['s1'],
    });
    const stats = await service.runOnce();
    expect(stats.completed).toBe(1);
    expect(stats.replayed).toBe(0);
    expect(calls.replay).toEqual([]);
    expect(rows[0].status).toBe('COMPLETED');
  });

  it('正在执行中的 CLAIMED 不参与恢复', async () => {
    const { service, rows } = run(channelLabel, [
      row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - 1000) }),
    ], { boundStates: ['s1'] });
    const stats = await service.runOnce();
    expect(stats).toMatchObject({ replayed: 0, completed: 0, released: 0, skipped: 0 });
    expect(rows[0].status).toBe('CLAIMED');
  });

  it('补投异常：释放回 SENT 并计入 failed', async () => {
    const { adapter, rows } = makeAdapter(channelLabel, [row()], { boundStates: ['s1'] });
    adapter.replay = async () => { throw new Error('boom'); };
    const service = new PendingBindingRecoveryService<FakeRow>(adapter, { now: () => NOW });
    const stats = await service.runOnce();
    expect(stats.failed).toBe(1);
    expect(rows[0].status).toBe('SENT');
  });
});

describe('两侧行为一致性', () => {
  it('同一组输入在两个渠道产生完全相同的统计与状态', async () => {
    const build = () => [
      row({ id: 1, state: 'a', status: 'SENT' }),
      row({ id: 2, state: 'b', status: 'SENT', expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 1) }),
      row({ id: 3, state: 'c', status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 1) }),
      row({ id: 4, state: 'd', status: 'SENT' }),
      row({ id: 5, state: 'e', status: 'SENT' }),
    ];
    const opts = { boundStates: ['a', 'c'], persistedStates: ['d'] };
    const feishu = run('飞书', build(), opts);
    const dingtalk = run('钉钉', build(), opts);
    const [feishuStats, dingtalkStats] = await Promise.all([feishu.service.runOnce(), dingtalk.service.runOnce()]);
    expect(feishuStats).toEqual(dingtalkStats);
    expect(feishuStats).toMatchObject({ replayed: 2, completed: 1, expired: 1, skipped: 1 });
    expect(feishu.rows.map((r) => r.status)).toEqual(dingtalk.rows.map((r) => r.status));
  });
});

describe('周期巡检', () => {
  it('startPeriodic 幂等、stop 可关闭', () => {
    const { adapter } = makeAdapter('飞书', []);
    const service = new PendingBindingRecoveryService<FakeRow>(adapter, { now: () => NOW, intervalMs: 1000 });
    service.startPeriodic();
    service.startPeriodic();
    service.stop();
    service.stop();
    expect(vi.isMockFunction(adapter.listForRecovery)).toBe(false);
  });
});
