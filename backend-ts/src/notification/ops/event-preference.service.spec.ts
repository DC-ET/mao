import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../../common/business-exception.js';
import {
  DEFAULT_NOTIFICATION_EVENT_PREFERENCE,
  NotificationEventPreferenceService,
  type NotificationEventPreferenceRow,
  type NotificationEventPreferenceStore,
} from './event-preference.service.js';

function memoryStore(initial?: NotificationEventPreferenceRow | null): NotificationEventPreferenceStore & { row: NotificationEventPreferenceRow | null } {
  const state = { row: initial ?? null };
  return {
    get row() { return state.row; },
    findByUserId: vi.fn(async () => state.row),
    save: vi.fn(async (userId, flags) => {
      state.row = {
        userId,
        taskCompletedEnabled: flags.taskCompletedEnabled ? 1 : 0,
        taskFailedEnabled: flags.taskFailedEnabled ? 1 : 0,
        questionPendingEnabled: flags.questionPendingEnabled ? 1 : 0,
        approvalPendingEnabled: flags.approvalPendingEnabled ? 1 : 0,
        budgetWarnEnabled: flags.budgetWarnEnabled ? 1 : 0,
        openApiCallFailedEnabled: flags.openApiCallFailedEnabled ? 1 : 0,
        scheduledTaskPausedEnabled: flags.scheduledTaskPausedEnabled ? 1 : 0,
        triggerDisabledEnabled: flags.triggerDisabledEnabled ? 1 : 0,
        watcherDisabledEnabled: flags.watcherDisabledEnabled ? 1 : 0,
        tokenDisabledEnabled: flags.tokenDisabledEnabled ? 1 : 0,
        weixinReplyWindowClosedEnabled: flags.weixinReplyWindowClosedEnabled ? 1 : 0,
      };
    }),
  };
}

describe('NotificationEventPreferenceService', () => {
  it('GET 无行返回默认值且不懒插入', async () => {
    const store = memoryStore(null);
    const service = new NotificationEventPreferenceService(store);
    await expect(service.get(7)).resolves.toEqual(DEFAULT_NOTIFICATION_EVENT_PREFERENCE);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('PUT 缺省字段保持当前值，非布尔拒绝', async () => {
    const store = memoryStore(null);
    const service = new NotificationEventPreferenceService(store);
    const saved = await service.save(7, { budgetWarnEnabled: false });
    expect(saved.budgetWarnEnabled).toBe(false);
    expect(saved.taskCompletedEnabled).toBe(true);
    expect(saved.openApiCallFailedEnabled).toBe(false);
    await expect(service.save(7, { taskFailedEnabled: 'no' })).rejects.toBeInstanceOf(BusinessException);
  });

  it('isEnabled 读取对应开关', async () => {
    const store = memoryStore(null);
    const service = new NotificationEventPreferenceService(store);
    await service.save(7, { taskFailedEnabled: false });
    await expect(service.isEnabled(7, 'taskFailedEnabled')).resolves.toBe(false);
    await expect(service.isEnabled(7, 'taskCompletedEnabled')).resolves.toBe(true);
  });
});
