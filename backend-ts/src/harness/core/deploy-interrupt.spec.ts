import { describe, expect, it, vi } from 'vitest';
import { interruptDrainingExecutions, isDeployResumingPhase } from './deploy-interrupt.js';

describe('interruptDrainingExecutions', () => {
  it('只取消成功标成中断的会话，并等到循环退出', async () => {
    const marked = new Set<number>();
    const cancelled: Array<[number, string | undefined]> = [];
    let active = [1, 3];
    let clock = 0;
    const result = await interruptDrainingExecutions({
      sessionIds: [1, 2, 3],
      markInterrupted: async (sessionId) => {
        if (sessionId === 2) return false;
        marked.add(sessionId);
        return true;
      },
      requestCancel: (sessionId, reason) => {
        cancelled.push([sessionId, reason]);
        active = active.filter((id) => id !== sessionId);
      },
      stillActive: () => active,
      waitMs: 1_000,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(result).toEqual([1, 3]);
    // 排空取消走 DRAIN 原因（技术方案 2026-12-19 §3.2.1-4）：恢复占位用通用中断文案
    expect(cancelled).toEqual([[1, 'DRAIN'], [3, 'DRAIN']]);
    expect(marked.has(2)).toBe(false);
    expect(clock).toBe(0);
  });

  it('循环没及时退出时只等到上限', async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    await interruptDrainingExecutions({
      sessionIds: [9],
      markInterrupted: async () => true,
      requestCancel: () => undefined,
      stillActive: () => [9],
      waitMs: 450,
      now: () => clock,
      sleep,
    });
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([200, 200, 50]);
    expect(clock).toBe(450);
  });

  it('标记失败的会话不取消', async () => {
    const onMarkError = vi.fn();
    const requestCancel = vi.fn();
    const result = await interruptDrainingExecutions({
      sessionIds: [4],
      markInterrupted: async () => { throw new Error('db'); },
      requestCancel,
      stillActive: () => [4],
      onMarkError,
    });
    expect(result).toEqual([]);
    expect(requestCancel).not.toHaveBeenCalled();
    expect(onMarkError).toHaveBeenCalledWith(4, expect.any(Error));
  });
});

describe('isDeployResumingPhase', () => {
  it('只在相位为 RESUMING 时为真，读失败为假', async () => {
    expect(await isDeployResumingPhase(async () => 'RESUMING', 1)).toBe(true);
    expect(await isDeployResumingPhase(async () => 'RUNNING', 1)).toBe(false);
    expect(await isDeployResumingPhase(async () => { throw new Error('gone'); }, 1)).toBe(false);
  });
});
