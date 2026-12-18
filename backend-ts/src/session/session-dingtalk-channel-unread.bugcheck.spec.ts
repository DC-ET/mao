import { describe, expect, it } from 'vitest';
import { SessionService } from './session.service.js';
import { TaskTerminalService } from './task-terminal.service.js';
import type { Session } from './types.js';

/**
 * 存在性证明：钉钉机器人渠道会话与飞书/微信一致，终态不计未读。
 *
 * 口径（2026-12 起按来源判定）：source 为 feishu / dingtalk / weixin / signal 不计未读；
 * desktop / web 等人工来源即使在通道工作区里（含私聊 projectKey）也照常计未读。
 * projectKey 兜底只留给没写 source 的历史行。
 * 站内收件箱同样只排除 source 为飞书 / 钉钉 / 微信的通道会话。
 */
function serviceWithSession(session: Session): {
  service: SessionService;
  lastFields: () => Record<string, unknown> | null;
} {
  let captured: Record<string, unknown> | null = null;
  const sessionRepo = {
    findById: async () => session,
    updateFields: async (_id: number, fields: Record<string, unknown>) => {
      captured = fields;
    },
  };
  const service = new SessionService(
    sessionRepo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, lastFields: () => captured };
}

function runningSession(overrides: Partial<Session>): Session {
  return {
    id: 1,
    userId: 7,
    sessionType: 'NORMAL',
    phase: 'RUNNING',
    startedAt: '2026-10-21 10:00:00',
    elapsedMs: 0,
    ...overrides,
  } as Session;
}

describe('SessionService.updatePhase 通道会话未读', () => {
  it('钉钉私聊会话终态不置未读', async () => {
    const { service, lastFields } = serviceWithSession(runningSession({
      source: 'dingtalk',
      projectKey: 'dingtalk-2-private-42',
      workspace: '/data/workspace/dingtalk-chat/2/p2p-42',
    }));
    await service.updatePhase(1, 'COMPLETED');
    expect(lastFields()?.unread).toBeUndefined();
  });

  it('钉钉群聊会话终态不置未读', async () => {
    const { service, lastFields } = serviceWithSession(runningSession({
      source: 'dingtalk',
      projectKey: 'dingtalk-chat-2-cid-abc',
      workspace: '/data/workspace/dingtalk-chat/2/cid-abc',
    }));
    await service.updatePhase(1, 'FAILED');
    expect(lastFields()?.unread).toBeUndefined();
  });

  it('对照：普通手动会话终态仍置未读', async () => {
    const { service, lastFields } = serviceWithSession(runningSession({
      source: 'desktop',
      projectKey: 'my-project',
      workspace: '/data/workspace/projects/my-project',
    }));
    await service.updatePhase(1, 'COMPLETED');
    expect(lastFields()?.unread).toBe(1);
  });

  it('对照：飞书通道会话终态不置未读', async () => {
    const { service, lastFields } = serviceWithSession(runningSession({
      source: 'feishu',
      projectKey: 'feishu-chat-2-cid-abc',
      workspace: '/data/workspace/feishu-chat/2/cid-abc',
    }));
    await service.updatePhase(1, 'COMPLETED');
    expect(lastFields()?.unread).toBeUndefined();
  });

  // 回归：桌面端在钉钉群工作区里发起的会话不再被 workspace 误判成通道会话
  it('桌面端在钉钉群工作区发起的会话终态计未读', async () => {
    const { service, lastFields } = serviceWithSession(runningSession({
      source: 'desktop',
      projectKey: 'dingtalk-chat-2-cid-abc',
      workspace: '/data/workspace/dingtalk-chat/2/cid-abc',
    }));
    await service.updatePhase(1, 'COMPLETED');
    expect(lastFields()?.unread).toBe(1);
  });
});

/**
 * 同一缺陷在 TaskTerminalService 的两个出口：session_status WS 事件的 unread，
 * 以及站内收件箱记录（注释同样写明「微信/飞书通道会话由机器人触发，没有用户等着看站内」）。
 */
function terminalHarness(session: Session): {
  service: TaskTerminalService;
  statusEvents: Array<Record<string, unknown>>;
  inboxRecords: Array<Record<string, unknown>>;
} {
  const statusEvents: Array<Record<string, unknown>> = [];
  const inboxRecords: Array<Record<string, unknown>> = [];
  const sessionService = {
    getSession: async () => session,
    updateRuntimeStatus: async () => {},
    updatePhase: async () => {},
    markLastMessageFinished: async () => {},
  };
  const registry = {
    clearSessionExecution: () => {},
    send: () => {},
    sendWithResult: async (_userId: number, event: { type: string; data: Record<string, unknown> }) => {
      if (event.type === 'session_status') statusEvents.push(event.data);
      return { successCount: 1 };
    },
  };
  const service = new TaskTerminalService(
    sessionService as never,
    registry as never,
    { prepare: async () => null } as never,
    { publish: () => {}, publishAtRoot: () => {} } as never,
    (fn) => { void fn(); },
    null,
    (fn) => { void fn(); },
    { recordTaskTerminal: async (input: Record<string, unknown>) => { inboxRecords.push(input); } } as never,
  );
  return { service, statusEvents, inboxRecords };
}

describe('TaskTerminalService 钉钉渠道终态', () => {
  it('钉钉私聊会话的 session_status 不置 unread', async () => {
    const { service, statusEvents } = terminalHarness(runningSession({
      source: 'dingtalk',
      projectKey: 'dingtalk-2-private-42',
      workspace: '/data/workspace/dingtalk-chat/2/p2p-42',
    }));
    await service.finishExecution(1, 7, 'COMPLETED', 'exec-1');
    expect(statusEvents[0]?.unread).toBe(false);
  });

  it('钉钉群聊会话不写站内收件箱', async () => {
    const { service, inboxRecords } = terminalHarness(runningSession({
      source: 'dingtalk',
      projectKey: 'dingtalk-chat-2-cid-abc',
      workspace: '/data/workspace/dingtalk-chat/2/cid-abc',
    }));
    await service.finishExecution(1, 7, 'COMPLETED', 'exec-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(inboxRecords).toHaveLength(0);
  });

  it('对照：飞书会话既不置 unread 也不写收件箱', async () => {
    const { service, statusEvents, inboxRecords } = terminalHarness(runningSession({
      source: 'feishu',
      projectKey: 'feishu-chat-2-cid-abc',
      workspace: '/data/workspace/feishu-chat/2/cid-abc',
    }));
    await service.finishExecution(1, 7, 'COMPLETED', 'exec-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(statusEvents[0]?.unread).toBe(false);
    expect(inboxRecords).toHaveLength(0);
  });

  // 回归：桌面端在钉钉群工作区发起的会话，WS 推送也必须计未读（与 DB 口径一致）
  it('桌面端在钉钉私聊工作区发起的会话计未读并写收件箱', async () => {
    const { service, statusEvents, inboxRecords } = terminalHarness(runningSession({
      source: 'desktop',
      projectKey: 'dingtalk-2-private-42',
      workspace: '/data/workspace/dingtalk-chat/2/p2p-42',
    }));
    await service.finishExecution(1, 7, 'COMPLETED', 'exec-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(statusEvents[0]?.unread).toBe(true);
    expect(inboxRecords).toHaveLength(1);
  });

  it('桌面端在钉钉群工作区发起的会话 session_status 置 unread', async () => {
    const { service, statusEvents } = terminalHarness(runningSession({
      source: 'desktop',
      projectKey: 'dingtalk-chat-2-cid-abc',
      workspace: '/data/workspace/dingtalk-chat/2/cid-abc',
    }));
    await service.finishExecution(1, 7, 'COMPLETED', 'exec-1');
    expect(statusEvents[0]?.unread).toBe(true);
  });
});
