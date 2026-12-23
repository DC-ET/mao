import { describe, expect, it, vi } from 'vitest';
import { DeliveryStatus } from '../task/types.js';
import { OpsEventNotifyService } from './ops-event-notify.service.js';

function build(opts: {
  channel?: { channel: string; webhookCiphertext: string } | null;
  sceneEnabled?: boolean;
} = {}) {
  const inserted: Array<Record<string, unknown>> = [];
  const store = {
    insert: vi.fn(async (row: Record<string, unknown>) => {
      inserted.push(row);
      return 1;
    }),
  };
  const channelPreference = {
    findEnabled: vi.fn(async () => (opts.channel === undefined
      ? { channel: 'FEISHU', webhookCiphertext: 'cipher' }
      : opts.channel)),
  };
  const eventPreference = {
    isEnabled: vi.fn(async () => opts.sceneEnabled !== false),
  };
  const service = new OpsEventNotifyService(store as never, channelPreference as never, eventPreference as never);
  return { service, store, inserted, channelPreference, eventPreference };
}

describe('OpsEventNotifyService', () => {
  it('通道开启且场景开关打开时落 PENDING 行并立即投递', async () => {
    const { service, inserted } = build();
    await service.notifyOpsEvent({
      kind: 'BUDGET_WARN',
      userId: 7,
      title: '预算提醒',
      detail: '已越线',
      sessionId: null,
      eventKey: 'ops:budget-warn:7:1:2026-12',
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      eventKey: 'ops:budget-warn:7:1:2026-12',
      userId: 7,
      sessionId: null,
      executionId: 'budget-warn:7:1:2026-12',
      terminalPhase: 'BUDGET_WARN',
      status: DeliveryStatus.PENDING,
      titleSnapshot: '预算提醒',
      failureReason: '已越线',
    });
  });

  it('通道未开启或场景开关关闭时不落行', async () => {
    const closed = build({ channel: null });
    await closed.service.recordBudgetWarn({
      userId: 7, budgetId: 1, scope: 'USER', spend: 2, limitValue: 1, limitType: 'COST', period: '2026-12',
    });
    expect(closed.store.insert).not.toHaveBeenCalled();

    const gated = build({ sceneEnabled: false });
    await gated.service.recordTokenDisabled({
      userId: 7, tokenId: 3, tokenName: 'ci', failures: 5, threshold: 5,
    });
    expect(gated.store.insert).not.toHaveBeenCalled();
  });

  it('重复幂等键静默返回', async () => {
    const { service, store } = build();
    store.insert.mockRejectedValueOnce(new Error('Duplicate entry ER_DUP_ENTRY'));
    await expect(service.notifyOpsEvent({
      kind: 'TRIGGER_DISABLED',
      userId: 7,
      title: '停用',
      detail: null,
      eventKey: 'ops:trigger-disabled:1:1',
    })).resolves.toBeUndefined();
  });
});
