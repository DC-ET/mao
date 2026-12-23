import { describe, expect, it, vi } from 'vitest';
import { PENDING_ESCALATION_DELAY_MS, TaskNotificationDeliveryService } from './delivery.service.js';
import type { DeliveryStore, QueueLister, TaskNotificationMetrics, TriggerMessageReader } from './delivery.service.js';
import type { TaskNotificationPreferenceService } from './preference.service.js';
import { WEIXIN_PROJECT_KEY } from '../../domain/types.js';
import type { Session } from '../../domain/types.js';

describe('TaskNotificationDeliveryService', () => {
  const store: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
  const preferenceService = { findEnabled: vi.fn() } as unknown as TaskNotificationPreferenceService;
  const queueService: QueueLister = { listPending: vi.fn(async () => []) };
  const metrics = { created: vi.fn(), suppressedByWebSocket: vi.fn(), sent: vi.fn(), retried: vi.fn(), pending: vi.fn() } as TaskNotificationMetrics;
  const triggerReader: TriggerMessageReader = { getLastUserMessage: vi.fn(async () => null) };
  const service = new TaskNotificationDeliveryService(store, preferenceService, queueService, metrics, triggerReader);

  function session(type: string): Session {
    return { id: 10, userId: 7, title: '任务标题', sessionType: type };
  }

  it('createsWaitingDeliveryForEnabledUserTask', async () => {
    vi.mocked(queueService.listPending).mockResolvedValue([]);
    vi.mocked(preferenceService.findEnabled).mockResolvedValue({
      userId: 7, channel: 'FEISHU', webhookCiphertext: 'encrypted', enabled: 1,
    });
    vi.mocked(triggerReader.getLastUserMessage).mockResolvedValue({ id: 99, sessionId: 10, role: 'USER', content: '帮我评估血缘系统' });
    const result = await service.prepare(session('NORMAL'), 'COMPLETED', 'exec-1', null);
    expect(result).not.toBeNull();
    expect(store.insert).toHaveBeenCalled();
    const inserted = vi.mocked(store.insert).mock.calls[0][0];
    expect(inserted.eventKey).toBe('10:exec-1:COMPLETED');
    expect(inserted.status).toBe('WAITING_WS');
    expect(inserted.userMessageSnapshot).toBe('帮我评估血缘系统');
    expect(triggerReader.getLastUserMessage).toHaveBeenCalledWith(10);
  });

  it('snapshotsUserMessageAtPrepareNotAtSend', async () => {
    // 回归（2026-12-15）：发送时实时查「最新一条用户消息」会读到终态后 autoConsumeQueue
    // 刚落库的队列下一条——通知里展示成待处理消息。快照必须发生在 prepare 落行时。
    vi.mocked(store.insert).mockClear();
    vi.mocked(queueService.listPending).mockResolvedValue([]);
    enabledPreference();
    vi.mocked(triggerReader.getLastUserMessage).mockResolvedValue({
      id: 99, sessionId: 10, role: 'USER', content: '【用户消息】\n杨佳毅：评估血缘系统可行性',
    });
    await service.prepare(session('NORMAL'), 'COMPLETED', 'exec-snap', null);
    const inserted = vi.mocked(store.insert).mock.calls[0][0];
    expect(inserted.userMessageSnapshot).toBe('评估血缘系统可行性');
    // 清理：后续用例各自设置期望值，不受本用例残留影响。
    vi.mocked(triggerReader.getLastUserMessage).mockResolvedValue(null);
  });

  it('snapshotFailureDoesNotBlockDeliveryCreation', async () => {
    vi.mocked(store.insert).mockClear();
    vi.mocked(queueService.listPending).mockResolvedValue([]);
    enabledPreference();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(triggerReader.getLastUserMessage).mockRejectedValue(new Error('db down'));
    try {
      const result = await service.prepare(session('NORMAL'), 'COMPLETED', 'exec-snap-fail', null);
      expect(result).not.toBeNull();
      expect(vi.mocked(store.insert).mock.calls[0][0].userMessageSnapshot).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith('任务通知快照本轮用户消息失败, sessionId=10', expect.any(Error));
    } finally {
      warnSpy.mockRestore();
      vi.mocked(triggerReader.getLastUserMessage).mockResolvedValue(null);
    }
  });

  it('excludesCancelledSubagentAndQueuedIntermediateRound', async () => {
    vi.mocked(store.insert).mockClear();
    expect(await service.prepare(session('NORMAL'), 'CANCELLED', 'exec-1', null)).toBeNull();
    expect(await service.prepare(session('SUBAGENT'), 'COMPLETED', 'exec-2', null)).toBeNull();
    vi.mocked(queueService.listPending).mockResolvedValueOnce([{ id: 1, sessionId: 10 }]);
    expect(await service.prepare(session('NORMAL'), 'FAILED', 'exec-3', null)).toBeNull();
    expect(store.insert).not.toHaveBeenCalled();
  });

  it('excludesWeixinSession', async () => {
    vi.mocked(store.insert).mockClear();
    const weixin = session('NORMAL');
    weixin.projectKey = WEIXIN_PROJECT_KEY;
    expect(await service.prepare(weixin, 'COMPLETED', 'exec-1', null)).toBeNull();
    expect(store.insert).not.toHaveBeenCalled();
  });

  function shanghaiMs(text: string): number {
    return new Date(text.replace(' ', 'T') + '+08:00').getTime();
  }

  function enabledPreference() {
    vi.mocked(preferenceService.findEnabled).mockResolvedValue({
      userId: 7, channel: 'DINGTALK', webhookCiphertext: 'encrypted', enabled: 1,
    });
  }

  it('createsPendingAskUserEscalationForEnabledUser', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn(), updateIfStatus: vi.fn(async () => true) };
    const askMetrics = { created: vi.fn(), suppressedByWebSocket: vi.fn(), sent: vi.fn(), retried: vi.fn(), pending: vi.fn() } as TaskNotificationMetrics;
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, askMetrics);
    enabledPreference();
    const before = Date.now();
    const result = await askService.prepareEscalation({
      session: session('NORMAL'), phase: 'ASK_USER', requestId: 'req-uuid-1', delayMs: 0,
    });
    expect(result).not.toBeNull();
    const inserted = vi.mocked(askStore.insert).mock.calls[0][0];
    expect(inserted.eventKey).toBe('ask-user:10:req-uuid-1');
    expect(inserted.terminalPhase).toBe('ASK_USER');
    expect(inserted.status).toBe('PENDING');
    expect(inserted.titleSnapshot).toBe('任务标题');
    expect(inserted.userMessageSnapshot).toBeNull();
    expect(inserted.executionId).toBe('req-uuid-1');
    expect(Math.abs(shanghaiMs(inserted.nextRetryAt!) - before)).toBeLessThan(2000);
    expect(askMetrics.created).toHaveBeenCalledWith('DINGTALK', 'ASK_USER');
  });

  it('delaysApprovalEscalationByThreeMinutes', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const askMetrics = { created: vi.fn(), suppressedByWebSocket: vi.fn(), sent: vi.fn(), retried: vi.fn(), pending: vi.fn() } as TaskNotificationMetrics;
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, askMetrics);
    enabledPreference();
    const before = Date.now();
    const result = await askService.prepareEscalation({
      session: session('NORMAL'), phase: 'APPROVAL', requestId: 'req-approval', delayMs: PENDING_ESCALATION_DELAY_MS,
    });
    expect(result).not.toBeNull();
    const inserted = vi.mocked(askStore.insert).mock.calls[0][0];
    expect(inserted.eventKey).toBe('approval:10:req-approval');
    expect(inserted.terminalPhase).toBe('APPROVAL');
    expect(inserted.status).toBe('PENDING');
    expect(Math.abs(shanghaiMs(inserted.nextRetryAt!) - (before + PENDING_ESCALATION_DELAY_MS))).toBeLessThan(2000);
    expect(askMetrics.created).toHaveBeenCalledWith('DINGTALK', 'APPROVAL');
  });

  it('escalationSkipsAskUserOnSubagentButStillWritesApproval', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    enabledPreference();
    expect(await askService.prepareEscalation({
      session: session('SUBAGENT'), phase: 'ASK_USER', requestId: 'q', delayMs: 0,
    })).toBeNull();
    const approval = await askService.prepareEscalation({
      session: session('SUBAGENT'), phase: 'APPROVAL', requestId: 'a', delayMs: PENDING_ESCALATION_DELAY_MS,
    });
    expect(approval).not.toBeNull();
    expect(vi.mocked(askStore.insert).mock.calls[0][0].userId).toBe(7);
    expect(vi.mocked(askStore.insert).mock.calls[0][0].eventKey).toBe('approval:10:a');
  });

  it('escalationSkipsWeixinNullSessionAndDisabledPreference', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    enabledPreference();
    const weixin = session('NORMAL');
    weixin.projectKey = WEIXIN_PROJECT_KEY;
    expect(await askService.prepareEscalation({
      session: weixin, phase: 'APPROVAL', requestId: 'w', delayMs: 0,
    })).toBeNull();
    expect(await askService.prepareEscalation({
      session: null, phase: 'ASK_USER', requestId: 'n', delayMs: 0,
    })).toBeNull();
    expect(await askService.prepareEscalation({
      session: { id: 10, title: 'x' }, phase: 'APPROVAL', requestId: 'u', delayMs: 0,
    })).toBeNull();
    vi.mocked(preferenceService.findEnabled).mockResolvedValue(null);
    expect(await askService.prepareEscalation({
      session: session('NORMAL'), phase: 'ASK_USER', requestId: 'off', delayMs: 0,
    })).toBeNull();
    expect(askStore.insert).not.toHaveBeenCalled();
  });

  it('escalationDoesNotReadTheMessageQueue', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const throwingQueue: QueueLister = { listPending: vi.fn(async () => { throw new Error('should not read queue'); }) };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, throwingQueue, metrics);
    enabledPreference();
    const result = await askService.prepareEscalation({
      session: session('NORMAL'), phase: 'APPROVAL', requestId: 'q', delayMs: 0,
    });
    expect(result).not.toBeNull();
    expect(throwingQueue.listPending).not.toHaveBeenCalled();
  });

  it('escalationDuplicateEventKeyReturnsNull', async () => {
    const askStore: DeliveryStore = {
      insert: vi.fn(async () => { throw new Error("Duplicate entry 'approval:10:same' for key 'uk_task_notification_event'"); }),
      updateById: vi.fn(),
    };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    enabledPreference();
    await expect(askService.prepareEscalation({
      session: session('NORMAL'), phase: 'APPROVAL', requestId: 'same', delayMs: 0,
    })).resolves.toBeNull();
  });

  it('suppressByEventKeyReusesPendingSuppression', async () => {
    const askStore: DeliveryStore = {
      insert: vi.fn(async () => 1),
      updateById: vi.fn(),
      updateIfStatus: vi.fn(async () => true),
      findByEventKey: vi.fn(async () => ({ id: 21, eventKey: 'approval:10:rid', status: 'PENDING' })),
    };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    await askService.suppressByEventKey('approval:10:rid');
    expect(askStore.updateIfStatus).toHaveBeenCalledWith(21, 'PENDING', {
      status: 'SUPPRESSED_WS',
      nextRetryAt: null,
    });
  });

  it('suppressByEventKeyNoopsWhenRowMissing', async () => {
    const askStore: DeliveryStore = {
      insert: vi.fn(async () => 1),
      updateById: vi.fn(),
      updateIfStatus: vi.fn(async () => true),
      findByEventKey: vi.fn(async () => null),
    };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    await expect(askService.suppressByEventKey('approval:10:missing')).resolves.toBeUndefined();
    expect(askStore.updateIfStatus).not.toHaveBeenCalled();
  });

  it('suppressesPendingAskUserDeliveryViaStatusCas', async () => {
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn(), updateIfStatus: vi.fn(async () => true) };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    await askService.suppressPending({ id: 5 });
    expect(askStore.updateIfStatus).toHaveBeenCalledWith(5, 'PENDING', {
      status: 'SUPPRESSED_WS',
      nextRetryAt: null,
    });
    expect(askStore.updateIfStatus).toHaveBeenCalledTimes(1);
  });

  it('suppressesAskUserDeliveryAlreadyClaimedAsSending', async () => {
    // 提问超时（15 分钟）后抑制：行已被调度器 claim 成 SENDING，仅 CAS PENDING 会静默失败，
    // 用户仍会收到已失效的提问通知。必须补 SENDING 兜底。
    const askStore: DeliveryStore = {
      insert: vi.fn(async () => 1),
      updateById: vi.fn(),
      updateIfStatus: vi.fn(async (_id, expected) => expected === 'SENDING'),
    };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    await askService.suppressPending({ id: 9 });
    expect(vi.mocked(askStore.updateIfStatus)!.mock.calls.map((c) => c[1])).toEqual(['PENDING', 'SENDING']);
  });

  it('suppressPendingDoesNotTouchTerminalRows', async () => {
    // 已 SUCCEEDED / FAILED 的行不应被改状态，也不应报错中断等待方。
    const askStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn(), updateIfStatus: vi.fn(async () => false) };
    const askService = new TaskNotificationDeliveryService(askStore, preferenceService, queueService, metrics);
    await expect(askService.suppressPending({ id: 11 })).resolves.toBeUndefined();
    expect(askStore.updateById).not.toHaveBeenCalled();
  });

  it('suppressPendingFallsBackToUpdateWithoutCasSupport', async () => {
    const plainStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const plainService = new TaskNotificationDeliveryService(plainStore, preferenceService, queueService, metrics);
    await plainService.suppressPending({ id: 5 });
    expect(plainStore.updateById).toHaveBeenCalledWith({
      id: 5,
      status: 'SUPPRESSED_WS',
      nextRetryAt: null,
    });
  });

  it('场景开关关闭时不落任务完成/失败/提问/审批行', async () => {
    vi.mocked(queueService.listPending).mockResolvedValue([]);
    vi.mocked(preferenceService.findEnabled).mockResolvedValue({
      userId: 7, channel: 'FEISHU', webhookCiphertext: 'encrypted', enabled: 1,
    });
    const eventPreference = { isEnabled: vi.fn(async () => false) };
    const gatedStore: DeliveryStore = { insert: vi.fn(async () => 1), updateById: vi.fn() };
    const gated = new TaskNotificationDeliveryService(
      gatedStore, preferenceService, queueService, metrics, triggerReader, eventPreference as never,
    );
    await expect(gated.prepare(session('NORMAL'), 'COMPLETED', 'exec-1', null)).resolves.toBeNull();
    await expect(gated.prepare(session('NORMAL'), 'FAILED', 'exec-2', 'boom')).resolves.toBeNull();
    await expect(gated.prepareEscalation({
      session: session('NORMAL'), phase: 'ASK_USER', requestId: 'q1', delayMs: 0,
    })).resolves.toBeNull();
    await expect(gated.prepareEscalation({
      session: session('NORMAL'), phase: 'APPROVAL', requestId: 'a1', delayMs: 0,
    })).resolves.toBeNull();
    expect(gatedStore.insert).not.toHaveBeenCalled();
    expect(eventPreference.isEnabled).toHaveBeenCalledWith(7, 'taskCompletedEnabled');
    expect(eventPreference.isEnabled).toHaveBeenCalledWith(7, 'taskFailedEnabled');
    expect(eventPreference.isEnabled).toHaveBeenCalledWith(7, 'questionPendingEnabled');
    expect(eventPreference.isEnabled).toHaveBeenCalledWith(7, 'approvalPendingEnabled');
  });
});
