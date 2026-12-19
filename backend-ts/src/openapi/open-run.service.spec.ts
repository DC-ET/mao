import * as coordinator from '../session/session-dispatch-coordinator.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { OPEN_RUN_MESSAGE_MAX_LENGTH, OpenRunService, type OpenRunDeps } from './open-run.service.js';
import { withSessionLock } from '../schedule/scheduled-task.service.js';
import type { Message, Session } from '../domain/types.js';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 11, userId: 7, agentId: 5, executionMode: 'CLOUD', phase: 'IDLE',
    permissionLevel: 'READ_ONLY', status: 'ACTIVE', sessionType: 'NORMAL',
    ...overrides,
  } as Session;
}

function message(id: number): Message {
  return { id, sessionId: 11, role: 'USER', content: 'hello' } as Message;
}

interface Harness {
  service: OpenRunService;
  sessionService: {
    getSession: ReturnType<typeof vi.fn>;
    updatePhase: ReturnType<typeof vi.fn>;
    saveMessage: ReturnType<typeof vi.fn>;
    createSession: ReturnType<typeof vi.fn>;
  };
  enqueue: ReturnType<typeof vi.fn>;
  enqueueSignal: ReturnType<typeof vi.fn>;
  enqueueSignalInterrupt: ReturnType<typeof vi.fn>;
  interruptQueued: ReturnType<typeof vi.fn>;
  onQueueChanged: ReturnType<typeof vi.fn>;
  finishExecution: ReturnType<typeof vi.fn>;
  liveExecution: ReturnType<typeof vi.fn>;
  isSessionBusy: ReturnType<typeof vi.fn>;
  budgetCheck: ReturnType<typeof vi.fn>;
}

function makeHarness(options: {
  agentEnabled?: number | null;
  agentFound?: boolean;
  budgetCheck?: () => Promise<{ message: string } | null>;
  withoutInterruptEnqueue?: boolean;
  withoutInterruptQueued?: boolean;
} = {}): Harness {
  const sessionService = {
    getSession: vi.fn(async () => session()),
    updatePhase: vi.fn(async () => undefined),
    saveMessage: vi.fn(async () => message(101)),
    // 位置签名镜像 SessionService.createSession 的 16 参（装配层 as unknown as 强转，
    // 两边不一致编译期不报警）：第 4 参 executionMode、第 16 参 source 是本次断言重点。
    // domain/types.ts 的 Session 没有 source 字段，回传行只取 executionMode。
    createSession: vi.fn(async (...args: unknown[]) => {
      const executionMode = args[3] as string | null | undefined;
      return session({ id: 99, executionMode: executionMode ?? 'CLOUD' });
    }),
  };
  const enqueue = vi.fn(async () => undefined);
  const enqueueSignal = vi.fn(async () => 'inserted' as const);
  const enqueueSignalInterrupt = vi.fn(async () => ({ queueId: 77 }));
  const interruptQueued = vi.fn();
  const onQueueChanged = vi.fn(async () => undefined);
  const finishExecution = vi.fn(async () => undefined);
  const liveExecution = vi.fn(async () => undefined);
  const budgetCheck = vi.fn(options.budgetCheck ?? (async () => null));
  const deps: OpenRunDeps = {
    sessionService: sessionService as unknown as OpenRunDeps['sessionService'],
    messageQueueService: {
      enqueue,
      enqueueSignal,
      ...(options.withoutInterruptEnqueue ? {} : { enqueueSignalInterrupt }),
    },
    onQueueChanged,
    ...(options.withoutInterruptQueued ? {} : { interruptQueued }),
    harnessService: { executeFromEvent: vi.fn(async () => undefined) },
    taskTerminalService: { finishExecution },
    agentLookup: { findById: vi.fn(async () => (options.agentFound === false ? null : { id: 5, name: 'A', enabled: options.agentEnabled ?? 1 })) },
    isSessionBusy: vi.fn(() => false),
    liveExecution,
    budgetCheck,
  };
  return {
    service: new OpenRunService(deps), sessionService, enqueue, enqueueSignal, enqueueSignalInterrupt, interruptQueued,
    onQueueChanged, finishExecution, liveExecution,
    isSessionBusy: deps.isSessionBusy as unknown as Harness['isSessionBusy'], budgetCheck,
  };
}

describe('OpenRunService（P1/P2 共用执行流）', () => {
  it.each(['WEBHOOK', 'API', 'SIGNAL'] as const)('%s 准入被拒按原来源入队，不改 phase、不释放他人占位', async (source) => {
    const dispatch = { tryStart: vi.fn(async () => null), finish: vi.fn(), canAutoDrain: vi.fn(async () => true) };
    const spy = vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never);
    try {
      const h = makeHarness();
      const result = await h.service.run({ sessionId: 11, userId: 7, agentId: 5, message: 'go', source, triggerId: 12, callLogId: 23 });
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, source === 'SIGNAL' ? 'FRESH_SIGNAL' : 'OTHER');
      expect(result.queued).toBe(true);
      expect(h.enqueue).toHaveBeenCalledWith(11, 7, 'go', null, null, source, 12, 23);
      expect(h.sessionService.updatePhase).not.toHaveBeenCalled();
      expect(dispatch.finish).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it.each(['CANCELLED', 'FAILED', 'COMPLETED', 'RELEASED'] as const)('哨兵回读终态 %s，只收尾本次 run', async (status) => {
    const dispatch = { tryStart: vi.fn(async () => 's'), finish: vi.fn(), canAutoDrain: vi.fn(async () => true) };
    const spy = vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never);
    try {
      const h = makeHarness();
      const input = { sessionId: 11, userId: 7, agentId: 5, message: 'go', source: 'SIGNAL' as const };
      if (status === 'RELEASED') {
        h.sessionService.saveMessage.mockRejectedValueOnce(new Error('save'));
        await expect(h.service.run(input)).rejects.toThrow('save');
        expect(h.liveExecution).not.toHaveBeenCalled();
      } else {
        h.liveExecution.mockImplementationOnce(async () => h.sessionService.getSession.mockResolvedValue(session({ phase: status })));
        expect((await h.service.run(input)).terminalPhase).toBe(status);
      }
      expect(dispatch.finish).toHaveBeenCalledTimes(1);
      expect(dispatch.finish).toHaveBeenCalledWith(11, 's', status);
    } finally { spy.mockRestore(); }
  });
  it('Agent 不存在 / 停用拒绝', async () => {
    const missing = makeHarness({ agentFound: false });
    await expect(missing.service.run({ userId: 7, agentId: 5, message: 'go', source: 'API' })).rejects.toMatchObject({ code: 3001 });
    const disabled = makeHarness({ agentEnabled: 0 });
    await expect(disabled.service.run({ userId: 7, agentId: 5, message: 'go', source: 'API' })).rejects.toMatchObject({ code: 2001 });
  });

  it('message 为空 / 超长拒绝', async () => {
    const h = makeHarness();
    await expect(h.service.run({ userId: 7, agentId: 5, message: '   ', source: 'API' })).rejects.toMatchObject({ code: 2001 });
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'a'.repeat(32001), source: 'API' })).rejects.toMatchObject({ code: 2001 });
  });

  it('指定会话的 Agent 与请求 Agent 不一致时拒绝，且不执行', async () => {
    const h = makeHarness();
    h.sessionService.getSession.mockResolvedValue(session({ agentId: 1 }));
    await expect(h.service.run({ userId: 7, agentId: 2, message: 'go', sessionId: 11, source: 'API' }))
      .rejects.toMatchObject({ code: 2001 });
    expect(h.liveExecution).not.toHaveBeenCalled();
    expect(h.sessionService.updatePhase).not.toHaveBeenCalled();
  });

  it('指定会话：归属不匹配按不存在拒绝；SUBAGENT / LOCAL 会话拒绝', async () => {
    const h = makeHarness();
    h.sessionService.getSession.mockResolvedValue(session({ userId: 8 }));
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' })).rejects.toMatchObject({ code: 3002 });

    h.sessionService.getSession.mockResolvedValue(session({ sessionType: 'SUBAGENT' }));
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' })).rejects.toMatchObject({ code: 2001 });

    h.sessionService.getSession.mockResolvedValue(session({ executionMode: 'LOCAL' }));
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' })).rejects.toMatchObject({ code: 2001 });
  });

  it('空闲直跑：updatePhase RUNNING → saveMessage → liveExecution 透传 source，响应带 messageId', async () => {
    const h = makeHarness();
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'WEBHOOK', triggerId: 3 });
    expect(result).toEqual({ sessionId: 11, messageId: 101, queued: false, terminalPhase: 'COMPLETED' });
    expect(h.sessionService.updatePhase).toHaveBeenCalledWith(11, 'RUNNING');
    expect(h.sessionService.saveMessage).toHaveBeenCalledWith(11, 'USER', 'go', null, null, null, 0, null);
    expect(h.liveExecution).toHaveBeenCalledTimes(1);
    const args = h.liveExecution.mock.calls[0] as unknown[];
    expect(args[6]).toBe('WEBHOOK'); // 第 7 参 source 透传（收件箱徽标）
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.finishExecution).not.toHaveBeenCalled();
  });

  it('liveExecution 返回后会话仍 FAILED：terminalPhase=FAILED，不得标 COMPLETED', async () => {
    const h = makeHarness();
    h.sessionService.getSession
      .mockResolvedValueOnce(session()) // run 入口
      .mockResolvedValueOnce(session()) // 锁内重读
      .mockResolvedValueOnce(session({ phase: 'FAILED' })); // liveExecution 后回读
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    expect(result.terminalPhase).toBe('FAILED');
  });

  it('busy：入队并落 source/open_trigger_id 两列，queued=true、messageId=null', async () => {
    const h = makeHarness();
    h.isSessionBusy.mockReturnValue(true);
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'WEBHOOK', triggerId: 3 });
    expect(result).toEqual({ sessionId: 11, messageId: null, queued: true, terminalPhase: 'COMPLETED' });
    expect(h.enqueue).toHaveBeenCalledWith(11, 7, 'go', null, null, 'WEBHOOK', 3, null);
    expect(h.sessionService.updatePhase).not.toHaveBeenCalled();
    expect(h.liveExecution).not.toHaveBeenCalled();
  });

  it('未指定会话：经 createSession 显式 CLOUD 新建', async () => {
    const h = makeHarness();
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', source: 'API' });
    expect(result.sessionId).toBe(99);
    // 16 个位置参数逐个钉死：装配层是 as unknown as 强转，接口与真实签名不一致编译期
    // 不报警，错位会把 source 静默写进 workspace/gitCloneUrl（技术方案 §7 第 3 行）。
    // API 触发的新会话落 'openapi'（技术方案 2026-10-29 §2.1-2），不再回落默认 'web'。
    expect(h.sessionService.createSession).toHaveBeenCalledWith(
      7, 5, null, 'CLOUD',
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      'openapi',
    );
  });

  it('未指定会话 + source=SIGNAL：第 16 参落 signal（哨兵会话进独立分组）', async () => {
    const h = makeHarness();
    await h.service.run({ userId: 7, agentId: 5, message: 'go', source: 'SIGNAL' });
    const args = h.sessionService.createSession.mock.calls[0]!;
    expect(args).toHaveLength(16);
    expect(args[15]).toBe('signal');
    // 前 15 参与 API 路完全一致（只有 source 不同）
    expect(args.slice(0, 15)).toEqual([7, 5, null, 'CLOUD', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it('未指定会话 + source=WEBHOOK：第 16 参落 openapi（与 API 同为开放接口触发）', async () => {
    const h = makeHarness();
    await h.service.run({ userId: 7, agentId: 5, message: 'go', source: 'WEBHOOK', triggerId: 3 });
    const args = h.sessionService.createSession.mock.calls[0]!;
    expect(args[15]).toBe('openapi');
  });

  it('复用既有会话（sessionId 指定）时不改写原 source', async () => {
    const h = makeHarness();
    const existing = session({ id: 11, source: 'feishu' });
    h.sessionService.getSession.mockResolvedValue(existing);
    await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    // 复用路径不新建会话：原 source（'feishu'）保持创建时的值
    expect(h.sessionService.createSession).not.toHaveBeenCalled();
  });

  it('saveMessage 失败：回滚 phase 到 IDLE 且异常上抛', async () => {
    const h = makeHarness();
    h.sessionService.saveMessage.mockRejectedValue(new Error('db down'));
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' })).rejects.toThrow('db down');
    expect(h.sessionService.updatePhase).toHaveBeenLastCalledWith(11, 'IDLE');
  });

  it('预算 BLOCK：抛 BUDGET_EXCEEDED（3041）且不建会话、不落消息（§5.7）', async () => {
    const h = makeHarness({ budgetCheck: async () => ({ message: '本月全局预算已超限：当期消耗 12 / 上限 10（成本 口径）' }) });
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', source: 'API' }))
      .rejects.toMatchObject({ code: 3041 });
    // 检查点在 createSession / withSessionLock 之前：拒绝不留孤儿空会话
    expect(h.sessionService.createSession).not.toHaveBeenCalled();
    expect(h.sessionService.saveMessage).not.toHaveBeenCalled();
    expect(h.liveExecution).not.toHaveBeenCalled();
    expect(h.budgetCheck).toHaveBeenCalledWith({ userId: 7, agentId: 5 });
  });

  it('预算 BLOCK：指定会话路径同样在建会话前拒绝', async () => {
    const h = makeHarness({ budgetCheck: async () => ({ message: 'blocked' }) });
    await expect(h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'WEBHOOK', triggerId: 3 }))
      .rejects.toMatchObject({ code: 3041 });
    expect(h.sessionService.getSession).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('预算未命中 → 正常放行（budgetCheck 返回 null）', async () => {
    const h = makeHarness();
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    expect(result.terminalPhase).toBe('COMPLETED');
    expect(h.budgetCheck).toHaveBeenCalledTimes(1);
  });
});

describe('message 门禁与队列列宽契约（BUG-4，docs/code-review/2026-11/2026-11-10-logic-bug-audit-01.md）', () => {
  it('门禁仍按 32000 字拒绝超长 message（列宽放宽不改变门禁行为）', async () => {
    const h = makeHarness();
    const longMessage = '汉'.repeat(OPEN_RUN_MESSAGE_MAX_LENGTH + 1);
    await expect(h.service.run({ userId: 7, agentId: 5, message: longMessage, source: 'API' }))
      .rejects.toMatchObject({ code: 2001 });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('门禁放行的最大 message 必须 MEDIUMTEXT 装得下（V190 对齐 message_queue.content）', () => {
    // 32000 字 × UTF-8 中文 3 字节 = 96000 字节：旧 TEXT（65535B）装不下，
    // busy 入队 INSERT 会被 MySQL 严格模式拒绝（Data too long），排队消息永久丢失。
    // V190 已把 message_queue.content 拓宽为 MEDIUMTEXT（16MB），这里把「门禁 × 列宽」契约钉住。
    expect(Buffer.byteLength('汉'.repeat(OPEN_RUN_MESSAGE_MAX_LENGTH), 'utf8'))
      .toBeLessThanOrEqual(16_777_215);
    const migration = readFileSync(
      new URL('../../db/migration/V190__message_queue_content_mediumtext.sql', import.meta.url),
      'utf8',
    );
    expect(migration).toMatch(/MODIFY COLUMN\s+`?content`?\s+MEDIUMTEXT/);
  });
});

describe('哨兵相邻排队消息追加合并（技术方案 2026-12-15）', () => {
  const triggeredAt = '2026-12-15 10:00:00';
  const signal = { watcherId: 5, triggeredAt };

  function mockDispatch(tryStart: () => Promise<string | null>, canAutoDrain = true) {
    const dispatch = { tryStart: vi.fn(tryStart), finish: vi.fn(async () => undefined), canAutoDrain: vi.fn(async () => canAutoDrain) };
    return { dispatch, spy: vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never) };
  }

  it('会话忙：一次事务合并或插入，不再启动新一轮', async () => {
    const { dispatch, spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      expect(result).toEqual({ sessionId: 11, messageId: null, queued: true, terminalPhase: 'COMPLETED' });
      expect(h.enqueueSignal).toHaveBeenCalledWith(
        { sessionId: 11, userId: 7, content: 'go', watcherId: 5, triggeredAt, kind: 'CHANGE' }, 'always',
      );
      // 忙时根本不申请调度，通用 enqueue 也不参与（哨兵走专用入队）
      expect(dispatch.tryStart).not.toHaveBeenCalled();
      expect(h.enqueue).not.toHaveBeenCalled();
      // 事务提交后刷新队列快照
      expect(h.onQueueChanged).toHaveBeenCalledWith(11, 7);
    } finally { spy.mockRestore(); }
  });

  it('看似空闲但队尾有同源消息：追加后按排队返回，不抢占直接执行', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      h.enqueueSignal.mockResolvedValue('merged');
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignal).toHaveBeenNthCalledWith(1, expect.objectContaining({ watcherId: 5 }), 'onlyIfMatching');
      expect(dispatch.tryStart).not.toHaveBeenCalled();
      expect(h.liveExecution).not.toHaveBeenCalled();
      expect(h.onQueueChanged).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('队列不会被自动消费（失败暂停 / 调度暂停 / 子任务在等）：跳过探测，按原逻辑直接执行', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1', false);
    try {
      const h = makeHarness();
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      // 合进一个不会自动消费的队列 = 触发记成功却永不执行，宁可按原口径直跑一轮
      expect(result.queued).toBe(false);
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SIGNAL');
    } finally { spy.mockRestore(); }
  });

  it('探测未命中：按原逻辑申请 FRESH_SIGNAL 直接执行，不额外写队列', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      h.enqueueSignal.mockResolvedValue('miss');
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      expect(result.queued).toBe(false);
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SIGNAL');
      expect(h.onQueueChanged).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('预约被拒：必须重新按 always 读取队尾，不复用探测结果', async () => {
    const { dispatch, spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.enqueueSignal.mockResolvedValueOnce('miss').mockResolvedValueOnce('inserted');
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignal.mock.calls).toEqual([
        [expect.objectContaining({ sessionId: 11 }), 'onlyIfMatching'],
        [expect.objectContaining({ sessionId: 11 }), 'always'],
      ]);
      expect(h.onQueueChanged).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('新建会话跳过空闲探测：不查队尾，直接申请新执行', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', source: 'SIGNAL', signal });
      expect(result.sessionId).toBe(99);
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(dispatch.tryStart).toHaveBeenCalledWith(99, 'FRESH_SIGNAL');
    } finally { spy.mockRestore(); }
  });

  it('身份不完整或来源不是 SIGNAL：按原逻辑入队，不参与合并', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: { watcherId: 0, triggeredAt } });
      await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API', signal });
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(h.enqueue).toHaveBeenCalledTimes(2);
    } finally { spy.mockRestore(); }
  });

  it('准入结束后释放会话锁：liveExecution 执行期间同会话其他准入不被阻塞', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      h.enqueueSignal.mockResolvedValue('miss');
      let releaseLive!: () => void;
      const liveGate = new Promise<void>((resolve) => { releaseLive = resolve; });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      h.liveExecution.mockImplementationOnce(async () => {
        markEntered();
        await liveGate;
      });
      const running = h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
      await entered;
      try {
        const acquired = await Promise.race([
          withSessionLock(11, async () => 'acquired' as const),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
        ]);
        expect(acquired).toBe('acquired');
      } finally {
        releaseLive();
      }
      const result = await running;
      expect(result.queued).toBe(false);
      expect(dispatch.finish).toHaveBeenCalledWith(11, 'r1', 'COMPLETED');
    } finally { spy.mockRestore(); }
  });

  it('队列刷新推送失败不影响已提交的触发结果', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      h.onQueueChanged.mockRejectedValue(new Error('ws down'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal });
        expect(result.queued).toBe(true);
      } finally { warn.mockRestore(); }
    } finally { spy.mockRestore(); }
  });
});

describe('onAdmitted 准入回调与 CHECK 排查触发（V243）', () => {
  const triggeredAt = '2026-12-19 10:00:00';

  function mockDispatch(tryStart: () => Promise<string | null>, canAutoDrain = true) {
    const dispatch = { tryStart: vi.fn(tryStart), finish: vi.fn(async () => undefined), canAutoDrain: vi.fn(async () => canAutoDrain) };
    return { dispatch, spy: vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never) };
  }

  it('直跑路径：准入完成（锁释放、长执行前）调用一次 onAdmitted', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      h.enqueueSignal.mockResolvedValue('miss'); // 空闲探测未命中：走直跑
      const onAdmitted = vi.fn();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt }, onAdmitted,
      });
      expect(result.queued).toBe(false);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      expect(onAdmitted).toHaveBeenCalledWith(11);
      expect(h.sessionService.saveMessage).toHaveBeenCalledTimes(1);
      expect(h.liveExecution).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('忙时入队路径：队列提交并刷新快照后调用一次 onAdmitted', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      const onAdmitted = vi.fn();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt }, onAdmitted,
      });
      expect(result.queued).toBe(true);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      expect(onAdmitted).toHaveBeenCalledWith(11);
    } finally { spy.mockRestore(); }
  });

  it('准入失败（预算拦截）：不调用 onAdmitted', async () => {
    const h = makeHarness({ budgetCheck: async () => ({ message: '预算不足' }) });
    const onAdmitted = vi.fn();
    await expect(h.service.run({
      userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL',
      signal: { watcherId: 5, triggeredAt }, onAdmitted,
    })).rejects.toMatchObject({ code: 3041 });
    expect(onAdmitted).not.toHaveBeenCalled();
  });

  it('CHECK 触发空闲时不探测同源队尾：直接 tryStart 执行新一轮', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: '排查', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt, kind: 'CHECK' },
      });
      expect(result.queued).toBe(false);
      // CHANGE 触发同场景会先 enqueueSignal(onlyIfMatching)；CHECK 必须跳过
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SIGNAL');
    } finally { spy.mockRestore(); }
  });

  it('CHECK 触发忙时不合并恒独立插入', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      const result = await h.service.run({
        userId: 7, agentId: 5, message: '排查', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt, kind: 'CHECK' },
      });
      expect(result.queued).toBe(true);
      // kind 必须透传到队列层（P0 回归）：CHECK 靠它被插入分支识别为「不写合并身份」
      expect(h.enqueueSignal).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 11, content: '排查', watcherId: 5, triggeredAt, kind: 'CHECK' }), 'always',
      );
    } finally { spy.mockRestore(); }
  });
});

describe('哨兵忙时行为：插队纠偏（V244）', () => {
  const triggeredAt = '2026-12-19 10:00:00';
  const interruptSignal = { watcherId: 5, triggeredAt, busyMode: 'INTERRUPT' as const };

  function mockDispatch(tryStart: () => Promise<string | null>, canAutoDrain = true) {
    const dispatch = { tryStart: vi.fn(tryStart), finish: vi.fn(async () => undefined), canAutoDrain: vi.fn(async () => canAutoDrain) };
    return { dispatch, spy: vi.spyOn(coordinator, 'sessionDispatch').mockReturnValue(dispatch as never) };
  }

  it('空闲时不探测同源队尾：跳过 onlyIfMatching 直接执行新一轮', async () => {
    const { dispatch, spy } = mockDispatch(async () => 'r1');
    try {
      const h = makeHarness();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: interruptSignal,
      });
      expect(result.queued).toBe(false);
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(h.enqueueSignalInterrupt).not.toHaveBeenCalled();
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SIGNAL');
    } finally { spy.mockRestore(); }
  });

  it('忙时插队入队：插队提交后刷新快照、调用准入回调并启动打断，立即返回 queued=true', async () => {
    const { dispatch, spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      const onAdmitted = vi.fn();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL',
        signal: interruptSignal, onAdmitted,
      });
      expect(result).toEqual({ sessionId: 11, messageId: null, queued: true, terminalPhase: 'COMPLETED' });
      expect(h.enqueueSignalInterrupt).toHaveBeenCalledWith({
        sessionId: 11, userId: 7, content: 'go', watcherId: 5, triggeredAt, kind: 'CHANGE',
      });
      expect(h.enqueueSignal).not.toHaveBeenCalled();
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(dispatch.tryStart).not.toHaveBeenCalled();
      expect(h.onQueueChanged).toHaveBeenCalledWith(11, 7);
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      expect(onAdmitted).toHaveBeenCalledWith(11);
      expect(h.interruptQueued).toHaveBeenCalledWith(11, 7, 77);
    } finally { spy.mockRestore(); }
  });

  it('预约 tryStart 被拒：按忙碌走插队入队', async () => {
    const { dispatch, spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: interruptSignal,
      });
      expect(result.queued).toBe(true);
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_SIGNAL');
      expect(h.enqueueSignalInterrupt).toHaveBeenCalledTimes(1);
      expect(h.interruptQueued).toHaveBeenCalledWith(11, 7, 77);
      expect(h.enqueueSignal).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('CHECK 排查触发 + INTERRUPT：kind 透传插队入队，准入回调与打断照常', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      const onAdmitted = vi.fn();
      const result = await h.service.run({
        userId: 7, agentId: 5, message: '排查', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt, kind: 'CHECK', busyMode: 'INTERRUPT' }, onAdmitted,
      });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignalInterrupt).toHaveBeenCalledWith(
        expect.objectContaining({ content: '排查', kind: 'CHECK' }),
      );
      expect(onAdmitted).toHaveBeenCalledWith(11);
      expect(h.interruptQueued).toHaveBeenCalledWith(11, 7, 77);
    } finally { spy.mockRestore(); }
  });

  it('未装配 enqueueSignalInterrupt：降级为按排队入队，不启动打断', async () => {
    const { spy } = mockDispatch(async () => null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness({ withoutInterruptEnqueue: true });
      h.isSessionBusy.mockReturnValue(true);
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: interruptSignal,
      });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignal).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 11, content: 'go', watcherId: 5, triggeredAt, kind: 'CHANGE' }), 'always',
      );
      expect(h.interruptQueued).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    } finally { warn.mockRestore(); spy.mockRestore(); }
  });

  it('interruptQueued 缺失：只记日志，触发仍成功、消息留在队首', async () => {
    const { spy } = mockDispatch(async () => null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness({ withoutInterruptQueued: true });
      h.isSessionBusy.mockReturnValue(true);
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: interruptSignal,
      });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignalInterrupt).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
    } finally { warn.mockRestore(); spy.mockRestore(); }
  });

  it('interruptQueued 同步抛错：只记日志，不判触发失败、消息不丢', async () => {
    const { spy } = mockDispatch(async () => null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      h.interruptQueued.mockImplementation(() => { throw new Error('pool full'); });
      const result = await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL', signal: interruptSignal,
      });
      expect(result.queued).toBe(true);
      expect(h.enqueueSignalInterrupt).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
    } finally { warn.mockRestore(); spy.mockRestore(); }
  });

  it('非法 busyMode 归一为 QUEUE：按原排队合并路径处理，不丢整条哨兵身份', async () => {
    const { spy } = mockDispatch(async () => null);
    try {
      const h = makeHarness();
      h.isSessionBusy.mockReturnValue(true);
      await h.service.run({
        userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'SIGNAL',
        signal: { watcherId: 5, triggeredAt, busyMode: 'BOGUS' as never },
      });
      expect(h.enqueueSignal).toHaveBeenCalledWith(
        expect.objectContaining({ watcherId: 5, triggeredAt, kind: 'CHANGE' }), 'always',
      );
      expect(h.enqueueSignalInterrupt).not.toHaveBeenCalled();
      expect(h.interruptQueued).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
