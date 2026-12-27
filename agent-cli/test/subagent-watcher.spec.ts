import { describe, expect, it, vi } from 'vitest';
import {
  formatSubagentTable,
  SubagentWatcher,
  subagentBucket,
  subagentSignal,
  type SubagentRow,
} from '../src/session/subagent-watcher';

function row(id: number, phase: string, title: string | null = `t${id}`): SubagentRow {
  return { id, title, phase, createdAt: '2026-12-26T10:00:00' };
}

/** 手动驱动的定时器环境：记录已排任务，测试里显式触发。 */
function fakeTimers() {
  const tasks: Array<{ at: number; fn: () => void }> = [];
  let clock = 0;
  const setTimer = (ms: number, fn: () => void) => {
    const task = { at: clock + ms, fn };
    tasks.push(task);
    return task;
  };
  const clearTimer = (t: unknown) => {
    const i = tasks.indexOf(t as { at: number; fn: () => void });
    if (i >= 0) tasks.splice(i, 1);
  };
  const advance = async (ms: number) => {
    clock += ms;
    const due = tasks.filter((t) => t.at <= clock);
    for (const t of [...due]) {
      clearTimer(t);
      t.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  return { setTimer, clearTimer, advance, now: () => clock, pending: () => tasks.length };
}

interface Deferred {
  resolve: () => void;
  promise: Promise<void>;
}
function makeDeferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { resolve, promise };
}

function setup(rows: () => SubagentRow[] | Promise<SubagentRow[]>, pollMaxMs = 30 * 60 * 1000) {  const timers = fakeTimers();
  const lines: Array<{ text: string; tone: string }> = [];
  const counts: number[] = [];
  const fetch = vi.fn(async () => rows());
  const watcher = new SubagentWatcher({
    fetch,
    onRow: (text, tone) => lines.push({ text, tone }),
    onCount: (n) => counts.push(n),
    intervalMs: 5000,
    pollMaxMs,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { watcher, lines, counts, fetch, timers };
}

describe('subagentBucket', () => {
  it('maps session phases and ledger statuses', () => {
    expect(subagentBucket('RUNNING')).toBe('running');
    expect(subagentBucket('RESUMING')).toBe('running');
    expect(subagentBucket('WAITING_APPROVAL')).toBe('running');
    expect(subagentBucket('CANCELLING')).toBe('running');
    expect(subagentBucket('RECOVERING')).toBe('running');
    expect(subagentBucket('COMPLETED')).toBe('completed');
    expect(subagentBucket('FAILED')).toBe('failed');
    expect(subagentBucket('CANCELLED')).toBe('cancelled');
    expect(subagentBucket('IDLE')).toBe('idle');
    expect(subagentBucket(null)).toBe('other');
    expect(subagentBucket('SOMETHING_ELSE')).toBe('other');
  });
});

describe('subagentSignal', () => {
  const parent = { type: 'subagent_session_created', sessionId: 1, data: { childSessionId: 9 } };
  it('kicks on creation events for the current session only', () => {
    expect(subagentSignal(parent, 1).kick).toBe(true);
    expect(subagentSignal(parent, 2).kick).toBe(false);
    const followup = { type: 'subagent_followup_created', sessionId: 1, data: { title: '调研' } };
    const sig = subagentSignal(followup, 1);
    expect(sig.kick).toBe(true);
    expect(sig.followupTitle).toBe('调研');
  });

  it('kicks on other subagent session_status events', () => {
    const childStatus = { type: 'session_status', sessionId: 9, data: { phase: 'COMPLETED', sessionType: 'SUBAGENT' } };
    expect(subagentSignal(childStatus, 1).kick).toBe(true);
    // 自己（主会话）的 session_status 不触发
    const own = { type: 'session_status', sessionId: 1, data: { phase: 'RUNNING' } };
    expect(subagentSignal(own, 1).kick).toBe(false);
    // 其它会话的普通 session_status 不触发
    const other = { type: 'session_status', sessionId: 3, data: { phase: 'RUNNING' } };
    expect(subagentSignal(other, 1).kick).toBe(false);
    // 同 sessionId 的 SUBAGENT 状态带 sessionType，普通主会话状态不带
    const sameId = { type: 'session_status', sessionId: 1, data: { phase: 'RUNNING', sessionType: 'SUBAGENT' } };
    expect(subagentSignal(sameId, 1).kick).toBe(false);
    expect(subagentSignal(sameId, 2).kick).toBe(true);
    expect(subagentSignal({ type: 'content_delta', sessionId: 9, data: { delta: 'x' } }, 1).kick).toBe(false);
  });
});

describe('SubagentWatcher', () => {
  it('first refresh only builds the baseline (no rows emitted)', async () => {
    const state = { rows: [row(1, 'RUNNING'), row(2, 'COMPLETED')] };
    const t = setup(() => state.rows);
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.counts).toEqual([1]);
    expect(t.lines).toEqual([]);
    // 排队中的定时轮询：有运行中的子代理
    expect(t.timers.pending()).toBe(1);
  });

  it('emits one line per terminal transition and keeps silent otherwise', async () => {
    const state = { rows: [row(1, 'RUNNING'), row(2, 'RUNNING')] };
    const t = setup(() => state.rows);
    t.watcher.kick();
    await t.timers.advance(300);

    state.rows = [row(1, 'COMPLETED'), row(2, 'RUNNING')];
    await t.timers.advance(5000);
    expect(t.lines).toEqual([{ text: '子代理「t1」已完成', tone: 'ok' }]);
    expect(t.counts.at(-1)).toBe(1);

    // 未变化的帧不再输出
    await t.timers.advance(5000);
    expect(t.lines.length).toBe(1);

    state.rows = [row(1, 'COMPLETED'), row(2, 'FAILED')];
    await t.timers.advance(5000);
    expect(t.lines[1]).toEqual({ text: '子代理「t2」失败', tone: 'err' });

    // 全部落终态后定时轮询即停：后续变化要靠 WS 事件 kick 驱动
    expect(t.timers.pending()).toBe(0);
    state.rows = [row(1, 'COMPLETED'), row(2, 'CANCELLED')];
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.lines[2]).toEqual({ text: '子代理「t2」已取消', tone: 'ok' });
    expect(t.timers.pending()).toBe(0);
  });

  it('does not emit for newly appeared running subagents', async () => {
    const state = { rows: [] as SubagentRow[] };
    const t = setup(() => state.rows);
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.lines).toEqual([]);
    state.rows = [row(5, 'RUNNING')];
    await t.timers.advance(5000);
    expect(t.lines).toEqual([]);
    // 没有运行中之后轮询停了：终态由 WS 事件 kick 驱动
    expect(t.timers.pending()).toBe(0);
    state.rows = [row(5, 'COMPLETED')];
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.lines.map((l) => l.text)).toEqual(['子代理「t5」已完成']);
  });

  it('stops polling after the cap but kick still refreshes and emits', async () => {
    const state = { rows: [row(1, 'RUNNING')] };
    const t = setup(() => state.rows, 10_000);
    t.watcher.kick();
    await t.timers.advance(300);
    // 10 秒上限到期后：下一次 scheduleNext 打一行说明并停止
    await t.timers.advance(60_000);
    expect(t.lines.some((l) => l.text.includes('停止定时刷新'))).toBe(true);
    const before = t.fetch.mock.calls.length;
    await t.timers.advance(60_000);
    expect(t.fetch.mock.calls.length).toBe(before); // 不再轮询

    // WS 触发的 kick 不受限：仍然刷新并输出变化
    state.rows = [row(1, 'COMPLETED')];
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.lines.some((l) => l.text === '子代理「t1」已完成')).toBe(true);
  });

  it('stops after 3 consecutive fetch failures', async () => {
    let fail = true;
    const t = setup(() => {
      if (fail) throw new Error('boom');
      return [];
    });
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.lines).toEqual([{ text: '子代理状态获取失败：boom', tone: 'warn' }]);
    await t.timers.advance(5000);
    await t.timers.advance(5000);
    expect(t.lines.length).toBe(1); // 只在第一次失败时输出
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(t.timers.pending()).toBe(0);
    fail = false;
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.fetch).toHaveBeenCalledTimes(4);
    expect(t.lines.length).toBe(1);
  });

  it('merges kicks while a refresh is in flight', async () => {
    const gate = makeDeferred();
    const t = setup(async () => {
      await gate.promise;
      return [] as SubagentRow[];
    });
    t.watcher.kick();
    await t.timers.advance(300); // refresh 开始并阻塞在 gate
    t.watcher.kick();
    t.watcher.kick();
    gate.resolve();
    await t.timers.advance(0);
    // pendingKick 的补刷走的是微任务链（gate → fetch → finally → refresh），
    // 与假定时器无关：等真实事件循环把微任务冲完
    for (let i = 0; i < 20 && t.fetch.mock.calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    // 第一次 refresh 完成后补一次，而不是每次 kick 都刷
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it('stop() clears pending timers', async () => {
    const t = setup(() => [row(1, 'RUNNING')]);
    t.watcher.kick();
    await t.timers.advance(300);
    expect(t.timers.pending()).toBe(1);
    t.watcher.stop();
    expect(t.timers.pending()).toBe(0);
  });
});

describe('formatSubagentTable', () => {
  it('returns the empty placeholder', () => {
    expect(formatSubagentTable([])).toBe('(当前会话没有子代理)');
  });

  it('renders index, title, type, status and created label', () => {
    const now = Date.parse('2026-12-26T10:30:00');
    const text = formatSubagentTable([
      { id: 11, title: '调研竞品定价', phase: 'RUNNING', createdAt: '2026-12-26T10:28:00', agentType: 'research' },
      { id: 12, title: null, phase: 'COMPLETED', createdAt: '2026-12-26T10:20:00' },
      { id: 13, title: '生成图表', phase: 'FAILED', createdAt: '2026-12-26T09:00:00', agentType: '' },
    ], now);
    expect(text).toContain('子代理（3）');
    expect(text).toContain('1. 调研竞品定价');
    expect(text).toContain('[research]');
    expect(text).toContain('运行中');
    expect(text).toContain('2 分钟前创建');
    expect(text).toContain('#12'); // 空标题回落为 #id
    expect(text).toContain('已完成');
    expect(text).toContain('[-]'); // 空 agentType 回落为 -
    expect(text).toContain('失败');
    expect(text).toContain('1 小时前创建');
  });

  it('shows the raw phase for unknown values', () => {
    const text = formatSubagentTable([{ id: 1, title: 'x', phase: 'WEIRD', createdAt: null }], Date.now());
    expect(text).toContain('WEIRD');
    expect(text).toContain('-'); // createdAt 缺失
  });
});
