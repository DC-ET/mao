/**
 * 任务通知相关契约。
 * 注意：只放类型，运行时解析/校验逻辑保留在后端 notification 模块。
 */
export type NotificationChannel = 'DINGTALK' | 'FEISHU' | 'EMAIL';

export interface TaskNotificationPreference {
  enabled: boolean;
  channel: NotificationChannel | null;
  webhookConfigured: boolean;
  maskedWebhook: string | null;
  /** 客户端在线时也发送推送（默认仅离线时推送）。 */
  notifyWhenOnline: boolean;
}

/**
 * 11 个外推场景开关。通道总开关关闭时保存值仍保留，重新打开后按保存值生效。
 * 无偏好行时 GET 返回本接口对应的默认值（见后端 DEFAULT_NOTIFICATION_EVENT_PREFERENCE）。
 */
export interface NotificationEventPreference {
  taskCompletedEnabled: boolean;
  taskFailedEnabled: boolean;
  questionPendingEnabled: boolean;
  approvalPendingEnabled: boolean;
  budgetWarnEnabled: boolean;
  openApiCallFailedEnabled: boolean;
  scheduledTaskPausedEnabled: boolean;
  triggerDisabledEnabled: boolean;
  watcherDisabledEnabled: boolean;
  tokenDisabledEnabled: boolean;
  weixinReplyWindowClosedEnabled: boolean;
}
