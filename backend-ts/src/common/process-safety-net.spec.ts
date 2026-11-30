import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installProcessSafetyNet } from './process-safety-net.js';

function fakeProcess(): EventEmitter & { exit: ReturnType<typeof vi.fn> } {
  const proc = new EventEmitter() as EventEmitter & { exit: ReturnType<typeof vi.fn> };
  proc.exit = vi.fn();
  return proc;
}

describe('installProcessSafetyNet', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('unhandledRejection 只记录日志，不让进程退出', () => {
    const proc = fakeProcess();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    installProcessSafetyNet(proc);
    proc.emit('unhandledRejection', new Error('connect ECONNREFUSED'), Promise.resolve());
    expect(proc.exit).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Unhandled promise rejection'), expect.any(Error));
  });

  it('uncaughtException 记录后以非 0 退出，交给 systemd 重启', () => {
    vi.useFakeTimers();
    const proc = fakeProcess();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    installProcessSafetyNet(proc);
    proc.emit('uncaughtException', new Error('boom'));
    expect(proc.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Uncaught exception'), expect.any(Error));
  });
});
