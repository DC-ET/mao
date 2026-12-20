import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../common/error-code.js';
import { SearchConcurrencyLimiter } from './search-concurrency-limiter.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('SearchConcurrencyLimiter', () => {
  it('allows the default five different searches concurrently and rejects a sixth', async () => {
    const limiter = new SearchConcurrencyLimiter();
    const gates = [deferred(), deferred(), deferred(), deferred(), deferred()];
    const fns = gates.map((gate, index) => vi.fn(async () => {
      await gate.promise;
      return `user:${index}`;
    }));
    const running = fns.map((fn, index) => limiter.run(`user:${index}`, fn));
    for (const fn of fns) expect(fn).toHaveBeenCalledTimes(1);
    await expect(limiter.run('user:9', vi.fn())).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    for (const gate of gates) gate.resolve();
    await expect(Promise.all(running)).resolves.toEqual(['user:0', 'user:1', 'user:2', 'user:3', 'user:4']);
  });

  it('allows three concurrent searches for the same user and rejects a fourth', async () => {
    const limiter = new SearchConcurrencyLimiter();
    const gates = [deferred(), deferred(), deferred()];
    const fns = gates.map((gate, index) => vi.fn(async () => {
      await gate.promise;
      return index;
    }));
    const running = fns.map((fn) => limiter.run('user:7', fn));
    for (const fn of fns) expect(fn).toHaveBeenCalledTimes(1);
    const rejected = vi.fn(async () => 'nope');
    await expect(limiter.run('user:7', rejected)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(rejected).not.toHaveBeenCalled();
    for (const gate of gates) gate.resolve();
    await expect(Promise.all(running)).resolves.toEqual([0, 1, 2]);
    await expect(limiter.run('user:7', async () => 'again')).resolves.toBe('again');
  });

  it('leaves global room for other users when one user fills the per-key limit', async () => {
    const limiter = new SearchConcurrencyLimiter();
    const gates = [deferred(), deferred(), deferred(), deferred(), deferred()];
    // 单个用户占满 3 个单用户额度后，全局 5 个里仍应留 2 个给其他用户
    const mine = gates.slice(0, 3).map((gate, index) => limiter.run('user:7', async () => {
      await gate.promise;
      return `mine:${index}`;
    }));
    const others = [
      limiter.run('user:8', async () => { await gates[3].promise; return 'other:8'; }),
      limiter.run('user:9', async () => { await gates[4].promise; return 'other:9'; }),
    ];
    const rejected = vi.fn(async () => 'nope');
    await expect(limiter.run('user:10', rejected)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(rejected).not.toHaveBeenCalled();
    for (const gate of gates) gate.resolve();
    await expect(Promise.all(mine)).resolves.toEqual(['mine:0', 'mine:1', 'mine:2']);
    await expect(Promise.all(others)).resolves.toEqual(['other:8', 'other:9']);
  });

  it('uses the per-call limits from settings instead of the constructor defaults', async () => {
    const limiter = new SearchConcurrencyLimiter();
    const tight = { globalLimit: 1, perKeyLimit: 1 };
    const gate = deferred();
    const running = limiter.run('user:7', async () => { await gate.promise; return 'first'; }, tight);
    const rejected = vi.fn(async () => 'nope');
    await expect(limiter.run('user:8', rejected, tight)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(rejected).not.toHaveBeenCalled();
    gate.resolve();
    await expect(running).resolves.toBe('first');
    // 不传 limits 的调用回到构造默认值（5 / 3）
    const gates = [deferred(), deferred(), deferred()];
    const defaults = gates.map((gate, index) => limiter.run('user:9', async () => { await gate.promise; return index; }));
    const fourth = vi.fn(async () => 'nope');
    await expect(limiter.run('user:9', fourth)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    for (const gate of gates) gate.resolve();
    await expect(Promise.all(defaults)).resolves.toEqual([0, 1, 2]);
  });

  it('lets a raised per-call limit admit more searches than the constructor allows', async () => {
    const limiter = new SearchConcurrencyLimiter(1, 1);
    const roomy = { globalLimit: 4, perKeyLimit: 2 };
    const gates = [deferred(), deferred()];
    const running = gates.map((gate, index) => limiter.run('user:7', async () => { await gate.promise; return index; }, roomy));
    const third = vi.fn(async () => 'nope');
    await expect(limiter.run('user:7', third, roomy)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    for (const gate of gates) gate.resolve();
    await expect(Promise.all(running)).resolves.toEqual([0, 1]);
  });

  it('rejects a concurrent search for the same key without invoking it', async () => {
    const limiter = new SearchConcurrencyLimiter(3, 1);
    const gate = deferred();
    const firstFn = vi.fn(async () => { await gate.promise; });
    const first = limiter.run('user:7', firstFn);
    const duplicateFn = vi.fn(async () => undefined);
    await expect(limiter.run('user:7', duplicateFn)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(duplicateFn).not.toHaveBeenCalled();
    gate.resolve();
    await first;
    await expect(limiter.run('user:7', duplicateFn)).resolves.toBeUndefined();
    expect(duplicateFn).toHaveBeenCalledTimes(1);
  });

  it('releases both global and per-key slots after success', async () => {
    const limiter = new SearchConcurrencyLimiter(1, 1);
    await expect(limiter.run('user:1', async () => 'ok')).resolves.toBe('ok');
    await expect(limiter.run('user:1', async () => 'again')).resolves.toBe('again');
    await expect(limiter.run('user:2', async () => 'other')).resolves.toBe('other');
  });

  it('releases both global and per-key slots after rejection', async () => {
    const limiter = new SearchConcurrencyLimiter(1, 1);
    const failure = new Error('query failed');
    await expect(limiter.run('user:1', async () => { throw failure; })).rejects.toBe(failure);
    await expect(limiter.run('user:1', async () => 'recovered')).resolves.toBe('recovered');
  });

  it('releases only the slot belonging to the finished key', async () => {
    const limiter = new SearchConcurrencyLimiter(2, 1);
    const slowGate = deferred();
    const fastGate = deferred();
    const slow = limiter.run('user:1', async () => { await slowGate.promise; });
    const fast = limiter.run('user:2', async () => { await fastGate.promise; });
    fastGate.resolve();
    await fast;
    await expect(limiter.run('user:1', vi.fn())).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    await expect(limiter.run('user:2', async () => 'slot reused')).resolves.toBe('slot reused');
    slowGate.resolve();
    await slow;
  });
});
