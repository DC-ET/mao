import { describe, expect, it, vi } from 'vitest';
import { TaskTerminalService, type TaskTerminalInboxRecorder } from './task-terminal.service.js';
import type { SessionService } from './session.service.js';

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 11,
    userId: 7,
    agentId: 2,
    title: '任务',
    status: 'ACTIVE',
    phase: 'RUNNING',
    sessionType: 'NORMAL',
    projectKey: 'mao',
    workspace: '/ws/mao',
    unread: 0,
    ...overrides,
  };
}

interface Harness {
  terminal: TaskTerminalService;
  sessionService: Record<string, ReturnType<typeof vi.fn>>;
  treeSignalPublisher: { publish: ReturnType<typeof vi.fn>; publishAtRoot: ReturnType<typeof vi.fn> };
  extraction: { extractForSession: ReturnType<typeof vi.fn> };
  inbox: TaskTerminalInboxRecorder & { recordTaskTerminal: ReturnType<typeof vi.fn> };
  notificationJobs: Array<() => void | Promise<void>>;
  memoryJobs: Array<() => void | Promise<void>>;
  citationRegistry: { buildForSession: ReturnType<typeof vi.fn> };
  browserLiveStop: ReturnType<typeof vi.fn>;
}

function build(sessionOverrides: Record<string, unknown> = {}): Harness {
  const sessionService = {
    getSession: vi.fn(async () => session(sessionOverrides)),
    updateRuntimeStatus: vi.fn(async () => undefined),
    updatePhase: vi.fn(async () => undefined),
    markLastMessageFinished: vi.fn(async () => undefined),
  };
  const treeSignalPublisher = { publish: vi.fn(), publishAtRoot: vi.fn() };
  const extraction = { extractForSession: vi.fn(async () => undefined) };
  const inbox = { recordTaskTerminal: vi.fn(async () => undefined) };
  const notificationJobs: Array<() => void | Promise<void>> = [];
  const memoryJobs: Array<() => void | Promise<void>> = [];
  const citationRegistry = { buildForSession: vi.fn(async () => undefined) };
  const browserLiveStop = vi.fn();
  const terminal = new TaskTerminalService(
    sessionService as never as SessionService,
    { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
    { prepare: vi.fn(async () => null) } as never,
    treeSignalPublisher as never,
    (fn) => { notificationJobs.push(fn); },
    extraction,
    (fn) => { memoryJobs.push(fn); },
    inbox,
    'MANUAL',
    undefined,
    undefined,
    citationRegistry,
  );
  terminal.setBrowserLiveStopHandler((sessionId: number) => browserLiveStop(sessionId));
  return { terminal, sessionService, treeSignalPublisher, extraction, inbox, notificationJobs, memoryJobs, citationRegistry, browserLiveStop };
}

/** 收件箱副作用是 fire-and-forget：把排队的 job 跑完并让微任务队列排空。 */
async function flush(h: Harness): Promise<void> {
  h.notificationJobs.forEach((job) => { void job(); });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('TaskTerminalService memory extraction dispatch', () => {
  it('dispatchesOnceForCompletedMainSessionWithSessionContext', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h.memoryJobs).toHaveLength(1);
    h.memoryJobs.forEach((job) => { void job(); });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.extraction.extractForSession).toHaveBeenCalledTimes(1);
    expect(h.extraction.extractForSession).toHaveBeenCalledWith({
      sessionId: 11,
      userId: 7,
      projectKey: 'mao',
      workspace: '/ws/mao',
      agentId: 2,
    });
  });

  it('记忆抽取取运行身份（last_runtime_user_id），缺失回落会话归属（D5 同源）', async () => {
    const h = build({ lastRuntimeUserId: 67 });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    h.memoryJobs.forEach((job) => { void job(); });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.extraction.extractForSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 11,
      userId: 67,
    }));
  });

  it('doesNotDispatchForFailedOrCancelled', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'FAILED', 'exec-1', 'boom');
    await h.terminal.finishExecution(11, 7, 'CANCELLED', 'exec-1');
    expect(h.sessionService.updateRuntimeStatus).toHaveBeenNthCalledWith(1, 11, {
      executionError: 'boom',
      compacting: null,
      llmWaiting: null,
      llmRetry: null,
    });
    expect(h.sessionService.updateRuntimeStatus).toHaveBeenNthCalledWith(2, 11, null);
    expect(h.memoryJobs).toHaveLength(0);
    expect(h.extraction.extractForSession).not.toHaveBeenCalled();
  });

  it('doesNotDispatchForSubagentOrSideTask', async () => {
    const h = build({ sessionType: 'SUBAGENT', projectKey: null, workspace: null });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h.memoryJobs).toHaveLength(0);

    const h2 = build({ sessionType: 'SIDE_TASK', parentSessionId: 3 });
    await h2.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h2.memoryJobs).toHaveLength(0);
  });

  it('extractionFailureDoesNotBreakFinishExecutionEventChain', async () => {
    // 注入同步 executor：抽取调用在 finishExecution 返回前同步执行，模拟抽取全程抛错
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const treeSignalPublisher = { publish: vi.fn(), publishAtRoot: vi.fn() };
    const extraction = { extractForSession: vi.fn(async () => { throw new Error('extraction exploded'); }) };
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      treeSignalPublisher as never,
      (fn) => { void Promise.resolve().then(fn); },
      extraction,
      (fn) => { void Promise.resolve().then(fn); },
    );
    await expect(terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    // 既有事件链完整发生
    expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'COMPLETED');
    expect(sessionService.markLastMessageFinished).toHaveBeenCalledWith(11);
    expect(treeSignalPublisher.publish).toHaveBeenCalledWith(11);
    expect(extraction.extractForSession).toHaveBeenCalledTimes(1);
  });

  it('部署排空的 RESUMING 会话不接受终态覆盖', async () => {
    for (const phase of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      const h = build({ phase: 'RESUMING' });
      await h.terminal.finishExecution(11, 7, phase, 'exec-1', phase === 'FAILED' ? 'boom' : undefined);
      expect(h.sessionService.updatePhase).not.toHaveBeenCalled();
      expect(h.sessionService.updateRuntimeStatus).not.toHaveBeenCalled();
      expect(h.sessionService.markLastMessageFinished).not.toHaveBeenCalled();
      expect(h.memoryJobs).toHaveLength(0);
      await flush(h);
      expect(h.inbox.recordTaskTerminal).not.toHaveBeenCalled();
    }
  });

  it('doesNotDispatchOnAlreadyTerminalSession', async () => {
    const h = build({ phase: 'COMPLETED' });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h.memoryJobs).toHaveLength(0);
  });
});

describe('TaskTerminalService 收件箱写入', () => {
  it('COMPLETED / FAILED 各记一次，并带上正确 notifySource', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, 'SCHEDULED');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledTimes(1);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7, sessionId: 11, title: '任务', phase: 'COMPLETED',
      executionId: 'exec-1', source: 'SCHEDULED',
    }));

    const h2 = build();
    await h2.terminal.finishExecution(11, 7, 'FAILED', 'exec-2', 'boom', 'MANUAL');
    await flush(h2);
    expect(h2.inbox.recordTaskTerminal).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'FAILED', failureReason: 'boom', source: 'MANUAL',
    }));
  });

  it('默认 notifySource 为 MANUAL（第 6 参缺省时）', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledWith(expect.objectContaining({ source: 'MANUAL' }));
  });

  it('CANCELLED 不写收件箱', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'CANCELLED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).not.toHaveBeenCalled();
  });

  it('SUBAGENT / SIDE_TASK 会话不写（含 SIDE_TASK + parentSessionId=null 的提升边界）', async () => {
    const subagent = build({ sessionType: 'SUBAGENT', parentSessionId: 11 });
    await subagent.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(subagent);
    expect(subagent.inbox.recordTaskTerminal).not.toHaveBeenCalled();

    const promoted = build({ sessionType: 'SIDE_TASK', parentSessionId: null });
    await promoted.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(promoted);
    expect(promoted.inbox.recordTaskTerminal).not.toHaveBeenCalled();

    const sideTask = build({ sessionType: 'SIDE_TASK', parentSessionId: 3 });
    await sideTask.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(sideTask);
    expect(sideTask.inbox.recordTaskTerminal).not.toHaveBeenCalled();
  });

  it('NORMAL + parentSessionId=3（被提升过的边路任务）记 1 条收件箱', async () => {
    const h = build({ sessionType: 'NORMAL', parentSessionId: 3 });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledTimes(1);
  });

  it('微信 / 飞书通道会话不写', async () => {
    const weixin = build({ projectKey: 'weixin-bot' });
    await weixin.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(weixin);
    expect(weixin.inbox.recordTaskTerminal).not.toHaveBeenCalled();

    const feishu = build({ source: 'feishu', projectKey: 'feishu-1-private-7' });
    await feishu.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(feishu);
    expect(feishu.inbox.recordTaskTerminal).not.toHaveBeenCalled();
  });

  it('客户端在飞书 / 钉钉私聊工作区新建的会话仍写收件箱', async () => {
    const web = build({
      source: 'web',
      projectKey: 'feishu-2-private-51',
      workspace: '/opt/mao-data/workspace/feishu-chat/2/private-51',
    });
    await web.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(web);
    expect(web.inbox.recordTaskTerminal).toHaveBeenCalledTimes(1);

    const desktop = build({
      source: 'desktop',
      projectKey: 'dingtalk-2-private-9',
      workspace: '/opt/mao-data/workspace/dingtalk-chat/2/p2p-9',
    });
    await desktop.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(desktop);
    expect(desktop.inbox.recordTaskTerminal).toHaveBeenCalledTimes(1);
  });

  it('未知用户（session.userId 为空且调用方未传）不写', async () => {
    const h = build({ userId: null });
    await h.terminal.finishExecution(11, null, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).not.toHaveBeenCalled();
  });

  it('已终态会话早退，不重复写', async () => {
    const h = build({ phase: 'COMPLETED' });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).not.toHaveBeenCalled();
  });

  it('signal 哨兵会话仍写收件箱（D1：只排未读，保留收件箱与外发）', async () => {
    const h = build({ source: 'signal', projectKey: null, workspace: null });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledTimes(1);
    expect(h.inbox.recordTaskTerminal).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7, sessionId: 11, phase: 'COMPLETED', source: 'MANUAL',
    }));
  });

  it('未注入 inboxRecorder 时行为与改造前一致（零影响）', async () => {
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const treeSignalPublisher = { publish: vi.fn(), publishAtRoot: vi.fn() };
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      treeSignalPublisher as never,
      (fn) => { void Promise.resolve().then(fn); },
    );
    await expect(terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'COMPLETED');
    expect(treeSignalPublisher.publish).toHaveBeenCalledWith(11);
  });
});

describe('TaskTerminalService 预算 WARN 结算（§5.8）', () => {
  function buildWithWarner(sessionOverrides: Record<string, unknown> = {}, warner: { settleWarn: ReturnType<typeof vi.fn> } | null = { settleWarn: vi.fn(async () => undefined) }) {
    const sessionService = {
      getSession: vi.fn(async () => session(sessionOverrides)),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const notificationJobs: Array<() => void | Promise<void>> = [];
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      { publish: vi.fn(), publishAtRoot: vi.fn() } as never,
      (fn) => { notificationJobs.push(fn); },
      { extractForSession: vi.fn(async () => undefined) },
      (fn) => { void Promise.resolve().then(fn); },
      { recordTaskTerminal: vi.fn(async () => undefined) },
      'MANUAL',
      null,
      warner as never,
    );
    return { terminal, warner, notificationJobs };
  }

  async function flush(h: { notificationJobs: Array<() => void | Promise<void>> }): Promise<void> {
    h.notificationJobs.forEach((job) => { void job(); });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('COMPLETED / FAILED 终态按会话归属结算一次', async () => {
    const h = buildWithWarner();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.warner!.settleWarn).toHaveBeenCalledTimes(1);
    expect(h.warner!.settleWarn).toHaveBeenCalledWith({ userId: 7, agentId: 2 }, 7);

    const failed = buildWithWarner();
    await failed.terminal.finishExecution(11, 7, 'FAILED', 'exec-2', 'boom');
    await flush(failed);
    expect(failed.warner!.settleWarn).toHaveBeenCalledWith({ userId: 7, agentId: 2 }, 7);
  });

  it('CANCELLED 不结算；SUBAGENT / SIDE_TASK 不结算（跟随父会话）', async () => {
    const cancelled = buildWithWarner();
    await cancelled.terminal.finishExecution(11, 7, 'CANCELLED', 'exec-1');
    await flush(cancelled);
    expect(cancelled.warner!.settleWarn).not.toHaveBeenCalled();

    for (const sessionType of ['SUBAGENT', 'SIDE_TASK']) {
      const child = buildWithWarner({ sessionType, parentSessionId: 3 });
      await child.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
      await flush(child);
      expect(child.warner!.settleWarn, sessionType).not.toHaveBeenCalled();
    }
  });

  it('未知用户（ownerId 为空）不结算', async () => {
    const h = buildWithWarner({ userId: null });
    await h.terminal.finishExecution(11, null, 'COMPLETED', 'exec-1');
    await flush(h);
    expect(h.warner!.settleWarn).not.toHaveBeenCalled();
  });

  it('settleWarn 抛错被吞：不影响任务终态事件链', async () => {
    const warner = { settleWarn: vi.fn(async () => { throw new Error('budget down'); }) };
    const h = buildWithWarner({}, warner);
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    await flush(h);
    expect(warner.settleWarn).toHaveBeenCalledTimes(1);
    expect(h.terminal).toBeTruthy();
  });

  it('未注入 budgetWarner（budget 域未装配）时零影响', async () => {
    const h = buildWithWarner({}, null);
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    await flush(h);
  });

  // 两条提交点共用同一个 notificationExecutor，队列饱和时同步抛错都会砸穿 finishExecution
  // （终态相位已落库，上层把已完成任务改判 FAILED、连败计数与队列回写被污染）。
  // recordInbox 是存量洞，本特性给同一有界队列追加了第二个提交者后饱和概率实质上更贴近。
  it.each([
    ['recordInbox', true],
    ['settleBudgetWarn', false],
  ])('%s 的 executor 同步抛错（队列饱和）不得影响 finishExecution 返回', async (_label, withInbox) => {
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const warner = { settleWarn: vi.fn(async () => undefined) };
    const inbox = { recordTaskTerminal: vi.fn(async () => undefined) };
    let submitCalls = 0;
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      { publish: vi.fn(), publishAtRoot: vi.fn() } as never,
      () => { submitCalls++; throw new Error('pool exhausted'); },
      { extractForSession: vi.fn(async () => undefined) },
      (fn) => { void Promise.resolve().then(fn); },
      withInbox ? (inbox as never) : null,
      'MANUAL',
      null,
      warner as never,
    );
    await expect(terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    // 走到 submit 说明前置过滤都通过，抛错被 try/catch 吞掉（注入 inbox 时 recordInbox 先提交 1 次）
    expect(submitCalls).toBe(withInbox ? 2 : 1);
    expect(inbox.recordTaskTerminal).not.toHaveBeenCalled();
    expect(warner.settleWarn).not.toHaveBeenCalled();
  });
});

describe('TaskTerminalService citation registry build', () => {
  it('COMPLETED 主会话构建一次，携带 sessionId', async () => {
    const h = build();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h.citationRegistry.buildForSession).toHaveBeenCalledTimes(1);
    expect(h.citationRegistry.buildForSession).toHaveBeenCalledWith(11);
  });

  it('FAILED / CANCELLED 不构建', async () => {
    for (const phase of ['FAILED', 'CANCELLED']) {
      const h = build();
      await h.terminal.finishExecution(11, 7, phase, 'exec-1', phase === 'FAILED' ? 'boom' : undefined);
      h.notificationJobs.forEach((job) => { void job(); });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.citationRegistry.buildForSession).not.toHaveBeenCalled();
    }
  });

  it('边路 / 子代理会话同样构建（各自独立构建、天然隔离）', async () => {
    for (const sessionType of ['SIDE_TASK', 'SUBAGENT']) {
      const h = build({ sessionType });
      await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
      expect(h.citationRegistry.buildForSession).toHaveBeenCalledWith(11);
    }
  });

  it('buildForSession 异步失败被吞掉，不影响 finishExecution 返回', async () => {
    const h = build();
    h.citationRegistry.buildForSession.mockRejectedValueOnce(new Error('db down'));
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    expect(h.citationRegistry.buildForSession).toHaveBeenCalledTimes(1);
  });

  it('buildForSession 同步抛错被吞掉，不影响 finishExecution 返回', async () => {
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const citationRegistry = { buildForSession: vi.fn(() => { throw new Error('boom'); }) };
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      { publish: vi.fn(), publishAtRoot: vi.fn() } as never,
      () => {},
      { extractForSession: vi.fn(async () => undefined) },
      (fn) => { void Promise.resolve().then(fn); },
      null,
      'MANUAL',
      null,
      null,
      citationRegistry,
    );
    await expect(terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
    expect(citationRegistry.buildForSession).toHaveBeenCalledTimes(1);
  });

  it('citations 落库早于 session_status 终态事件（桌面首屏重拉不再竞态）', async () => {
    // 桌面端收到 session_status(COMPLETED) 即全量重拉消息；若 citations 的 UPDATE
    // 晚于该事件，首屏会静默丢来源区且不会自愈。构建必须在事件之前完成。
    const order: string[] = [];
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const citationRegistry = {
      buildForSession: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('citation:build');
      }),
    };
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      {
        send: (_ownerId: number, event: { type: string }) => { order.push(`ws:${event.type}`); },
        sendWithResult: async (_ownerId: number, event: { type: string }) => {
          order.push(`ws:${event.type}`);
          return {} as never;
        },
      } as never,
      { prepare: vi.fn(async () => null) } as never,
      { publish: vi.fn(), publishAtRoot: vi.fn() } as never,
      () => {},
      { extractForSession: vi.fn(async () => undefined) },
      (fn) => { void Promise.resolve().then(fn); },
      null,
      'MANUAL',
      null,
      null,
      citationRegistry,
    );
    await terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(order).toContain('citation:build');
    expect(order).toContain('ws:session_status');
    // citations 写库严格早于终态事件发出
    expect(order.indexOf('citation:build')).toBeLessThan(order.indexOf('ws:session_status'));
  });
});

// ── SIGNAL 触发完成后的通道回流（技术方案 2026-11-17 §4.7）──────────────────
// finishExecution 是直跑与忙时排队两条 SIGNAL 路径的统一终态收尾点；仅
// notifySource='SIGNAL' 且 COMPLETED 触发回流（SCHEDULED 已自有推送、WEBHOOK/API 不在范围）。
describe('TaskTerminalService SIGNAL 通道回流', () => {
  function buildWithPusher(sessionOverrides: Record<string, unknown> = {}) {
    const h = build(sessionOverrides);
    const pusher = { pushFinalReply: vi.fn(async () => undefined) };
    h.terminal.setSignalChannelReplyPusher(pusher);
    return { ...h, pusher };
  }

  it('SIGNAL + COMPLETED：调用回流推送（会话形态不在此判断，由 pusher 实现内部 no-op）', async () => {
    const h = buildWithPusher();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, 'SIGNAL');
    await flush(h);
    expect(h.pusher.pushFinalReply).toHaveBeenCalledTimes(1);
    expect(h.pusher.pushFinalReply).toHaveBeenCalledWith(11);
  });

  it.each(['SCHEDULED', 'WEBHOOK', 'API', 'MANUAL'] as const)('%s 来源不触发回流（无重复回帖）', async (source) => {
    const h = buildWithPusher();
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, source);
    await flush(h);
    expect(h.pusher.pushFinalReply).not.toHaveBeenCalled();
  });

  it.each(['FAILED', 'CANCELLED'] as const)('%s 终态不触发回流', async (phase) => {
    const h = buildWithPusher();
    await h.terminal.finishExecution(11, 7, phase, 'exec-1', phase === 'FAILED' ? 'boom' : undefined, 'SIGNAL');
    await flush(h);
    expect(h.pusher.pushFinalReply).not.toHaveBeenCalled();
  });

  it('未装配 pusher（setSignalChannelReplyPusher 未调用）时静默跳过', async () => {
    const h = build();
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, 'SIGNAL')).resolves.toBeUndefined();
    await flush(h);
  });

  it('推送失败只记日志，不影响终态链（finishExecution 正常返回、相位已落）', async () => {
    const h = buildWithPusher();
    h.pusher.pushFinalReply.mockRejectedValueOnce(new Error('feishu down'));
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, 'SIGNAL')).resolves.toBeUndefined();
    expect(h.sessionService.updatePhase).toHaveBeenCalledWith(11, 'COMPLETED');
    await flush(h);
    expect(h.pusher.pushFinalReply).toHaveBeenCalledTimes(1);
  });

  it('executor 同步抛错不穿出 finishExecution（与 recordInbox 同口径）', async () => {
    const sessionService = {
      getSession: vi.fn(async () => session()),
      updateRuntimeStatus: vi.fn(async () => undefined),
      updatePhase: vi.fn(async () => undefined),
      markLastMessageFinished: vi.fn(async () => undefined),
    };
    const terminal = new TaskTerminalService(
      sessionService as never as SessionService,
      { send: vi.fn(), sendWithResult: vi.fn(async () => ({} as never)) } as never,
      { prepare: vi.fn(async () => null) } as never,
      { publish: vi.fn(), publishAtRoot: vi.fn() } as never,
      () => { throw new Error('executor rejected'); },
    );
    terminal.setSignalChannelReplyPusher({ pushFinalReply: vi.fn(async () => undefined) });
    await expect(terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1', undefined, 'SIGNAL')).resolves.toBeUndefined();
    expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'COMPLETED');
  });
});

describe('TaskTerminalService 浏览器租约（终态不再停浏览器）', () => {
  it('COMPLETED / FAILED / CANCELLED 终态都不触发停直播：浏览器跟 Mao 会话走，留给下一轮', async () => {
    for (const phase of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      const h = build();
      await h.terminal.finishExecution(11, 7, phase, 'exec-1');
      expect(h.browserLiveStop).not.toHaveBeenCalled();
    }
  });

  it('已是终态会话早退：同样不触发停直播', async () => {
    const h = build({ phase: 'COMPLETED' });
    await h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1');
    expect(h.browserLiveStop).not.toHaveBeenCalled();
  });

  it('未注入停直播钩子（旧装配顺序）时终态零影响', async () => {
    const h = build();
    h.terminal.setBrowserLiveStopHandler(null);
    await expect(h.terminal.finishExecution(11, 7, 'COMPLETED', 'exec-1')).resolves.toBeUndefined();
  });

  it('stopBrowserLive（会话删除出口）仍透传钩子；抛错被吞不外泄', async () => {
    const h = build();
    h.terminal.stopBrowserLive(11);
    expect(h.browserLiveStop).toHaveBeenCalledTimes(1);
    expect(h.browserLiveStop).toHaveBeenCalledWith(11);

    h.browserLiveStop.mockImplementation(() => { throw new Error('runner gone'); });
    expect(() => h.terminal.stopBrowserLive(11)).not.toThrow();
  });
});
