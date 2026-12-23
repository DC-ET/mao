import type { NotificationEventPreference } from '@mao/contracts'

/**
 * 11 个外推场景的中文名。键类型是契约 `NotificationEventPreference` 的字段，
 * 漏一项编译期即失败。
 */
export const NOTIFICATION_EVENT_LABELS: Record<keyof NotificationEventPreference, string> = {
  taskCompletedEnabled: '任务完成',
  taskFailedEnabled: '任务失败',
  questionPendingEnabled: '提问待答',
  approvalPendingEnabled: '审批待办',
  budgetWarnEnabled: '预算提醒',
  openApiCallFailedEnabled: '开放调用失败',
  scheduledTaskPausedEnabled: '定时任务暂停',
  triggerDisabledEnabled: '触发器停用',
  watcherDisabledEnabled: '哨兵停用',
  tokenDisabledEnabled: 'Token 停用',
  weixinReplyWindowClosedEnabled: '微信超窗',
}

export const NOTIFICATION_EVENT_KEYS = Object.keys(
  NOTIFICATION_EVENT_LABELS,
) as Array<keyof NotificationEventPreference>
