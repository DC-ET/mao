import { afterEach, describe, expect, it, vi } from 'vitest';
import * as coordinator from '../session/session-dispatch-coordinator.js';
import { ScheduledTaskService, withSessionLock, type ScheduledTaskStore } from './scheduled-task.service.js';

function setup() {
  const dispatch = { tryStart: vi.fn().mockResolvedValue('parent'), finish: vi.fn() };
  vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never);
  const task = { id: 1, userId: 7, sessionId: 11, cronExpression: '0 0 9 * * *', status: 'ACTIVE', prompt: 'hello', fireCount: 0 };
  const store = {
    selectById: vi.fn(async () => ({ ...task })), updateById: vi.fn(),
    beginRetry: vi.fn(async () => ({ id: 9 })), updateRun: vi.fn(),
    selectRunById: vi.fn(async () => ({ id: 9, taskId: 1, sessionId: 11, attempt: 2 })),
  };
  const session = {
    findSession: vi.fn(async () => ({ id: 11, phase: 'IDLE' })),
    getSession: vi.fn(async () => ({ id: 11, phase: 'CANCELLED' })),
    saveMessage: vi.fn(async () => ({ id: 88 })), updatePhase: vi.fn(),
  };
  const enqueue = vi.fn();
  const live = vi.fn(async () => undefined);
  let submitted: Promise<void>;
  const svc = new ScheduledTaskService(store as unknown as ScheduledTaskStore, session as never, { enqueue },
    { executeFromEvent: vi.fn() }, { finishExecution: vi.fn() }, { sendText: vi.fn() },
    { findByUserId: vi.fn() }, { findByAccountId: vi.fn() }, (fn) => { submitted = Promise.resolve().then(fn); }, live);
  return { dispatch, task, store, session, enqueue, live, svc, done: () => submitted };
}

describe('ScheduledTaskService 统一准入', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([true, false])('未获准按原策略入队，重试不能提升成首次触发（retry=%s）', async (isRetry) => {
    const h = setup();
    h.dispatch.tryStart.mockResolvedValue(null);
    await h.svc.executeTask(h.task, { isRetry, runId: 9 });
    await h.done();
    expect(h.dispatch.tryStart).toHaveBeenCalledWith(11, isRetry ? 'SCHEDULE_RETRY' : 'FRESH_SCHEDULE');
    expect(h.enqueue).toHaveBeenCalledWith(11, 7, expect.stringContaining('hello'), null, 1);
    expect(h.store.updateById).toHaveBeenCalledWith(expect.objectContaining({ lastExecutionStatus: 'QUEUED' }));
    expect(h.live).not.toHaveBeenCalled();
    expect(h.dispatch.finish).not.toHaveBeenCalled();
  });
  it('失败暂停且后台仍有子任务时，原档期重试走专用预约，不转旧队列或重复计次', async () => {
    const h = setup();
    h.session.findSession.mockResolvedValue({ id: 11, phase: 'FAILED' });
    h.session.getSession.mockResolvedValue({ id: 11, phase: 'COMPLETED' });
    h.dispatch.tryStart.mockImplementation(async (_sid, kind) => kind === 'SCHEDULE_RETRY' ? 'retry' : null);
    await h.svc.executeTask(h.task, { isRetry: true, runId: 9, fireTime: '2026-12-15 09:00:00' });
    await h.done();
    expect(h.store.beginRetry).toHaveBeenCalledWith(9);
    expect(h.dispatch.tryStart).toHaveBeenCalledWith(11, 'SCHEDULE_RETRY');
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.live).toHaveBeenCalledTimes(1);
    expect(h.store.updateRun).toHaveBeenCalledWith(expect.objectContaining({ id: 9, status: 'COMPLETED', nextRetryAt: null }));
    expect(h.store.updateById).not.toHaveBeenCalledWith(expect.objectContaining({ fireCount: expect.any(Number) }));
    expect(h.store.updateById).not.toHaveBeenCalledWith(expect.objectContaining({ nextFireTime: expect.any(String) }));
    expect(h.dispatch.finish).toHaveBeenCalledWith(11, 'retry', 'COMPLETED');
  });
  it.each([true, false])('直跑从会话回读取消终态（manual=%s）', async (manual) => {
    const h = setup();
    if (manual) await h.svc.runNow(1, 7);
    else await h.svc.executeTask(h.task);
    await h.done();
    expect(h.dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SCHEDULE');
    expect(h.live).toHaveBeenCalledTimes(1);
    expect(h.dispatch.finish).toHaveBeenCalledTimes(1);
    expect(h.dispatch.finish).toHaveBeenCalledWith(11, 'parent', 'CANCELLED');
  });
  it('预算拦截只释放预约，不写用户消息', async () => {
    const h = setup();
    h.svc.setBudgetCheck(async () => ({ message: 'blocked' }));
    await h.svc.executeTask(h.task);
    await h.done();
    expect(h.session.saveMessage).not.toHaveBeenCalled();
    expect(h.dispatch.finish).toHaveBeenCalledWith(11, 'parent', 'RELEASED');
  });

  it.each([true, false])('liveExecution 执行期间已释放会话锁（manual=%s）', async (manual) => {
    const h = setup();
    let releaseLive!: () => void;
    const liveGate = new Promise<void>((resolve) => { releaseLive = resolve; });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    h.live.mockImplementationOnce(async () => {
      markEntered();
      await liveGate;
    });
    if (manual) await h.svc.runNow(1, 7);
    else await h.svc.executeTask(h.task);
    await entered;
    try {
      // 准入已完成、Agent 仍在执行：此时会话锁必须已释放，同会话的哨兵/开放触发
      // 才能进准入判定并入队，而不是卡在等锁上（会话 4147 故障根因）。
      const acquired = await Promise.race([
        withSessionLock(11, async () => 'acquired' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
      ]);
      expect(acquired).toBe('acquired');
    } finally {
      releaseLive();
    }
    await h.done();
  });
});
