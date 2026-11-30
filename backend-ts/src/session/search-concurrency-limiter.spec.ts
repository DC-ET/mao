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
  it('allows the default two different searches concurrently and rejects a third', async () => {
    const limiter = new SearchConcurrencyLimiter();
    const firstGate = deferred();
    const secondGate = deferred();
    const firstFn = vi.fn(async () => { await firstGate.promise; return 'first'; });
    const secondFn = vi.fn(async () => { await secondGate.promise; return 'second'; });
    const first = limiter.run('user:1', firstFn);
    const second = limiter.run('user:2', secondFn);
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(secondFn).toHaveBeenCalledTimes(1);
    await expect(limiter.run('user:3', vi.fn())).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    firstGate.resolve();
    secondGate.resolve();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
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
