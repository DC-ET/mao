import { randomUUID } from 'node:crypto';
import { formatDateTime } from '../../common/json.js';
import { hasText } from '../../common/case.js';
import { clipByCodePoints } from '../../common/utf8.js';
import type { Message, MessageQueueItem, Session } from '../../domain/types.js';
import { WEIXIN_PROJECT_KEY } from '../../domain/types.js';
import { DeliveryStatus, type TaskNotificationDelivery } from './types.js';
import type { TaskNotificationPreferenceService } from './preference.service.js';
import { errorText } from '../../common/errors.js';
import { userMessagePreviewOf } from './user-message-preview.js';
import type { NotificationEventPreferenceService } from '../ops/event-preference.service.js';
import { TASK_PHASE_PREFERENCE_KEY } from '../ops/ops-event.js';

export interface DeliveryStore {
  insert(row: TaskNotificationDelivery): Promise<number>;
  updateById(row: Partial<TaskNotificationDelivery> & { id: number }): Promise<void>;
  updateIfStatus?(
    id: number,
    expectedStatus: string,
    row: Partial<TaskNotificationDelivery>,
  ): Promise<boolean>;
  /** 按幂等键取行。审批帧抑制拿不到内存里的 delivery 对象时用。 */
  findByEventKey?(eventKey: string): Promise<TaskNotificationDelivery | null>;
}

/** 桌面端仍连接、人未处理时，过这么久再外推。固定值，不进偏好表、不进系统设置。 */
export const PENDING_ESCALATION_DELAY_MS = 3 * 60 * 1000;

export interface QueueLister {
  listPending(sessionId: number): Promise<MessageQueueItem[]>;
}

/**
 * 本轮触发用户消息的读取来源（可选注入）：prepare 落行时快照进 user_message_snapshot，
 * 发送侧只读快照。若发送时才实时查「最新一条用户消息」，终态后 autoConsumeQueue 会立即
 * 把队列下一条落库为新 USER 行，通知里展示的就变成待处理消息而非本轮触发消息。
 */
export interface TriggerMessageReader {
  getLastUserMessage(sessionId: number): Promise<Message | null>;
}

export interface TaskNotificationMetrics {
  created(channel: string, phase: string): void;
  suppressedByWebSocket(channel: string): void;
  sent(channel: string, result: string): void;
  retried(channel: string): void;
  pending(count: number): void;
}

export class InMemoryTaskNotificationMetrics implements TaskNotificationMetrics {
  created(): void {}
  suppressedByWebSocket(): void {}
  sent(): void {}
  retried(): void {}
  pending(): void {}
}

export class TaskNotificationDeliveryService {
  constructor(
    private readonly store: DeliveryStore,
    private readonly preferenceService: TaskNotificationPreferenceService,
    private readonly queueService: QueueLister,
    private readonly metrics: TaskNotificationMetrics = new InMemoryTaskNotificationMetrics(),
    private readonly triggerMessageReader?: TriggerMessageReader | null,
    private readonly eventPreference?: NotificationEventPreferenceService | null,
  ) {}

  async prepare(session: Session | null, phase: string, executionId: string | null, failureReason: string | null): Promise<TaskNotificationDelivery | null> {
    if (session == null || (phase !== 'COMPLETED' && phase !== 'FAILED')) {
      return null;
    }
    if (session.sessionType === 'SUBAGENT') {
      return null;
    }
    if (session.projectKey === WEIXIN_PROJECT_KEY) {
      console.debug(`Skipping task notification for weixin session: sessionId=${session.id}`);
      return null;
    }
    if ((await this.queueService.listPending(session.id!)).length > 0) {
      return null;
    }
    const notifyUserId = session.sharedWorkspaceId != null
      ? (session.lastRuntimeUserId ?? session.userId!)
      : session.userId!;
    const preference = await this.preferenceService.findEnabled(notifyUserId);
    if (preference == null) {
      return null;
    }
    if (!(await this.isSceneEnabled(notifyUserId, phase === 'COMPLETED' ? 'COMPLETED' : 'FAILED'))) {
      return null;
    }
    const resolvedExecutionId = !hasText(executionId) ? randomUUID() : executionId!;
    const eventKey = `${session.id}:${resolvedExecutionId}:${phase}`;
    const delivery: TaskNotificationDelivery = {
      eventKey,
      userId: notifyUserId,
      sessionId: session.id,
      executionId: resolvedExecutionId,
      terminalPhase: phase,
      channel: preference.channel!,
      webhookCiphertext: preference.webhookCiphertext!,
      titleSnapshot: this.normalizeTitle(session.title),
      // 终态此刻快照本轮触发消息：晚于这里（runExecution finally）autoConsumeQueue 会把
      // 队列下一条落库为新 USER 行，发送时实时查「最新」读到的就会是待处理消息。
      userMessageSnapshot: session.id == null ? null : await this.snapshotUserMessage(session.id),
      status: DeliveryStatus.WAITING_WS,
      attemptCount: 0,
      nextRetryAt: formatDateTime(new Date(Date.now() + 10_000)),
    };
    if (phase === 'FAILED' && hasText(failureReason)) {
      delivery.failureReason = this.truncate(failureReason!, 500);
    }
    try {
      delivery.id = await this.store.insert(delivery);
      this.metrics.created(delivery.channel!, phase);
      // 写在 insert 之后：notifyWhenOnline 不落库（无对应列），只供本轮 resolveWebSocket 用。
      delivery.notifyWhenOnline = preference.notifyWhenOnline === 1;
      return delivery;
    } catch (e) {
      const msg = errorText(e);
      if (msg.includes('Duplicate') || msg.includes('ER_DUP_ENTRY')) {
        console.info(`Task notification delivery already exists: eventKey=${eventKey}`);
        return null;
      }
      throw e;
    }
  }

  /**
   * 审批或提问还在等人时的外推。直接写 PENDING，延迟由 nextRetryAt 承担，调度器到点再发。
   * 不看队列：当时就在等人，队列里有没有下一条与「这轮是否结束」无关。
   */
  async prepareEscalation(input: {
    session: Session | null;
    phase: 'ASK_USER' | 'APPROVAL';
    requestId: string;
    delayMs: number;
  }): Promise<TaskNotificationDelivery | null> {
    const { session, phase, requestId, delayMs } = input;
    if (session == null || session.id == null || session.userId == null) {
      return null;
    }
    // 提问工具不进子代理；审批不跳过——子会话的本地命令审批挂在父用户的桌面端。
    if (phase === 'ASK_USER' && session.sessionType === 'SUBAGENT') {
      return null;
    }
    if (session.projectKey === WEIXIN_PROJECT_KEY) {
      console.debug(`Skipping task notification for weixin session: sessionId=${session.id}`);
      return null;
    }
    const notifyUserId = session.sharedWorkspaceId != null
      ? (session.lastRuntimeUserId ?? session.userId)
      : session.userId;
    const preference = await this.preferenceService.findEnabled(notifyUserId);
    if (preference == null) {
      return null;
    }
    if (!(await this.isSceneEnabled(notifyUserId, phase))) {
      return null;
    }
    const eventKey = phase === 'ASK_USER'
      ? `ask-user:${session.id}:${requestId}`
      : `approval:${session.id}:${requestId}`;
    const delivery: TaskNotificationDelivery = {
      eventKey,
      userId: notifyUserId,
      sessionId: session.id,
      executionId: requestId.slice(0, 64),
      terminalPhase: phase,
      channel: preference.channel!,
      webhookCiphertext: preference.webhookCiphertext!,
      titleSnapshot: this.normalizeTitle(session.title),
      userMessageSnapshot: session.id == null ? null : await this.snapshotUserMessage(session.id),
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      nextRetryAt: formatDateTime(new Date(Date.now() + delayMs)),
    };
    try {
      delivery.id = await this.store.insert(delivery);
      this.metrics.created(delivery.channel!, phase);
      return delivery;
    } catch (e) {
      const msg = errorText(e);
      if (msg.includes('Duplicate') || msg.includes('ER_DUP_ENTRY')) {
        console.info(`Task notification delivery already exists: eventKey=${eventKey}`);
        return null;
      }
      throw e;
    }
  }

  /** 审批帧只带 sessionId + requestId，按 eventKey 找到行再走 suppressPending。查不到就返回。 */
  async suppressByEventKey(eventKey: string): Promise<void> {
    if (!this.store.findByEventKey) return;
    const row = await this.store.findByEventKey(eventKey);
    await this.suppressPending(row);
  }

  /**
   * 人已经处理（作答 / 取消 / 超时 / 批准 / 拒绝）后，抑制仍未发出的升级通知。
   *
   * 抑制窗口是「insert → 处理或超时」的整个等待期（最长可达 15 分钟）。调度器随时可能已把该行
   * claim 成 SENDING，因此与 resolveWebSocket 一样需要 SENDING 兜底 CAS，否则已失效的提醒仍会被发出。
   */
  async suppressPending(delivery: TaskNotificationDelivery | null): Promise<void> {
    if (delivery?.id == null) {
      return;
    }
    if (!this.store.updateIfStatus) {
      await this.store.updateById({
        id: delivery.id,
        status: DeliveryStatus.SUPPRESSED_WS,
        nextRetryAt: null,
      });
      return;
    }
    const suppressed = await this.store.updateIfStatus(delivery.id, DeliveryStatus.PENDING, {
      status: DeliveryStatus.SUPPRESSED_WS,
      nextRetryAt: null,
    });
    if (suppressed) {
      return;
    }
    // 已被调度器 claim 成 SENDING：webhook 可能还没发出去，deliver() 发送前会重查状态，
    // 这里直接置抑制即可阻止本次发送（与 resolveWebSocket 的兜底策略一致）。
    const late = await this.store.updateIfStatus(delivery.id, DeliveryStatus.SENDING, {
      status: DeliveryStatus.SUPPRESSED_WS,
      nextRetryAt: null,
    });
    if (!late) {
      // 已 SUCCEEDED / FAILED 等终态：抑制无意义，也不该改状态。
      console.info(`Task notification ${delivery.id}: suppression skipped (already in a terminal state)`);
    }
  }

  async resolveWebSocket(delivery: TaskNotificationDelivery | null, delivered: boolean): Promise<void> {
    if (delivery == null || delivery.id == null) {
      return;
    }
    // notifyWhenOnline：用户开启「在线也推送」时，即使 WS 已下发也不抑制，直接进入 PENDING 发送。
    const effectiveDelivered = delivered && !delivery.notifyWhenOnline;
    const nextStatus = effectiveDelivered ? DeliveryStatus.SUPPRESSED_WS : DeliveryStatus.PENDING;
    const patch: Partial<TaskNotificationDelivery> = {
      status: nextStatus,
      nextRetryAt: effectiveDelivered ? null : formatDateTime(new Date()),
    };
    const updated = this.store.updateIfStatus
      ? await this.store.updateIfStatus(delivery.id, DeliveryStatus.WAITING_WS, patch)
      : (await this.store.updateById({ id: delivery.id, ...patch }), true);
    if (updated && effectiveDelivered) {
      this.metrics.suppressedByWebSocket(delivery.channel!);
      return;
    }
    if (!updated && effectiveDelivered && this.store.updateIfStatus) {
      // WS 结果晚到的竞态补救：行可能已被 scheduler 从 WAITING_WS claim 成 SENDING（抑制窗口内过期）。
      // 若 webhook 尚未发出，直接抑制为 SUPPRESSED_WS；deliver() 发送前会重查状态做最后兜底。
      const suppressed = await this.store.updateIfStatus(delivery.id, DeliveryStatus.SENDING, {
        status: DeliveryStatus.SUPPRESSED_WS,
        nextRetryAt: null,
      });
      if (suppressed) {
        this.metrics.suppressedByWebSocket(delivery.channel!);
      } else {
        console.warn(`Task notification ${delivery.id}: WS result arrived after webhook dispatch, duplicate notification possible`);
      }
    }
  }

  private normalizeTitle(title: string | null | undefined): string {
    const value = !hasText(title) ? '未命名任务' : title!.trim();
    return clipByCodePoints(value, 255);
  }

  /**
   * 读取本轮触发用户消息并截到列宽（列 VARCHAR(500)，卡片侧另有 300 字展示截断）。
   * 读取失败不阻断通知创建：只表现为卡片缺「用户消息」段（与发送侧查询失败同口径）。
   */
  private async snapshotUserMessage(sessionId: number): Promise<string | null> {
    const reader = this.triggerMessageReader;
    if (reader == null) return null;
    try {
      const message = await reader.getLastUserMessage(sessionId);
      const preview = userMessagePreviewOf(message?.content ?? null);
      return preview !== '' ? clipByCodePoints(preview, 500) : null;
    } catch (e) {
      console.warn(`任务通知快照本轮用户消息失败, sessionId=${sessionId}`, e);
      return null;
    }
  }

  private truncate(value: string, maxLength: number): string {
    return clipByCodePoints(value, maxLength);
  }

  /** 未注入场景偏好时保持改造前行为（单测精简装配）；生产装配必须注入。 */
  private async isSceneEnabled(userId: number, phase: keyof typeof TASK_PHASE_PREFERENCE_KEY): Promise<boolean> {
    if (this.eventPreference == null) return true;
    return this.eventPreference.isEnabled(userId, TASK_PHASE_PREFERENCE_KEY[phase]);
  }
}
