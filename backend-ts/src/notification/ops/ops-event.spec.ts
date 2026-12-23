import { describe, expect, it } from 'vitest';
import {
  clipEventKey,
  executionIdFromEventKey,
  isOpsEventKind,
  joinSiteUrl,
  resolveOpsActionPath,
} from './ops-event.js';

describe('ops-event helpers', () => {
  it('识别六类立即投递的运维 kind', () => {
    expect(isOpsEventKind('BUDGET_WARN')).toBe(true);
    expect(isOpsEventKind('FAILED')).toBe(false);
    expect(isOpsEventKind('WEIXIN_WINDOW_CLOSED')).toBe(false);
  });

  it('event_key 超长先截断，execution_id 去掉 ops: 后再截到 64', () => {
    const long = `ops:${'x'.repeat(200)}`;
    expect(clipEventKey(long)).toHaveLength(160);
    expect(executionIdFromEventKey(long)).toHaveLength(64);
    expect(executionIdFromEventKey('ops:budget-warn:7:1:2026-12')).toBe('budget-warn:7:1:2026-12');
  });

  it('处置链接：有会话走任务深链，否则按 kind 落设置页或用量入口', () => {
    expect(resolveOpsActionPath('WATCHER_DISABLED', 42)).toBe('/tasks/42');
    expect(resolveOpsActionPath('BUDGET_WARN', null)).toBe('/?usage=budget');
    expect(resolveOpsActionPath('TOKEN_DISABLED', null)).toBe('/settings/open-api');
    expect(resolveOpsActionPath('OPEN_API_CALL_FAILED', null)).toBe('/settings/open-api');
    expect(resolveOpsActionPath('TRIGGER_DISABLED', null)).toBe('/settings/open-api');
    expect(resolveOpsActionPath('SCHEDULED_TASK_PAUSED', null)).toBe('/settings/automation');
    expect(resolveOpsActionPath('WATCHER_DISABLED', null)).toBe('/settings/automation?tab=signal');
  });

  it('站点根地址未配置时省略链接', () => {
    expect(joinSiteUrl(null, '/?usage=budget')).toBeNull();
    expect(joinSiteUrl('  ', '/tasks/1')).toBeNull();
    expect(joinSiteUrl('https://mao.example.com/', '/tasks/1')).toBe('https://mao.example.com/tasks/1');
  });
});
