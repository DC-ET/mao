import { describe, expect, it, vi } from 'vitest';
import { WaitSubagentsTool } from './background-subagent-tools.js';
import { sessionDispatch } from '../../../session/session-dispatch-coordinator.js';

vi.mock('../../../session/session-dispatch-coordinator.js', () => ({ sessionDispatch: vi.fn() }));

describe('wait_subagents 调度状态', () => {
  it('第二次并发递增失败仍正常等待，不扣减第一个长等待的计数', async () => {
    let count = 0;
    const setWaiting = vi.fn(async (_sid: number, waiting: boolean) => {
      if (waiting && count === 1) throw new Error('injected increment failure');
      count += waiting ? 1 : -1;
    });
    vi.mocked(sessionDispatch).mockReturnValue({ setWaiting } as never);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const manager = {
      waitForAll: vi.fn().mockImplementationOnce(async () => {
        started();
        await gate;
        return { completed: true, timedOut: false };
      }).mockResolvedValueOnce({ completed: false, timedOut: true }),
      consumeResults: async () => ({}), progress: async () => [],
    };
    const tool = new WaitSubagentsTool(manager as never);
    const longWait = tool.execute('{}', 7, null, null);
    try {
      await entered;
      const shortWait = await tool.execute('{"timeout_seconds":0}', 7, null, null);
      expect(JSON.parse(shortWait)).toMatchObject({ timed_out: true, all_completed: false });
      expect(manager.waitForAll).toHaveBeenCalledTimes(2);
      expect(count).toBe(1);
    } finally {
      release();
      vi.mocked(sessionDispatch).mockReset();
      await longWait;
    }
    expect(count).toBe(0);
    expect(setWaiting.mock.calls).toEqual([[7, true], [7, true], [7, false]]);
  });
  it.each(['完成', '超时', '取消', '异常'])('%s 路径均等待状态写入和清理', async scenario => {
    const order: string[] = [];
    const setWaiting = vi.fn(async (sid: number, waiting: boolean) => {
      await Promise.resolve();
      order.push(`${sid}:${waiting}`);
    });
    vi.mocked(sessionDispatch).mockReturnValue({ setWaiting } as never);
    try {
      const manager = {
        waitForAll: async () => {
          order.push('wait');
          if (scenario === '异常') throw new Error('wait failed');
          return { completed: scenario === '完成', timedOut: scenario === '超时' };
        },
        consumeResults: async () => ({}), progress: async () => [],
      };
      const tool = new WaitSubagentsTool(manager as never);
      await tool.execute('{"timeout_seconds":-1}', 7, null, null);
      expect(setWaiting).not.toHaveBeenCalled();
      const result = tool.execute('{}', 7, null, null);
      if (scenario === '异常') await expect(result).rejects.toThrow('wait failed');
      else await result;
      expect(order).toEqual(['7:true', 'wait', '7:false']);
    } finally {
      vi.mocked(sessionDispatch).mockReset();
    }
  });
});

describe('WaitSubagentsTool', () => {
  it('waits through manager with default timeout', async () => {
    const manager = {
      waitForAll: vi.fn().mockResolvedValue({ completed: true, timedOut: false }),
      consumeResults: vi.fn().mockResolvedValue({ 1: '{"ok":true}' }),
      progress: vi.fn(),
    } as never;

    const tool = new WaitSubagentsTool(manager);
    const result = await tool.execute('{}', 1, null, null);

    expect(result).toContain('"completed":1');
    expect(result).toContain('"all_completed":true');
    expect(result).toContain('"timed_out":false');
    expect(manager.waitForAll).toHaveBeenCalledWith(1, null, 1_800_000);
    expect(manager.consumeResults).toHaveBeenCalledWith(1);
    expect(manager.progress).not.toHaveBeenCalled();
  });

  it('uses custom timeout and returns progress when timed out', async () => {
    const manager = {
      waitForAll: vi.fn().mockResolvedValue({ completed: false, timedOut: true }),
      consumeResults: vi.fn().mockResolvedValue({}),
      progress: vi.fn().mockResolvedValue([
        { taskId: 7, childSessionId: 8, agentType: 'worker', status: 'RUNNING' },
      ]),
    } as never;

    const tool = new WaitSubagentsTool(manager);
    const result = await tool.execute('{"timeout_seconds":5}', 1, null, null);

    expect(result).toContain('"completed":0');
    expect(result).toContain('"all_completed":false');
    expect(result).toContain('"timed_out":true');
    expect(result).toContain('"taskId":7');
    expect(manager.waitForAll).toHaveBeenCalledWith(1, null, 5000);
    expect(manager.progress).toHaveBeenCalledWith(1, null);
  });

  it('取消等待不领取结果，已全部结束但无新结果仍返回完成', async () => {
    const manager = {
      waitForAll: vi.fn().mockResolvedValueOnce({ completed: false, timedOut: false })
        .mockResolvedValueOnce({ completed: true, timedOut: false }),
      consumeResults: vi.fn().mockResolvedValue({}),
    };
    const tool = new WaitSubagentsTool(manager as never);
    expect(JSON.parse(await tool.execute('{}', 1, null, null))).toEqual({
      all_completed: false, timed_out: false, completed: 0, results: [],
    });
    expect(manager.consumeResults).not.toHaveBeenCalled();
    expect(JSON.parse(await tool.execute('{}', 1, null, null))).toEqual({
      all_completed: true, timed_out: false, completed: 0, results: [],
    });
    expect(manager.consumeResults).toHaveBeenCalledOnce();
  });

  it('rejects invalid timeout', async () => {
    const manager = {
      waitForAll: vi.fn(),
      consumeResults: vi.fn(),
      progress: vi.fn(),
    } as never;

    const tool = new WaitSubagentsTool(manager);
    const result = await tool.execute('{"timeout_seconds":-1}', 1, null, null);

    expect(result).toContain('参数 timeout_seconds 必须是非负数字');
    expect(manager.waitForAll).not.toHaveBeenCalled();
  });
});

// ===== 合并自 background-subagent-tools.bugcheck.spec.ts =====
import { CancelSubagentTool } from './background-subagent-tools.js';

describe('回归（background-subagent-tools）', () => {
  const DEFAULT_WAIT_MS = 30 * 60 * 1000;

  describe('Logic Bug Audit Round2 — background-subagent-tools', () => {
    it('BUG-R2-3: wait_subagents 的 timeout_seconds 传 1e308 不得放大成 Infinity 超时', async () => {
      const manager = {
        waitForAll: vi.fn(async () => ({ completed: false, timedOut: true })),
        consumeResults: vi.fn(async () => ({})),
        progress: vi.fn(async () => []),
      };
      const tool = new WaitSubagentsTool(manager as never);
      await tool.execute(JSON.stringify({ timeout_seconds: 1e308 }), 11, null, null);
      expect(manager.waitForAll).toHaveBeenCalledTimes(1);
      const timeoutMs = manager.waitForAll.mock.calls[0]![2] as number;
      // 正确行为：工具应把毫秒超时钳制在有限范围（1e308 * 1000 已溢出为 Infinity，
      // 必须在入参校验或换算后拦住），否则 BackgroundSubagentManager.waitForAll 的
      // deadline 永不到期，子代理挂起时该工具调用无限阻塞整个 agent 循环。
      // BUG：Number.isFinite(1e308) 通过校验，timeoutSeconds * 1000 = Infinity 原样下发。
      expect(Number.isFinite(timeoutMs)).toBe(true);
    });

    it('BUG-R2-3b: wait_subagents 的 timeout_seconds 传空串应回落默认 30 分钟而非 0ms', async () => {
      const manager = {
        waitForAll: vi.fn(async () => ({ completed: false, timedOut: true })),
        consumeResults: vi.fn(async () => ({})),
        progress: vi.fn(async () => []),
      };
      const tool = new WaitSubagentsTool(manager as never);
      await tool.execute(JSON.stringify({ timeout_seconds: '' }), 11, null, null);
      const timeoutMs = manager.waitForAll.mock.calls[0]![2] as number;
      // 正确行为：与本仓库 asInt 口径一致，'' 不是数字 → 回落默认 1800s
      // BUG：裸 Number('') = 0，0 通过「非负数字」校验 → waitForAll(…, 0) 立即超时返回
      expect(timeoutMs).toBe(DEFAULT_WAIT_MS);
    });

    it('BUG-R2-3c: timeout_seconds 极大值应被钳制到有限上界（影响证明）', async () => {
      const manager = {
        waitForAll: vi.fn(async () => ({ completed: false, timedOut: true })),
        consumeResults: vi.fn(async () => ({})),
        progress: vi.fn(async () => []),
      };
      const tool = new WaitSubagentsTool(manager as never);
      await tool.execute(JSON.stringify({ timeout_seconds: 1e308 }), 11, null, null);
      const timeoutMs = manager.waitForAll.mock.calls[0]![2] as number;
      // 修复前：1e308 * 1000 = Infinity，deadline 永不到期，waitForAll 在有子代理运行时永久空转；
      // 修复后：工具把毫秒超时钳制到 24h 上界——既保留「等很久」的能力，又保证有限等待
      expect(timeoutMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
      expect(timeoutMs).toBeGreaterThan(DEFAULT_WAIT_MS);
    });

    it('BUG-R2-4: cancel_subagent 应拒绝空串/布尔/数组形式的 task_id', async () => {
      const manager = { cancel: vi.fn(async () => ({ success: false })) };
      const tool = new CancelSubagentTool(manager as never);
      for (const bad of ['', false, []]) {
        const result = JSON.parse(await tool.execute(JSON.stringify({ task_id: bad }), 11, null, null));
        // 正确行为：报「参数 task_id 必须是整数」并拒绝执行
        // BUG：Number('')=0、Number(false)=0、Number([])=0 都通过 Number.isInteger 校验，
        // 以 taskId=0 继续调用 manager.cancel，最终回传误导性的「后台子代理不存在」
        expect(result.error).toEqual(expect.stringContaining('必须是整数'));
        expect(manager.cancel).not.toHaveBeenCalled();
      }
    });

    it('BUG-R2-4b: cancel_subagent 的 task_id 数组 [5] 不得被 Number() 静默转成 5', async () => {
      const manager = { cancel: vi.fn(async () => ({ success: false })) };
      const tool = new CancelSubagentTool(manager as never);
      const result = JSON.parse(await tool.execute(JSON.stringify({ task_id: [5] }), 11, null, null));
      // 正确行为：单元素数组不是整数入参，必须报错
      // BUG：Number([5]) = 5 通过校验，直接取消了 #5 号子代理
      expect(result.error).toEqual(expect.stringContaining('必须是整数'));
      expect(manager.cancel).not.toHaveBeenCalled();
    });
  });
});
