import type { NotificationEventPreference } from '@mao/contracts';
import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import type { Db } from '../../db/db.js';

export type { NotificationEventPreference };

/** 无偏好行时的默认值（D4）。GET 不懒插入。 */
export const DEFAULT_NOTIFICATION_EVENT_PREFERENCE: NotificationEventPreference = {
  taskCompletedEnabled: true,
  taskFailedEnabled: true,
  questionPendingEnabled: true,
  approvalPendingEnabled: true,
  budgetWarnEnabled: true,
  openApiCallFailedEnabled: false,
  scheduledTaskPausedEnabled: true,
  triggerDisabledEnabled: true,
  watcherDisabledEnabled: true,
  tokenDisabledEnabled: true,
  weixinReplyWindowClosedEnabled: true,
};

export const NOTIFICATION_EVENT_PREFERENCE_KEYS = Object.keys(
  DEFAULT_NOTIFICATION_EVENT_PREFERENCE,
) as Array<keyof NotificationEventPreference>;

export interface NotificationEventPreferenceRow {
  userId: number;
  taskCompletedEnabled: number;
  taskFailedEnabled: number;
  questionPendingEnabled: number;
  approvalPendingEnabled: number;
  budgetWarnEnabled: number;
  openApiCallFailedEnabled: number;
  scheduledTaskPausedEnabled: number;
  triggerDisabledEnabled: number;
  watcherDisabledEnabled: number;
  tokenDisabledEnabled: number;
  weixinReplyWindowClosedEnabled: number;
}

export interface NotificationEventPreferenceStore {
  findByUserId(userId: number): Promise<NotificationEventPreferenceRow | null>;
  save(userId: number, flags: NotificationEventPreference): Promise<void>;
}

export class NotificationEventPreferenceDbStore implements NotificationEventPreferenceStore {
  constructor(private readonly db: Db) {}

  findByUserId(userId: number): Promise<NotificationEventPreferenceRow | null> {
    return this.db.queryOne<NotificationEventPreferenceRow>(
      `SELECT user_id AS userId,
              task_completed_enabled AS taskCompletedEnabled,
              task_failed_enabled AS taskFailedEnabled,
              question_pending_enabled AS questionPendingEnabled,
              approval_pending_enabled AS approvalPendingEnabled,
              budget_warn_enabled AS budgetWarnEnabled,
              open_api_call_failed_enabled AS openApiCallFailedEnabled,
              scheduled_task_paused_enabled AS scheduledTaskPausedEnabled,
              trigger_disabled_enabled AS triggerDisabledEnabled,
              watcher_disabled_enabled AS watcherDisabledEnabled,
              token_disabled_enabled AS tokenDisabledEnabled,
              weixin_reply_window_closed_enabled AS weixinReplyWindowClosedEnabled
       FROM user_inbox_preference WHERE user_id = ?`,
      [userId],
    );
  }

  async save(userId: number, flags: NotificationEventPreference): Promise<void> {
    await this.db.execute(
      `INSERT INTO user_inbox_preference
         (user_id, task_completed_enabled, task_failed_enabled, question_pending_enabled,
          approval_pending_enabled, budget_warn_enabled, open_api_call_failed_enabled,
          scheduled_task_paused_enabled, trigger_disabled_enabled, watcher_disabled_enabled,
          token_disabled_enabled, weixin_reply_window_closed_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         task_completed_enabled = VALUES(task_completed_enabled),
         task_failed_enabled = VALUES(task_failed_enabled),
         question_pending_enabled = VALUES(question_pending_enabled),
         approval_pending_enabled = VALUES(approval_pending_enabled),
         budget_warn_enabled = VALUES(budget_warn_enabled),
         open_api_call_failed_enabled = VALUES(open_api_call_failed_enabled),
         scheduled_task_paused_enabled = VALUES(scheduled_task_paused_enabled),
         trigger_disabled_enabled = VALUES(trigger_disabled_enabled),
         watcher_disabled_enabled = VALUES(watcher_disabled_enabled),
         token_disabled_enabled = VALUES(token_disabled_enabled),
         weixin_reply_window_closed_enabled = VALUES(weixin_reply_window_closed_enabled)`,
      [
        userId,
        flags.taskCompletedEnabled ? 1 : 0,
        flags.taskFailedEnabled ? 1 : 0,
        flags.questionPendingEnabled ? 1 : 0,
        flags.approvalPendingEnabled ? 1 : 0,
        flags.budgetWarnEnabled ? 1 : 0,
        flags.openApiCallFailedEnabled ? 1 : 0,
        flags.scheduledTaskPausedEnabled ? 1 : 0,
        flags.triggerDisabledEnabled ? 1 : 0,
        flags.watcherDisabledEnabled ? 1 : 0,
        flags.tokenDisabledEnabled ? 1 : 0,
        flags.weixinReplyWindowClosedEnabled ? 1 : 0,
      ],
    );
  }
}

export class NotificationEventPreferenceService {
  constructor(private readonly store: NotificationEventPreferenceStore) {}

  async get(userId: number): Promise<NotificationEventPreference> {
    const row = await this.store.findByUserId(userId);
    if (row == null) return { ...DEFAULT_NOTIFICATION_EVENT_PREFERENCE };
    return fromRow(row);
  }

  async save(userId: number, patch: Record<string, unknown>): Promise<NotificationEventPreference> {
    const current = await this.get(userId);
    const next = { ...current };
    for (const key of NOTIFICATION_EVENT_PREFERENCE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const value = patch[key];
      if (typeof value !== 'boolean') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `${key} 必须是布尔值`);
      }
      next[key] = value;
    }
    await this.store.save(userId, next);
    return next;
  }

  async isEnabled(userId: number, key: keyof NotificationEventPreference): Promise<boolean> {
    const pref = await this.get(userId);
    return pref[key] === true;
  }
}

function fromRow(row: NotificationEventPreferenceRow): NotificationEventPreference {
  return {
    taskCompletedEnabled: Number(row.taskCompletedEnabled) === 1,
    taskFailedEnabled: Number(row.taskFailedEnabled ?? 1) === 1,
    questionPendingEnabled: Number(row.questionPendingEnabled) === 1,
    approvalPendingEnabled: Number(row.approvalPendingEnabled) === 1,
    budgetWarnEnabled: Number(row.budgetWarnEnabled ?? 1) === 1,
    openApiCallFailedEnabled: Number(row.openApiCallFailedEnabled ?? 0) === 1,
    scheduledTaskPausedEnabled: Number(row.scheduledTaskPausedEnabled ?? 1) === 1,
    triggerDisabledEnabled: Number(row.triggerDisabledEnabled ?? 1) === 1,
    watcherDisabledEnabled: Number(row.watcherDisabledEnabled ?? 1) === 1,
    tokenDisabledEnabled: Number(row.tokenDisabledEnabled ?? 1) === 1,
    weixinReplyWindowClosedEnabled: Number(row.weixinReplyWindowClosedEnabled ?? 1) === 1,
  };
}
