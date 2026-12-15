import { afterEach, describe, expect, it, vi } from 'vitest';
import * as coordinator from '../session/session-dispatch-coordinator.js';
import { ImDispatch, canRelayImQueue } from './im-dispatch.js';

describe('飞书/钉钉共用队列预约', () => {
  afterEach(() => vi.restoreAllMocks());

  it('占位返回前禁止认领；仅消费获准的队头，新子任务产生后不自动接力', async () => {
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const dispatch = { tryStart: vi.fn(() => gate), finish: vi.fn(), canAutoDrain: vi.fn(async () => false) };
    vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never);
    const busy = new ImDispatch();
    const queue = { peekNext: async () => ({ id: 3, rankNo: 1 }), claimNext: vi.fn(async () => ({ id: 3 })) };
    const work = busy.drain(7, queue, () => false, async () => {
      busy.started(7);
      return 'COMPLETED';
    });
    await vi.waitFor(() => expect(dispatch.tryStart).toHaveBeenCalledWith(7, 'AUTO_DRAIN'));
    expect(busy.has(7)).toBe(true);
    expect(await busy.reserve(7, 'FRESH_USER')).toBeNull();
    expect(queue.claimNext).not.toHaveBeenCalled();
    release('auto');
    expect(await work).toBe('COMPLETED');
    expect(queue.claimNext).toHaveBeenCalledWith(7, 3);
    expect(dispatch.finish).toHaveBeenCalledWith(7, 'auto', 'COMPLETED');
    expect(busy.has(7)).toBe(false);
    expect(await canRelayImQueue(7)).toBe(false);
  });

  it('认领异常时释放，准入查询异常时不领不泄漏本地占位', async () => {
    const dispatch = { tryStart: vi.fn().mockResolvedValueOnce('q').mockRejectedValueOnce(new Error('db')), finish: vi.fn() };
    vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never);
    const busy = new ImDispatch();
    const queue = { claimNext: vi.fn().mockRejectedValue(new Error('claim')) };
    const drain = () => busy.drain(7, queue, () => false, vi.fn());
    await expect(drain()).rejects.toThrow('claim');
    await expect(drain()).rejects.toThrow('db');
    expect(queue.claimNext).toHaveBeenCalledTimes(1);
    expect(dispatch.finish).toHaveBeenCalledTimes(1);
    expect(dispatch.finish).toHaveBeenCalledWith(7, 'q', 'RELEASED');
    expect(busy.has(7)).toBe(false);
  });
});
