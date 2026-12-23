import { describe, expect, it, vi } from 'vitest';
import { DeliverySchedulerDbStore, WebhookDeliveryScheduler } from './delivery.scheduler.js';
import { DeliveryStatus, webhookSuccess } from './types.js';

describe('DeliverySchedulerDbStore', () => {
  it('covers recover list claim count update and delete', async () => {
    const db = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => ({ c: 3 })),
      execute: vi.fn(async () => ({ affectedRows: 1 })),
      updateById: vi.fn(),
    };
    const store = new DeliverySchedulerDbStore(db as never);
    await store.recoverInterrupted('a', 'b');
    await store.listDue('now', 10);
    expect(await store.claim(1, DeliveryStatus.PENDING)).toBe(true);
    expect(await store.countPending()).toBe(3);
    await store.updateById({ id: 1, status: DeliveryStatus.SUCCEEDED });
    await store.deleteHistory('cutoff');
  });

  it('updateIfStatus_casWritesSnakeColumnsAndReportsAffectedRows', async () => {
    const db = {
      execute: vi.fn(async () => ({ affectedRows: 0 })),
    };
    const store = new DeliverySchedulerDbStore(db as never);
    const ok = await store.updateIfStatus(7, DeliveryStatus.SENDING, {
      id: 7,
      status: DeliveryStatus.SUCCEEDED,
      attemptCount: 2,
      lastHttpStatus: 200,
      sentAt: '2026-09-01 00:00:00',
      nextRetryAt: null,
    });
    expect(ok).toBe(false);
    const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('`status` = ?');
    expect(sql).toContain('`attempt_count` = ?');
    expect(sql).toContain('`last_http_status` = ?');
    expect(sql).toContain('`sent_at` = ?');
    expect(sql).toContain('`next_retry_at` = ?');
    expect(sql).not.toContain('`id` = ?');
    expect(sql).toContain('WHERE id = ? AND status = ?');
    expect(params[params.length - 2]).toBe(7);
    expect(params[params.length - 1]).toBe(DeliveryStatus.SENDING);
  });
});

describe('WebhookDeliveryScheduler', () => {
  it('startStopAndDispatchEmptyQueue', async () => {
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => []),
      claim: vi.fn(),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(),
      deleteHistory: vi.fn(),
    };
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn() } as never,
      { get: vi.fn() } as never,
    );
    scheduler.start();
    await scheduler.dispatchDueDeliveries();
    expect(store.listDue).toHaveBeenCalled();
    scheduler.stop();
  });

  it('dispatchUsesDynamicPropertiesProvider', async () => {
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => []),
      claim: vi.fn(),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(),
      deleteHistory: vi.fn(),
    };
    let batchSize = 5;
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      async () => ({ workerDelayMs: 1000, batchSize, maxAttempts: 3 }),
      { decrypt: vi.fn() } as never,
      { get: vi.fn() } as never,
    );
    await scheduler.dispatchDueDeliveries();
    expect(store.listDue).toHaveBeenCalledWith(expect.anything(), 5);
    batchSize = 9;
    await scheduler.dispatchDueDeliveries();
    expect(store.listDue).toHaveBeenLastCalledWith(expect.anything(), 9);
    scheduler.stop();
  });

  it('keeps polling after the properties source fails', async () => {
    vi.useFakeTimers();
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => []),
      claim: vi.fn(),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(),
      deleteHistory: vi.fn(),
    };
    let fail = true;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      async () => {
        if (fail) throw new Error('ECONNREFUSED');
        return { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 };
      },
      { decrypt: vi.fn() } as never,
      { get: vi.fn() } as never,
    );
    try {
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      // 参数读取失败不得中断调度链，否则投递永久停摆
      expect(errorSpy).toHaveBeenCalledWith('任务通知调度参数读取失败，1 分钟后重试', expect.any(Error));
      expect(store.listDue).not.toHaveBeenCalled();
      fail = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(store.listDue).toHaveBeenCalled();
    } finally {
      scheduler.stop();
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('deliverTerminalWriteUsesStatusCasWhenStoreSupportsIt', async () => {
    for (const casOk of [true, false]) {
      const delivery = {
        id: 7, userId: 1, channel: 'DINGTALK', webhookCiphertext: 'enc',
        titleSnapshot: '任务A', terminalPhase: 'COMPLETED', status: DeliveryStatus.SENDING, attemptCount: 0,
      };
      const store = {
        recoverInterrupted: vi.fn(async () => undefined),
        listDue: vi.fn(async () => [delivery]),
        claim: vi.fn(async () => true),
        countPending: vi.fn(async () => 0),
        updateById: vi.fn(async () => undefined),
        deleteHistory: vi.fn(async () => undefined),
        findById: vi.fn(async () => ({ ...delivery })),
        updateIfStatus: vi.fn(async () => casOk),
      };
      const executed: Promise<void>[] = [];
      const scheduler = new WebhookDeliveryScheduler(
        store as never,
        { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
        { decrypt: vi.fn(() => 'https://hook') } as never,
        { get: vi.fn(() => ({ send: vi.fn(async () => webhookSuccess(200, 'ok')) })) } as never,
        undefined,
        (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
      );
      await scheduler.dispatchDueDeliveries();
      await Promise.all(executed);
      expect(store.updateIfStatus).toHaveBeenCalledWith(
        7, DeliveryStatus.SENDING,
        expect.objectContaining({ status: DeliveryStatus.SUCCEEDED }),
      );
      // 走 CAS 路径时不再无条件 updateById（避免覆盖 SUPPRESSED_WS）。
      expect(store.updateById).not.toHaveBeenCalled();
    }
  });

  it('dispatchDueDeliveries_swallowsStoreErrors', async () => {
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => { throw new Error('ECONNREFUSED'); }),
      claim: vi.fn(),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(),
      deleteHistory: vi.fn(),
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn() } as never,
      { get: vi.fn() } as never,
    );
    await expect(scheduler.dispatchDueDeliveries()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith('任务通知投递调度异常', expect.any(Error));
    errorSpy.mockRestore();
  });

  it('cleanupHistory_swallowsStoreErrors', async () => {
    const store = {
      recoverInterrupted: vi.fn(),
      listDue: vi.fn(),
      claim: vi.fn(),
      countPending: vi.fn(),
      updateById: vi.fn(),
      deleteHistory: vi.fn(async () => { throw new Error('ECONNREFUSED'); }),
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn() } as never,
      { get: vi.fn() } as never,
    );
    await expect(scheduler.cleanupHistory()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith('任务通知历史清理异常', expect.any(Error));
    errorSpy.mockRestore();
  });

  it('deliverTerminalWriteFallsBackToUpdateByIdWithoutCasSupport', async () => {
    const delivery = {
      id: 7, userId: 1, channel: 'FEISHU', webhookCiphertext: 'enc',
      titleSnapshot: '任务A', terminalPhase: 'COMPLETED', status: DeliveryStatus.SENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send: vi.fn(async () => webhookSuccess(200, 'ok')) })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(store.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 7, status: DeliveryStatus.SUCCEEDED }),
    );
  });

  it('deliverAskUserSendsQuestionNotificationContent', async () => {
    const delivery = {
      id: 9, userId: 1, channel: 'FEISHU', webhookCiphertext: 'enc',
      titleSnapshot: '任务B', terminalPhase: 'ASK_USER', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0][1] as { text: string; card?: Record<string, unknown> };
    expect(message.text).toContain('提问通知');
    expect(message.text).toContain('任务B');
    expect(message.text).toContain('正在等待回答');
    expect(message.text).not.toContain('已完成');
    // 飞书渠道发卡片：橙色头部 + 待作答提示。
    const card = JSON.stringify(message.card);
    expect(card).toContain('Mao 提问通知');
    expect(card).toContain('orange');
    expect(card).toContain('等待你的回复');
    expect(store.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 9, status: DeliveryStatus.SUCCEEDED }),
    );
  });

  it('deliverApprovalRendersApprovalCopyInsteadOfFailure', async () => {
    const delivery = {
      id: 12, userId: 1, channel: 'DINGTALK', webhookCiphertext: 'enc',
      titleSnapshot: '任务审批', terminalPhase: 'APPROVAL', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    const message = send.mock.calls[0][1] as { text: string; card?: Record<string, unknown> };
    expect(message.text.startsWith('Mao 审批通知')).toBe(true);
    expect(message.text).toContain('有一条本地操作待你审批，请回到桌面端处理');
    expect(message.text).not.toContain('执行失败');
    const card = JSON.stringify(message.card);
    expect(card).toContain('Mao 审批通知');
    expect(card).toContain('等待你的审批');
    expect(card).not.toContain('执行失败');
  });

  it('cardCarriesUserMessageSnapshotAndSessionDetailButton', async () => {
    const delivery = {
      id: 11, userId: 1, sessionId: 42, channel: 'FEISHU', webhookCiphertext: 'enc',
      titleSnapshot: '任务C', userMessageSnapshot: '帮我改一下登录页', terminalPhase: 'COMPLETED', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    const sessionDetailUrl = vi.fn(async () => 'https://mao.example.com/tasks/42');
    scheduler.setContextProvider({ sessionDetailUrl });
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(sessionDetailUrl).toHaveBeenCalledWith(42);
    const card = JSON.stringify((send.mock.calls[0][1] as { card?: unknown }).card);
    // 用户消息读行内快照：终态后 autoConsumeQueue 落库的队列下一条不得混入。
    expect(card).toContain('帮我改一下登录页');
    expect(card).toContain('会话详情');
    expect(card).toContain('https://mao.example.com/tasks/42');
    expect(card).toContain('green');
  });

  it('cardOmitsUserMessageWhenSnapshotMissing', async () => {
    // 存量行（V230 之前）无快照：缺「用户消息」段但不阻断投递。
    const delivery = {
      id: 13, userId: 1, sessionId: 44, channel: 'FEISHU', webhookCiphertext: 'enc',
      titleSnapshot: '旧任务', terminalPhase: 'COMPLETED', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    scheduler.setContextProvider({ sessionDetailUrl: vi.fn(async () => null) });
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(send).toHaveBeenCalledTimes(1);
    const card = JSON.stringify((send.mock.calls[0][1] as { card?: unknown }).card);
    expect(card).toContain('旧任务');
    expect(card).not.toContain('用户消息');
    expect(card).not.toContain('会话详情');
  });

  it('contextProviderFailuresDegradeWithoutBlockingDelivery', async () => {
    const delivery = {
      id: 12, userId: 1, sessionId: 43, channel: 'FEISHU', webhookCiphertext: 'enc',
      titleSnapshot: '任务D', terminalPhase: 'FAILED', failureReason: '超时', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const executed: Promise<void>[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    scheduler.setContextProvider({
      sessionDetailUrl: vi.fn(async () => { throw new Error('db down'); }),
    });
    try {
      await scheduler.dispatchDueDeliveries();
      await Promise.all(executed);
      // 上下文查询失败不阻断投递：仍发出卡片，只是少按钮（用户消息读快照，无此失败路径）。
      expect(send).toHaveBeenCalledTimes(1);
      const card = JSON.stringify((send.mock.calls[0][1] as { card?: unknown }).card);
      expect(card).toContain('任务D');
      expect(card).toContain('超时');
      expect(card).not.toContain('会话详情');
      expect(warnSpy).toHaveBeenCalledWith('任务通知生成会话详情链接失败, sessionId=43', expect.any(Error));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('WebhookDeliveryScheduler 邮件渠道（V162）', () => {
  function buildScheduler(delivery: Record<string, unknown>, send: (url: string, message: unknown) => Promise<unknown>) {
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'user@corp.com') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    return { scheduler, store, executed };
  }

  it('EMAIL 分派：解密后的密文即收件地址，成功写 SUCCEEDED', async () => {
    const delivery = {
      id: 21, userId: 1, channel: 'EMAIL', webhookCiphertext: 'enc(user@corp.com)',
      titleSnapshot: '任务C', terminalPhase: 'COMPLETED', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const send = vi.fn(async () => webhookSuccess(250, null));
    const { scheduler, store, executed } = buildScheduler(delivery, send as never);
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('user@corp.com');
    expect(store.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 21, status: DeliveryStatus.SUCCEEDED, attemptCount: 1 }),
    );
  });

  it('EMAIL 不可重试失败（配置缺失）：直接终态 FAILED 不重试', async () => {
    const delivery = {
      id: 22, userId: 1, channel: 'EMAIL', webhookCiphertext: 'enc(user@corp.com)',
      titleSnapshot: '任务D', terminalPhase: 'FAILED', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const send = vi.fn(async () => ({ success: false, retryable: false, httpStatus: null, providerCode: null, error: '邮件通知未配置或已停用，请联系管理员' }));
    const { scheduler, store, executed } = buildScheduler(delivery, send as never);
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(store.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 22, status: DeliveryStatus.FAILED, attemptCount: 1, nextRetryAt: null }),
    );
  });

  it('EMAIL 可重试失败：排入重试（与 webhook 同口径）', async () => {
    const delivery = {
      id: 23, userId: 1, channel: 'EMAIL', webhookCiphertext: 'enc(user@corp.com)',
      titleSnapshot: '任务E', terminalPhase: 'FAILED', status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const send = vi.fn(async () => ({ success: false, retryable: true, httpStatus: 451, providerCode: null, error: 'SMTP 服务端错误(451)' }));
    const { scheduler, store, executed } = buildScheduler(delivery, send as never);
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    expect(store.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 23, status: DeliveryStatus.PENDING, attemptCount: 1, lastHttpStatus: 451 }),
    );
    const update = store.updateById.mock.calls[0][0] as { nextRetryAt: string | null };
    expect(update.nextRetryAt).not.toBeNull();
  });
});

describe('WebhookDeliveryScheduler 运维事件', () => {
  it('运维 kind 不渲染成任务失败，并带处置链接', async () => {
    const delivery = {
      id: 31, userId: 1, channel: 'DINGTALK', webhookCiphertext: 'enc',
      titleSnapshot: '预算提醒：本月用户预算已越线',
      failureReason: '当期消耗 2 / 上限 1',
      terminalPhase: 'BUDGET_WARN', sessionId: null,
      status: DeliveryStatus.PENDING, attemptCount: 0,
    };
    const send = vi.fn(async () => webhookSuccess(200, 'ok'));
    const store = {
      recoverInterrupted: vi.fn(async () => undefined),
      listDue: vi.fn(async () => [delivery]),
      claim: vi.fn(async () => true),
      countPending: vi.fn(async () => 0),
      updateById: vi.fn(async () => undefined),
      deleteHistory: vi.fn(async () => undefined),
    };
    const executed: Promise<void>[] = [];
    const scheduler = new WebhookDeliveryScheduler(
      store as never,
      { workerDelayMs: 1000, batchSize: 10, maxAttempts: 3 },
      { decrypt: vi.fn(() => 'https://hook') } as never,
      { get: vi.fn(() => ({ send })) } as never,
      undefined,
      (fn: () => void) => { executed.push(fn() as unknown as Promise<void>); },
    );
    scheduler.setContextProvider({
      sessionDetailUrl: async () => null,
      getSiteBaseUrl: () => 'https://mao.example.com',
    });
    await scheduler.dispatchDueDeliveries();
    await Promise.all(executed);
    const message = send.mock.calls[0][1] as { text: string };
    expect(message.text).toContain('Mao 运维通知');
    expect(message.text).toContain('https://mao.example.com/?usage=budget');
    expect(message.text).not.toContain('执行失败');
  });
});
