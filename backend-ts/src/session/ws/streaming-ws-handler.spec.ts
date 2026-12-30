import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import { StreamingWsHandler, createScheduledLiveExecution, type WsHandlerDeps } from './streaming-ws-handler.js';
import type { WsEvent } from './ws-event.js';
import type { Session } from '../../domain/types.js';
import type { WsSocket } from './streaming-ws-registry.js';
import { StreamingWsRegistry, WS_OPEN } from './streaming-ws-registry.js';
import { CompactionSignalBus } from '../../harness/core/compaction-signal-bus.js';
import { ApprovalRegistry } from '../../harness/approval/approval-registry.js';

class CapturingExecutor {
  readonly tasks: Array<() => void | Promise<void>> = [];
  submit(fn: () => void | Promise<void>): unknown {
    this.tasks.push(fn);
    return fn;
  }
  async runAll(): Promise<void> {
    while (this.tasks.length > 0) {
      const fn = this.tasks.shift()!;
      await fn();
    }
  }
}

function session(mode: string, phase: string): Session {
  return {
    id: 11, userId: 7, agentId: 5, executionMode: mode, phase,
    permissionLevel: 'READ_ONLY', status: 'ACTIVE',
  };
}

function message(id: number, role: string) {
  return { id, sessionId: 11, role, content: 'content' };
}

describe('StreamingWsHandler', () => {
  const executor = new CapturingExecutor();
  const registry = {
    isConnectionAuthorized: vi.fn(() => true), sendToConnection: vi.fn(),
    closeConnection: vi.fn((socket: WsSocket, reason: string) => socket.close(1003, reason)),
    getUserId: vi.fn(), send: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(),
    register: vi.fn(), unregister: vi.fn(), hasLocalClientConnection: vi.fn(),
    sendToLocalClients: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })), sendToDevice: vi.fn(() => ({ targetCount: 0, successCount: 0, failureCount: 0 })), hasDeviceConnection: vi.fn(() => false), getDeviceExecutorSocket: vi.fn(() => null), getDeviceId: vi.fn(() => null), getDeviceInfo: vi.fn(() => null), getDevice: vi.fn(() => null), getOnlineDeviceIds: vi.fn(() => []), getActiveToolCalls: vi.fn(() => []), clearActiveToolCalls: vi.fn(),
    sendToDeviceFamily: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    isSessionThinking: vi.fn(() => false), setSessionThinking: vi.fn(),
    getSessionExecution: vi.fn(() => undefined), setSessionExecution: vi.fn(), clearSessionExecution: vi.fn(),
    getClientType: vi.fn(() => 'browser'), isConnectionAutoApprove: vi.fn(() => false), updateDeviceName: vi.fn(), bindEmbedSession: vi.fn(), unbindEmbedSession: vi.fn(),
    getEmbedSessionsForConnection: vi.fn(() => []), getEmbedSessionConnection: vi.fn(() => null),
    getEmbedSessionBinding: vi.fn(() => null),
  };
  const titleService = { scheduleForFirstUserMessage: vi.fn() };
  const harnessService = { prepareMessage: vi.fn(), executeFromEvent: vi.fn(), executePrepared: vi.fn(), executeSideFirstMessage: vi.fn(), forkParentMessages: vi.fn(), requestCompaction: vi.fn(async () => true) };
  const sessionService = {
    getSession: vi.fn(), saveMessage: vi.fn(), updatePhase: vi.fn(), markPhaseIfIn: vi.fn(async () => true), updateField: vi.fn(),
    updateModelId: vi.fn(), assertModelSelectableForAgent: vi.fn(async () => {}), getMessages: vi.fn(), editMessageAndTruncate: vi.fn(), save: vi.fn(),
    findOwnedMessage: vi.fn(async () => null),
    listSubagentSessions: vi.fn(async () => []),
    cleanupIncompleteTail: vi.fn(async () => 0), updateContextTokens: vi.fn(),
    getLastUserMessage: vi.fn(async () => message(3, 'USER')),
    deleteMessageById: vi.fn(async () => undefined),
    claimTargetDevice: vi.fn(async () => null),
    updateLocalSkillsDir: vi.fn(),
  };
  const taskTerminalService = { finishExecution: vi.fn() };
  const onScheduledTaskQueueConsumed = vi.fn(async () => undefined);
  const userAgentModelService = { resolveForUser: vi.fn(async () => null) };
  const messageQueueService = {
    listPending: vi.fn(async () => []), enqueue: vi.fn(), dequeue: vi.fn(), getById: vi.fn(), takeById: vi.fn(async () => null),
    delete: vi.fn(), moveToIndex: vi.fn(), enqueueHead: vi.fn(async () => undefined),
  };
  const localToolSessionRegistry = {
    setTargetForSession: vi.fn(), resolveTarget: vi.fn(async () => null), isConnected: vi.fn(), failAllForSession: vi.fn(), failAllForUser: vi.fn(), failAllForDevice: vi.fn(), failAllForSocket: vi.fn(),
    completeToolRequest: vi.fn(), completeToolRequestError: vi.fn(), ackToolRequest: vi.fn(() => false),
  };
  const localFileFetchService = { handleChunk: vi.fn() };
  const localDeliveryFetchService = { handleResult: vi.fn() };
  const remoteFileProxyService = { complete: vi.fn(), failAllForSocket: vi.fn() };
  const embedPageToolRegistry = {
    request: vi.fn(), complete: vi.fn(() => true), failSession: vi.fn(), isEmbedSession: vi.fn(() => false),
    hasBoundConnection: vi.fn(() => false), pendingCount: vi.fn(() => 0),
  };
  const askUserQuestionsRegistry = {
    failAllForSession: vi.fn(), getPendingForSession: vi.fn(() => []), complete: vi.fn(),
  };
  const treeSignalPublisher = { publishIfSideTask: vi.fn(), publishForSession: vi.fn() };
  const approvalRegistry = {
    unregister: vi.fn(() => ({ removed: true, hint: null })),
    has: vi.fn(() => true),
    getPendingForSession: vi.fn(() => []),
  };
  const activityService = { record: vi.fn() };
  const activityHeartbeat = { touch: vi.fn(), clear: vi.fn() };
  const sessionTodoMapper = { deleteBySessionId: vi.fn(), selectBySessionId: vi.fn(async () => []) };
  const agentLoop = {
    registerCancelFlag: vi.fn(() => { let v = false; return { get: () => v, set: (n: boolean) => { v = n; } }; }),
    removeCancelFlag: vi.fn(), requestCancel: vi.fn(),
    getCancelFlag: vi.fn((): { get(): boolean; set(v: boolean): void } | undefined => undefined),
  };
  const shellSessionManager = { closeByConversation: vi.fn() };
  const skillSyncService = { syncToSession: vi.fn(), getRemovedSkillNames: vi.fn(() => []), recordLocalSyncDispatched: vi.fn(), takeLocalSyncDispatchedAt: vi.fn(() => null) };
  const localSkillRegistry = { report: vi.fn(), clear: vi.fn() };
  const localAgentsMdRegistry = { report: vi.fn(), clear: vi.fn() };
  const mcpSyncService = {
    loadAgentServers: vi.fn(async () => []), buildSyncPayload: vi.fn(() => ({})),
    clearSession: vi.fn(), clearLocalSession: vi.fn(), resolveServerIdByName: vi.fn(), recordReport: vi.fn(),
  };
  const mcpClientManager = { closeSession: vi.fn() };
  const compactionSignalBus = new CompactionSignalBus();
  const agentMapper = { selectById: vi.fn(async () => ({ id: 5, name: 'Coder' })) };
  const llmModelMapper = { selectById: vi.fn(), selectDefault: vi.fn() };
  const authMetadata = { userId: 7, expiresAt: Date.now() + 60_000 };
  const jwtService = { getAccessTokenMetadata: vi.fn<typeof import('../../crypto/jwt.service.js').JwtService.prototype.getAccessTokenMetadata>() };
  const ws: WsSocket = { id: 'ws-1', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };

  const deviceRegistry = {
    upsertFromAuth: vi.fn(async (_input: unknown): Promise<string | null> => null),
    touchLastSeen: vi.fn(async () => undefined),
  };
  const handler = new StreamingWsHandler({
    registry, titleService, harnessService, sessionService, taskTerminalService, messageQueueService, userAgentModelService,
    onScheduledTaskQueueConsumed, deviceRegistry,
    localToolSessionRegistry, localFileFetchService, localDeliveryFetchService, remoteFileProxyService, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry, activityService,
    activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
    localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper,
    llmModelMapper, jwtService, agentExecutor: (fn) => executor.submit(fn), mcpSyncTimeoutSeconds: 60,
    compactionSignalBus,
  } as unknown as WsHandlerDeps);

  describe('REST 入口 sendSessionMessage / completeAskUserQuestions', () => {
    it('sendSessionMessage 成功：落库 USER 消息、广播 user_message_saved、推进 RUNNING、无 WS 错误帧', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'IDLE'), id: 41 });
      sessionService.saveMessage.mockResolvedValueOnce(message(99, 'USER'));
      harnessService.prepareMessage.mockResolvedValueOnce('exec-rest-1');
      const result = await handler.sendSessionMessage({
        userId: 7, sessionId: 41, data: { content: 'hello' }, clearTodos: true,
      });
      expect(result).toMatchObject({ ok: true, sessionId: 41, messageId: 99, queued: false });
      expect(sessionService.saveMessage).toHaveBeenCalled();
      expect(sessionService.markPhaseIfIn).toHaveBeenCalledWith(41, 'RUNNING', ['IDLE']);
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'user_message_saved', sessionId: 41,
      }));
      expect(registry.send.mock.calls.some(([, ev]) => (ev as { type?: string }).type === 'error')).toBe(false);
    });

    it('sendSessionMessage 忙且无 dispatch 队列时返回 SESSION_ALREADY_RUNNING，不广播任何错误帧', async () => {
      vi.clearAllMocks();
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'RUNNING'), id: 42 });
      const result = await handler.sendSessionMessage({
        userId: 7, sessionId: 42, data: { content: 'hello' }, clearTodos: true,
      });
      expect(result).toMatchObject({ ok: false, code: 'SESSION_ALREADY_RUNNING' });
      expect(registry.send).not.toHaveBeenCalled();
    });

    it('sendSessionMessage LOCAL 未绑定历史会话直接拒绝（即使 isConnected 为真也不放行）', async () => {
      vi.clearAllMocks();
      sessionService.getSession.mockResolvedValueOnce({ ...session('LOCAL', 'IDLE'), id: 45, targetDeviceId: null });
      localToolSessionRegistry.resolveTarget.mockResolvedValueOnce({ userId: 7, deviceId: null });
      const result = await handler.sendSessionMessage({
        userId: 7, sessionId: 45, data: { content: 'hello' }, clearTodos: true,
      });
      expect(result).toMatchObject({ ok: false, code: 'PARAM_INVALID' });
      expect((result as { message?: string }).message).toContain('未登记执行端');
      expect(localToolSessionRegistry.isConnected).not.toHaveBeenCalled();
      expect(registry.send).not.toHaveBeenCalled();
    });

    it('sendSessionMessage LOCAL 绑定设备离线拒绝，在线成功且省略 extra 不覆盖已有上报', async () => {
      vi.clearAllMocks();
      sessionService.getSession.mockResolvedValueOnce({
        ...session('LOCAL', 'IDLE'), id: 43, targetDeviceId: 'dev-a',
      });
      localToolSessionRegistry.resolveTarget.mockResolvedValueOnce({ userId: 7, deviceId: 'dev-a' });
      registry.hasDeviceConnection.mockReturnValueOnce(false);
      const offline = await handler.sendSessionMessage({
        userId: 7, sessionId: 43, data: { content: 'hello' }, clearTodos: true,
      });
      expect(offline).toMatchObject({ ok: false, code: 'PARAM_INVALID' });
      expect((offline as { message?: string }).message).toContain('本地执行端未连接');
      expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(43, 7, 'dev-a');
      expect(registry.send).not.toHaveBeenCalled();

      vi.clearAllMocks();
      sessionService.getSession.mockResolvedValueOnce({
        ...session('LOCAL', 'IDLE'), id: 44, targetDeviceId: 'dev-b',
      });
      localToolSessionRegistry.resolveTarget.mockResolvedValueOnce({ userId: 7, deviceId: 'dev-b' });
      registry.hasDeviceConnection.mockReturnValueOnce(true);
      sessionService.saveMessage.mockResolvedValueOnce(message(100, 'USER'));
      harnessService.prepareMessage.mockResolvedValueOnce('exec-local');
      const online = await handler.sendSessionMessage({
        userId: 7, sessionId: 44, data: { content: 'hello' }, clearTodos: true,
      });
      expect(online).toMatchObject({ ok: true, sessionId: 44, messageId: 100, queued: false });
      expect(localSkillRegistry.report).not.toHaveBeenCalled();
      expect(localAgentsMdRegistry.report).not.toHaveBeenCalled();
    });

    it('completeAskUserQuestions 成功广播取消/状态/列表并推树信号；not_pending 静默', async () => {
      vi.clearAllMocks();
      askUserQuestionsRegistry.complete.mockReturnValueOnce(true);
      const outcome = await handler.completeAskUserQuestions(46, 'q1', [{ id: 'a' }], 7);
      expect(outcome).toBe('answered');
      expect(askUserQuestionsRegistry.complete).toHaveBeenCalledWith(46, 'q1', JSON.stringify({ answers: [{ id: 'a' }] }));
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'ask_user_questions_cancelled', sessionId: 46, data: { requestId: 'q1' },
      }));
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'session_status', sessionId: 46 }));
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'session_list_update', sessionId: 46 }));
      expect(treeSignalPublisher.publishForSession).toHaveBeenCalledWith(46);

      vi.clearAllMocks();
      askUserQuestionsRegistry.complete.mockReturnValueOnce(false);
      expect(await handler.completeAskUserQuestions(46, 'q-missing', [], 7)).toBe('not_pending');
      expect(registry.send).not.toHaveBeenCalled();
      expect(treeSignalPublisher.publishForSession).not.toHaveBeenCalled();
    });
  });

describe('队列刷新入口 refreshQueue（技术方案 2026-12-15 §5）', () => {
  it('推送完整快照；失败只记日志不外抛', async () => {
    await handler.refreshQueue(11, 7);
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'queue_updated', sessionId: 11 }));

    messageQueueService.listPending.mockRejectedValueOnce(new Error('db down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(handler.refreshQueue(11, 7)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sessionId=11'));
    } finally { warn.mockRestore(); }
  });

  it('并发刷新同一会话按提交顺序执行，不并发写快照', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    messageQueueService.listPending.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [];
    });
    await Promise.all([handler.refreshQueue(11, 7), handler.refreshQueue(11, 7)]);
    expect(maxInFlight).toBe(1);
  });
});

  describe('后台子代理会话调度', () => {
    const snapshot = { sessionId: 11, revision: 37, mainState: 'IDLE', activeChildren: 2,
      unhandledResults: 0, queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 1, canSendNow: true, canStopTask: true };
    const row = { id: 23, status: 'PENDING', sessionId: 11, userId: 7, content: '旧任务', scheduledTaskId: 8 };
    function setup(side?: Session) {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
      sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      const dispatch = {
        tryStart: vi.fn(async (_sid: number, kind: string): Promise<string | null> => kind === 'AUTO_DRAIN' ? null : 'r1'),
        isReserved: vi.fn(async () => false),
        finish: vi.fn(async (_sid: number, _runId: string, _outcome: string) => undefined), canAutoDrain: vi.fn(async () => false),
        snapshot: vi.fn(async (): Promise<Record<string, unknown>> => snapshot),
      };
      const queue = { ...messageQueueService, listPending: vi.fn(async () => [row]), getById: vi.fn(async () => row),
        dequeue: vi.fn(async () => row), takeById: vi.fn(async () => ({ ...row, status: 'CLAIMED' })), delete: vi.fn(async () => true), restore: vi.fn(),
        saveClaimedMessage: vi.fn(async () => ({ id: 99 })), startClaimedMessage: vi.fn(async () => undefined) };
      const manager = { cancelAllForParent: vi.fn(), cancelForChild: vi.fn(async () => true) };
      const agentExecutor = vi.fn((fn: () => Promise<void>) => executor.submit(fn));
      const h = new StreamingWsHandler({
        registry, titleService, harnessService,
        sessionService: side ? { ...sessionService, updatePhase: async (_id: number, phase: string) => { side.phase = phase; } } : sessionService,
        taskTerminalService: side ? { finishExecution: async (_id: number, _uid: number, phase: string) => { side.phase = phase; } } : taskTerminalService,
        messageQueueService: queue,
        localToolSessionRegistry, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry,
        activityService, activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
        localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper, llmModelMapper,
        jwtService, agentExecutor, onScheduledTaskQueueConsumed, dispatch, backgroundSubagentManager: manager,
      } as unknown as WsHandlerDeps);
      const send = (type: string, data = {}) => h.handleTextMessage(ws, JSON.stringify({ type, sessionId: 11, data }));
      return { h, dispatch, queue, send, manager, agentExecutor };
    }

    function setupSide(phase = 'IDLE') {
      const side: Session = { ...session('CLOUD', phase), id: 13, sessionType: 'SIDE_TASK' };
      const ctx = setup(side);
      const { h, dispatch, queue } = ctx;
      queue.listPending.mockResolvedValue([]);
      sessionService.save.mockImplementationOnce(async (s: Session) => { s.id = 13; });
      sessionService.getSession.mockImplementation(async (id: number) => id === 13 ? side : session('CLOUD', 'IDLE'));
      // 模拟协调器的 notify 回调；只有执行权已归还且相位已收尾，快照才会空闲。
      let reserved = false;
      let revision = 0;
      dispatch.snapshot.mockImplementation(async () => {
        const busy = reserved || side.phase === 'RUNNING';
        return { ...snapshot, sessionId: 13, revision: ++revision, activeChildren: 0, queuedCount: 0,
          mainState: busy ? 'RUNNING' : 'IDLE', canSendNow: !busy, canStopTask: busy, queuePausedReason: null };
      });
      dispatch.tryStart.mockImplementation(async sid => {
        if (reserved) return null;
        reserved = true;
        await h.broadcastDispatch(sid);
        return 'side-run';
      });
      dispatch.finish.mockImplementation(async (sid, runId) => {
        if (runId === 'side-run') reserved = false;
        await h.broadcastDispatch(sid);
      });
      const create = () => ctx.send('create_side_session', { content: '首问', contextMode: 'fork' });
      const sendSide = (type: string, data = {}) => h.handleTextMessage(ws, JSON.stringify({ type, sessionId: 13, sideSessionId: 13, data }));
      const lastDispatch = () => registry.send.mock.calls.map(([, e]) => e as WsEvent)
        .filter(e => e.sessionId === 13 && e.type === 'session_dispatch_updated').at(-1)?.data;
      return { ...ctx, create, sendSide, lastDispatch };
    }

    it.each(['COMPLETED', 'FAILED'])('边路从 %s 重试时预约，执行中订阅后仍收到最终空闲快照', async phase => {
      const { sendSide, lastDispatch, dispatch, h } = setupSide(phase);
      harnessService.executeFromEvent.mockImplementationOnce(async () => { await sendSide('subscribe'); });
      await sendSide('retry_execution');
      expect(dispatch.tryStart).toHaveBeenCalledExactlyOnceWith(13, 'FRESH_USER');
      expect(lastDispatch()).toMatchObject({ mainState: 'RUNNING', canSendNow: false });
      await executor.runAll();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'COMPLETED');
      expect(lastDispatch()).toMatchObject({ mainState: 'IDLE', canSendNow: true, revision: 3 });
      expect(h.hasExecutionClaim(13)).toBe(false);
      expect(sessionService.saveMessage).not.toHaveBeenCalled();
    });

    it('边路恢复失败时通知调度器挂起，不接力队列', async () => {
      const { sendSide, dispatch, queue } = setupSide('COMPLETED');
      harnessService.executeFromEvent.mockRejectedValueOnce(new Error('failed'));
      await sendSide('retry_execution');
      await executor.runAll();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'FAILED');
      expect(queue.listPending).not.toHaveBeenCalled();
    });

    it('边路重试调度被拒不执行，也不释放其他执行权', async () => {
      const { sendSide, dispatch, h } = setupSide('COMPLETED');
      dispatch.tryStart.mockResolvedValueOnce(null);
      await sendSide('retry_execution');
      expect(executor.tasks).toHaveLength(0);
      expect(dispatch.finish).not.toHaveBeenCalled();
      expect(h.hasExecutionClaim(13)).toBe(false);
    });

    it('校准调度只读本人快照，不重新订阅', async () => {
      const { send, dispatch } = setup();
      await send('refresh_dispatch');
      expect(dispatch.snapshot).toHaveBeenCalledExactlyOnceWith(11);
      expect(registry.send).toHaveBeenCalledWith(7, { type: 'session_dispatch_updated', sessionId: 11, data: snapshot });
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'IDLE'), userId: 8 });
      await send('refresh_dispatch');
      expect(dispatch.snapshot).toHaveBeenCalledTimes(1);
      expect(registry.subscribe).not.toHaveBeenCalled();
    });

    it('边路首轮运行中订阅，空队列完成后推送新版 IDLE，下一条消息直接启动', async () => {
      const { h, create, sendSide, lastDispatch, dispatch, queue } = setupSide();
      harnessService.executeSideFirstMessage.mockImplementationOnce(() => sendSide('subscribe'));
      await create();
      expect(dispatch.tryStart).toHaveBeenCalledExactlyOnceWith(13, 'FRESH_USER');
      expect(lastDispatch()).toMatchObject({ mainState: 'RUNNING', canSendNow: false });
      await executor.runAll();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'COMPLETED');
      expect(lastDispatch()).toMatchObject({ mainState: 'IDLE', canSendNow: true, revision: 3 });
      expect(h.hasExecutionClaim(13)).toBe(false);
      await sendSide('send_message', { content: '追问', eventId: 'next' });
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(executor.tasks).toHaveLength(1);
      await executor.runAll();
      expect(harnessService.executeFromEvent).toHaveBeenCalled();
    });

    it.each(['cancel', 'cancel_side_task'])('边路 Fork 期间 %s 不提前交还执行权，取消后不再执行', async type => {
      const { h, create, sendSide, lastDispatch, dispatch } = setupSide();
      harnessService.forkParentMessages.mockImplementationOnce(async () => {
        await sendSide(type);
        expect(dispatch.finish).not.toHaveBeenCalled();
        expect(lastDispatch()).toMatchObject({ mainState: 'RUNNING' });
      });
      await create();
      await executor.runAll();
      expect(harnessService.executeSideFirstMessage).not.toHaveBeenCalled();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'CANCELLED');
      expect(h.hasExecutionClaim(13)).toBe(false);
      expect(lastDispatch()).toMatchObject({ mainState: 'IDLE', canSendNow: true });
    });

    it('边路首轮执行中停止，退出后才释放预约，不接力队列', async () => {
      const { create, sendSide, lastDispatch, dispatch, queue } = setupSide();
      let duringCancel: unknown;
      harnessService.executeSideFirstMessage.mockImplementationOnce(async () => {
        await sendSide('cancel');
        duringCancel = lastDispatch();
      });
      await create();
      await executor.runAll();
      expect(duringCancel).toMatchObject({ mainState: 'RUNNING', canSendNow: false });
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'CANCELLED');
      expect(queue.listPending).not.toHaveBeenCalled();
      expect(lastDispatch()).toMatchObject({ mainState: 'IDLE', canSendNow: true });
    });

    it('边路预约失败时拒绝创建，不启动或释放其他执行', async () => {
      const { h, send, dispatch } = setup();
      sessionService.save.mockImplementationOnce(async (s: Session) => { s.id = 13; });
      dispatch.tryStart.mockResolvedValueOnce(null);
      await send('create_side_session', { content: '首问' });
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'error', sessionId: 11, data: expect.objectContaining({ code: 'side_session_rejected' }),
      }));
      expect(sessionService.saveMessage).not.toHaveBeenCalled();
      expect(h.hasExecutionClaim(13)).toBe(false);
      expect(dispatch.finish).not.toHaveBeenCalled();
    });

    it.each(['执行失败', '执行池拒绝', 'Fork 失败'])('边路首轮%s 时归还执行权并恢复可发送', async reason => {
      const { h, create, lastDispatch, dispatch, agentExecutor } = setupSide();
      const error = new Error(reason);
      if (reason === '执行池拒绝') agentExecutor.mockImplementationOnce(() => { throw error; });
      else if (reason === 'Fork 失败') harnessService.forkParentMessages.mockRejectedValueOnce(error);
      else harnessService.executeSideFirstMessage.mockRejectedValueOnce(error);
      await create();
      await executor.runAll();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(13, 'side-run', 'FAILED');
      expect(h.hasExecutionClaim(13)).toBe(false);
      expect(lastDispatch()).toMatchObject({ mainState: 'IDLE', canSendNow: true });
    });

    it('订阅校准和队列变更都推送快照；跨用户订阅不得获取快照', async () => {
      const { send, dispatch } = setup();
      await send('subscribe');
      await send('enqueue_message', { content: 'next' });
      expect(dispatch.snapshot).toHaveBeenCalledTimes(2);
      expect(registry.send).toHaveBeenCalledWith(7, { type: 'session_dispatch_updated', sessionId: 11, data: snapshot });
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'IDLE'), userId: 8 });
      await send('subscribe');
      expect(dispatch.snapshot).toHaveBeenCalledTimes(2);
    });

    it('新输入直达，收尾后 AUTO_DRAIN 被拒，旧定时项不动', async () => {
      const { send, dispatch, queue } = setup();
      await send('send_message', { content: '不要发布', eventId: 'user' });
      expect(dispatch.finish).not.toHaveBeenCalled();
      await executor.runAll();
      expect(dispatch.tryStart.mock.calls).toEqual([[11, 'FRESH_USER'], [11, 'AUTO_DRAIN']]);
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'r1', 'COMPLETED');
      expect(queue.dequeue).not.toHaveBeenCalled();
      expect(onScheduledTaskQueueConsumed).not.toHaveBeenCalled();
      expect(sessionService.saveMessage).toHaveBeenCalledTimes(1);
    });

    it('抢占失败按忙入队，不能从客户端注入内部占位、来源或回滚 ID', async () => {
      const { send, dispatch, queue } = setup();
      dispatch.tryStart.mockResolvedValue(null);
      await send('send_message', { content: '排队', images: ['x'], executionClaimHeld: true, replaceExecution: true,
        autoSavedMessageId: 100, kind: 'MANUAL_PROMOTE', runId: 'fake' });
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'FRESH_USER');
      expect(queue.enqueue).toHaveBeenCalledWith(11, 7, '排队', '["x"]');
      expect(sessionService.saveMessage).not.toHaveBeenCalled();
      expect(sessionService.deleteMessageById).not.toHaveBeenCalled();
      expect(dispatch.finish).not.toHaveBeenCalled();
    });

    it('空平台队列和查询失败不绕过 IM 接力门槛', async () => {
      const { h, dispatch, queue } = setup();
      queue.listPending.mockResolvedValue([]);
      const relay = vi.fn();
      h.registerImQueueDrainHandler(relay);
      await h.autoConsumeQueue(11, 7);
      dispatch.canAutoDrain.mockRejectedValueOnce(new Error('db'));
      await h.autoConsumeQueue(11, 7);
      expect(relay).not.toHaveBeenCalled();
      dispatch.canAutoDrain.mockResolvedValue(true);
      await h.autoConsumeQueue(11, 7);
      expect(relay).toHaveBeenCalledExactlyOnceWith(11);
    });

    it('空闲显式整体停止也取消子任务，普通空闲 cancel 不清后台', async () => {
      const { send, manager, dispatch, queue } = setup();
      await send('cancel');
      expect(manager.cancelAllForParent).not.toHaveBeenCalled();
      await send('cancel', { stopTask: true });
      expect(manager.cancelAllForParent).toHaveBeenCalledExactlyOnceWith(11);
      expect(dispatch.snapshot).toHaveBeenCalledWith(11);
      expect(dispatch.tryStart).not.toHaveBeenCalled();
      expect(queue.dequeue).not.toHaveBeenCalled();
    });

    it('尚无 flag 的子任务按已鉴权的父子关系持久取消，不整体停止或伪造终态', async () => {
      const { send, manager, dispatch } = setup();
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'IDLE'), sessionType: 'SUBAGENT', parentSessionId: 10 });
      await send('cancel', { parentSessionId: 999, stopTask: true });
      expect(manager.cancelForChild).toHaveBeenCalledExactlyOnceWith(10, 11);
      expect(manager.cancelAllForParent).not.toHaveBeenCalled();
      expect(taskTerminalService.finishExecution).not.toHaveBeenCalled();
      expect(agentLoop.requestCancel).not.toHaveBeenCalled();
      expect(dispatch.snapshot).toHaveBeenCalledWith(10);
    });

    it('子任务已结束或尝试已变更，不能误报取消或中断新尝试', async () => {
      const { send, manager } = setup();
      sessionService.getSession.mockResolvedValueOnce({ ...session('CLOUD', 'RUNNING'), sessionType: 'SUBAGENT', parentSessionId: 10 });
      manager.cancelForChild.mockResolvedValueOnce(false);
      agentLoop.getCancelFlag.mockReturnValueOnce(agentLoop.registerCancelFlag());
      await send('cancel');
      expect(manager.cancelForChild).toHaveBeenCalledExactlyOnceWith(10, 11);
      expect(agentLoop.requestCancel).not.toHaveBeenCalled();
      expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'cancelled' }));
      expect(taskTerminalService.finishExecution).not.toHaveBeenCalled();
    });

    it('唤醒占位无 WS 簿记，插队打断迟注册的 flag，等待释放事务，不让接力抢先', async () => {
      vi.useFakeTimers();
      try {
        const { h, send, manager, dispatch, queue } = setup();
        dispatch.isReserved.mockResolvedValue(true);
        await send('insert_message', { queueId: 23 });
        const promotion = executor.tasks.shift()!();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.isPromotionPending(11)).toBe(true);
        expect(dispatch.isReserved).toHaveBeenCalledWith(11);
        expect(agentLoop.requestCancel).not.toHaveBeenCalled();
        agentLoop.getCancelFlag.mockReturnValueOnce(agentLoop.registerCancelFlag());
        await vi.advanceTimersByTimeAsync(300);
        await h.autoConsumeQueue(11, 7);
        expect(agentLoop.requestCancel).toHaveBeenCalledExactlyOnceWith(11, 'USER');
        expect(manager.cancelAllForParent).not.toHaveBeenCalled();
        expect(dispatch.tryStart).not.toHaveBeenCalled();
        expect(queue.delete).not.toHaveBeenCalled();
        dispatch.isReserved.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(100);
        await promotion;
        expect(h.isPromotionPending(11)).toBe(false);
        expect(dispatch.tryStart).toHaveBeenCalledExactlyOnceWith(11, 'MANUAL_PROMOTE');
        expect(queue.saveClaimedMessage).toHaveBeenCalledExactlyOnceWith(11, 23, 'r1', '旧任务');
        expect(sessionService.saveMessage).not.toHaveBeenCalled();
        expect(queue.startClaimedMessage).not.toHaveBeenCalled();
        await executor.runAll();
        expect(queue.startClaimedMessage).toHaveBeenCalledExactlyOnceWith(11, 'r1');
        expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'queue_message_consumed' }));
        expect(queue.startClaimedMessage.mock.invocationCallOrder[0]).toBeLessThan(harnessService.executeFromEvent.mock.invocationCallOrder[0]);
      } finally { vi.useRealTimers(); }
    });

    it('手动发送用锁内最新正文：预读之后提交的追加段不会漏', async () => {
      const { h, send, queue } = setup();
      queue.getById.mockResolvedValue({ ...row, content: '旧任务' });
      queue.takeById.mockResolvedValue({ ...row, status: 'CLAIMED', content: '旧任务\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n追加段' });
      await send('insert_message', { queueId: 23 });
      await executor.runAll();
      expect(queue.takeById).toHaveBeenCalledWith(11, 23, 'r1');
      // 交给 Agent 的正文必须来自认领时读到的同一行，不能用预读快照
      expect(queue.saveClaimedMessage).toHaveBeenCalledWith(11, 23, 'r1', '旧任务\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n追加段');
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'queue_message_consumed',
        data: expect.objectContaining({ content: '旧任务\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n追加段' }),
      }));
      expect(queue.delete).not.toHaveBeenCalled();
      expect(h.isPromotionPending(11)).toBe(false);
    });

    it('interruptQueued 消费插队项：manual 认领并启动执行', async () => {
      const { h, dispatch, queue } = setup();
      queue.getById.mockResolvedValue({ ...row, signalInterrupt: 1 });
      queue.takeById.mockResolvedValue({ ...row, status: 'CLAIMED', signalInterrupt: 1 });
      h.interruptQueued(11, 7, 23);
      await executor.runAll();
      expect(dispatch.tryStart).toHaveBeenCalledWith(11, 'MANUAL_PROMOTE');
      expect(queue.takeById).toHaveBeenCalledWith(11, 23, 'r1');
      expect(queue.saveClaimedMessage).toHaveBeenCalledWith(11, 23, 'r1', '旧任务');
      expect(h.hasExecutionClaim(11)).toBe(false);
      expect(h.isPromotionPending(11)).toBe(false);
    });

    it('interruptQueued 前置校验 signalInterrupt=1：普通队列行不打断不消费', async () => {
      const { h, queue } = setup();
      queue.getById.mockResolvedValue({ ...row, signalInterrupt: 0 });
      h.interruptQueued(11, 7, 23);
      await executor.runAll();
      expect(queue.takeById).not.toHaveBeenCalled();
      expect(queue.listPending).toHaveBeenCalled();
      expect(h.isPromotionPending(11)).toBe(false);
    });

    it('interruptQueued 同步置抑制：并发第二次直接返回不重复提交', () => {
      const { h } = setup();
      h.interruptQueued(11, 7, 23);
      h.interruptQueued(11, 7, 24);
      expect(executor.tasks).toHaveLength(1);
      expect(h.isPromotionPending(11)).toBe(true);
    });

    it('interruptQueued 打断原因记为 SIGNAL（不写用户主动停止）', async () => {
      vi.useFakeTimers();
      try {
        const { h, dispatch, queue } = setup();
        queue.getById.mockResolvedValue({ ...row, signalInterrupt: 1 });
        dispatch.isReserved.mockResolvedValue(true);
        h.interruptQueued(11, 7, 23);
        const promotion = executor.tasks.shift()!();
        await vi.advanceTimersByTimeAsync(0);
        agentLoop.getCancelFlag.mockReturnValueOnce(agentLoop.registerCancelFlag());
        await vi.advanceTimersByTimeAsync(300);
        expect(agentLoop.requestCancel).toHaveBeenCalledExactlyOnceWith(11, 'SIGNAL');
        dispatch.isReserved.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(100);
        await promotion;
        expect(queue.takeById).toHaveBeenCalledWith(11, 23, 'r1');
      } finally { vi.useRealTimers(); }
    });

    it('interruptQueued 消费最早的插队项：后到触发不越过仍在队首的先前插队项', async () => {
      const { h, queue } = setup();
      const first = { ...row, id: 23, signalInterrupt: 1, content: '先前插队' };
      const second = { ...row, id: 24, signalInterrupt: 1, content: '后来插队' };
      queue.listPending.mockResolvedValue([first, second]);
      queue.getById.mockImplementation(async (id: number) => (id === 23 ? first : second));
      queue.takeById.mockImplementation(async (_sid: number, id: number) => ({
        ...(id === 23 ? first : second), status: 'CLAIMED',
      }));
      h.interruptQueued(11, 7, 24);
      await executor.runAll();
      expect(queue.takeById).toHaveBeenCalledWith(11, 23, 'r1');
      expect(queue.takeById).not.toHaveBeenCalledWith(11, 24, 'r1');
      expect(queue.saveClaimedMessage).toHaveBeenCalledWith(11, 23, 'r1', '先前插队');
    });

    it('interruptQueued 等待交还超时：不消费、不发 error 帧、消息留在队首', async () => {
      vi.useFakeTimers();
      try {
        const { h, dispatch, queue } = setup();
        queue.getById.mockResolvedValue({ ...row, signalInterrupt: 1 });
        dispatch.isReserved.mockResolvedValue(true);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          h.interruptQueued(11, 7, 23);
          const task = executor.tasks.shift()!();
          await vi.advanceTimersByTimeAsync(30_100);
          await task;
          expect(queue.takeById).not.toHaveBeenCalled();
          expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'error' }));
          expect(h.isPromotionPending(11)).toBe(false);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('消息保留在队首'));
        } finally { warn.mockRestore(); }
      } finally { vi.useRealTimers(); }
    });

    it('interruptQueued 与用户立即发送并发：抑制标记保证只有一方进入打断窗口', async () => {
      const { h, send, queue } = setup();
      queue.getById.mockResolvedValue({ ...row, signalInterrupt: 1 });
      h.interruptQueued(11, 7, 23);
      await send('insert_message', { queueId: 24 });
      expect(executor.tasks).toHaveLength(1);
      expect(h.isPromotionPending(11)).toBe(true);
    });

    it('唤醒释放超时不抢占、不出队，清理提升意图', async () => {
      vi.useFakeTimers();
      try {
        const { h, send, dispatch, queue } = setup();
        dispatch.isReserved.mockResolvedValue(true);
        await send('insert_message', { queueId: 23 });
        const promotion = executor.tasks.shift()!();
        await vi.advanceTimersByTimeAsync(30_000);
        await promotion;
        expect(h.isPromotionPending(11)).toBe(false);
        expect(dispatch.tryStart).not.toHaveBeenCalled();
        expect(queue.delete).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('查到释放后抢占失败：不能越过最终预约领取指定项', async () => {
      const { h, dispatch, send, queue } = setup();
      dispatch.tryStart.mockResolvedValueOnce(null);
      await send('insert_message', { queueId: 23 });
      await executor.runAll();
      expect(dispatch.isReserved).toHaveBeenCalledWith(11);
      expect(dispatch.tryStart).toHaveBeenCalledExactlyOnceWith(11, 'MANUAL_PROMOTE');
      expect(queue.delete).not.toHaveBeenCalled();
      expect(queue.saveClaimedMessage).not.toHaveBeenCalled();
      expect(h.isPromotionPending(11)).toBe(false);
      expect(dispatch.finish).not.toHaveBeenCalled();
    });

    it('执行池中取消：不进入 RUNNING、不结算，RELEASED 交给释放事务补偿', async () => {
      const { send, dispatch, queue } = setup();
      await send('insert_message', { queueId: 23 });
      await executor.tasks.shift()!();
      await send('cancel', { stopTask: true });
      await executor.runAll();
      expect(queue.saveClaimedMessage).toHaveBeenCalledTimes(1);
      expect(queue.startClaimedMessage).not.toHaveBeenCalled();
      expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'queue_message_consumed' }));
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'r1', 'RELEASED');
      expect(onScheduledTaskQueueConsumed).not.toHaveBeenCalled();
    });

    it('插队交接等原执行归还预约，不整体取消，指定项只执行一次', async () => {
      vi.useFakeTimers();
      try {
        const { send, manager, dispatch, queue } = setup();
        dispatch.tryStart.mockResolvedValueOnce('first').mockResolvedValueOnce('promoted');
        await send('send_message', { content: '第一条', eventId: 'e1' });
        await send('insert_message', { queueId: 23 });
        const first = executor.tasks.shift()!;
        const promotion = executor.tasks.shift()!();
        await vi.advanceTimersByTimeAsync(0);
        expect(agentLoop.requestCancel).toHaveBeenCalledWith(11, 'USER');
        expect(queue.delete).not.toHaveBeenCalled();
        await first();
        await vi.advanceTimersByTimeAsync(100);
        await promotion;
        await executor.runAll();
        expect(manager.cancelAllForParent).not.toHaveBeenCalled();
        expect(dispatch.tryStart.mock.calls[1]).toEqual([11, 'MANUAL_PROMOTE']);
        expect(queue.takeById).toHaveBeenCalledExactlyOnceWith(11, 23, 'promoted');
        expect(queue.dequeue).not.toHaveBeenCalled();
        expect(dispatch.finish.mock.calls).toEqual([[11, 'first', 'CANCELLED'], [11, 'promoted', 'COMPLETED']]);
        expect(onScheduledTaskQueueConsumed).toHaveBeenCalledExactlyOnceWith(8, 'COMPLETED');
        expect(dispatch.finish.mock.invocationCallOrder.at(-1))
          .toBeLessThan(onScheduledTaskQueueConsumed.mock.invocationCallOrder[0]);
      } finally { vi.useRealTimers(); }
    });

    it('插队提交被拒先原位回滚，再 RELEASED', async () => {
      const { send, dispatch, queue, agentExecutor, h } = setup();
      await send('insert_message', { queueId: 23 });
      agentExecutor.mockImplementationOnce(() => { throw new Error('busy'); });
      await executor.runAll();
      expect(queue.restore).toHaveBeenCalledExactlyOnceWith(11, 23, 'r1');
      expect(queue.restore.mock.invocationCallOrder[0]).toBeLessThan(dispatch.finish.mock.invocationCallOrder[0]);
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'r1', 'RELEASED');
      expect(h.hasExecutionClaim(11)).toBe(false);
    });

    it('主执行失败不接力；重试前必须重新预约', async () => {
      const { send, dispatch, queue } = setup();
      harnessService.executeFromEvent.mockRejectedValueOnce(new Error('failed'));
      await send('send_message', { content: '失败', eventId: 'e1' });
      await executor.runAll();
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'r1', 'FAILED');
      expect(queue.listPending).not.toHaveBeenCalled();
      dispatch.tryStart.mockResolvedValueOnce(null);
      await send('retry_execution');
      expect(dispatch.tryStart).toHaveBeenLastCalledWith(11, 'FRESH_USER');
      expect(sessionService.cleanupIncompleteTail).not.toHaveBeenCalled();
      expect(executor.tasks).toHaveLength(0);
    });

    it('编辑被拒不截断，保存失败只释放本次预约', async () => {
      const { send, dispatch, h } = setup();
      dispatch.tryStart.mockResolvedValueOnce(null);
      await h.handleTextMessage(ws, JSON.stringify({ type: 'edit_and_resend', sessionId: 11, messageId: 3, content: 'edit' }));
      expect(sessionService.editMessageAndTruncate).not.toHaveBeenCalled();
      sessionService.saveMessage.mockRejectedValueOnce(new Error('db'));
      await send('send_message', { content: 'hello' });
      expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'r1', 'RELEASED');
      expect(h.hasExecutionClaim(11)).toBe(false);
    });

    it('自动消费延迟内整体停止，归还原项、不结算来源也不接力', async () => {
      vi.useFakeTimers();
      try {
        const { h, dispatch, queue, manager } = setup();
        dispatch.tryStart.mockResolvedValueOnce('old');
        await h.autoConsumeQueue(11, 7);
        await h.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11, stopTask: true }));
        const running = executor.runAll();
        await vi.advanceTimersByTimeAsync(500);
        await running;
        expect(manager.cancelAllForParent).toHaveBeenCalledExactlyOnceWith(11);
        expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'old', 'RELEASED');
        expect(queue.restore).toHaveBeenCalledExactlyOnceWith(11, 23, 'old');
        expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
        expect(onScheduledTaskQueueConsumed).not.toHaveBeenCalled();
        expect(dispatch.tryStart).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it('自动认领先占位，延迟提交复用 run，成功才结算一次', async () => {
      vi.useFakeTimers();
      try {
        const { h, dispatch, queue } = setup();
        dispatch.tryStart.mockResolvedValueOnce('old');
        queue.listPending.mockResolvedValueOnce([row]).mockResolvedValue([]);
        await h.autoConsumeQueue(11, 7);
        expect(queue.dequeue).toHaveBeenCalledWith(11, { runId: 'old', headId: 23 });
        expect(dispatch.finish).not.toHaveBeenCalled();
        const running = executor.runAll();
        await vi.advanceTimersByTimeAsync(500);
        await running;
        expect(dispatch.tryStart).toHaveBeenCalledTimes(1);
        expect(dispatch.finish).toHaveBeenCalledExactlyOnceWith(11, 'old', 'COMPLETED');
        expect(onScheduledTaskQueueConsumed).toHaveBeenCalledExactlyOnceWith(8, 'COMPLETED');
        expect(dispatch.finish.mock.invocationCallOrder[0])
          .toBeLessThan(onScheduledTaskQueueConsumed.mock.invocationCallOrder[0]);
      } finally { vi.useRealTimers(); }
    });
  });

  it('sendMessagePersistsUserMessageAndRunsCloudExecution', async () => {
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    messageQueueService.listPending.mockResolvedValue([]);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello', eventId: 'event-1' } }));
    await executor.runAll();
    expect(sessionService.saveMessage).toHaveBeenCalled();
    expect(titleService.scheduleForFirstUserMessage).toHaveBeenCalledWith(11, 99, 'hello');
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'user_message_saved',
      sessionId: 11,
      data: expect.objectContaining({
        tempEventId: 'event-1',
        messageId: 99,
        source: 'desktop',
        content: 'hello',
        senderUserId: 7,
      }),
    }));
    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(skillSyncService.syncToSession).toHaveBeenCalled();
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
    expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'RUNNING');
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'COMPLETED', 'event-1');
    expect(activityHeartbeat.clear).toHaveBeenCalledWith(11);
    expect(agentLoop.removeCancelFlag).toHaveBeenCalledWith(11);
    // CLOUD MCP 快照是会话级记忆（技术方案 §4.5）：执行结束只回收桌面上报的 LOCAL 工具，
    // 不能清快照——否则同一会话下一轮某 server 连接失败时无法沿用上次成功的工具集。
    expect(mcpSyncService.clearLocalSession).toHaveBeenCalledWith(11);
    expect(mcpSyncService.clearSession).not.toHaveBeenCalled();
  });

  it('promotes DB phase to RUNNING as soon as the message is submitted', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    // 上一轮刚被用户「停止」：管理后台此刻看到的是 CANCELLED
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-promote');
    messageQueueService.listPending.mockResolvedValue([]);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: '纠偏', eventId: 'event-promote' },
    }));

    // 执行体还没被线程池取出（未 runAll）：DB 相位必须已经是 RUNNING，
    // 不能等 runExecution 拿到同会话串行锁才写，否则排队窗口里管理后台仍显示「已取消」。
    expect(sessionService.markPhaseIfIn).toHaveBeenCalledWith(11, 'RUNNING', ['CANCELLED']);
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
    await executor.runAll();
  });

  it('does not promote the phase when the executor rejects the message', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-reject');
    messageQueueService.listPending.mockResolvedValue([]);
    const submit = vi.spyOn(executor, 'submit').mockImplementationOnce(() => {
      throw new Error('Agent executor rejected: active=100 queued=200');
    });

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hi', eventId: 'event-reject' },
    }));

    expect(sessionService.markPhaseIfIn).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', sessionId: 11, data: expect.objectContaining({ message: '服务器繁忙，请稍后重试' }),
    }));
    submit.mockRestore();
  });

  it('keeps the submitted execution running when the phase promotion fails', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-promote-fail');
    sessionService.markPhaseIfIn.mockRejectedValueOnce(new Error('db down'));
    messageQueueService.listPending.mockResolvedValue([]);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hi', eventId: 'event-promote-fail' },
    }));
    await executor.runAll();

    // 相位推进只是展示口径：失败不能阻断已提交的执行，runExecution 入口仍会补写 RUNNING
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
    expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'RUNNING');
  });

  it('sendMessageInjectsImageUrlsIntoThePersistedTextPart', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-img');
    messageQueueService.listPending.mockResolvedValue([]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11,
      data: { content: '这个图片能帮我转成CAD格式的文件？', eventId: 'event-img', images: ['https://a/b.png', 'https://a/c.png'] },
    }));
    await executor.runAll();
    expect(sessionService.saveMessage).toHaveBeenCalledWith(
      11, 'USER',
      [
        { type: 'text', text: '这个图片能帮我转成CAD格式的文件？\n\n[图片 1] https://a/b.png\n[图片 2] https://a/c.png' },
        { type: 'image_url', image_url: { url: 'https://a/b.png' } },
        { type: 'image_url', image_url: { url: 'https://a/c.png' } },
      ],
      null, null, null, 0, null, null, 7,
    );
    expect(titleService.scheduleForFirstUserMessage).toHaveBeenCalledWith(11, 99, expect.any(Array));
  });

  it('sendMessageWithImageOnlyContentStillPersistsATextPartWithUrls', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-only');
    messageQueueService.listPending.mockResolvedValue([]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11,
      data: { content: '', eventId: 'event-only', images: ['https://a/b.png'] },
    }));
    await executor.runAll();
    expect(sessionService.saveMessage).toHaveBeenCalledWith(
      11, 'USER',
      [
        { type: 'text', text: '[图片 1] https://a/b.png' },
        { type: 'image_url', image_url: { url: 'https://a/b.png' } },
      ],
      null, null, null, 0, null, null, 7,
    );
  });

  /** 取最后一次 user_message_saved 广播的 data；前端乐观消息替换依赖这个口径。 */
  function savedEventData(): Record<string, unknown> {
    const calls = vi.mocked(registry.send).mock.calls
      .map((c) => c[1] as WsEvent)
      .filter((e) => e.type === 'user_message_saved');
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1]!.data!;
  }

  it('broadcastsTheStrippedUserTextForImageMessagesSoOptimisticMessagesMatch', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-img');
    messageQueueService.listPending.mockResolvedValue([]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11,
      data: { content: '这个图片能帮我转成CAD格式的文件？', eventId: 'event-img', images: ['https://a/b.png', 'https://a/c.png'] },
    }));
    await executor.runAll();

    // 落库保留注入行，但广播必须回到用户原始正文：前端按 content 逐字比对替换乐观消息，
    // 带上注入行会让用户消息重复上屏、乐观 id 永不替换。
    expect(sessionService.saveMessage).toHaveBeenCalledWith(
      11, 'USER',
      expect.arrayContaining([
        { type: 'text', text: '这个图片能帮我转成CAD格式的文件？\n\n[图片 1] https://a/b.png\n[图片 2] https://a/c.png' },
      ]),
      null, null, null, 0, null, null, 7,
    );
    const data = savedEventData();
    expect(data.content).toBe('这个图片能帮我转成CAD格式的文件？');
    expect(data.images).toEqual(['https://a/b.png', 'https://a/c.png']);
  });

  it('broadcastsEmptyContentForImageOnlyMessagesSoTheFrontendEmptyFallbackHolds', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-only');
    messageQueueService.listPending.mockResolvedValue([]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11,
      data: { content: '', eventId: 'event-only', images: ['https://a/b.png'] },
    }));
    await executor.runAll();

    // 纯图消息的乐观消息 content 是空串，广播也必须是空串才能命中前端的空串兜底。
    const data = savedEventData();
    expect(data.content).toBe('');
    expect(data.images).toEqual(['https://a/b.png']);
  });

  it('keepsThePlainTextBroadcastUnchanged', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-plain');
    messageQueueService.listPending.mockResolvedValue([]);
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'plain text', eventId: 'event-plain' },
    }));
    await executor.runAll();
    expect(savedEventData().content).toBe('plain text');
  });

  it('stripsInjectedUrlLinesFromTheSideSessionFirstMessageBroadcast', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const parent = session('CLOUD', 'IDLE');
    parent.workspace = '/repo';
    parent.projectKey = 'repo';
    sessionService.getSession.mockResolvedValue(parent);
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11,
      data: { content: '看下这张图', contextMode: 'summary', images: ['https://a/b.png'] },
    }));
    await executor.runAll();

    const data = savedEventData();
    expect(data.content).toBe('看下这张图');
    expect(data.images).toEqual(['https://a/b.png']);
  });

  it('finishes an accepted CLOUD task after its SSO connection expires', async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    const realRegistry = new StreamingWsRegistry();
    const socket: WsSocket = { id: 'accepted-task', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    const taskExecutor = new CapturingExecutor();
    const taskHandler = new StreamingWsHandler({
      registry: realRegistry, titleService, harnessService, sessionService, taskTerminalService, messageQueueService,
      localToolSessionRegistry, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry, activityService,
      activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
      localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper,
      llmModelMapper, jwtService, agentExecutor: (fn) => taskExecutor.submit(fn),
    } as unknown as WsHandlerDeps);
    try {
      realRegistry.register(socket, 7, 'embed', { userId: 7, authSource: 'company_sso', expiresAt: Date.now() + 1000 });
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
      harnessService.prepareMessage.mockResolvedValue('accepted-event');
      messageQueueService.listPending.mockResolvedValue([]);
      await taskHandler.handleTextMessage(socket, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'continue in background' } }));
      expect(taskExecutor.tasks).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(socket.close).toHaveBeenCalledWith(1003, 'Authentication expired');
      taskHandler.afterConnectionClosed(socket);
      await taskExecutor.runAll();
      expect(harnessService.executeFromEvent).toHaveBeenCalled();
      expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'COMPLETED', 'accepted-event');
      expect(agentLoop.requestCancel).not.toHaveBeenCalled();
    } finally {
      realRegistry.shutdown();
      vi.useRealTimers();
    }
  });

  it('subscribe sends a terminal snapshot so reconnecting clients can reconcile missed completion', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_snapshot', sessionId: 11, data: { phase: 'COMPLETED', sessionType: 'NORMAL' },
    }));
  });

  it('subscribe snapshot carries the session type so clients can skip child sessions', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue({ ...session('CLOUD', 'RUNNING'), sessionType: 'SUBAGENT', parentSessionId: 9 });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_snapshot', sessionId: 11, data: expect.objectContaining({ sessionType: 'SUBAGENT' }),
    }));
  });

  it('subscribe snapshot carries the recovered execution id registered on the registry', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    // 崩溃恢复的执行不经 WS handler 提交，只登记在 registry（listener 构造时写入）
    registry.getSessionExecution.mockReturnValueOnce('exec-recovered');

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_snapshot', sessionId: 11,
      data: expect.objectContaining({ phase: 'RUNNING', executionId: 'exec-recovered' }),
    }));
  });

  it('cancel aborts a recovered execution whose cancel flag lives on agentLoop instead of handler bookkeeping', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    registry.getSessionExecution.mockReturnValueOnce('exec-recovered');
    const flag = { get: () => false, set: vi.fn() };
    agentLoop.getCancelFlag.mockReturnValueOnce(flag);

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));

    // 恢复执行不在 handler.cancelFlags 簿记里，但 flag 已注册在 agentLoop：必须真正中止执行，
    // 不能落进 pendingCancels（无人消费，执行照跑）。
    expect(agentLoop.requestCancel).toHaveBeenCalledWith(11, 'USER');
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'CANCELLED', 'exec-recovered');
  });

  it('sendMessageRejectsDuplicateWhileSessionIsRunningWithoutPersistingOrSubmitting', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'continue' } }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_already_running',
      data: expect.objectContaining({ code: 'session_already_running' }),
    }));
    expect(sessionService.saveMessage).not.toHaveBeenCalled();
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
  });

  it('releases the execution claim when the agent executor rejects the task', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-reject');
    messageQueueService.listPending.mockResolvedValue([]);
    const submit = vi.spyOn(executor, 'submit').mockImplementationOnce(() => {
      throw new Error('Agent executor rejected: active=100 queued=200');
    });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'busy' } }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({ message: '服务器繁忙，请稍后重试' }),
    }));
    expect(agentLoop.removeCancelFlag).toHaveBeenCalledWith(11);

    // 占位已回滚：同一会话必须还能重新发起执行
    registry.send.mockClear();
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'retry' } }));
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'session_already_running' }));
    expect(submit).toHaveBeenCalledTimes(2);
    submit.mockRestore();
    // 让重试的执行跑完，否则 claim 会残留到后续用例
    await executor.runAll();
  });

  it('rejects send_message while session is CANCELLING', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLING'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'continue' } }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_already_running',
    }));
    expect(sessionService.saveMessage).not.toHaveBeenCalled();
  });

  it('marks side session failed when the agent executor rejects the task', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    const submit = vi.spyOn(executor, 'submit').mockImplementationOnce(() => {
      throw new Error('Agent executor rejected: active=100 queued=200');
    });

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'side work', contextMode: 'summary' },
    }));

    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      13, 7, 'FAILED', expect.any(String), '服务器繁忙，请稍后重试',
    );
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error',
      sessionId: 13,
      data: expect.objectContaining({ message: '服务器繁忙，请稍后重试' }),
    }));
    submit.mockRestore();
  });

  it('does not start a side task when cancel arrives during fork', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    let releaseFork: () => void = () => {};
    harnessService.forkParentMessages.mockReturnValue(new Promise<void>((resolve) => { releaseFork = resolve; }));

    const creating = handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'side work', contextMode: 'fork' },
    }));
    await vi.waitFor(() => expect(harnessService.forkParentMessages).toHaveBeenCalledWith(11, 13, null));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 13 }));
    releaseFork();
    await creating;
    await executor.runAll();

    expect(harnessService.executeSideFirstMessage).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(13, 7, 'CANCELLED', expect.any(String));
  });

  it('rejects a side fork whose cut point no longer belongs to the parent', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.findOwnedMessage.mockResolvedValue(null);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11,
      data: { content: 'side work', contextMode: 'fork', forkFromMessageId: 77 },
    }));

    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error',
      sessionId: 11,
      data: expect.objectContaining({
        message: '分叉来源消息不存在或已被删除，请刷新后重试',
        code: 'side_session_rejected',
      }),
    }));
    // 校验前置到建会话之前：不留下空边路任务，也不发 side_session_created
    expect(sessionService.save).not.toHaveBeenCalled();
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'side_session_created' }));
    expect(harnessService.forkParentMessages).not.toHaveBeenCalled();
  });

  it('passes a valid cut point through to forkParentMessages', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.findOwnedMessage.mockResolvedValue(message(77, 'ASSISTANT'));

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11,
      data: { content: 'side work', contextMode: 'fork', forkFromMessageId: 77 },
    }));
    await executor.runAll();

    expect(sessionService.findOwnedMessage).toHaveBeenCalledWith(11, 77);
    expect(harnessService.forkParentMessages).toHaveBeenCalledWith(11, 13, 77);
  });

  it('treats a malformed cut point as a full fork', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11,
      data: { content: 'side work', contextMode: 'fork', forkFromMessageId: -3 },
    }));
    await executor.runAll();

    expect(sessionService.findOwnedMessage).not.toHaveBeenCalled();
    expect(harnessService.forkParentMessages).toHaveBeenCalledWith(11, 13, null);
  });

  // ---- 父会话为边路任务（边路的边路，任意深度）：创建链路按父会话抽象，不做类型门槛 ----

  function sideParentSession(mode: string, phase: string): Session {
    const parent = session(mode, phase);
    parent.sessionType = 'SIDE_TASK';
    parent.parentSessionId = 1;
    parent.workspace = '/tmp/parent-ws';
    parent.permissionLevel = 'READ_WRITE';
    return parent;
  }

  it('creates a side task under a side-task parent and inherits its fields', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const parent = sideParentSession('CLOUD', 'COMPLETED');
    parent.source = 'cli';
    sessionService.getSession.mockResolvedValue(parent);
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'nested side work', contextMode: 'none' },
    }));
    await executor.runAll();

    // 创建成功：新会话仍是 SIDE_TASK，父指向来源边路会话 11，字段继承来源边路
    const saved = sessionService.save.mock.calls[0][0] as Session;
    expect(saved.sessionType).toBe('SIDE_TASK');
    expect(saved.parentSessionId).toBe(11);
    expect(saved.agentId).toBe(5);
    expect(saved.executionMode).toBe('CLOUD');
    expect(saved.workspace).toBe('/tmp/parent-ws');
    expect(saved.permissionLevel).toBe('READ_WRITE');
    // 边路继承父来源（D8）：不能落列默认 web，否则 admin 按来源筛父会话时漏掉整棵子树
    expect(saved.source).toBe('cli');
    // 创建事件与订阅按来源边路会话为键
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'side_session_created', sessionId: 11,
      data: expect.objectContaining({ sideSessionId: 13 }),
    }));
    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(harnessService.forkParentMessages).not.toHaveBeenCalled();
    expect(harnessService.executeSideFirstMessage).toHaveBeenCalledWith(11, 13, 'none', expect.anything(), expect.anything(), 7);
  });

  it('forks a side task under a side-task parent honoring the cut point', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(sideParentSession('CLOUD', 'COMPLETED'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.findOwnedMessage.mockResolvedValue({ ...message(77, 'ASSISTANT'), sessionId: 11 });

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11,
      data: { content: 'nested fork', contextMode: 'fork', forkFromMessageId: 77 },
    }));
    await executor.runAll();

    // 切点校验与 fork 复制均以来源边路会话为源
    expect(sessionService.findOwnedMessage).toHaveBeenCalledWith(11, 77);
    expect(harnessService.forkParentMessages).toHaveBeenCalledWith(11, 13, 77);
  });

  it('rejects a side task under a side-task parent when local client is offline', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.hasLocalClientConnection.mockReturnValue(false);
    sessionService.getSession.mockResolvedValue(sideParentSession('LOCAL', 'COMPLETED'));

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'nested local', contextMode: 'none' },
    }));

    expect(sessionService.save).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error',
      sessionId: 11,
      data: expect.objectContaining({ code: 'side_session_rejected' }),
    }));
  });

  it('sendMessageRejectsUnsupportedImagesAndDisconnectedLocalClient', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const cloud = session('CLOUD', 'IDLE');
    cloud.modelId = 2;
    sessionService.getSession.mockResolvedValue(cloud);
    llmModelMapper.selectById.mockResolvedValue({ supportsVision: 0 });
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello', images: ['img'] } }));
    expect(registry.send).toHaveBeenCalled();
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 12 });
    localToolSessionRegistry.isConnected.mockReturnValue(false);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 12, data: { content: 'hello' } }));
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(12, 7, null);
  });

  it('releases the execution claim when the local client is disconnected', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    localToolSessionRegistry.isConnected.mockReturnValue(false);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 12, data: { content: 'hello' } }));
    // 第二次发送必须仍停在同一个 LOCAL 断连出口：若变成 session_already_running，
    // 说明第一次早退时 claim 未释放，该会话后续发送会被永久拒绝（只能重启后端恢复）。
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 12, data: { content: 'hello again' } }));
    const notConnected = {
      type: 'error', sessionId: 12,
      data: expect.objectContaining({ message: '本地执行端未连接，请确保桌面客户端正在运行' }),
    };
    expect(registry.send).toHaveBeenCalledTimes(2);
    expect(registry.send).toHaveBeenNthCalledWith(1, 7, notConnected);
    expect(registry.send).toHaveBeenNthCalledWith(2, 7, notConnected);
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'session_already_running' }));
    expect(sessionService.saveMessage).not.toHaveBeenCalled();
  });

  it('editAndResendRejectsInvalidImagesBeforeTruncatingHistory', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.getMessages.mockResolvedValue([message(3, 'USER')]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 0 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'edit_and_resend', sessionId: 11, messageId: 3, content: 'edited', images: ['img'],
    }));
    expect(sessionService.editMessageAndTruncate).not.toHaveBeenCalled();
    expect(harnessService.prepareMessage).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', data: expect.objectContaining({ message: '当前模型不支持图片输入，请切换支持视觉的模型' }),
    }));
  });

  it('editAndResendRejectsTooManyImagesBeforeTruncatingHistory', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.getMessages.mockResolvedValue([message(3, 'USER')]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'edit_and_resend', sessionId: 11, messageId: 3, content: 'edited', images: Array(11).fill('img'),
    }));
    expect(sessionService.editMessageAndTruncate).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', data: expect.objectContaining({ message: '单条消息最多支持 10 张图片' }),
    }));
  });

  it('editAndResendValidatesLastUserMessageAndRunsExecution', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.getMessages.mockResolvedValue([message(1, 'USER'), message(2, 'ASSISTANT'), message(3, 'USER')]);
    sessionService.editMessageAndTruncate.mockResolvedValue(message(3, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('edit-event');
    messageQueueService.listPending.mockResolvedValue([]);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'edit_and_resend', sessionId: 11, messageId: 3, content: 'edited' }));
    await executor.runAll();
    expect(sessionService.editMessageAndTruncate).toHaveBeenCalledWith(11, 3, 'edited', [], 7);
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'COMPLETED', 'edit-event');
  });

  it('editAndResendWithImagesPassesTheEditedBodyThroughUnchanged', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    sessionService.getMessages.mockResolvedValue([message(1, 'USER'), message(2, 'ASSISTANT'), message(3, 'USER')]);
    sessionService.editMessageAndTruncate.mockResolvedValue(message(3, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('edit-img-event');
    messageQueueService.listPending.mockResolvedValue([]);
    llmModelMapper.selectDefault.mockResolvedValue({ supportsVision: 1 });
    // 前端编辑框按存储文本回填（已含注入行），回传的 content 带有旧注入行
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'edit_and_resend', sessionId: 11, messageId: 3,
      content: '转成CAD\n\n[图片 1] https://a/b.png', images: ['https://a/b.png'],
    }));
    await executor.runAll();
    // 幂等：剥离由共享模块完成，handler 透传原文，落库/执行都只有一套注入行
    expect(sessionService.editMessageAndTruncate).toHaveBeenCalledWith(
      11, 3, '转成CAD\n\n[图片 1] https://a/b.png', ['https://a/b.png'], 7,
    );
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
  });

  it('autoConsumeQueue 消费定时任务来源前应用入队用户偏好', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const queued = {
      id: 9, sessionId: 99, content: 'scheduled', sortOrder: 1, images: null,
      createdAt: '2026-12-15T10:00:00', scheduledTaskId: 3, userId: 7, sourceType: null,
    };
    const current = { ...session('CLOUD', 'IDLE'), id: 99, modelId: 88 };
    sessionService.getSession.mockResolvedValue(current);
    sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
    messageQueueService.listPending.mockResolvedValue([queued]);
    messageQueueService.dequeue.mockResolvedValue(queued);
    userAgentModelService.resolveForUser.mockResolvedValue(21);

    try {
      await handler.autoConsumeQueue(99, 7);
      expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(7, 5);
      expect(sessionService.updateModelId).toHaveBeenCalledWith(99, 21);
    } finally {
      // 清掉本用例的会话占位与延迟执行任务，避免污染后续共享 handler 的用例。
      (handler as unknown as { executionClaims: Set<number> }).executionClaims.delete(99);
      executor.tasks.length = 0;
      messageQueueService.listPending.mockResolvedValue([]);
      messageQueueService.dequeue.mockReset();
      userAgentModelService.resolveForUser.mockResolvedValue(null);
    }
  });

  it('queueAndToolMessagesAreRoutedToCollaborators', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    const queue = { id: 4, sessionId: 11, content: 'queued', sortOrder: 1, images: '["img"]', createdAt: '2026-07-07T10:00:00' };
    messageQueueService.listPending.mockResolvedValue([queue]);
    messageQueueService.getById.mockResolvedValue(queue);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'unsubscribe', sessionId: 11 }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'enqueue_message', sessionId: 11, data: { content: 'queued', images: ['img'] } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'delete_queue_message', sessionId: 11, data: { queueId: 4 } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'reorder_queue_message', sessionId: 11, data: { queueId: 4, targetIndex: 0 } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'tool_result', sessionId: 11, requestId: 'req', result: 'ok' }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'tool_error', sessionId: 11, requestId: 'req', error: 'bad' }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'tool_approval', sessionId: 11, requestId: 'req', approved: true }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'ask_user_questions_result', sessionId: 11, data: { requestId: 'q', answers: [{ id: 'a' }] } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'ping' }));
    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(registry.unsubscribe).toHaveBeenCalledWith(7, 11);
    expect(messageQueueService.enqueue).toHaveBeenCalledWith(11, 7, 'queued', '["img"]');
    expect(messageQueueService.delete).toHaveBeenCalledWith(4);
    expect(messageQueueService.moveToIndex).toHaveBeenCalledWith(4, 0);
    expect(localToolSessionRegistry.completeToolRequest).toHaveBeenCalledWith(11, 'req', 'ok');
    expect(localToolSessionRegistry.completeToolRequestError).toHaveBeenCalledWith(11, 'req', 'bad');
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req', { approved: true, alwaysAllow: false });
    expect(treeSignalPublisher.publishForSession).toHaveBeenCalledWith(11);
    expect(askUserQuestionsRegistry.complete).toHaveBeenCalledWith(11, 'q', '{"answers":[{"id":"a"}]}');
  });

  it('emptyToolApprovalAcksPendingLocalRequestWithoutTouchingApproval', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'RUNNING'));
    approvalRegistry.has.mockReturnValueOnce(false);
    localToolSessionRegistry.ackToolRequest.mockReturnValueOnce(true);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'tool_approval', sessionId: 11, requestId: 'req-ack' }));
    expect(localToolSessionRegistry.ackToolRequest).toHaveBeenCalledWith(11, 'req-ack');
    expect(approvalRegistry.unregister).not.toHaveBeenCalled();
    expect(treeSignalPublisher.publishForSession).not.toHaveBeenCalled();
  });

  it('fileOpResultCompletesPendingRequestWithOwnershipCheck', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    // id=12 是他人会话（userId=9），id=11 归属当前用户
    sessionService.getSession.mockImplementation(async (id: number) => (
      id === 12 ? { ...session('LOCAL', 'IDLE'), id: 12, userId: 9 } : session('LOCAL', 'IDLE')
    ));
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 11, requestId: 'fop-1', ok: true, data: { entries: [], truncated: false },
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledWith('fop-1', true, { entries: [], truncated: false }, undefined);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 11, requestId: 'fop-2', ok: false, error: '文件不存在',
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledWith('fop-2', false, '文件不存在', undefined);

    // 写 op 失败回帧带整数 code：透传给 complete；非整数忽略
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 11, requestId: 'fop-code', ok: false, error: '目标已存在', code: 3045,
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledWith('fop-code', false, '目标已存在', 3045);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 11, requestId: 'fop-badcode', ok: false, error: 'x', code: '3045',
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledWith('fop-badcode', false, 'x', undefined);

    // 归属校验（同 tool_result）：他人会话的回包被忽略
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 12, requestId: 'fop-3', ok: true, data: {},
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledTimes(4);

    // 归属校验：连接 userId 与会话归属不符（userId=8 对 userId=7 的会话）
    registry.getUserId.mockReturnValue(8);
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'file_op_result', sessionId: 11, requestId: 'fop-4', ok: true, data: {},
    }));
    expect(remoteFileProxyService.complete).toHaveBeenCalledTimes(4);
    registry.getUserId.mockReturnValue(7);
  });

  it('connectionCloseFailsPendingFileOpsOnTheSameSocket', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    handler.afterConnectionClosed(ws);
    expect(remoteFileProxyService.failAllForSocket).toHaveBeenCalledWith(ws);
    expect(localToolSessionRegistry.failAllForSocket).toHaveBeenCalledWith(ws);
  });

  it('reorderQueueMessageIgnoresInvalidTargetIndex', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    for (const targetIndex of [-1, 1.5, 'x']) {
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'reorder_queue_message', sessionId: 11, data: { queueId: 4, targetIndex } }));
    }
    expect(messageQueueService.moveToIndex).not.toHaveBeenCalled();
  });

  // 方案 2026-11-18：file_fetch_result 与 tool_result 同口径——归属校验 + 字段透传（拼装由 service 负责）
  it('fileFetchResultRequiresOwnershipAndForwardsFrameWithSocketId', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'file_fetch_result', sessionId: 11, requestId: 'r1', seq: 1, total: 2, data: 'aGk=' }));
    expect(localFileFetchService.handleChunk).toHaveBeenCalledWith(11, 'r1', { seq: 1, total: 2, data: 'aGk=', error: undefined }, 'ws-1');
    localFileFetchService.handleChunk.mockClear();

    // 非归属会话（他人会话）：拒绝
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), userId: 99 });
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'file_fetch_result', sessionId: 11, requestId: 'r1', seq: 1, total: 2, data: 'aGk=' }));
    expect(localFileFetchService.handleChunk).not.toHaveBeenCalled();
    localFileFetchService.handleChunk.mockClear();

    // 缺 requestId：忽略
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'file_fetch_result', sessionId: 11, seq: 1, total: 2, data: 'aGk=' }));
    expect(localFileFetchService.handleChunk).not.toHaveBeenCalled();
  });

  // 2026-11-25 R2：delivery_read_result 与 file_fetch_result 同口径，状态机由 LocalDeliveryFetchService 负责
  it('deliveryReadResultRequiresOwnershipAndForwardsFrame', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'delivery_read_result', sessionId: 11, requestId: 'd1', ok: true, data: 'aGk=', size: 2, mtimeMs: 9,
    }));
    expect(localDeliveryFetchService.handleResult).toHaveBeenCalledWith(11, 'd1', {
      ok: true, data: 'aGk=', size: 2, mtimeMs: 9, sha256: undefined, error: undefined,
    }, 'ws-1');
    localDeliveryFetchService.handleResult.mockClear();

    // 非归属会话（他人会话）：拒绝
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), userId: 99 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'delivery_read_result', sessionId: 11, requestId: 'd1', ok: true, data: 'aGk=',
    }));
    expect(localDeliveryFetchService.handleResult).not.toHaveBeenCalled();
    localDeliveryFetchService.handleResult.mockClear();

    // 缺 requestId：忽略
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'delivery_read_result', sessionId: 11, ok: true, data: 'aGk=' }));
    expect(localDeliveryFetchService.handleResult).not.toHaveBeenCalled();
  });

  it('subscribeSendsSnapshotForWaitingApproval', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, null);
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_snapshot', sessionId: 11, data: expect.objectContaining({ phase: 'WAITING_APPROVAL' }),
    }));
  });

  it('replaysPendingApprovalsOnSubscribe', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    approvalRegistry.getPendingForSession.mockReturnValueOnce([{
      requestId: 'req-replay', toolName: 'shell', arguments: '{}', argumentsTruncated: false, workspace: '/repo',
    }]);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(approvalRegistry.getPendingForSession).toHaveBeenCalledWith(11);
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'tool_approval_request', sessionId: 11,
      data: expect.objectContaining({ requestId: 'req-replay' }),
    }));
  });

  it('subscribeSnapshotIncludesThinkingWhileModelIsThinking', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    registry.isSessionThinking.mockReturnValue(true);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_snapshot', sessionId: 11,
      data: expect.objectContaining({ phase: 'RUNNING', thinking: true }),
    }));
  });

  it('subscribeSnapshotOmitsThinkingOutsideThinkingPhase', async () => {
    vi.clearAllMocks();
    registry.isSessionThinking.mockReturnValue(false);
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    const snapshot = vi.mocked(registry.send).mock.calls
      .map((c) => c[1] as { type: string; data?: Record<string, unknown> })
      .find((e) => e.type === 'session_snapshot');
    expect(snapshot?.data).not.toHaveProperty('thinking');
  });

  it('subscribeReplaysActiveToolCallsWithServerElapsed', async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(600_000);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      // 在途调用 5s 前开始：重放带回服务端已耗时，客户端据此把「执行中」计时基座挪到真正开始时刻
      registry.getActiveToolCalls.mockReturnValueOnce([{
        tool_call_id: 'call-1', tool_name: 'shell', arguments: '{}', executionId: 'exec-1', started_at: 595_000,
      }]);
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'tool_call_start', sessionId: 11,
        data: expect.objectContaining({ tool_call_id: 'call-1', elapsed_ms: 5_000 }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('sessionOperationsRejectNonOwner', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const foreign = session('CLOUD', 'RUNNING');
    foreign.userId = 99;
    sessionService.getSession.mockResolvedValue(foreign);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'enqueue_message', sessionId: 11, data: { content: 'queued' } }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'tool_result', sessionId: 11, requestId: 'req', result: 'ok' }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
    expect(messageQueueService.enqueue).not.toHaveBeenCalled();
    expect(localToolSessionRegistry.completeToolRequest).not.toHaveBeenCalled();
    expect(registry.subscribe).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).not.toHaveBeenCalled();
    const errorCalls = vi.mocked(registry.send).mock.calls.filter((c) => (c[1] as WsEvent).type === 'error');
    expect(errorCalls).toHaveLength(5);
  });

  it('createSideSessionSavesChildAndExecutesFirstMessage', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const parent = session('CLOUD', 'IDLE');
    parent.workspace = '/repo';
    parent.projectKey = 'repo';
    sessionService.getSession.mockResolvedValue(parent);
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    sessionService.save.mockImplementation(async (s: Session) => { s.id = 13; });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'side work', contextMode: 'summary', modelId: 9 },
    }));
    await executor.runAll();
    expect(sessionService.save).toHaveBeenCalledWith(expect.objectContaining({
      workspace: '/repo',
      projectKey: 'repo',
      parentSessionId: 11,
      sessionType: 'SIDE_TASK',
    }));
    expect(sessionService.saveMessage).toHaveBeenCalledWith(13, 'USER', 'side work', null, null, null, 0, null, null, 7);
    expect(titleService.scheduleForFirstUserMessage).toHaveBeenCalledWith(13, 99, 'side work');
    const createdCallOrder = vi.mocked(registry.send).mock.invocationCallOrder.find((_, index) => {
      const event = vi.mocked(registry.send).mock.calls[index]?.[1] as WsEvent;
      return event.type === 'side_session_created';
    });
    expect(createdCallOrder).toBeLessThan(titleService.scheduleForFirstUserMessage.mock.invocationCallOrder[0]);
    expect(harnessService.executeSideFirstMessage).toHaveBeenCalled();
  });

  it('createSideSessionRejectsHiddenModelThatIsNotAgentDefault', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const parent = session('CLOUD', 'IDLE');
    parent.workspace = '/repo';
    sessionService.getSession.mockResolvedValue(parent);
    vi.mocked(sessionService.assertModelSelectableForAgent).mockRejectedValueOnce(
      new BusinessException(ErrorCode.PARAM_INVALID, '该模型不对客户端开放'),
    );
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'side work', contextMode: 'summary', modelId: 99 },
    }));
    await executor.runAll();
    // 拒绝发生在建会话之前：不落库，只回 error 事件（技术方案 2026-11-24 §6.3）
    expect(sessionService.save).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'error' }));
    // 断言入参：第二参是 agentId（不是 defaultModelId）——传错会变成拿模型 id 比 agent id
    expect(sessionService.assertModelSelectableForAgent).toHaveBeenCalledWith(99, 5);
  });

  it('createSideSessionRejectsImagesWhenModelLacksVision', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    const parent = session('CLOUD', 'IDLE');
    parent.modelId = 2;
    sessionService.getSession.mockResolvedValue(parent);
    llmModelMapper.selectById.mockResolvedValue({ supportsVision: 0 });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'create_side_session', sessionId: 11, data: { content: 'look', contextMode: 'summary', images: ['https://cdn.example/a.png'] },
    }));
    expect(sessionService.save).not.toHaveBeenCalled();
    expect(harnessService.executeSideFirstMessage).not.toHaveBeenCalled();
  });

  it('connectionLifecycleUsesTokenAndCleanupHooks', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasLocalClientConnection.mockReturnValue(false);
    const connected: WsSocket = { id: 'ws-1', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({ type: 'auth', token: 'valid.jwt.token', client: 'electron' }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'electron', authMetadata, true, null, expect.anything(), null, false, null);
    expect(registry.sendToConnection).toHaveBeenCalledWith(connected, expect.objectContaining({ type: 'connected' }));
    // 已认证连接再次发 auth 应为无害 no-op（不重复注册）
    registry.register.mockClear();
    await handler.handleTextMessage(connected, JSON.stringify({ type: 'auth', token: 'valid.jwt.token', client: 'electron' }));
    expect(registry.register).not.toHaveBeenCalled();
    handler.afterConnectionClosed(connected);
    handler.handleTransportError(connected);
    expect(localToolSessionRegistry.failAllForUser).toHaveBeenCalledTimes(2);
    expect(askUserQuestionsRegistry.failAllForSession).not.toHaveBeenCalled();
  });

  it('closes unauthenticated connections that send non-auth messages', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(null);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(ws.close).toHaveBeenCalledWith(1003, 'Not authenticated');
    expect(registry.subscribe).not.toHaveBeenCalled();
    expect(registry.register).not.toHaveBeenCalled();
  });

  it('normalizesEmbedClientType', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const connected: WsSocket = { id: 'ws-embed', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    // 大小写不敏感归一化为 'embed'
    await handler.handleTextMessage(connected, JSON.stringify({ type: 'auth', token: 'valid.jwt.token', client: 'Embed' }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'embed', authMetadata, true, null, expect.anything(), null, false, null);
  });

  it('authFramePageEnabledFalseIsPassedToRegistry', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const connected: WsSocket = { id: 'ws-embed', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'embed', pageEnabled: false,
    }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'embed', authMetadata, false, null, expect.anything(), null, false, null);
  });

  it('authFramePageEnabledNonBooleanFallsBackToTrue', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const connected: WsSocket = { id: 'ws-embed', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    // 旧版 SDK 不发送该字段、或发送非布尔值：一律按开启处理，行为与现状相同
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'embed', pageEnabled: 'false',
    }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'embed', authMetadata, true, null, expect.anything(), null, false, null);
  });

  it('authFrameClientVersionIsStoredAndInvalidValuesAreIgnored', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const connected: WsSocket = { id: 'ws-ver', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'electron', clientVersion: ' 0.0.532 ',
    }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'electron', authMetadata, true, null, expect.anything(), '0.0.532', false, null);
    expect(connected.close).not.toHaveBeenCalled();

    registry.register.mockClear();
    registry.getUserId.mockReturnValueOnce(null);
    const noisy: WsSocket = { id: 'ws-bad', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(noisy, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli', clientVersion: 'v1\ninjected',
    }));
    expect(registry.register).toHaveBeenCalledWith(noisy, 7, 'cli', authMetadata, true, null, expect.anything(), null, false, null);
    expect(noisy.close).not.toHaveBeenCalled();
  });

  // LOCAL 执行端上下线广播（技术方案 2026-11-05 §4.1-7 实时化）：targetDeviceOnline
  // 原本只是会话详情的请求时快照，其他端（安卓/浏览器）只能靠刷新纠正；现在由设备
  // 执行连接的「无→有 / 有→无」跃迁驱动，用户级广播、sessionId=null。
  it('broadcasts device_status offline when the last executor connection of a device closes', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-1');
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-1', name: 'MyMac', platform: 'darwin' });
    registry.hasDeviceConnection.mockReturnValue(false);
    registry.hasLocalClientConnection.mockReturnValue(true);
    handler.afterConnectionClosed(ws);
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: false },
    });
    expect(localToolSessionRegistry.failAllForDevice).toHaveBeenCalledWith(7, 'dev-1');
  });

  it('does not broadcast device_status while the device still has a fallback connection', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-1');
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-1', name: 'MyMac', platform: 'darwin' });
    // 同设备还有另一条存活连接（releaseDevice 已回退）：设备并未离线，零噪音
    registry.hasDeviceConnection.mockReturnValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    handler.afterConnectionClosed(ws);
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'device_status' }));
    expect(localToolSessionRegistry.failAllForDevice).not.toHaveBeenCalled();
  });

  it('broadcasts device_status online when a device executor connection registers', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    // 注册前不在线、注册后在线：唯一一次「无→有」跃迁
    registry.hasDeviceConnection.mockReturnValueOnce(false).mockReturnValue(true);
    const connected: WsSocket = { id: 'ws-1', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'electron',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true },
    });
  });

  it('does not broadcast device_status for re-registering or non-executor clients', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    // 设备此前已在线（同设备重连/多窗口覆盖）：无状态变化，不广播
    registry.hasDeviceConnection.mockReturnValue(true);
    const connected: WsSocket = { id: 'ws-2', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'electron',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'device_status' }));

    // 浏览器自报设备不构成执行连接（register 不为非本地能力客户端建 deviceExecutor）
    registry.send.mockClear();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    registry.hasDeviceConnection.mockReturnValue(false);
    const browser: WsSocket = { id: 'ws-3', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(browser, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'browser',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'device_status' }));
  });

  it('includes the executor clientType when a device comes online', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValueOnce(false).mockReturnValue(true);
    const connected: WsSocket = { id: 'ws-cli', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(connected);
    registry.getClientType.mockReturnValue('cli');
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'cli', autoApprove: false },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
  });

  it('uses the renamed display name returned by device registry on auth', async () => {
    vi.clearAllMocks();
    deviceRegistry.upsertFromAuth.mockResolvedValueOnce('书房 Mac');
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValueOnce(false).mockReturnValue(true);
    const connected: WsSocket = { id: 'ws-renamed', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(connected);
    registry.getClientType.mockReturnValue('electron');
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'electron',
      device: { id: 'dev-1', name: 'MacBook-Pro.local', platform: 'darwin' },
    }));
    const registerCall = (registry.register as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((call) => call[0] === connected);
    expect(registerCall?.[5]).toEqual({ id: 'dev-1', name: '书房 Mac', platform: 'darwin' });
    expect(registry.updateDeviceName).toHaveBeenCalledWith(7, 'dev-1', '书房 Mac');
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: '书房 Mac', online: true, clientType: 'electron', autoApprove: false },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
  });

  it('rebroadcasts device_status when a later connection takes over with a different clientType', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValue(true);
    const previous: WsSocket = { id: 'ws-old', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    const connected: WsSocket = { id: 'ws-new', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValueOnce(previous).mockReturnValue(connected);
    registry.getClientType.mockImplementation((socket: WsSocket) => (socket?.id === 'ws-old' ? 'electron' : 'cli'));
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'cli', autoApprove: false },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
  });

  it('does not rebroadcast when two connections of the same clientType replace each other', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValue(true);
    const same: WsSocket = { id: 'ws-same', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(same);
    registry.getClientType.mockReturnValue('electron');
    await handler.handleTextMessage(same, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'electron',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
    }));
    expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: 'device_status' }));
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
  });

  it('passes approvalPolicy=yolo to register only for local executor connections', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const connected: WsSocket = { id: 'ws-yolo', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli', approvalPolicy: 'yolo',
    }));
    expect(registry.register).toHaveBeenCalledWith(connected, 7, 'cli', authMetadata, true, null, expect.anything(), null, false, 'yolo');

    // 非本地执行端（浏览器）自称 yolo 不登记；非法 / 未知取值归 null
    registry.register.mockClear();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    const browser: WsSocket = { id: 'ws-browser', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(browser, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'browser', approvalPolicy: 'yolo',
    }));
    expect(registry.register).toHaveBeenCalledWith(browser, 7, 'browser', authMetadata, true, null, expect.anything(), null, false, null);

    registry.register.mockClear();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    const weird: WsSocket = { id: 'ws-weird', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(weird, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli', approvalPolicy: 'always',
    }));
    expect(registry.register).toHaveBeenCalledWith(weird, 7, 'cli', authMetadata, true, null, expect.anything(), null, false, null);
  });

  it('includes autoApprove on device_status when the incoming executor reports yolo', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValueOnce(false).mockReturnValue(true);
    const connected: WsSocket = { id: 'ws-yolo', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(connected);
    registry.getClientType.mockReturnValue('cli');
    registry.isConnectionAutoApprove.mockImplementation((socket: WsSocket | null) => socket?.id === 'ws-yolo');
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' }, approvalPolicy: 'yolo',
    }));
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'cli', autoApprove: true },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
    registry.isConnectionAutoApprove.mockReset();
    registry.isConnectionAutoApprove.mockImplementation(() => false);
  });

  it('rebroadcasts device_status when the executor yolo state changes with the same clientType', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    registry.hasDeviceConnection.mockReturnValue(true);
    const previous: WsSocket = { id: 'ws-old', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    const connected: WsSocket = { id: 'ws-new', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValueOnce(previous).mockReturnValue(connected);
    registry.getClientType.mockReturnValue('cli');
    registry.isConnectionAutoApprove.mockImplementation((socket: WsSocket | null) => socket?.id === 'ws-new');
    await handler.handleTextMessage(connected, JSON.stringify({
      type: 'auth', token: 'valid.jwt.token', client: 'cli',
      device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' }, approvalPolicy: 'yolo',
    }));
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'cli', autoApprove: true },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
    registry.isConnectionAutoApprove.mockReset();
    registry.isConnectionAutoApprove.mockImplementation(() => false);
  });

  it('rebroadcasts autoApprove=false when the executor falls back from yolo to a plain connection', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-1');
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-1', name: 'MyMac', platform: 'darwin' });
    registry.hasDeviceConnection.mockReturnValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    const fallback: WsSocket = { id: 'ws-plain', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(fallback);
    registry.getClientType.mockReturnValue('cli');
    registry.isConnectionAutoApprove.mockImplementation((socket: WsSocket | null) => socket?.id === 'ws-1');
    handler.afterConnectionClosed(ws);
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'cli', autoApprove: false },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
    registry.isConnectionAutoApprove.mockReset();
    registry.isConnectionAutoApprove.mockImplementation(() => false);
  });

  it('notifyDeviceRenamed carries the current autoApprove state', () => {
    vi.clearAllMocks();
    registry.hasDeviceConnection.mockReturnValue(true);
    const current: WsSocket = { id: 'ws-yolo', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(current);
    registry.getClientType.mockReturnValue('cli');
    registry.isConnectionAutoApprove.mockImplementation((socket: WsSocket | null) => socket?.id === 'ws-yolo');
    handler.notifyDeviceRenamed(7, 'dev-1', '书房 Mac');
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: '书房 Mac', online: true, clientType: 'cli', autoApprove: true },
    });
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
    registry.isConnectionAutoApprove.mockReset();
    registry.isConnectionAutoApprove.mockImplementation(() => false);
  });

  it('rebroadcasts the fallback clientType when the executor disconnects but the device stays online', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-1');
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-1', name: 'MyMac', platform: 'darwin' });
    registry.hasDeviceConnection.mockReturnValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    const fallback: WsSocket = { id: 'ws-electron', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    registry.getDeviceExecutorSocket.mockReturnValue(fallback);
    registry.getClientType.mockImplementation((socket: WsSocket) => (socket?.id === 'ws-1' ? 'cli' : 'electron'));
    handler.afterConnectionClosed(ws);
    expect(registry.send).toHaveBeenCalledWith(7, {
      type: 'device_status', sessionId: null,
      data: { deviceId: 'dev-1', deviceName: 'MyMac', online: true, clientType: 'electron', autoApprove: false },
    });
    expect(localToolSessionRegistry.failAllForDevice).not.toHaveBeenCalled();
    registry.getClientType.mockReset();
    registry.getClientType.mockImplementation(() => 'browser');
    registry.getDeviceExecutorSocket.mockReset();
    registry.getDeviceExecutorSocket.mockImplementation(() => null);
  });

  it('subscribeRePushesPendingAskUserQuestionsOnReconnect', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    askUserQuestionsRegistry.getPendingForSession.mockReturnValue([
      { requestId: 'req-1', questions: [{ question: '如何处理?', header: '方案' }], metadata: { source: 'test' } },
    ]);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'session_snapshot' }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'ask_user_questions',
      data: expect.objectContaining({ requestId: 'req-1', metadata: { source: 'test' } }),
    }));
  });

  it('askUserQuestionsResultBroadcastsDismissWhenCompleted', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    askUserQuestionsRegistry.complete.mockReturnValue(true);
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'ask_user_questions_result', sessionId: 11, data: { requestId: 'q', answers: [{ id: 'a' }] },
    }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'ask_user_questions_cancelled', data: expect.objectContaining({ requestId: 'q' }),
    }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_status', sessionId: 11, data: expect.objectContaining({ phase: 'RUNNING' }),
    }));
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'session_list_update', sessionId: 11, data: { phase: 'RUNNING' },
    }));
  });

  it('connectionRejectsForgedOrInvalidJwt', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(null);
    jwtService.getAccessTokenMetadata.mockReturnValue(null);
    const connected: WsSocket = { id: 'ws-x', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
    await handler.handleTextMessage(connected, JSON.stringify({ type: 'auth', token: 'forged', client: 'browser' }));
    expect(connected.close).toHaveBeenCalled();
    expect(registry.register).not.toHaveBeenCalled();
    expect(jwtService.getAccessTokenMetadata).toHaveBeenCalledWith('forged');
  });

  it('keeps client=cli instead of silently mapping to browser', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(null);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'auth', token: 'ok', client: 'cli' }));
    expect(registry.register).toHaveBeenCalledWith(ws, 7, 'cli', authMetadata, true, null, expect.anything(), null, false, null);
  });

  it('autoConsumesQueuedMessageAfterExecutionCompletes', async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    const queued = { id: 8, sessionId: 11, userId: 7, content: '#{commit_and_push}#', sortOrder: 1, images: null };
    let pending = [queued];
    messageQueueService.listPending.mockImplementation(async () => pending);
    messageQueueService.dequeue.mockImplementation(async () => {
      const head = pending[0] ?? null;
      pending = [];
      return head;
    });
    sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-2');
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hello', eventId: 'event-1' },
    }));
    const running = executor.runAll();
    await vi.advanceTimersByTimeAsync(500);
    await running;
    expect(messageQueueService.dequeue).toHaveBeenCalledWith(11);
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'queue_message_consumed',
      data: expect.objectContaining({ content: '#{commit_and_push}#' }),
    }));
    expect(harnessService.executeFromEvent).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('doesNotAutoConsumeQueueWhenExecutionFails', async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    messageQueueService.listPending.mockResolvedValue([
      { id: 8, sessionId: 11, userId: 7, content: '#{do_something}#', sortOrder: 1, images: null },
    ]);
    messageQueueService.dequeue.mockResolvedValue(
      { id: 8, sessionId: 11, userId: 7, content: '#{do_something}#', sortOrder: 1, images: null },
    );
    sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    harnessService.executeFromEvent.mockRejectedValue(new Error('boom'));
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hello', eventId: 'event-1' },
    }));
    const running = executor.runAll();
    await vi.advanceTimersByTimeAsync(500);
    await running;
    // FAILED 后不应自动出队/消费队列下一条
    expect(messageQueueService.dequeue).not.toHaveBeenCalled();
    expect(messageQueueService.listPending).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'FAILED', 'event-1', expect.any(String));
    vi.useRealTimers();
  });

  it('autoConsumesQueueWhenExecutionCancelled', async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    let pending = [
      { id: 8, sessionId: 11, userId: 7, content: '#{next}#', sortOrder: 1, images: null },
    ];
    messageQueueService.listPending.mockImplementation(async () => pending);
    messageQueueService.dequeue.mockImplementation(async () => {
      const head = pending[0] ?? null;
      pending = [];
      return head;
    });
    sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    // 模拟执行中被取消：置位 cancelFlag，使 runExecution 走 CANCELLED 收尾。
    harnessService.executeFromEvent.mockImplementation(async (_s: number, _e: string, _l: unknown, flag?: { set(v: boolean): void }) => {
      flag?.set?.(true);
    });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hello', eventId: 'event-1' },
    }));
    const running = executor.runAll();
    await vi.advanceTimersByTimeAsync(500);
    await running;
    // CANCELLED 属用户主动决策：结束后照常自动消费下一条
    expect(messageQueueService.dequeue).toHaveBeenCalledWith(11);
    vi.useRealTimers();
  });

  it('deletes the auto-saved user message when the executor rejects the auto-consumed task', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    const queued = { id: 8, sessionId: 11, userId: 7, content: '#{next}#', sortOrder: 1, images: null };
    let pending = [queued];
    messageQueueService.listPending.mockImplementation(async () => pending);
    messageQueueService.dequeue.mockImplementation(async () => {
      const head = pending[0] ?? null;
      pending = [];
      return head;
    });
    sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
    const submit = vi.spyOn(executor, 'submit').mockImplementationOnce(() => {
      throw new Error('Agent executor rejected: active=100 queued=200');
    });
    try {
      await handler.autoConsumeQueue(11, 7);
    } finally {
      submit.mockRestore();
    }
    // 回补队首的同时必须删掉已落库的 USER，否则下次消费会重复落库同一条消息
    expect(messageQueueService.enqueueHead).toHaveBeenCalledWith(11, 7, '#{next}#', null, null, null, null, null, null, null, 0);
    expect(sessionService.deleteMessageById).toHaveBeenCalledWith(11, 100);
  });

  it('rolls back the dequeued message when broadcasting the consumed event fails', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
    let pending = [{ id: 9, sessionId: 11, userId: 7, content: '#{next}#', sortOrder: 1, images: null }];
    messageQueueService.listPending.mockImplementation(async () => pending);
    messageQueueService.dequeue.mockImplementation(async () => {
      const head = pending[0] ?? null;
      pending = [];
      return head;
    });
    sessionService.saveMessage.mockResolvedValue(message(101, 'USER'));
    registry.send.mockImplementationOnce(() => undefined) // queue_updated
      .mockImplementationOnce(() => { throw new Error('socket gone'); }); // queue_message_consumed
    try {
      await handler.autoConsumeQueue(11, 7);
    } finally {
      registry.send.mockReset();
    }
    expect(messageQueueService.enqueueHead).toHaveBeenCalledWith(11, 7, '#{next}#', null, null, null, null, null, null, null, 0);
    expect(sessionService.deleteMessageById).toHaveBeenCalledWith(11, 101);
  });

  it('does not write a CANCELLED terminal phase when the session is idle', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
    // 空闲会话没有在途执行：只回 pending 取消，不得把 IDLE 落成 CANCELLED
    expect(taskTerminalService.finishExecution).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'cancelled',
      data: expect.objectContaining({ pending: true }),
    }));
  });

  it('cancel insert skillSync mcpReport and sideTask', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
    expect(taskTerminalService.finishExecution).toHaveBeenCalled();

    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.getById.mockResolvedValue({ id: 4, sessionId: 11, content: 'inserted', images: null });
    sessionService.saveMessage.mockResolvedValue(message(50, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('ins-event');
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'insert_message', sessionId: 11, data: { queueId: 4 } }));
    await executor.runAll();

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'skill_sync_done', sessionId: 11, success: true }));
    mcpSyncService.resolveServerIdByName.mockReturnValue(3);
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'mcp_tools_report', sessionId: 11, syncId: 'sync-1',
      servers: [{ connected: true, name: 'fs', tools: [{ name: 'read', description: 'd', schema: {} }] }],
    }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel_side_task', sideSessionId: 11 }));
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'unknown_type' }));
    await handler.handleTextMessage(ws, 'not-json');
  });

  it('collects failed MCP servers and annotation hints from the desktop report', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    mcpSyncService.resolveServerIdByName.mockImplementation((name: string) => (name === 'fs' ? 3 : null));
    (handler as unknown as { pendingMcpSyncs: Map<number, unknown> })
      .pendingMcpSyncs.set(11, { syncId: 'sync-2', resolve: vi.fn(), reject: vi.fn() });
    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'mcp_tools_report', sessionId: 11, syncId: 'sync-2',
      servers: [
        {
          connected: true, name: 'fs',
          tools: [{ name: 'read', description: 'd', schema: {}, annotations: { readOnlyHint: true } }],
        },
        { connected: false, name: 'github', tools: [], error: '连接超时' },
      ],
    }));
    expect(mcpSyncService.recordReport).toHaveBeenCalledWith(
      11,
      [expect.objectContaining({
        serverId: 3, serverName: 'fs', toolName: 'read', annotations: { readOnlyHint: true },
      })],
      [{ serverId: null, serverName: 'github', reason: '连接超时' }],
    );
  });

  it('releases auto-consume suppression when insert bails on a consumed queue item', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.getById.mockResolvedValue({
      id: 8, sessionId: 11, userId: 7, content: 'stale', images: null, status: 'DELETED',
    });
    await handler.handleTextMessage(ws, JSON.stringify({ type: 'insert_message', sessionId: 11, data: { queueId: 8 } }));
    await executor.runAll();
    const suppress = (handler as unknown as { suppressAutoConsumeSend: Set<number> }).suppressAutoConsumeSend;
    expect(suppress.has(11)).toBe(false);
    messageQueueService.listPending.mockResolvedValue([
      { id: 9, sessionId: 11, userId: 7, content: 'next', sortOrder: 1, images: null },
    ]);
    messageQueueService.dequeue.mockResolvedValue({
      id: 9, sessionId: 11, userId: 7, content: 'next', sortOrder: 1, images: null,
    });
    await handler.autoConsumeQueue(11, 7);
    expect(messageQueueService.dequeue).toHaveBeenCalledWith(11);
  });

  it('executePersistedUserPromptPushesScheduledUserMessageAndStreams', async () => {
    vi.clearAllMocks();
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'sched-1', { id: 88, content: '定时检查' },
    );
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'user_message_saved',
      sessionId: 11,
      data: expect.objectContaining({ source: 'scheduled', messageId: 88, content: '定时检查' }),
    }));
    expect(titleService.scheduleForFirstUserMessage).toHaveBeenCalledWith(11, 88, '定时检查');
    expect(registry.subscribe).toHaveBeenCalledWith(7, 11);
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'COMPLETED', 'sched-1');
  });

  it('executePersistedUserPromptPushesScheduledUserMessageAndStreamsWithoutSource', async () => {
    // 兼容断言：未传 scheduledTaskId 时保持 5 参调用（MANUAL 语义）
    vi.clearAllMocks();
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'sched-plain', { id: 89, content: '手工触发' }, undefined, null,
    );
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'COMPLETED', 'sched-plain');
  });

  it('scheduledLiveExecutionPassesScheduledSourceToFinishExecution (收件箱来源透传)', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    // 定时任务生产路径：liveExecution 传入 taskId → 收件箱条目必须具备「定时任务」来源。
    // TS 窄接口无告警，缺参会静默回落 MANUAL，因此此处必须显式断言第 6 参 = 'SCHEDULED'。
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'sched-2', { id: 90, content: '定时任务' }, undefined, 42,
    );
    await executor.runAll();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'COMPLETED', 'sched-2', undefined, 'SCHEDULED',
    );
  });

  it('scheduledLiveExecutionFailureAlsoCarriesScheduledSource', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockRejectedValue(new Error('boom'));
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'sched-3', { id: 91, content: '定时任务' }, undefined, 43,
    );
    await executor.runAll();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'FAILED', 'sched-3', expect.any(String), 'SCHEDULED',
    );
  });

  it('scheduledBindingIsScopedToItsOwnExecution（迟到执行体不串味）', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    // 先跑一次手工执行（无来源），再跑一次定时任务执行：手工执行不得继承 SCHEDULED
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'manual-1', { id: 92, content: '手工' }, undefined, null,
    );
    await executor.runAll();
    await handler.executePersistedUserPrompt(
      session('CLOUD', 'IDLE'), 7, 'sched-4', { id: 93, content: '定时' }, undefined, 44,
    );
    await executor.runAll();
    const calls = taskTerminalService.finishExecution.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][5]).toBeUndefined();
    expect(calls[1][5]).toBe('SCHEDULED');
  });

  it('createScheduledLiveExecution 装配层透传第 6 参（create-app 的 setLiveExecution 同源）', async () => {
    // 生产链路真正的调用点是 create-app.ts 的 setLiveExecution(lambda)；TS 允许形参更少的
    // lambda 赋值给 ScheduledLiveExecution，漏接第 6 参编译零告警、运行期静默丢弃，
    // 后果是所有定时任务条目都缺「定时任务」徽标。此处直接断言唯一装配工厂逐参透传。
    vi.clearAllMocks();
    executor.tasks.length = 0;
    sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
    messageQueueService.listPending.mockResolvedValue([]);
    harnessService.executeFromEvent.mockResolvedValue(undefined);

    const spy = vi.spyOn(handler, 'executePersistedUserPrompt');
    const live = createScheduledLiveExecution(handler);
    expect(live.length).toBe(8); // 形参表与 ScheduledLiveExecution 对齐（V242 增 triggerMeta 第 8 参）

    await live(session('CLOUD', 'IDLE'), 7, 'sched-5', { id: 94, content: '定时任务' }, undefined, 55);
    expect(spy).toHaveBeenCalledWith(
      session('CLOUD', 'IDLE'), 7, 'sched-5', { id: 94, content: '定时任务' }, undefined, 55, undefined, undefined,
    );

    await executor.runAll();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'COMPLETED', 'sched-5', undefined, 'SCHEDULED',
    );
  });

  it('localSessionFailsImmediatelyWhenClientReportsSkillSyncWithoutSyncId', async () => {
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(120, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('local-event');
    localToolSessionRegistry.isConnected.mockResolvedValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    // 旧版客户端（mao-agent ≤ 0.1.2 / 旧桌面端）回报的 skill_sync_done 不带 syncId。
    // 本会话未绑定设备（targetDeviceId 为空），走用户级本地广播回退路径。
    registry.sendToLocalClients.mockImplementationOnce(() => {
      void handler.handleTextMessage(ws, JSON.stringify({ type: 'skill_sync_done', sessionId: 11, success: true }));
      return { targetCount: 1, successCount: 1, failureCount: 0 };
    });

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: '看下我电脑的硬盘情况' },
    }));
    await executor.runAll();

    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'FAILED', 'local-event', expect.stringContaining('syncId'),
    );
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', sessionId: 11,
      data: expect.objectContaining({ message: expect.stringContaining('syncId'), executionId: 'local-event' }),
    }));
    registry.hasLocalClientConnection.mockReset();
    localToolSessionRegistry.isConnected.mockReset();
  });

  it('localSessionSkillSyncReachesEveryConnectionOfTheDeviceSoDesktopCanAnswerForAnOfflineCliConnection', async () => {
    // 回归：mao-agent 建的 LOCAL 会话绑定 CLI 的设备，用户在桌面端对话。
    // 桌面端与 mao-agent 共用 ~/.mao/agent-cli/device.json 拿到同一个 deviceId，但它们是
    // 两条独立 WS 连接；mao-agent 退出后它的连接可能仍在（半死空壳，收到请求也不回报）。
    // 只按 deviceExecutors 里那一条投递时桌面端收不到 skill_sync_required，
    // 60s 后会话失败（线上 session 2297）。
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(130, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('local-device-family');
    localToolSessionRegistry.isConnected.mockResolvedValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    // 会话已绑定 CLI 设备（离线）。绑定不可改绑，但桌面端与 mao-agent 共用同一 deviceId，
    // 同步帧仍按 deviceId 投给该设备下所有存活连接，桌面端可直接接手响应。
    localToolSessionRegistry.resolveTarget.mockResolvedValue({ userId: 7, deviceId: 'shared-device' });
    registry.hasDeviceConnection.mockReturnValue(false);
    // 客户端回报完成：echo 服务端刚下发的 syncId（handleSkillSyncDone 按轮次匹配），
    // 并上报执行端技能目录（提示词据此拼 SKILL.md）。
    registry.sendToDeviceFamily.mockImplementation((_userId: number, _deviceId: string, event: { data?: { syncId?: string } }) => {
      void handler.handleTextMessage(ws, JSON.stringify({
        type: 'skill_sync_done', sessionId: 11, success: true, syncId: event?.data?.syncId,
        localSkillsDir: '~/.mao/runtime/mao.example.com/11/skills',
      }));
      return { targetCount: 1, successCount: 1, failureCount: 0 };
    });
    harnessService.executeFromEvent.mockImplementation(async () => undefined);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: '看下我电脑的硬盘情况' },
    }));
    await executor.runAll();

    // 技能同步帧必须按 deviceId 覆盖同机所有连接，而不是只发给 deviceExecutors 里那一条
    expect(registry.sendToDeviceFamily).toHaveBeenCalledWith(
      7, 'shared-device', expect.objectContaining({ type: 'skill_sync_required', sessionId: 11 }),
    );
    // 同步成功，执行继续
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
    expect(sessionService.updateLocalSkillsDir).toHaveBeenCalledWith(
      11, '~/.mao/runtime/mao.example.com/11/skills',
    );
    expect(taskTerminalService.finishExecution).not.toHaveBeenCalledWith(
      11, 7, 'FAILED', expect.anything(), expect.anything(),
    );
    registry.hasLocalClientConnection.mockReset();
    localToolSessionRegistry.isConnected.mockReset();
    localToolSessionRegistry.resolveTarget.mockReset();
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
  });

  it('mcpSyncRequiredCarriesSessionWorkspaceSoDaemonCanStaySilentOutsideTrustRoot', async () => {
    // 信任根外的 MCP 同步必须能看出工作区：daemon 只在事件带了 workspace 且落在根外时保持静默。
    // 技能同步帧已经带 workspace；MCP 帧若缺这个字段，daemon 会把缺省当成信任根内并回包。
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), workspace: '/outside/proj' });
    sessionService.saveMessage.mockResolvedValue(message(132, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('local-mcp-workspace');
    localToolSessionRegistry.isConnected.mockResolvedValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    localToolSessionRegistry.resolveTarget.mockResolvedValue({ userId: 7, deviceId: 'shared-device' });
    registry.hasDeviceConnection.mockReturnValue(false);
    mcpSyncService.loadAgentServers.mockResolvedValue([{ id: 9, name: 'fs', serverType: 'STDIO' }]);
    mcpSyncService.buildSyncPayload.mockReturnValue({
      servers: [{ name: 'fs', type: 'STDIO', command: 'npx' }],
    });
    let mcpEvent: { type?: string; data?: Record<string, unknown> } | undefined;
    registry.sendToDeviceFamily.mockImplementation((_userId: number, _deviceId: string, event: { type?: string; data?: { syncId?: string } }) => {
      if (event?.type === 'skill_sync_required') {
        void handler.handleTextMessage(ws, JSON.stringify({
          type: 'skill_sync_done', sessionId: 11, success: true, syncId: event.data?.syncId,
        }));
      }
      if (event?.type === 'mcp_sync_required') {
        mcpEvent = event;
        void handler.handleTextMessage(ws, JSON.stringify({
          type: 'mcp_tools_report', sessionId: 11, syncId: event.data?.syncId, servers: [],
        }));
      }
      return { targetCount: 1, successCount: 1, failureCount: 0 };
    });
    harnessService.executeFromEvent.mockImplementation(async () => undefined);

    try {
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 11, data: { content: '看下我电脑的硬盘情况' },
      }));
      await executor.runAll();

      expect(mcpEvent?.type).toBe('mcp_sync_required');
      expect(mcpEvent?.data?.workspace).toBe('/outside/proj');
    } finally {
      registry.hasLocalClientConnection.mockReset();
      localToolSessionRegistry.isConnected.mockReset();
      localToolSessionRegistry.resolveTarget.mockReset();
      localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
      registry.sendToDeviceFamily.mockReset();
      mcpSyncService.loadAgentServers.mockReset();
      mcpSyncService.loadAgentServers.mockImplementation(async () => []);
      mcpSyncService.buildSyncPayload.mockReset();
      mcpSyncService.buildSyncPayload.mockImplementation(() => ({}));
    }
  });

  it('localSessionSkillSyncFailsFastInsteadOfWaiting60sWhenNoLocalClientCanBeDelivered', async () => {
    // 回归：设备族里一个可投递连接都没有（整机离线）时，必须立刻以真实原因失败，
    // 不再空等 60s 超时（超时文案会把「客户端没连上」误导成「客户端没回应」）。
    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(131, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('local-no-delivery');
    localToolSessionRegistry.isConnected.mockResolvedValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);
    localToolSessionRegistry.resolveTarget.mockResolvedValue({ userId: 7, deviceId: 'cli-device' });
    registry.hasDeviceConnection.mockReturnValue(false);
    registry.sendToDeviceFamily.mockReturnValue({ targetCount: 0, successCount: 0, failureCount: 0 });

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hello' },
    }));
    await executor.runAll();

    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'FAILED', 'local-no-delivery', expect.stringContaining('没有可用的本地执行端连接'),
    );
    registry.hasLocalClientConnection.mockReset();
    localToolSessionRegistry.isConnected.mockReset();
    localToolSessionRegistry.resolveTarget.mockReset();
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
  });

  it('localSessionFailsWithConnectionReasonWhenNoLocalClientIsRegistered', async () => {    vi.clearAllMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'IDLE'));
    sessionService.saveMessage.mockResolvedValue(message(121, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('local-event-2');
    localToolSessionRegistry.isConnected.mockResolvedValue(true);
    registry.hasLocalClientConnection.mockReturnValue(false);

    await handler.handleTextMessage(ws, JSON.stringify({
      type: 'send_message', sessionId: 11, data: { content: 'hello' },
    }));
    await executor.runAll();

    expect(registry.sendToLocalClients).not.toHaveBeenCalled();
    expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(
      11, 7, 'FAILED', 'local-event-2', expect.stringContaining('客户端连接'),
    );
    registry.hasLocalClientConnection.mockReset();
    localToolSessionRegistry.isConnected.mockReset();
  });

  it('resendsPendingSkillSyncAfterReconnectOnlyForSameUserAndDevice', async () => {
    // 重连补发（技能同步可靠性方案 §4.2）：下发瞬间旧连接半开丢帧，客户端重连鉴权成功后
    // 用同一 syncId 重发原帧；只有 userId + deviceId 同时匹配的本地执行连接会收到，
    // 他用户连接即使伪造相同 deviceId 也收不到（deviceId 来自可复制的 device.json）。
    vi.clearAllMocks();
    registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
    jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
    const pending = {
      syncId: 'sync-replay-1', userId: 7, deviceId: 'dev-1',
      event: { type: 'skill_sync_required', sessionId: 11, data: { syncId: 'sync-replay-1', syncUrl: '/v1/skills/sync-package?sessionId=11' } },
      dispatchedAt: Date.now(), resolve: vi.fn(), reject: vi.fn(),
    };
    const pendings = (handler as unknown as { pendingSkillSyncs: Map<number, typeof pending> }).pendingSkillSyncs;
    pendings.set(11, pending);
    try {
      const reconnected: WsSocket = { id: 'ws-replay', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
      await handler.handleTextMessage(reconnected, JSON.stringify({
        type: 'auth', token: 'valid.jwt.token', client: 'electron',
        device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
      }));
      expect(registry.sendToConnection).toHaveBeenCalledWith(reconnected, pending.event);

      // 他用户的连接：即使自报相同 deviceId 也不补发（防跨用户泄漏 sessionId/workspace）
      registry.getUserId.mockReturnValueOnce(null).mockReturnValue(8);
      jwtService.getAccessTokenMetadata.mockReturnValue({ userId: 8, expiresAt: Date.now() + 60_000 });
      registry.sendToConnection.mockClear();
      const foreign: WsSocket = { id: 'ws-foreign', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
      await handler.handleTextMessage(foreign, JSON.stringify({
        type: 'auth', token: 'valid.jwt.token', client: 'electron',
        device: { id: 'dev-1', name: 'Other', platform: 'linux' },
      }));
      expect(registry.sendToConnection).not.toHaveBeenCalledWith(foreign, pending.event);

      // 浏览器连接（非本地执行端）：不补发
      registry.getUserId.mockReturnValueOnce(null).mockReturnValue(7);
      jwtService.getAccessTokenMetadata.mockReturnValue(authMetadata);
      registry.sendToConnection.mockClear();
      const browser: WsSocket = { id: 'ws-browser', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
      await handler.handleTextMessage(browser, JSON.stringify({
        type: 'auth', token: 'valid.jwt.token', client: 'browser',
        device: { id: 'dev-1', name: 'MyMac', platform: 'darwin' },
      }));
      expect(registry.sendToConnection).not.toHaveBeenCalledWith(browser, pending.event);
    } finally {
      pendings.delete(11);
      registry.hasDeviceConnection.mockReset();
      registry.hasDeviceConnection.mockReturnValue(false);
    }
  });

  describe('retry_execution for SUBAGENT sessions', () => {
    function subagentSession(mode: string, phase: string): Session {
      return {
        ...session(mode, phase),
        sessionType: 'SUBAGENT',
        parentSessionId: 10,
      };
    }

    function buildManagerMock() {
      return {
        cancelAllForParent: vi.fn(),
        beginRetry: vi.fn(async () => ({ ok: true, taskId: 55, attemptNo: 2 })),
        completeRetry: vi.fn(),
        // 重试上下文走 buildSubContext 裁剪（BUG-2 修复）：WS 侧经 buildRetryContext + executePrepared
        buildRetryContext: vi.fn(async (childSessionId: number) => ({ sessionId: childSessionId })),
      };
    }

    function resetQueue() {
      messageQueueService.listPending.mockResolvedValue([]);
      messageQueueService.dequeue.mockResolvedValue(null);
    }

    function buildSubagentHandler(manager: ReturnType<typeof buildManagerMock>) {
      return new StreamingWsHandler({
        registry, titleService, harnessService, sessionService, taskTerminalService, messageQueueService,
        localToolSessionRegistry, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry, activityService,
        activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
        localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper,
        llmModelMapper, jwtService, agentExecutor: (fn) => executor.submit(fn),
        backgroundSubagentManager: manager,
      } as unknown as WsHandlerDeps);
    }

    it('forwards retry to subagent manager: begin before run and complete with final phase', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      resetQueue();
      const manager = buildManagerMock();
      const subHandler = buildSubagentHandler(manager);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(subagentSession('CLOUD', 'FAILED'));
      harnessService.executeFromEvent.mockResolvedValue(undefined);

      await subHandler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(manager.beginRetry).toHaveBeenCalledWith(10, 11);
      expect(manager.buildRetryContext).toHaveBeenCalledWith(11);
      expect(harnessService.executePrepared).toHaveBeenCalled();
      expect(manager.completeRetry).toHaveBeenCalledWith(10, 55, 'COMPLETED', 2);
      // 子代理重试不单独发布树信号：树聚合以根主会话为键，子代理 id 发出去无人消费
      expect(treeSignalPublisher.publishForSession).not.toHaveBeenCalled();
    });

    it('marks FAILED when retry execution throws', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      resetQueue();
      const manager = buildManagerMock();
      const subHandler = buildSubagentHandler(manager);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(subagentSession('CLOUD', 'FAILED'));
      harnessService.executePrepared.mockRejectedValue(new Error('boom'));

      await subHandler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(manager.completeRetry).toHaveBeenCalledWith(10, 55, 'FAILED', 2);
    });

    it('rejects retry when beginRetry fails without running execution', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      const manager = buildManagerMock();
      manager.beginRetry.mockResolvedValue({ ok: false, error: '任务尚未结束，无法重试' });
      const subHandler = buildSubagentHandler(manager);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(subagentSession('CLOUD', 'FAILED'));

      await subHandler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(manager.beginRetry).toHaveBeenCalledWith(10, 11);
      expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
      expect(harnessService.executePrepared).not.toHaveBeenCalled();
      expect(manager.completeRetry).not.toHaveBeenCalled();
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'error', sessionId: 11,
        data: expect.objectContaining({ message: '任务尚未结束，无法重试' }),
      }));
    });

    it('rolls back subagent execution to FAILED when setup fails after beginRetry', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      resetQueue();
      const manager = buildManagerMock();
      const subHandler = buildSubagentHandler(manager);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(subagentSession('CLOUD', 'FAILED'));
      // LOCAL 检查失败，模拟 beginRetry 成功后、执行提交前的失败出口
      sessionService.updatePhase.mockRejectedValue(new Error('db down'));

      await subHandler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(manager.completeRetry).toHaveBeenCalledWith(10, 55, 'FAILED', 2);
    });

    it('rejected executor rolls phase back to entry phase instead of staying RESUMING', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      resetQueue();
      // 线程池饱和：agentExecutor 同步抛拒绝错误
      const rejectingHandler = new StreamingWsHandler({
        registry, titleService, harnessService, sessionService, taskTerminalService, messageQueueService,
        localToolSessionRegistry, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry, activityService,
        activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
        localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper,
        llmModelMapper, jwtService,
        agentExecutor: () => { throw new Error('Agent executor rejected: active=8 queued=50 max=8 queueCapacity=50'); },
      } as unknown as WsHandlerDeps);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockReset();
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'FAILED'));
      const updatePhaseCalls: Array<[number, string]> = [];
      sessionService.updatePhase.mockReset();
      sessionService.updatePhase.mockImplementation(async (id: number, phase: string) => {
        updatePhaseCalls.push([id, phase]);
      });

      await rejectingHandler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));

      // 相位先推 RESUMING，提交被拒后必须收敛回进入时的终态 FAILED
      expect(updatePhaseCalls).toEqual([[11, 'RESUMING'], [11, 'FAILED']]);
      // 已告知用户「服务器繁忙」，且不能留下执行占位
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'error', sessionId: 11,
        data: expect.objectContaining({ message: '服务器繁忙，请稍后重试' }),
      }));
      expect(rejectingHandler.hasExecutionClaim(11)).toBe(false);
      expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
      sessionService.updatePhase.mockResolvedValue(undefined);
    });
  });

  describe('page tool bridge', () => {
    it('binds the embed connection when it subscribes to a session', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getClientType.mockReturnValue('embed');
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
      expect(registry.bindEmbedSession).toHaveBeenCalledWith(11, ws);
    });

    it('completes pending page requests only for the bound connection', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getEmbedSessionsForConnection.mockReturnValue([11]);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      embedPageToolRegistry.complete.mockReturnValue(true);
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'page_tool_result', sessionId: 11, requestId: 'req-1',
        data: { success: true, result: { ok: true }, snapshotId: 's1', pageVersion: 'v2' },
      }));
      expect(embedPageToolRegistry.complete).toHaveBeenCalledWith(11, 'req-1', ws, expect.objectContaining({
        success: true, snapshotId: 's1', pageVersion: 'v2',
      }));
    });

    it('ignores page tool results from a connection that is not bound to the session', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getEmbedSessionsForConnection.mockReturnValue([]);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'page_tool_result', sessionId: 11, requestId: 'req-1', data: { success: true },
      }));
      expect(embedPageToolRegistry.complete).not.toHaveBeenCalled();
    });

    it('fails pending page requests when the embed connection closes', () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getEmbedSessionsForConnection.mockReturnValue([11, 12]);
      handler.afterConnectionClosed(ws);
      expect(embedPageToolRegistry.failSession).toHaveBeenCalledWith(11, expect.stringContaining('页面连接'), 'embed_client_not_connected');
      expect(embedPageToolRegistry.failSession).toHaveBeenCalledWith(12, expect.stringContaining('页面连接'), 'embed_client_not_connected');
      expect(registry.unregister).toHaveBeenCalledWith(ws);
    });

    it('cancels pending page requests when the user stops the task', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
      expect(embedPageToolRegistry.failSession).toHaveBeenCalledWith(11, expect.stringContaining('停止'));
    });

    it('fails pending page requests when the embed connection unsubscribes', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getClientType.mockReturnValue('embed');
      registry.getEmbedSessionsForConnection.mockReturnValue([11]);
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'unsubscribe', sessionId: 11 }));
      expect(embedPageToolRegistry.failSession).toHaveBeenCalledWith(11, expect.stringContaining('取消订阅'), 'embed_client_not_connected');
      expect(registry.unbindEmbedSession).toHaveBeenCalledWith(11, ws);
    });

    it('fails pending page requests when the session is rebound to another embed connection', async () => {
      vi.clearAllMocks();
      registry.getUserId.mockReturnValue(7);
      registry.getClientType.mockReturnValue('embed');
      const other: WsSocket = { id: 'ws-2', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
      registry.getEmbedSessionBinding.mockReturnValue(other);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
      expect(embedPageToolRegistry.failSession).toHaveBeenCalledWith(11, expect.stringContaining('切换'), 'embed_client_not_connected');
      // 旧连接可能仍 OPEN：必须显式通知它中止在途页面动作，避免与新连接重复执行
      expect(registry.sendToConnection).toHaveBeenCalledWith(other, expect.objectContaining({
        type: 'page_tool_cancel', sessionId: 11,
      }));
      expect(registry.bindEmbedSession).toHaveBeenCalledWith(11, ws);
    });
  });

  describe('execution bookkeeping release', () => {
    /**
     * 走一次 send_message 让会话进入执行中。
     * body 返回永不 settle 的 promise 时不能 await（会挂死测试），故用 runToCompletion 控制。
     */
    async function startExecution(phase: string, eventId: string, body: () => Promise<void>, runToCompletion = true) {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      // 前序用例的簿记残留（如 IDLE 会话 cancel 后遗留的 pendingCancels）会让本次发送在
      // takePendingCancel 处被误判取消、claim 未提交即被删。先整体回收，保证与执行时序解耦。
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void })
        .releaseExecutionBookkeeping(11);
      // 前序用例可能给 updatePhase 挂了 rejection，这里必须复位，否则 setup 阶段就失败收尾。
      sessionService.updatePhase.mockReset();
      sessionService.updatePhase.mockResolvedValue(undefined);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', phase));
      sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
      harnessService.prepareMessage.mockResolvedValue(eventId);
      harnessService.executeFromEvent.mockImplementation(body);
      messageQueueService.listPending.mockResolvedValue([]);
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 11, data: { content: 'hi', eventId },
      }));
      if (runToCompletion) await executor.runAll();
    }

    /** 让会话进入执行中并保持挂起（执行体走不到 finally），模拟 LLM 流卡死。 */
    async function startStuckExecution(phase: string, eventId: string) {
      await startExecution(phase, eventId, () => new Promise<void>(() => { /* never settles */ }), false);
      expect(handler.hasExecutionClaim(11)).toBe(true);
    }

    it('cancel releases the claim even when the execution body never reaches finally', async () => {
      await startStuckExecution('IDLE', 'e-1');

      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));

      // 取消后簿记必须清零，否则该会话后续发送/重试全被 session_already_running 拒绝。
      expect(handler.hasExecutionClaim(11)).toBe(false);
      expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'CANCELLED', 'e-1');
      expect(agentLoop.removeCancelFlag).toHaveBeenCalledWith(11);
    });

    it('execution cancelled while queued converges at entry without clobbering the resent execution', async () => {
      // 发送 A（排队）→ 取消（落 CANCELLED + 释放簿记）→ 立即重发 B → 池依次开跑：
      // A 迟到开跑必须走入口取消复查收敛，不得覆盖 CANCELLED、不得删掉 B 的 claim/flag。
      await startExecution('IDLE', 'e-1', () => new Promise<void>(() => { /* never settles */ }), false);

      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
      expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(11, 7, 'CANCELLED', 'e-1');

      // 重发 B：正常执行到完成
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      messageQueueService.listPending.mockResolvedValue([]);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));
      sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
      harnessService.prepareMessage.mockResolvedValue('e-2');
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 11, data: { content: 'again', eventId: 'e-2' },
      }));
      await executor.runAll();

      // 恰好一次 RUNNING 相位写入（B 的）：A 迟到开跑若没有入口复查，会再写一次 RUNNING
      const runningWrites = vi.mocked(sessionService.updatePhase).mock.calls
        .filter(([id, phase]) => id === 11 && phase === 'RUNNING');
      expect(runningWrites).toHaveLength(1);
      expect(harnessService.executeFromEvent).toHaveBeenCalledTimes(1);
      // B 收尾后自己的簿记被正常回收（A 的迟到 finally 不得提前删掉它）
      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('execution cancelled while queued consumes the next queued message from its entry-converged finally', async () => {
      // 排队窗口取消与上条同构，但队列里还有一条 busy 入队的定时任务消息：
      // 入口复查提前退出后，finally 仍必须完成收敛职责——autoConsumeQueue 出队执行下一条
      // 并回写定时任务终态。预修复时提前 return 在 try 之外，整段 finally 被跳过：
      // 队列消息停滞（要等下一次执行自然结束才被消费）、绑定残留被后续执行 stale 回写。
      // 用独立 sessionId 隔离前置用例可能残留的簿记/会话锁，保证 A 真实入池排队。
      vi.useFakeTimers();
      vi.clearAllMocks();
      executor.tasks.length = 0;
      const own = (phase: string): Session => ({
        id: 15, userId: 7, agentId: 5, executionMode: 'CLOUD', phase,
        permissionLevel: 'READ_ONLY', status: 'ACTIVE',
      });
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(own('IDLE'));
      sessionService.saveMessage.mockResolvedValue(message(100, 'USER'));
      harnessService.prepareMessage.mockResolvedValue('e-own-1');
      harnessService.executeFromEvent.mockImplementation(() => new Promise<void>(() => { /* never settles */ }));
      messageQueueService.listPending.mockResolvedValue([]);
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 15, data: { content: 'hi', eventId: 'e-own-1' },
      }));

      sessionService.getSession.mockResolvedValue(own('IDLE'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 15 }));
      expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(15, 7, 'CANCELLED', 'e-own-1');

      // 队列里还有一条 busy 入队的定时任务消息（A 在途时用户继续入队）
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      const queued = { id: 8, sessionId: 15, userId: 7, content: 'queued-next', sortOrder: 1, images: null, scheduledTaskId: 9 };
      let pending = [queued];
      messageQueueService.listPending.mockImplementation(async () => pending);
      messageQueueService.dequeue.mockImplementation(async () => {
        const head = pending[0] ?? null;
        pending = [];
        return head;
      });
      sessionService.getSession.mockResolvedValue(own('CANCELLED'));
      const running = executor.runAll();
      await vi.advanceTimersByTimeAsync(500);
      await running;
      vi.useRealTimers();

      // A 的入口复查提前退出，但 finally 的 autoConsumeQueue 照常出队、落库并执行下一条
      expect(messageQueueService.dequeue).toHaveBeenCalledWith(15);
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'queue_message_consumed',
        sessionId: 15,
        data: expect.objectContaining({ content: 'queued-next' }),
      }));
      expect(harnessService.executeFromEvent).toHaveBeenCalled();
      // busy 入队的定时任务绑定被消费并回写终态，不会永久停在 QUEUED 或被后续执行 stale 回写
      expect(onScheduledTaskQueueConsumed).toHaveBeenCalledWith(9, 'CANCELLED');
      // A 迟到开跑不得再写 RUNNING，也不得误删后续执行的簿记
      const runningWrites = vi.mocked(sessionService.updatePhase).mock.calls
        .filter(([id, phase]) => id === 15 && phase === 'RUNNING');
      expect(runningWrites).toHaveLength(1);
      expect(handler.hasExecutionClaim(15)).toBe(false);
    });

    it('liveExecution cancelled in the pre-exec window settles the queued scheduled binding', async () => {
      // BUG-7 回归：executePersistedUserPrompt 的 takePendingCancel 分支原先只清
      // `scheduledTaskIds`（收件箱来源）就 return，漏掉 `queueScheduledTaskIds`
      // （busy 入队回写来源）→ 定时任务 lastExecutionStatus 永久停在 QUEUED，
      // 且残留绑定会被下一次执行 stale 回写。
      // 现两处早退路径 + runExecution finally 共用 settleQueuedScheduledBinding。
      vi.useFakeTimers();
      vi.clearAllMocks();
      executor.tasks.length = 0;
      const own = (phase: string): Session => ({
        id: 16, userId: 7, agentId: 5, executionMode: 'CLOUD', phase,
        permissionLevel: 'READ_ONLY', status: 'ACTIVE',
      });
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(own('IDLE'));
      sessionService.saveMessage.mockResolvedValue(message(101, 'USER'));
      sessionService.updatePhase.mockResolvedValue(undefined);
      harnessService.prepareMessage.mockResolvedValue('e-live-1');
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      messageQueueService.listPending.mockResolvedValue([]);

      // busy 入队已登记 queueSettlements（用户会话忙时又入队了一条定时任务消息）
      const queued = (handler as unknown as { queueSettlements: Map<number, { source: string; taskId: number | null; triggerId: number | null }> }).queueSettlements;
      queued.set(16, { source: 'SCHEDULED', taskId: 9, triggerId: null });
      // 用户在提交前窗口点了停止 → pendingCancels 登记；startedAt 取同一时刻使 takePendingCancel 命中
      const stoppedAt = Date.now();
      (handler as unknown as { pendingCancels: Map<number, number> }).pendingCancels.set(16, stoppedAt);

      await handler.executePersistedUserPrompt(
        own('IDLE'), 7, 'e-live-1', { id: 101, content: '定时任务' }, stoppedAt, 4242,
      );
      await executor.runAll();

      expect(taskTerminalService.finishExecution).toHaveBeenCalledWith(16, 7, 'CANCELLED', 'e-live-1');
      // busy 簿记必须被收敛：映射清空 + 回写 CANCELLED，不得永久停在 QUEUED
      expect(queued.has(16)).toBe(false);
      expect(onScheduledTaskQueueConsumed).toHaveBeenCalledWith(9, 'CANCELLED');
      // 收件箱来源簿记同样按归属清理，不残留到后续手工执行
      const live = (handler as unknown as { liveSourceBindings: Map<number, { source: string }> }).liveSourceBindings;
      expect(live.has(16)).toBe(false);
      vi.useRealTimers();
    });

    it('insert_message compensates when a failure lands after the queue row was deleted', async () => {
      // 插队：条件认领指定行 → saveMessage 落库 → sendQueueUpdated 抛 DB 异常 →
      // 必须删孤儿 USER 消息 + 回补队首（透传 scheduledTaskId），失败可观测不再静默。
      vi.clearAllMocks();
      executor.tasks.length = 0;
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
      sessionService.saveMessage.mockResolvedValue(message(77, 'USER'));
      sessionService.deleteMessageById.mockResolvedValue(undefined);
      messageQueueService.getById.mockResolvedValue({ id: 5, sessionId: 11, status: 'PENDING', content: 'insert-me', images: null, scheduledTaskId: 9 });
      // 预读只用于判断能否发起操作；认领与正文都来自锁内最新行
      messageQueueService.takeById.mockResolvedValue({ id: 5, sessionId: 11, userId: 7, status: 'CLAIMED', content: 'insert-me', images: null, scheduledTaskId: 9 });
      messageQueueService.enqueueHead.mockResolvedValue(undefined);
      // 第一次 listPending（删行后的 sendQueueUpdated）抛 DB 异常，补偿内重试恢复
      messageQueueService.listPending.mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]);

      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'insert_message', sessionId: 11, data: { queueId: 5 },
      }));
      await executor.runAll();

      expect(sessionService.deleteMessageById).toHaveBeenCalledWith(11, 77);
      expect(messageQueueService.enqueueHead).toHaveBeenCalledWith(11, 7, 'insert-me', null, 9, 'SCHEDULED', null, null, null, null, 0);
      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('interruptQueued compensates preserving signalInterrupt flag when failure lands after take', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'COMPLETED'));
      sessionService.saveMessage.mockResolvedValue(message(78, 'USER'));
      sessionService.deleteMessageById.mockResolvedValue(undefined);
      const queued = {
        id: 6, sessionId: 11, userId: 7, status: 'PENDING', content: '插队', images: null,
        sourceType: 'SIGNAL', signalWatcherId: 5, signalSingleTriggeredAt: '2026-12-19 10:00:00', signalInterrupt: 1,
      };
      messageQueueService.getById.mockResolvedValue(queued);
      messageQueueService.takeById.mockResolvedValue({ ...queued, status: 'CLAIMED' });
      messageQueueService.enqueueHead.mockResolvedValue(undefined);
      // 第一次 listPending（解析最早插队项）正常返回；第二次（认领后的队列刷新）抛 DB 异常触发补偿
      messageQueueService.listPending
        .mockResolvedValueOnce([queued])
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValue([]);

      handler.interruptQueued(11, 7, 6);
      await executor.runAll();

      expect(sessionService.deleteMessageById).toHaveBeenCalledWith(11, 78);
      expect(messageQueueService.enqueueHead).toHaveBeenCalledWith(
        11, 7, '插队', null, null, 'SIGNAL', null, null, 5, '2026-12-19 10:00:00', 1,
      );
      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('cancel_side_task releases the claim for the side session', async () => {
      await startStuckExecution('IDLE', 'e-2');

      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel_side_task', sideSessionId: 11 }));

      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('retry self-heals a claim left behind by a cancelled execution', async () => {
      await startStuckExecution('IDLE', 'e-3');

      // 用户取消：DB 落终态，但执行体挂起走不到 finally，claim 残留。
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
      expect(handler.hasExecutionClaim(11)).toBe(false);

      // 手动把 claim 放回内存，模拟「取消路径尚未回收」的存量脏数据（线上 2026 即此态）。
      // 直接用公开行为触发一次发送会自带 claim，故这里改为复现用户点击「继续」的路径：
      // 取消已把取消标志置位，自愈逻辑应据此判定陈旧并放行重试。
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      messageQueueService.listPending.mockResolvedValue([]);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(harnessService.executeFromEvent).toHaveBeenCalled();
      expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'RESUMING');
    });

    it('retry on a normal session republishes the tree signal so stale treeFailed is cleared', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      registry.getUserId.mockReturnValue(7);
      sessionService.updatePhase.mockReset();
      sessionService.updatePhase.mockResolvedValue(undefined);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'FAILED'));
      sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
      harnessService.prepareMessage.mockResolvedValue('e-retry-tree');
      harnessService.executeFromEvent.mockResolvedValue(undefined);
      messageQueueService.listPending.mockResolvedValue([]);

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));
      await executor.runAll();

      expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'RUNNING');
      expect(treeSignalPublisher.publishForSession).toHaveBeenCalledWith(11);
    });

    it('retry still refuses while a live execution is in flight', async () => {
      // 执行中、无取消标志：真正的在途执行。DB phase 已终态（重试入口要求）但执行仍在跑，
      // 必须拒绝，不能让用户重试出一个并发执行。
      await startStuckExecution('IDLE', 'e-4');
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'retry_execution', sessionId: 11 }));

      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'session_already_running', sessionId: 11,
        data: expect.objectContaining({ code: 'session_already_running', executionId: 'e-4' }),
      }));
      expect(harnessService.executeFromEvent).not.toHaveBeenCalled();

      // 收尾：拒绝不应留下在途执行，否则污染后续用例。
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));
      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('send self-heals a claim left behind by a cancelled execution', async () => {
      await startStuckExecution('IDLE', 'e-5');

      // 取消后 DB 已是终态；取消标志已置位，下一次发送应被自愈放行而非拒绝。
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'cancel', sessionId: 11 }));

      harnessService.executeFromEvent.mockResolvedValue(undefined);
      messageQueueService.listPending.mockResolvedValue([]);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'CANCELLED'));

      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 11, data: { content: 'again', eventId: 'e-6' },
      }));
      await executor.runAll();

      expect(registry.send).not.toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'session_already_running', sessionId: 11,
      }));
      expect(sessionService.saveMessage).toHaveBeenCalled();
      expect(sessionService.updatePhase).toHaveBeenCalledWith(11, 'RUNNING');
    });
  });

  describe('compact_now (手动整理上下文)', () => {
    it('空闲路径：先占 claim 再动作、全程持有、合成 listener 下发、finally 释放且不置位信号', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      compactionSignalBus.clear(11);

      let claimDuringCompaction = false;
      let listenerSeen: unknown = null;
      harnessService.requestCompaction.mockImplementation(async (_sid: number, listener: unknown) => {
        claimDuringCompaction = handler.hasExecutionClaim(11);
        listenerSeen = listener;
        return true;
      });

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'compact_now', sessionId: 11 }));

      expect(harnessService.requestCompaction).toHaveBeenCalledTimes(1);
      // 判定与占坑之间无 await：压缩期间会话始终 busy，send_message 会被拒绝
      expect(claimDuringCompaction).toBe(true);
      // 空闲路径必须合成 listener，否则压缩全程 UI 失明
      expect(listenerSeen).not.toBeNull();
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'compaction_result', sessionId: 11,
        data: expect.objectContaining({ compacted: true }),
      }));
      // finally 释放 claim，会话恢复可发送
      expect(handler.hasExecutionClaim(11)).toBe(false);
      // 空闲路径不应置位信号（那是运行中路径）
      expect(compactionSignalBus.has(11)).toBe(false);
    });

    it('空闲路径失败：requestCompaction 抛错时经压缩通道回传 compaction_result{failed}，不发通用 error（避免误标会话 FAILED）', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      compactionSignalBus.clear(11);

      harnessService.requestCompaction.mockRejectedValue(new Error('模型整理失败'));

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'compact_now', sessionId: 11 }));

      // 失败回执走压缩通道：compaction_result{compacted:false, failed:true, message}
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
        type: 'compaction_result', sessionId: 11,
        data: expect.objectContaining({ compacted: false, failed: true, message: '模型整理失败' }),
      }));
      // 关键回归：绝不发通用 error 事件（error 会把整条空闲会话标成执行 FAILED）
      const errorSends = vi.mocked(registry.send).mock.calls.filter((c) => (c[1] as WsEvent).type === 'error');
      expect(errorSends).toHaveLength(0);
      // finally 仍释放 claim
      expect(handler.hasExecutionClaim(11)).toBe(false);
    });

    it('越权会话拒绝：非属主不触发压缩', async () => {      vi.clearAllMocks();
      executor.tasks.length = 0;
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue({ ...session('CLOUD', 'IDLE'), userId: 999 });
      harnessService.requestCompaction.mockClear();

      await handler.handleTextMessage(ws, JSON.stringify({ type: 'compact_now', sessionId: 11 }));

      expect(harnessService.requestCompaction).not.toHaveBeenCalled();
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'error', sessionId: 11 }));
    });

    it('运行中路径：置位信号交 loop 消费，不直接压缩，回执已排队；重复点击幂等', async () => {
      vi.clearAllMocks();
      executor.tasks.length = 0;
      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      sessionService.updatePhase.mockReset();
      sessionService.updatePhase.mockResolvedValue(undefined);
      registry.getUserId.mockReturnValue(7);
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'IDLE'));
      sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
      harnessService.prepareMessage.mockResolvedValue('e-1');
      harnessService.executeFromEvent.mockImplementation(() => new Promise<void>(() => { /* 挂起不 settle */ }));
      messageQueueService.listPending.mockResolvedValue([]);
      compactionSignalBus.clear(11);

      // 发送进入执行中且挂起 → claim 被持有（不 runAll，执行体走不到 finally）
      await handler.handleTextMessage(ws, JSON.stringify({
        type: 'send_message', sessionId: 11, data: { content: 'hi', eventId: 'e-1' },
      }));
      expect(handler.hasExecutionClaim(11)).toBe(true);

      harnessService.requestCompaction.mockClear();
      sessionService.getSession.mockResolvedValue(session('CLOUD', 'RUNNING'));
      // 连点两次验证幂等（Set 语义，信号不叠加）
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'compact_now', sessionId: 11 }));
      await handler.handleTextMessage(ws, JSON.stringify({ type: 'compact_now', sessionId: 11 }));

      expect(harnessService.requestCompaction).not.toHaveBeenCalled();
      expect(compactionSignalBus.has(11)).toBe(true);   // 由 loop 下一工具轮边界消费
      expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'compaction_queued', sessionId: 11 }));

      (handler as unknown as { releaseExecutionBookkeeping: (id: number) => void }).releaseExecutionBookkeeping(11);
      compactionSignalBus.clear(11);
    });
  });

  // 本 describe 内其他用例会留下 executeFromEvent / agentMapper 的实现（clearAllMocks 不清实现），
  // 认领链路用例需显式复位，否则会继承挂起实现导致 5s 超时。
  function resetExecutionMocks(): void {
    harnessService.executeFromEvent.mockReset();
    harnessService.executeFromEvent.mockResolvedValue(undefined);
    agentMapper.selectById.mockReset();
    agentMapper.selectById.mockResolvedValue(null);
  }

  it('claimsUnboundLocalSessionForInboundElectronDevice', async () => {
    vi.clearAllMocks();
    resetExecutionMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    registry.getOnlineDeviceIds.mockReturnValue([]);
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });
    sessionService.claimTargetDevice.mockResolvedValue({ targetDeviceId: 'dev-a', targetDeviceName: 'Mac A' });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    messageQueueService.listPending.mockResolvedValue([]);
    localToolSessionRegistry.isConnected.mockReturnValue(true);
    // 本用例只验证认领链路走到执行：agent 置空跳过 LOCAL 技能同步（需客户端回报）

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));
    await executor.runAll();

    expect(sessionService.claimTargetDevice).toHaveBeenCalledWith(11, 'dev-a', 'Mac A');
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, 'dev-a');
    expect(harnessService.executeFromEvent).toHaveBeenCalled();
  });

  it('claimsUnboundLocalSessionForTheOnlyOnlineCompatibleDevice', async () => {
    vi.clearAllMocks();
    resetExecutionMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-a']);
    registry.getDevice.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });
    sessionService.claimTargetDevice.mockResolvedValue({ targetDeviceId: 'dev-a', targetDeviceName: 'Mac A' });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    messageQueueService.listPending.mockResolvedValue([]);
    localToolSessionRegistry.isConnected.mockReturnValue(true);

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));
    await executor.runAll();

    expect(sessionService.claimTargetDevice).toHaveBeenCalledWith(11, 'dev-a', 'Mac A');
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, 'dev-a');
  });

  it('rejectsHistoryLocalSendWhenMultipleDevicesAreOnline', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-a', 'dev-b']);
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));

    expect(sessionService.claimTargetDevice).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', sessionId: 11,
      data: expect.objectContaining({ message: expect.stringContaining('macOS') }),
    }));
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
  });

  it('rejectsHistoryLocalSendWhenOnlyDevicePlatformMismatches', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-win']);
    registry.getDevice.mockReturnValue({ id: 'dev-win', name: 'Workstation', platform: 'win32' });
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));

    expect(sessionService.claimTargetDevice).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', sessionId: 11,
      data: expect.objectContaining({ message: expect.stringContaining('macOS') }),
    }));
    expect(harnessService.executeFromEvent).not.toHaveBeenCalled();
  });

  it('usesExistingBindingWithoutClaimingAgain', async () => {    vi.clearAllMocks();
    resetExecutionMocks();
    executor.tasks.length = 0;
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-a', 'dev-b']);
    localToolSessionRegistry.resolveTarget.mockResolvedValue({ userId: 7, deviceId: 'dev-a' });
    registry.getDevice.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, targetDeviceId: 'dev-a' });
    sessionService.saveMessage.mockResolvedValue(message(99, 'USER'));
    harnessService.prepareMessage.mockResolvedValue('event-1');
    messageQueueService.listPending.mockResolvedValue([]);
    localToolSessionRegistry.isConnected.mockReturnValue(true);

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'send_message', sessionId: 11, data: { content: 'hello' } }));
    await executor.runAll();

    expect(sessionService.claimTargetDevice).not.toHaveBeenCalled();
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, 'dev-a');
  });

  it('claimsUnboundLocalSessionWhenElectronSubscribesToIdleSession', async () => {
    // 订阅即认领放宽（技术方案 2026-11-05 D15 补充）：桌面端打开历史老会话不再限执行中，
    // 连接自带设备身份即条件认领，用户尚未发送就完成登记。
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    registry.getOnlineDeviceIds.mockReturnValue([]);
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });
    sessionService.claimTargetDevice.mockResolvedValue({ targetDeviceId: 'dev-a', targetDeviceName: 'Mac A' });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(sessionService.claimTargetDevice).toHaveBeenCalledWith(11, 'dev-a', 'Mac A');
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, 'dev-a');
  });

  it('doesNotClaimOnBrowserSubscribeToIdleSession', async () => {
    // 浏览器无设备身份：空闲会话保持原口径不认领（仅执行中触发），不因放宽而扩大认领面。
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-a']);
    registry.getDevice.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'IDLE'), id: 11, platform: 'darwin' });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(sessionService.claimTargetDevice).not.toHaveBeenCalled();
    expect(localToolSessionRegistry.setTargetForSession).not.toHaveBeenCalled();
  });

  it('claimsOnBrowserSubscribeToActiveSessionViaUniqueOnlineDevice', async () => {
    // 放宽不回归原行为：浏览器订阅执行中会话，仍按唯一在线设备 + 平台一致认领。
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceInfo.mockReturnValue(null);
    registry.getOnlineDeviceIds.mockReturnValue(['dev-a']);
    registry.getDevice.mockReturnValue({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    localToolSessionRegistry.resolveTarget.mockResolvedValue(null);
    sessionService.getSession.mockResolvedValue({ ...session('LOCAL', 'RUNNING'), id: 11, platform: 'darwin' });
    sessionService.claimTargetDevice.mockResolvedValue({ targetDeviceId: 'dev-a', targetDeviceName: 'Mac A' });

    await handler.handleTextMessage(ws, JSON.stringify({ type: 'subscribe', sessionId: 11 }));

    expect(sessionService.claimTargetDevice).toHaveBeenCalledWith(11, 'dev-a', 'Mac A');
    expect(localToolSessionRegistry.setTargetForSession).toHaveBeenCalledWith(11, 7, 'dev-a');
  });

  // 工具请求按「请求 → 下发连接」归属清理：连接断开只失败它收到的请求，
  // 同设备其它连接（执行连接交接后）在途的请求必须保留。
  it('failsOnlyRequestsDispatchedToTheClosingConnection', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-a');
    registry.hasDeviceConnection.mockReturnValue(true);
    registry.hasLocalClientConnection.mockReturnValue(true);

    handler.afterConnectionClosed(ws);

    expect(localToolSessionRegistry.failAllForSocket).toHaveBeenCalledWith(ws);
    expect(localToolSessionRegistry.failAllForDevice).not.toHaveBeenCalled();
    expect(localToolSessionRegistry.failAllForUser).not.toHaveBeenCalled();
  });

  it('alsoFailsAllDeviceRequestsWhenDeviceHasNoConnectionLeft', () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    registry.getDeviceId.mockReturnValue('dev-a');
    registry.hasDeviceConnection.mockReturnValue(false);
    registry.hasLocalClientConnection.mockReturnValue(false);

    handler.afterConnectionClosed(ws);

    expect(localToolSessionRegistry.failAllForSocket).toHaveBeenCalledWith(ws);
    expect(localToolSessionRegistry.failAllForDevice).toHaveBeenCalledWith(7, 'dev-a');
    expect(localToolSessionRegistry.failAllForUser).toHaveBeenCalledWith(7);
  });

});

describe('StreamingWsHandler tool_approval.alwaysAllow（V135）', () => {
  const executor = new CapturingExecutor();
  const registry = {
    isConnectionAuthorized: vi.fn(() => true), sendToConnection: vi.fn(),
    closeConnection: vi.fn((socket: WsSocket, reason: string) => socket.close(1003, reason)),
    getUserId: vi.fn(), send: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(),
    register: vi.fn(), unregister: vi.fn(), hasLocalClientConnection: vi.fn(),
    sendToLocalClients: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })), sendToDevice: vi.fn(() => ({ targetCount: 0, successCount: 0, failureCount: 0 })), hasDeviceConnection: vi.fn(() => false), getDeviceExecutorSocket: vi.fn(() => null), getDeviceId: vi.fn(() => null), getDeviceInfo: vi.fn(() => null), getDevice: vi.fn(() => null), getOnlineDeviceIds: vi.fn(() => []), getActiveToolCalls: vi.fn(() => []), clearActiveToolCalls: vi.fn(),
    sendToDeviceFamily: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    isSessionThinking: vi.fn(() => false), setSessionThinking: vi.fn(),
    getClientType: vi.fn(() => 'browser'), isConnectionAutoApprove: vi.fn(() => false), bindEmbedSession: vi.fn(), unbindEmbedSession: vi.fn(),
    getEmbedSessionsForConnection: vi.fn(() => []), getEmbedSessionConnection: vi.fn(() => null),
    getEmbedSessionBinding: vi.fn(() => null),
  };
  const titleService = { scheduleForFirstUserMessage: vi.fn() };
  const harnessService = { prepareMessage: vi.fn(), executeFromEvent: vi.fn(), executePrepared: vi.fn(), executeSideFirstMessage: vi.fn(), forkParentMessages: vi.fn() };
  const sessionService = {
    getSession: vi.fn(), saveMessage: vi.fn(), updatePhase: vi.fn(), markPhaseIfIn: vi.fn(async () => true), updateField: vi.fn(),
    updateModelId: vi.fn(), assertModelSelectableForAgent: vi.fn(async () => {}), getMessages: vi.fn(), editMessageAndTruncate: vi.fn(), save: vi.fn(),
    updateLocalSkillsDir: vi.fn(),
    findOwnedMessage: vi.fn(async () => null), listSubagentSessions: vi.fn(async () => []),
    cleanupIncompleteTail: vi.fn(async () => 0), updateContextTokens: vi.fn(),
    getLastUserMessage: vi.fn(async () => null), deleteMessageById: vi.fn(async () => undefined),
  };
  const taskTerminalService = { finishExecution: vi.fn() };
  const messageQueueService = {
    listPending: vi.fn(async () => []), enqueue: vi.fn(), dequeue: vi.fn(), getById: vi.fn(), takeById: vi.fn(async () => null),
    delete: vi.fn(), moveToIndex: vi.fn(), enqueueHead: vi.fn(async () => undefined),
  };
  const localToolSessionRegistry = {
    setTargetForSession: vi.fn(), resolveTarget: vi.fn(async () => null), isConnected: vi.fn(), failAllForSession: vi.fn(), failAllForUser: vi.fn(), failAllForDevice: vi.fn(), failAllForSocket: vi.fn(),
    completeToolRequest: vi.fn(), completeToolRequestError: vi.fn(),
  };
  const embedPageToolRegistry = { request: vi.fn(), complete: vi.fn(), failSession: vi.fn(), isEmbedSession: vi.fn(() => false) };
  const askUserQuestionsRegistry = { failAllForSession: vi.fn(), getPendingForSession: vi.fn(() => []), complete: vi.fn() };
  const treeSignalPublisher = { publishIfSideTask: vi.fn(), publishForSession: vi.fn() };
  const approvalRegistry = {
    unregister: vi.fn(() => ({ removed: true, hint: null })),
    has: vi.fn(() => true),
    getRecentResolution: vi.fn(() => null),
  };
  const activityService = { record: vi.fn() };
  const activityHeartbeat = { touch: vi.fn(), clear: vi.fn() };
  const sessionTodoMapper = { deleteBySessionId: vi.fn(), selectBySessionId: vi.fn(async () => []) };
  const agentLoop = {
    registerCancelFlag: vi.fn(() => { let v = false; return { get: () => v, set: (n: boolean) => { v = n; } }; }),
    removeCancelFlag: vi.fn(), requestCancel: vi.fn(),
  };
  const shellSessionManager = { closeByConversation: vi.fn() };
  const skillSyncService = { syncToSession: vi.fn(), getRemovedSkillNames: vi.fn(() => []), recordLocalSyncDispatched: vi.fn(), takeLocalSyncDispatchedAt: vi.fn(() => null) };
  const localSkillRegistry = { report: vi.fn(), clear: vi.fn() };
  const localAgentsMdRegistry = { report: vi.fn(), clear: vi.fn() };
  const mcpSyncService = { loadAgentServers: vi.fn(async () => []), buildSyncPayload: vi.fn(() => ({})), clearSession: vi.fn(), resolveServerIdByName: vi.fn(), recordReport: vi.fn() };
  const mcpClientManager = { closeSession: vi.fn() };
  const agentMapper = { selectById: vi.fn(async () => ({ id: 5, name: 'Coder' })) };
  const llmModelMapper = { selectById: vi.fn(), selectDefault: vi.fn() };
  const jwtService = { getAccessTokenMetadata: vi.fn() };
  const ws: WsSocket = { id: 'ws-rule', readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };

  const createSessionRuleFromAlwaysAllow = vi.fn(async () => undefined);

  function buildHandler(extra: {
    approvalEscalationSuppressor?: { suppressByRequest: ReturnType<typeof vi.fn> };
    /** 覆盖默认桩，用于「真实 ApprovalRegistry」回归用例。 */
    approvalRegistry?: unknown;
  } = {}) {
    return new StreamingWsHandler({
      registry, titleService, harnessService, sessionService, taskTerminalService, messageQueueService,
      localToolSessionRegistry, askUserQuestionsRegistry, embedPageToolRegistry, treeSignalPublisher, approvalRegistry,
      approvalRuleService: { createSessionRuleFromAlwaysAllow },
      activityService, activityHeartbeat, sessionTodoMapper, agentLoop, shellSessionManager, skillSyncService,
      localSkillRegistry, localAgentsMdRegistry, mcpSyncService, mcpClientManager, agentMapper,
      llmModelMapper, jwtService, agentExecutor: (fn) => executor.submit(fn),
      ...extra,
    } as unknown as WsHandlerDeps);
  }

  it('toolApprovalSuppressesEscalationBeforeTheToolResult', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    const suppressByRequest = vi.fn(async () => undefined);
    await buildHandler({ approvalEscalationSuppressor: { suppressByRequest } }).handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-esc', approved: true,
    }));
    expect(suppressByRequest).toHaveBeenCalledWith(11, 'req-esc');
    expect(localToolSessionRegistry.completeToolRequest).not.toHaveBeenCalled();
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-esc', { approved: true, alwaysAllow: false });
  });

  it('deniedApprovalAlsoSuppressesEscalation', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    const suppressByRequest = vi.fn(async () => undefined);
    await buildHandler({ approvalEscalationSuppressor: { suppressByRequest } }).handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-deny', approved: false,
    }));
    expect(suppressByRequest).toHaveBeenCalledWith(11, 'req-deny');
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-deny', { approved: false, alwaysAllow: false });
  });

  it('escalationSuppressFailureDoesNotBlockUnregister', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    const suppressByRequest = vi.fn(async () => { throw new Error('db down'); });
    await buildHandler({ approvalEscalationSuppressor: { suppressByRequest } }).handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-err', approved: true,
    }));
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-err', { approved: true, alwaysAllow: false });
  });

  it('approvedAlwaysAllowConsumesHintFromClaimAndCreatesSessionRule', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    const hint = { ruleType: 'SHELL_PREFIX' as const, ruleValue: 'npm run', label: '本会话总是允许以 npm run 开头的命令' };
    approvalRegistry.unregister.mockResolvedValueOnce({ removed: true, hint });
    await buildHandler().handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-1', approved: true, alwaysAllow: true,
    }));
    expect(createSessionRuleFromAlwaysAllow).toHaveBeenCalledWith(7, 11, hint);
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-1', { approved: true, alwaysAllow: true });
  });

  it('denyFrameNeverCreatesRuleEvenWithAlwaysAllow', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    approvalRegistry.unregister.mockResolvedValueOnce({
      removed: true,
      hint: { ruleType: 'SHELL_PREFIX', ruleValue: 'npm run', label: 'x' },
    });
    await buildHandler().handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-2', approved: false, alwaysAllow: true,
    }));
    expect(createSessionRuleFromAlwaysAllow).not.toHaveBeenCalled();
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-2', { approved: false, alwaysAllow: true });
  });

  it('missingHintOrMissingRuleServiceFallsBackToPlainExecution', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    // hint 缺失（超时 / 重启 / 认领未带回）→ 忽略 alwaysAllow 只执行
    approvalRegistry.unregister.mockResolvedValueOnce({ removed: true, hint: null });
    await buildHandler().handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-3', approved: true, alwaysAllow: true,
    }));
    expect(createSessionRuleFromAlwaysAllow).not.toHaveBeenCalled();
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-3', { approved: true, alwaysAllow: true });
  });

  it('ruleCreationFailureDoesNotBlockUnregister', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    approvalRegistry.unregister.mockResolvedValueOnce({
      removed: true,
      hint: { ruleType: 'SHELL_PREFIX', ruleValue: 'npm run', label: 'x' },
    });
    createSessionRuleFromAlwaysAllow.mockRejectedValueOnce(new Error('db down'));
    await buildHandler().handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-4', approved: true, alwaysAllow: true,
    }));
    expect(approvalRegistry.unregister).toHaveBeenCalledWith(11, 'req-4', { approved: true, alwaysAllow: true });
  });

  it('losingFrameSkipsRuleTreeAndSuppress', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    const suppressByRequest = vi.fn(async () => undefined);
    approvalRegistry.unregister.mockResolvedValueOnce({ removed: false, hint: null });
    await buildHandler({ approvalEscalationSuppressor: { suppressByRequest } }).handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-5', approved: true, alwaysAllow: true,
    }));
    expect(createSessionRuleFromAlwaysAllow).not.toHaveBeenCalled();
    expect(treeSignalPublisher.publishForSession).not.toHaveBeenCalled();
    expect(suppressByRequest).not.toHaveBeenCalled();
  });

  it('nonPendingFrameResendsRecentResolutionOnlyToItsConnection', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    approvalRegistry.has.mockReturnValueOnce(false);
    approvalRegistry.getRecentResolution.mockReturnValueOnce({ approved: true, alwaysAllow: false });
    await buildHandler().handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-6', approved: true,
    }));
    expect(approvalRegistry.unregister).not.toHaveBeenCalled();
    expect(registry.sendToConnection).toHaveBeenCalledWith(
      ws,
      expect.objectContaining({ type: 'tool_approval_resolved', sessionId: 11, data: { requestId: 'req-6', approved: true } }),
    );
  });

  it('realRegistryClaimsVoteAndBroadcastsResolved', async () => {
    vi.clearAllMocks();
    registry.getUserId.mockReturnValue(7);
    sessionService.getSession.mockResolvedValue(session('LOCAL', 'WAITING_APPROVAL'));
    // 回归：handler 里若把 approvalRegistry.has 解构后调用会丢 this 抛错，
    // 投票被 processTextMessage 的兜底 catch 吞掉（既不认领也不广播 resolved）。
    const realWsSend = vi.fn();
    const realRegistry = new ApprovalRegistry(
      {
        enterWaitingApproval: vi.fn(async () => true),
        restoreRunningAfterApproval: vi.fn(async () => true),
      } as unknown as ConstructorParameters<typeof ApprovalRegistry>[0],
      {
        selectById: vi.fn(async () => ({
          id: 11, userId: 7, targetDeviceId: 'dev-1', targetDeviceName: 'MacBook',
        })),
      } as unknown as ConstructorParameters<typeof ApprovalRegistry>[1],
      { send: realWsSend, sendToConnection: vi.fn() } as unknown as ConstructorParameters<typeof ApprovalRegistry>[2],
    );
    await realRegistry.register(11, 'req-real-1', null, {
      toolName: 'shell',
      arguments: '{"command":"ls"}',
      workspace: '/tmp',
    });
    expect(realRegistry.has(11, 'req-real-1')).toBe(true);

    await buildHandler({ approvalRegistry: realRegistry }).handleTextMessage(ws, JSON.stringify({
      type: 'tool_approval', sessionId: 11, requestId: 'req-real-1', approved: true,
    }));

    expect(realRegistry.has(11, 'req-real-1')).toBe(false);
    const resolved = realWsSend.mock.calls
      .map((c) => c[1])
      .filter((e) => (e as { type?: string }).type === 'tool_approval_resolved');
    expect(resolved).toHaveLength(1);
    expect((resolved[0] as { data?: unknown }).data).toEqual({ requestId: 'req-real-1', approved: true });
  });

});
