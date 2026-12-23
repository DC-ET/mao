import { formatDateTime } from '../../common/json.js';
import { clipByCodePoints } from '../../common/utf8.js';
import { errorText } from '../../common/errors.js';
import type { BudgetScope } from '../../budget/budget.service.js';
import type { DeliveryStore } from '../task/delivery.service.js';
import type { TaskNotificationPreferenceService } from '../task/preference.service.js';
import { DeliveryStatus, type TaskNotificationDelivery } from '../task/types.js';
import type { NotificationEventPreferenceService } from './event-preference.service.js';
import {
  FAILURE_REASON_MAX,
  OPS_EVENT_PREFERENCE_KEY,
  TITLE_SNAPSHOT_MAX,
  clipEventKey,
  executionIdFromEventKey,
  type OpsEventKind,
} from './ops-event.js';

export interface NotifyOpsEventInput {
  kind: OpsEventKind;
  userId: number;
  title: string;
  detail: string | null;
  sessionId?: number | null;
  eventKey: string;
}

/**
 * 运维事件 IM：通道总开关 + 场景开关都打开才落 PENDING 行，立即投递。
 * 失败只记日志，不回滚业务主流程。
 */
export class OpsEventNotifyService {
  constructor(
    private readonly store: DeliveryStore,
    private readonly channelPreference: TaskNotificationPreferenceService,
    private readonly eventPreference: NotificationEventPreferenceService,
  ) {}

  async notifyOpsEvent(input: NotifyOpsEventInput): Promise<void> {
    if (input.userId == null) return;
    try {
      const channelPref = await this.channelPreference.findEnabled(input.userId);
      if (channelPref == null) return;
      const prefKey = OPS_EVENT_PREFERENCE_KEY[input.kind];
      if (!(await this.eventPreference.isEnabled(input.userId, prefKey))) return;

      const eventKey = clipEventKey(input.eventKey);
      const delivery: TaskNotificationDelivery = {
        eventKey,
        userId: input.userId,
        sessionId: input.sessionId ?? null,
        executionId: executionIdFromEventKey(eventKey),
        terminalPhase: input.kind,
        channel: channelPref.channel!,
        webhookCiphertext: channelPref.webhookCiphertext!,
        titleSnapshot: clip(input.title, TITLE_SNAPSHOT_MAX) ?? '运维通知',
        userMessageSnapshot: null,
        failureReason: input.detail == null ? null : clip(input.detail, FAILURE_REASON_MAX),
        status: DeliveryStatus.PENDING,
        attemptCount: 0,
        nextRetryAt: formatDateTime(new Date()),
      };
      await this.store.insert(delivery);
    } catch (e) {
      const msg = errorText(e);
      if (msg.includes('Duplicate') || msg.includes('ER_DUP_ENTRY')) {
        return;
      }
      console.warn(`[ops-notify] failed to enqueue ${input.kind} for user ${input.userId}: ${msg}`);
    }
  }

  async recordBudgetWarn(input: {
    userId: number;
    budgetId: number;
    scope: BudgetScope | string;
    spend: number;
    limitValue: number;
    limitType: 'COST' | 'TOKENS';
    period: string;
  }): Promise<void> {
    const scopeLabel = input.scope === 'GLOBAL' ? '全局' : input.scope === 'USER' ? '用户' : 'Agent';
    const unit = input.limitType === 'COST' ? '成本' : 'Token';
    await this.notifyOpsEvent({
      kind: 'BUDGET_WARN',
      userId: input.userId,
      title: `预算提醒：本月${scopeLabel}预算已越线`,
      detail: `当期消耗 ${input.spend.toLocaleString('zh-CN')} / 上限 ${input.limitValue.toLocaleString('zh-CN')}（${unit} 口径），超出后新任务可能被拒绝`,
      sessionId: null,
      eventKey: `ops:budget-warn:${input.userId}:${input.budgetId}:${input.period}`,
    });
  }

  async recordOpenApiCallFailed(input: {
    userId: number;
    tokenId: number;
    tokenName: string;
    errorCode: string;
    count: number;
    summary: string;
    bucket: number;
  }): Promise<void> {
    await this.notifyOpsEvent({
      kind: 'OPEN_API_CALL_FAILED',
      userId: input.userId,
      title: `开放接口调用失败：${input.tokenName || 'Token'}`,
      detail: `最近 10 分钟 ${input.errorCode} 共 ${input.count} 次。${input.summary}`.slice(0, 500),
      sessionId: null,
      eventKey: `ops:openapi-fail:${input.userId}:${input.tokenId}:${input.errorCode}:${input.bucket}`,
    });
  }

  async recordScheduledTaskPaused(input: {
    userId: number;
    taskId: number;
    taskName: string;
    sessionId: number | null;
    failures: number;
  }): Promise<void> {
    await this.notifyOpsEvent({
      kind: 'SCHEDULED_TASK_PAUSED',
      userId: input.userId,
      title: `定时任务已自动暂停：${input.taskName}`,
      detail: `连续失败 ${input.failures} 次，已自动暂停；请检查模型/Agent 配置后手动启用`,
      sessionId: input.sessionId,
      eventKey: `ops:scheduled-paused:${input.taskId}:${Date.now()}`,
    });
  }

  async recordTriggerDisabled(input: {
    userId: number;
    triggerId: number;
    triggerName: string;
    sessionId: number | null;
    failures: number;
  }): Promise<void> {
    await this.notifyOpsEvent({
      kind: 'TRIGGER_DISABLED',
      userId: input.userId,
      title: `Webhook 触发器已自动停用：${input.triggerName}`,
      detail: `连续失败 ${input.failures} 次，已自动停用；请检查外部系统签名/目标系统状态后重新启用`,
      sessionId: input.sessionId,
      eventKey: `ops:trigger-disabled:${input.triggerId}:${Date.now()}`,
    });
  }

  async recordWatcherDisabled(input: {
    userId: number;
    watcherId: number;
    watcherName: string;
    failures: number;
    threshold: number | null;
    sessionId: number | null;
    checkError: string | null;
  }): Promise<void> {
    const thresholdPart = input.threshold != null ? `（阈值 ${input.threshold}）` : '';
    const tailPart = input.sessionId != null
      ? `已发起排查会话 #${input.sessionId}`
      : input.checkError != null
        ? `排查会话未能启动：${input.checkError}`
        : '请检查目标地址可达性后重新启用';
    await this.notifyOpsEvent({
      kind: 'WATCHER_DISABLED',
      userId: input.userId,
      title: `信号哨兵已自动暂停：${input.watcherName}`,
      detail: `连续失败 ${input.failures} 次${thresholdPart}，已自动暂停；${tailPart}`,
      sessionId: input.sessionId,
      eventKey: `ops:watcher-disabled:${input.watcherId}:${Date.now()}`,
    });
  }

  async recordTokenDisabled(input: {
    userId: number;
    tokenId: number;
    tokenName: string;
    failures: number;
    threshold: number;
  }): Promise<void> {
    await this.notifyOpsEvent({
      kind: 'TOKEN_DISABLED',
      userId: input.userId,
      title: `API Token 已自动停用：${input.tokenName}`,
      detail: `1 小时内失败 ${input.failures} 次（阈值 ${input.threshold}），已自动停用；请检查调用方后手动重新启用`,
      sessionId: null,
      eventKey: `ops:token-disabled:${input.tokenId}:${Date.now()}`,
    });
  }
}

function clip(value: string | null | undefined, maxLength: number): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return clipByCodePoints(trimmed, maxLength);
}
