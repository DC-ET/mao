import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/db.js';
import { AtomicBoolean } from '../harness/atomic-boolean.js';
import { AgentExecutionContext } from '../harness/core/agent-execution-context.js';
import type { AgentEventListener } from '../harness/core/agent-event-listener.js';
import { BackgroundReviewRunner, type BackgroundReviewDeps } from './background-review-runner.js';
import type { Session } from './types.js';

function setup(source = 'feishu') {
  const parent: Session & { activeRunId: string } = {
    id: 42, source, userId: 1, agentId: 8, lastRuntimeUserId: source === 'web' ? 1 : 9,
    workspace: '/ws', executionMode: 'CLOUD', permissionLevel: 'READ_ONLY', modelId: 3,
    status: 'ACTIVE', phase: 'COMPLETED', activeRunId: 'r1', taskEpoch: 5,
  };
  const state = { pending: true, seen: true, recorded: false, failSave: false };
  const db = {
    queryOne: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('SELECT * FROM session')) return parent.activeRunId === params[1] ? { ...parent } : null;
      if (sql.includes('FROM session_activity')) return state.recorded ? { id: 101 } : null;
      if (sql.includes('FROM message_queue')) return { n: 3 };
      if (sql.includes('FROM subagent_result_event r')) return state.pending ? { id: 4 } : null;
      if (sql.includes('seen_at IS NOT NULL')) return state.seen ? { id: 4 } : null;
      throw new Error(sql);
    }),
    execute: vi.fn(async (sql: string, params: unknown[]) => {
      if (!params.includes(parent.activeRunId)) return { affectedRows: 0 };
      if (sql.includes("SET phase='RUNNING'")) parent.phase = 'RUNNING';
      else if (sql.includes("SET phase='COMPLETED'")) parent.phase = 'COMPLETED';
      else parent.phase = String(params[0]);
      return { affectedRows: 1 };
    }),
    transaction: vi.fn(async (work: (tx: Db) => Promise<unknown>) => work(db as unknown as Db)),
    insert: vi.fn(async (table: string, _row: object) => {
      if (state.failSave) throw new Error('write failed');
      if (table === 'session_activity') state.recorded = true;
      return 101;
    }),
  };
  const flag = new AtomicBoolean();
  let current: AtomicBoolean | undefined;
  const agentLoop = {
    getCancelFlag: () => current,
    registerCancelFlag: vi.fn(() => current = flag),
    removeCancelFlag: vi.fn(() => { current = undefined; }),
  };
  const context = new AgentExecutionContext();
  const buildContext = vi.fn(async (sid: number) => {
    Object.assign(context, {
      sessionId: sid, agentId: parent.agentId, userId: parent.userId, runtimeUserId: parent.lastRuntimeUserId,
      workspace: parent.workspace, permissionLevel: parent.permissionLevel, executionMode: parent.executionMode,
      modelConfig: { id: 3 }, preparedRequest: { messages: [] }, cancelFlag: flag,
    });
    context.addUserMessage('不要发布');
    return context;
  });
  const executePrepared = vi.fn(async (ctx: AgentExecutionContext, listener: AgentEventListener) => {
    listener.onRoundStart?.(1);
    ctx.addUsage({ promptTokens: 10, completionTokens: 4, totalTokens: 14 });
    listener.onContentDelta('内部内容');
    listener.onRoundStart?.(2);
    ctx.addUsage({ promptTokens: 12, completionTokens: 3, totalTokens: 15 });
    ctx.backgroundReviewReply = '汇报[^1^]';
    listener.onMessageEnd(ctx.totalUsage);
  });
  const deps = {
    db: db as unknown as Db, agentLoop, runtimeIdentityMode: 'execution', harness: { buildContext, executePrepared },
    budgetService: { checkAdmission: vi.fn().mockResolvedValue(null) },
    localToolSessions: { isConnected: vi.fn().mockResolvedValue(true) },
    routingMcpClient: { closeSession: vi.fn().mockResolvedValue(undefined) },
    onSaved: vi.fn(), enqueueIm: vi.fn().mockResolvedValue(undefined),
    authorizeIm: vi.fn().mockResolvedValue(true), deliverIm: vi.fn().mockResolvedValue(undefined),
  } satisfies BackgroundReviewDeps;
  const runner = new BackgroundReviewRunner(deps);
  return { run: () => runner.run(42, 'r1'), parent, context, db, flag, deps, state, executePrepared, buildContext };
}

describe('BackgroundReviewRunner', () => {
  it.each(['feishu', 'dingtalk', 'weixin'])('%s：沿用原身份与最新历史，先保存，再仅投递一次', async source => {
    const { run, deps, db, context, flag, buildContext, executePrepared } = setup(source);
    expect(await run()).toBe('COMPLETED');
    expect(await run()).toBe('COMPLETED');
    expect(buildContext).toHaveBeenCalledWith(42, expect.anything(), flag, false, 9);
    expect(executePrepared).toHaveBeenCalledOnce();
    expect(context).toMatchObject({ backgroundReview: true, backgroundQueuedCount: 3, preparedRequest: null,
      userId: 1, executionUserId: 9, runtimeUserId: 9, permissionLevel: 'READ_ONLY', workspace: '/ws',
      messages: [{ role: 'user', content: '不要发布' }] });
    expect(deps.budgetService.checkAdmission).toHaveBeenCalledWith({ userId: 9, agentId: 8 });
    expect(db.insert.mock.calls).toEqual([
      ['message', expect.objectContaining({ role: 'ASSISTANT', content: '汇报[^1^]', modelId: 3, tokenCount: 15 })],
      ['session_activity', expect.objectContaining({ summary: 'reply', target: 'r1' })],
    ]);
    expect(deps.deliverIm.mock.calls).toEqual([[{ sessionId: 42, source, runId: 'r1', runtimeUserId: 9, messageId: 101, text: '汇报' }]]);
    expect(deps.enqueueIm).toHaveBeenCalledExactlyOnceWith(deps.db, deps.deliverIm.mock.calls[0][0]);
    expect(deps.enqueueIm.mock.invocationCallOrder[0]).toBeLessThan(db.insert.mock.invocationCallOrder[1]);
    expect(deps.onSaved).toHaveBeenCalledExactlyOnceWith(1, 42, 101, '汇报[^1^]', 'r1');
    expect(db.insert.mock.invocationCallOrder[1]).toBeLessThan(deps.deliverIm.mock.invocationCallOrder[0]);
    expect(db.execute.mock.calls.every(([sql]) => !/unread|active_run_id\s*=\s*NULL|UPDATE subagent_result_event/i.test(sql))).toBe(true);
  });

  it('显式静默只记录内部决定，不发群消息或创建消息', async () => {
    const { run, db, deps, executePrepared } = setup();
    executePrepared.mockImplementationOnce(async ctx => { ctx.backgroundReviewReply = null; });
    expect(await run()).toBe('COMPLETED');
    expect(db.insert.mock.calls).toEqual([['session_activity', expect.objectContaining({ summary: 'silent' })]]);
    expect(deps.enqueueIm).not.toHaveBeenCalled();
    expect(deps.onSaved).not.toHaveBeenCalled();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it('普通会话即使在群工作区也不向 IM 投递，在线 LOCAL 不改执行环境', async () => {
    const { run, parent, deps, context } = setup('web');
    parent.executionMode = 'LOCAL';
    parent.workspace = '/ws/feishu-chat/123';
    expect(await run()).toBe('COMPLETED');
    expect(context.executionMode).toBe('LOCAL');
    expect(deps.localToolSessions.isConnected).toHaveBeenCalledWith(42);
    expect(deps.authorizeIm).not.toHaveBeenCalled();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it.each(['identity', 'owner-mode', 'permission', 'event', 'budget', 'offline', 'child', 'archived'])('前置校验 %s 不通过，不构建上下文', async kind => {
    const { run, parent, deps, state, buildContext } = setup();
    if (kind === 'identity') parent.lastRuntimeUserId = null;
    if (kind === 'owner-mode') Object.assign(deps, { runtimeIdentityMode: 'owner' });
    if (kind === 'permission') deps.authorizeIm.mockResolvedValue(false);
    if (kind === 'event') state.pending = false;
    if (kind === 'budget') deps.budgetService.checkAdmission.mockResolvedValue({ budgetId: 6 });
    if (kind === 'offline') {
      parent.executionMode = 'LOCAL';
      deps.localToolSessions.isConnected.mockResolvedValue(false);
    }
    if (kind === 'child') parent.sessionType = 'SUBAGENT';
    if (kind === 'archived') parent.status = 'ARCHIVED';
    expect(await run()).toBe('FAILED');
    expect(buildContext).not.toHaveBeenCalled();
    expect(deps.agentLoop.getCancelFlag()).toBeUndefined();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it.each(['context', 'execute', 'missing', 'blank', 'unseen', 'save', 'revoked'])('失败 %s 不确认、不推送', async kind => {
    const { run, state, deps, parent, executePrepared, buildContext } = setup();
    if (kind === 'context') buildContext.mockRejectedValueOnce(new Error());
    if (kind === 'execute') executePrepared.mockRejectedValueOnce(new Error());
    if (kind === 'missing') executePrepared.mockResolvedValueOnce(undefined);
    if (kind === 'blank') executePrepared.mockImplementationOnce(async ctx => { ctx.backgroundReviewReply = ' '; });
    if (kind === 'unseen') state.seen = false;
    if (kind === 'save') state.failSave = true;
    if (kind === 'revoked') deps.authorizeIm.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await run()).toBe('FAILED');
    expect(parent.phase).toBe('FAILED');
    expect(state.recorded).toBe(false);
    expect(deps.agentLoop.getCancelFlag()).toBeUndefined();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it('构建期间取消时释放 MCP 和取消标志，不进入模型', async () => {
    const { run, deps, executePrepared, buildContext, flag, context, parent } = setup();
    buildContext.mockImplementationOnce(async () => { flag.set(true); return context; });
    expect(await run()).toBe('CANCELLED');
    expect(executePrepared).not.toHaveBeenCalled();
    expect(deps.routingMcpClient.closeSession).toHaveBeenCalledWith(42);
    expect(parent.phase).toBe('CANCELLED');
    expect(deps.agentLoop.getCancelFlag()).toBeUndefined();
  });

  it.each(['stop', 'expired', 'epoch'])('模型结束前 %s 不可写回或投递', async kind => {
    const { run, parent, db, executePrepared, flag, deps } = setup();
    executePrepared.mockImplementationOnce(async ctx => {
      ctx.backgroundReviewReply = '不能发送';
      if (kind === 'stop') flag.set(true);
      if (kind === 'expired') parent.activeRunId = 'r2';
      if (kind === 'epoch') parent.taskEpoch = 6;
    });
    expect(await run()).toBe('CANCELLED');
    expect(db.insert).not.toHaveBeenCalled();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it('旧执行权不改相位、不覆盖已有取消标志', async () => {
    const { run, parent, db, deps, buildContext } = setup();
    parent.activeRunId = 'other';
    expect(await run()).toBe('CANCELLED');
    expect(deps.agentLoop.registerCancelFlag).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(buildContext).not.toHaveBeenCalled();
  });

  it('模型或权限在构建时改变，不能使用变更后的上下文执行', async () => {
    const { run, parent, executePrepared, buildContext, context } = setup();
    buildContext.mockImplementationOnce(async () => {
      parent.permissionLevel = 'FULL';
      return context;
    });
    expect(await run()).toBe('CANCELLED');
    expect(executePrepared).not.toHaveBeenCalled();
  });

  it('写待投递失败时不确认、不广播、不投递', async () => {
    const { run, deps, state } = setup();
    deps.enqueueIm.mockRejectedValueOnce(new Error('outbox unavailable'));
    expect(await run()).toBe('FAILED');
    expect(state.recorded).toBe(false);
    expect(deps.onSaved).not.toHaveBeenCalled();
    expect(deps.deliverIm).not.toHaveBeenCalled();
  });

  it('投递异常不让调度器重跑已持久化的决定', async () => {
    const { run, deps, executePrepared } = setup();
    deps.deliverIm.mockRejectedValueOnce(new Error('offline'));
    expect(await run()).toBe('COMPLETED');
    expect(await run()).toBe('COMPLETED');
    expect(executePrepared).toHaveBeenCalledOnce();
    expect(deps.deliverIm).toHaveBeenCalledOnce();
  });
});
