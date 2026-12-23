import type { NotificationEventPreference } from '@mao/contracts';

/** 走投递表立即 PENDING 的运维 kind（微信超窗不在此列）。 */
export const OPS_EVENT_KINDS = [
  'BUDGET_WARN',
  'OPEN_API_CALL_FAILED',
  'SCHEDULED_TASK_PAUSED',
  'TRIGGER_DISABLED',
  'WATCHER_DISABLED',
  'TOKEN_DISABLED',
] as const;

export type OpsEventKind = (typeof OPS_EVENT_KINDS)[number];

export function isOpsEventKind(value: string | null | undefined): value is OpsEventKind {
  return typeof value === 'string' && (OPS_EVENT_KINDS as readonly string[]).includes(value);
}

export const OPS_EVENT_PREFERENCE_KEY: Record<OpsEventKind, keyof NotificationEventPreference> = {
  BUDGET_WARN: 'budgetWarnEnabled',
  OPEN_API_CALL_FAILED: 'openApiCallFailedEnabled',
  SCHEDULED_TASK_PAUSED: 'scheduledTaskPausedEnabled',
  TRIGGER_DISABLED: 'triggerDisabledEnabled',
  WATCHER_DISABLED: 'watcherDisabledEnabled',
  TOKEN_DISABLED: 'tokenDisabledEnabled',
};

export const TASK_PHASE_PREFERENCE_KEY = {
  COMPLETED: 'taskCompletedEnabled',
  FAILED: 'taskFailedEnabled',
  ASK_USER: 'questionPendingEnabled',
  APPROVAL: 'approvalPendingEnabled',
} as const;

export const EVENT_KEY_MAX = 160;
export const EXECUTION_ID_MAX = 64;
export const TITLE_SNAPSHOT_MAX = 255;
export const FAILURE_REASON_MAX = 500;
export const OPS_DETAIL_DISPLAY_MAX = 300;

export function clipEventKey(eventKey: string): string {
  return eventKey.length <= EVENT_KEY_MAX ? eventKey : eventKey.slice(0, EVENT_KEY_MAX);
}

export function executionIdFromEventKey(eventKey: string): string {
  const stripped = eventKey.startsWith('ops:') ? eventKey.slice(4) : eventKey;
  return stripped.length <= EXECUTION_ID_MAX ? stripped : stripped.slice(0, EXECUTION_ID_MAX);
}

/** 运维处置链接：有会话走任务深链，否则按 kind 落到设置页或用量抽屉。 */
export function resolveOpsActionPath(kind: OpsEventKind, sessionId: number | null | undefined): string {
  if (sessionId != null) return `/tasks/${sessionId}`;
  switch (kind) {
    case 'BUDGET_WARN':
      return '/?usage=budget';
    case 'TOKEN_DISABLED':
    case 'OPEN_API_CALL_FAILED':
    case 'TRIGGER_DISABLED':
      return '/settings/open-api';
    case 'SCHEDULED_TASK_PAUSED':
      return '/settings/automation';
    case 'WATCHER_DISABLED':
      return '/settings/automation?tab=signal';
  }
}

export function joinSiteUrl(siteBase: string | null | undefined, path: string): string | null {
  if (siteBase == null) return null;
  const base = siteBase.trim().replace(/\/+$/, '');
  if (base === '') return null;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
