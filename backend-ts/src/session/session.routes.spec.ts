import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerSessionRoutes } from './session.routes.js';
import { registerAdminSessionRoutes } from './admin-session.routes.js';
import { registerUploadTicketRoutes } from '../upload/upload-ticket.routes.js';
import type { SessionService } from './session.service.js';
import type { ActivityService } from './activity.service.js';
import type { MessageQueueService } from './message-queue.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { RunTraceService } from './run-trace.service.js';
import type { RunTraceRecordService } from './run-trace-record.service.js';
import type { SessionTodoRepository, SubagentExecutionRepository } from './activity.repository.js';
import type { AgentLookup, LlmModelLookup, LocalWorkspaceSummaryRow, PendingAskQuestion, UserLookup } from './types.js';
import { ErrorCode } from '../common/error-code.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { UploadTicketService } from '../upload/upload-ticket.service.js';
import { useTmpDir } from '../testing/tmp-dir.js';
import { InFlightToolRegistry } from '../harness/core/in-flight-tool-registry.js';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

const emptyAdminReadDeps = {
  activityService: { listProgressNotes: vi.fn(async () => []) } as unknown as ActivityService,
  todoRepo: { listBySession: vi.fn(async () => []) } as unknown as SessionTodoRepository,
  subagentExecutionRepo: { findByChildSessionIds: vi.fn(async () => []) } as unknown as SubagentExecutionRepository,
  approvalRegistry: { countForSessionIds: vi.fn(() => new Map()) },
  sessionCompactionEventService: { listBySessionId: vi.fn(async () => []) } as unknown as SessionCompactionEventService,
};

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    userId: 7,
    agentId: 9,
    title: 'hello',
    status: 'ACTIVE',
    phase: 'IDLE',
    unread: 0,
    elapsedMs: 0,
    createdAt: '2026-08-13 10:00:00',
    updatedAt: '2026-08-13 10:00:00',
    ...overrides,
  };
}

describe('session and admin routes', () => {
  async function app(options: {
    participated?: boolean;
    hasDeviceConnection?: (userId: number, deviceId: string) => boolean;
    getExecutorClientType?: (userId: number, deviceId: string) => string | null;
    getExecutorAutoApprove?: (userId: number, deviceId: string) => boolean | null;
    getTerminalHost?: (userId: number, deviceId: string) => string | null;
    localWorkspaceRows?: LocalWorkspaceSummaryRow[];
    dispatch?: { snapshotsFor: (rows: Array<{ id?: number | null }>) => Promise<Map<number, unknown>> } | null;
    pendingQuestions?: PendingAskQuestion[];
    sendSessionMessage?: (input: { userId: number; sessionId: number; data: Record<string, unknown>; clearTodos?: boolean }) => Promise<unknown>;
    answerSessionQuestion?: (userId: number, sessionId: number, requestId: string, answers: unknown[]) => Promise<'answered' | 'not_pending'>;
    notifySessionTitleUpdated?: (userId: number, sessionId: number, data: Record<string, unknown>) => void;
  } = {}) {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      createSession: vi.fn(async () => session()),
      getSession: vi.fn(async () => session()),
      listSessions: vi.fn(async () => [session()]),
      listFocusCandidates: vi.fn(async () => []),
      listSessionsByIds: vi.fn(async () => []),
      listLocalWorkspaceSummaries: vi.fn(async () => options.localWorkspaceRows ?? []),
      listSessionGroups: vi.fn(async () => []),
      listSessionsByGroup: vi.fn(),
      listSessionsByFilter: vi.fn(async () => ({ items: [session({ source: 'embed' })], total: 1, offset: 0, limit: 20, hasMore: false })),
      markSessionSource: vi.fn(async () => session({ source: 'embed' })),
      searchMessages: vi.fn(async () => ({ items: [], truncated: false })),
      filterSessions: vi.fn(async () => ({ ids: [], matches: new Map(), partial: false, scannedSessions: 0 })),
      getSearchLimits: vi.fn(async () => ({ maxDays: 90, scanSessions: 500, timeoutMs: 1500, concurrencyPerUser: 3, concurrencyGlobal: 5 })),
      listSessionsForDashboard: vi.fn(async () => ({ running: [], recent: [] })),
      listSideTaskSessions: vi.fn(async () => []),
      listDescendantSideTaskSessions: vi.fn(async () => []),
      listDescendantSideTaskSessionsByRoots: vi.fn(async () => new Map()),
      listLastUserMessagePreviews: vi.fn(async () => new Map()),
      listSubagentSessionsWithSideTasks: vi.fn(async () => []),
      deleteSession: vi.fn(),
      promoteSideTaskToMainSession: vi.fn(async () => session({ id: 2, sessionType: 'NORMAL', parentSessionId: null })),
      archiveSession: vi.fn(),
      unarchiveSession: vi.fn(),
      markAsRead: vi.fn(),
      markOwnedTreesRead: vi.fn(async () => [1]),
      updateTitle: vi.fn(),
      updateAvatar: vi.fn(),
      updateSummary: vi.fn(),
      updateProjectKey: vi.fn(),
      updatePermissionLevel: vi.fn(),
      updateMemoryInjectionDisabled: vi.fn(),
      updateModelId: vi.fn(),
      updateSessionAgent: vi.fn(),
      assertAgentSwitchable: vi.fn(),
      getMessagesByRounds: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
      getFileChangesByMessageIds: vi.fn(async () => new Map()),
      getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
      getFileChangeVoSummariesByMessageIds: vi.fn(async () => new Map()),
      getFileChangesByIds: vi.fn(async () => []),
      getMessageAttachment: vi.fn(async () => ({ mime: 'image/png', bytes: Buffer.from('img') })),
      findOwnedMessage: vi.fn(async () => null),
      getForkPreview: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
      editMessageAndTruncate: vi.fn(async () => ({ id: 2, sessionId: 1, role: 'USER', content: 'edited' })),
      listSessionsForAdmin: vi.fn(async () => ({ records: [session()], total: 1, current: 1, size: 20 })),
      listWorkspacesByUser: vi.fn(async () => []),
    } as unknown as SessionService;
    const agentLookup: AgentLookup = {
      findById: vi.fn(async () => ({ id: 9, name: 'Agent' })),
      findByIds: vi.fn(async () => [{ id: 9, name: 'Coder' }]),
      requireDefaultAgent: vi.fn(),
      listOptions: vi.fn(async () => [{ id: 9, name: 'Agent' }]),
    };
    const modelLookup: LlmModelLookup = {
      findById: vi.fn(),
      findByIds: vi.fn(async () => []),
      findDefault: vi.fn(async () => ({ id: 3, name: 'gpt', supportsVision: 1, status: 1, isDefault: 1 })),
    };
    const userLookup: UserLookup = {
      findByIds: vi.fn(async () => [{ id: 7, username: 'u', displayName: 'User' }]),
      listOptions: vi.fn(async () => [{ id: 7, username: 'u', displayName: 'User' }]),
    };
    const root = useTmpDir('mao-sess-');
    mkdirSync(join(root, '7', 'projects', 'demo'), { recursive: true });
    writeFileSync(join(root, '7', 'projects', 'demo', '.git'), '');
    const pathSandbox = { getWorkspaceRoot: () => root } as PathSandbox;
    const compactionEventService = { listBySessionId: vi.fn(async () => []) } as unknown as SessionCompactionEventService;
    const compactionRecordService = { findBySessionId: vi.fn(async () => null) };
    const runTraceService = { buildTrace: vi.fn(async () => ({ runs: [], hasMore: false, unattributed: null })) };
    const runTraceRecordService = {
      buildToolRecord: vi.fn(async (sessionId: number, toolCallId: string) => ({
        toolCallId, toolName: null, argumentsJson: null, resultContent: null, resultMetadata: null, call: null,
      })),
      buildCallRecord: vi.fn(async () => ({ call: null, tools: [] as unknown[], messages: [] })),
      buildMessageRecord: vi.fn(async (_sessionId: number, messageId: number) => ({
        messageId, role: 'USER', content: '消息原文', thinkingContent: null,
        tokenCount: 12, createdAt: '2026-10-22 10:00:00', updatedAt: '2026-10-22 10:00:00', edited: false,
      })),
    };
    const activityService = {
      listBySession: vi.fn(async () => []),
      // 执行进展播报历史（2026-11-30）：仓库按 id 倒序取，路由反转为升序下发
      listProgressNotes: vi.fn(async () => [] as Array<Record<string, unknown>>),
    } as unknown as ActivityService;
    const todoRepo = {
      listBySession: vi.fn(async () => []),
      existsById: vi.fn(async () => true),
      resetInProgressExcept: vi.fn(),
      updateFields: vi.fn(async () => true),
      logicalDelete: vi.fn(),
    } as unknown as SessionTodoRepository;
    const subagentExecutionRepo = {
      findByChildSessionIds: vi.fn(async () => []),
    } as unknown as SubagentExecutionRepository;
    const approvalRegistry = {
      countForSessionIds: vi.fn(() => new Map()),
    };
    const questionRegistry = {
      countPendingBySessionIds: vi.fn(() => new Map([[1, 2]])),
      getPendingForSession: vi.fn(() => options.pendingQuestions ?? []),
    };
    const sendSessionMessage = options.sendSessionMessage ?? vi.fn(async (input: { userId: number; sessionId: number }) => ({
      ok: true, sessionId: input.sessionId, eventId: null, messageId: 5, executionId: 'exec-1', queued: false,
    }));
    const answerSessionQuestion = options.answerSessionQuestion ?? vi.fn(async () => 'answered' as const);
    const notifySessionTitleUpdated = options.notifySessionTitleUpdated ?? vi.fn();
    registerSessionRoutes(fastify, {
      sessionService,
      agentLookup,
      modelLookup,
      activityService,
      todoRepo,
      dispatch: options.dispatch as never,
      messageQueueService: { listPending: vi.fn(async () => []) } as unknown as MessageQueueService,
      pathSandbox,
      subagentExecutionRepo,
      approvalRegistry,
      sessionCompactionEventService: compactionEventService,
      sessionCompactionService: compactionRecordService as unknown as SessionCompactionService,
      runTraceService: runTraceService as unknown as RunTraceService,
      runTraceRecordService: runTraceRecordService as unknown as RunTraceRecordService,
      existsSessionUnderWorkspace: vi.fn(async () => options.participated ?? false),
      hasDeviceConnection: options.hasDeviceConnection,
      getExecutorClientType: options.getExecutorClientType,
      getExecutorAutoApprove: options.getExecutorAutoApprove,
      getTerminalHost: options.getTerminalHost,
      askUserQuestionsRegistry: questionRegistry,
      sendSessionMessage: sendSessionMessage as never,
      answerSessionQuestion,
      notifySessionTitleUpdated,
    });
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup,
      agentLookup,
      modelLookup,
      activityService,
      todoRepo,
      subagentExecutionRepo,
      approvalRegistry,
      sessionCompactionEventService: compactionEventService,
      permissionService: { hasPermission: vi.fn(async () => true) },
      // 等待用户回答的问答计数来自内存注册表（phase 仍为 RUNNING），管理端展示据此覆盖文案
      askUserQuestionsRegistry: questionRegistry,
    });
    const uploadTicketService = {
      generateTicket: vi.fn(async () => ({
        uploadUrl: 'https://bucket.oss-cn-hangzhou.aliyuncs.com/uploads/1/1_a.png?x-oss-signature=sig',
        key: 'uploads/1/1_a.png',
        publicUrl: 'https://bucket.oss-cn-hangzhou.aliyuncs.com/uploads/1/1_a.png',
        expiration: '2026-11-21T03:35:45.000Z',
      })),
    } as unknown as UploadTicketService;
    registerUploadTicketRoutes(fastify, { uploadTicketService });
    return { fastify, sessionService, uploadTicketService, compactionEvents: compactionEventService, compactionRecordService, runTraceService, runTraceRecordService, activityService, root, questionRegistry, sendSessionMessage, answerSessionQuestion, notifySessionTitleUpdated };
  }

  it('PATCH 改标题后向本人广播 session_title_updated，别端缓存同步', async () => {
    const notifySessionTitleUpdated = vi.fn();
    const { fastify, sessionService } = await app({ notifySessionTitleUpdated });
    vi.mocked(sessionService.getSession).mockResolvedValue(
      session({ title: '新标题', sessionType: 'SIDE_TASK', parentSessionId: 5 }) as never,
    );
    const res = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { title: '新标题' } });
    expect(res.statusCode).toBe(200);
    expect(vi.mocked(sessionService.updateTitle)).toHaveBeenCalledWith(1, '新标题');
    expect(notifySessionTitleUpdated).toHaveBeenCalledWith(7, 1, {
      title: '新标题',
      parentSessionId: 5,
      sessionType: 'SIDE_TASK',
    });
  });

  it('covers session rest endpoints', async () => {
    const { fastify, sessionService } = await app();
    const json = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await fastify.inject({ method, url, payload });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    expect((await json('POST', '/v1/sessions', { title: 't', agentId: '9' })).body.data.agentName).toBe('Coder');
    expect((await json('GET', '/v1/sessions')).body.data).toHaveLength(1);
    vi.mocked(sessionService.listLastUserMessagePreviews).mockResolvedValueOnce(new Map([[1, '先核对这次改动范围']]));
    expect((await json('GET', '/v1/sessions')).body.data[0].lastUserText).toBe('先核对这次改动范围');
    expect((await json('GET', '/v1/sessions/groups')).body.data.groups).toEqual([]);
    expect((await json('GET', '/v1/sessions/search?keyword=hi&dateFrom=2026-08-01&dateTo=2026-08-07')).body.data)
      .toEqual({ items: [], truncated: false });
    expect((await json('GET', '/v1/sessions/dashboard')).body.data.running).toEqual([]);
    const projects = await json('GET', '/v1/sessions/cloud-projects');
    expect(projects.body.data[0].name).toBe('demo');
    expect(projects.body.data[0].isGit).toBe(true);
    expect((await json('GET', '/v1/sessions/1')).body.data.id).toBe(1);
    expect((await json('DELETE', '/v1/sessions/1')).body.code).toBe(0);
    expect((await json('POST', '/v1/sessions/1/promote-side-task')).body.data.id).toBe(2);
    expect((await json('PUT', '/v1/sessions/1/archive')).body.code).toBe(0);
    expect((await json('PUT', '/v1/sessions/1/unarchive')).body.code).toBe(0);
    expect((await json('PUT', '/v1/sessions/1/read')).body.code).toBe(0);
    expect((await json('PUT', '/v1/sessions/read', { ids: [1, '2'] })).body.data).toEqual({ ids: [1] });
    expect(vi.mocked(sessionService.markOwnedTreesRead)).toHaveBeenCalledWith(expect.any(Number), [1, 2]);
    expect((await json('PUT', '/v1/sessions/read', { ids: [] })).body.code).not.toBe(0);
    expect((await json('PATCH', '/v1/sessions/1', { title: 'n' })).body.code).toBe(0);
    expect((await json('GET', '/v1/sessions/1/side-tasks')).body.data).toEqual([]);
    expect((await json('GET', '/v1/sessions/1/subagents')).body.data).toEqual([]);
    expect((await json('GET', '/v1/sessions/1/messages')).body.data.messages).toEqual([]);
    // 用户端附件按需下载：compact 历史剥离 base64 后，<img> 走属主附件端点取字节（与 workspace-download 同 query token 通道）
    const attRes = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages/22/attachments/0' });
    expect(attRes.statusCode).toBe(200);
    expect(attRes.headers['content-type']).toContain('image/png');
    expect(attRes.headers['cache-control']).toContain('private');
    expect(attRes.rawPayload.equals(Buffer.from('img'))).toBe(true);
    expect(vi.mocked(sessionService.getMessageAttachment)).toHaveBeenCalledWith(1, 22, 0);
    const badAtt = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages/22/attachments/-1' });
    expect(JSON.parse(badAtt.body).code).not.toBe(0);
    expect((await json('PATCH', '/v1/sessions/1/messages/2', { content: 'x' })).body.data.content).toBe('edited');
    expect((await json('GET', '/v1/sessions/1/activities')).body.data).toEqual([]);
    expect((await json('GET', '/v1/sessions/1/todos')).body.data).toEqual([]);
    expect((await json('PATCH', '/v1/sessions/1/todos/3', { status: 'in_progress' })).body.code).toBe(0);
    expect((await json('DELETE', '/v1/sessions/1/todos/3')).body.code).toBe(0);
    expect((await json('GET', '/v1/sessions/1/queue')).body.data).toEqual([]);
    expect((await json('GET', '/v1/admin/sessions')).body.data.total).toBe(1);
    expect((await json('GET', '/v1/admin/sessions')).body.data.records[0].pendingQuestionCount).toBe(2);
    // 活跃时间窗参数原样透传给 service（默认窗口由后端兜底，显式参数优先）
    await json('GET', '/v1/admin/sessions?range=ALL&dateFrom=2026-11-01&dateTo=2026-11-06');
    expect(vi.mocked(sessionService.listSessionsForAdmin).mock.calls.at(-1)?.[10]).toEqual({
      range: 'ALL',
      dateFrom: '2026-11-01',
      dateTo: '2026-11-06',
    });
    expect((await json('GET', '/v1/admin/sessions/1')).body.data.id).toBe(1);
    expect((await json('GET', '/v1/admin/sessions/1')).body.data.pendingQuestionCount).toBe(2);
    expect((await json('GET', '/v1/admin/sessions/1/messages')).body.data.messages).toEqual([]);
    expect((await json('GET', '/v1/admin/sessions/options/users')).body.data[0].username).toBe('u');
    expect((await json('GET', '/v1/admin/sessions/options/agents')).body.data[0].name).toBe('Agent');
    expect(sessionService.getFileChangeSummariesByMessageIds).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('GET /sessions/cloud-projects 返回本人可见的通道工作区', async () => {
    const { fastify, sessionService, root } = await app();
    mkdirSync(join(root, 'feishu-chat', '2', 'oc_group'), { recursive: true });
    mkdirSync(join(root, 'feishu-chat', '2', 'private-7'), { recursive: true });
    // 异常/人工落盘的双前缀目录：与 private-7 生成同一个通道 key，只应出现一次
    mkdirSync(join(root, 'feishu-chat', '2', 'p2p-7'), { recursive: true });
    mkdirSync(join(root, 'feishu-chat', '2', 'private-8'), { recursive: true });
    vi.mocked(sessionService.listWorkspacesByUser).mockResolvedValueOnce([
      join(root, 'feishu-chat', '2', 'oc_group'),
    ]);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/cloud-projects' });
    const data = JSON.parse(res.body).data as Array<Record<string, unknown>>;
    expect(data.map((p) => p.name)).toEqual(['demo', 'feishu-2-private-7', 'feishu-chat-2-oc_group']);
    expect(data[1]).toMatchObject({ kind: 'channel', channel: 'feishu', chatType: 'private', accountId: '2' });
    // 双前缀目录并存时保留规范前缀（飞书 private-）的目录，去重结果不依赖 readdir 顺序
    expect(String(data[1].path)).toMatch(/private-7$/);
    expect(data[2]).toMatchObject({ kind: 'channel', channel: 'feishu', chatType: 'group', accountId: '2' });
    expect(data[0]).toMatchObject({ kind: 'project' });
    await fastify.close();
  });

  it('GET /sessions/search forwards explicit search filters and returns items/truncated only', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.searchMessages).mockResolvedValueOnce({
      items: [{
        sessionId: 1, title: '登录', sessionType: 'NORMAL', parentSessionId: null, rootSessionId: 1,
        updatedAt: '2026-08-07T10:00', phase: 'IDLE', status: 'ACTIVE', agentId: 9, agentName: 'Coder',
        hitCount: 1, hits: [{ messageId: 5, role: 'USER', snippet: '登录失败', createdAt: '2026-08-07T10:00' }],
      }],
      truncated: true,
    });
    const res = await fastify.inject({
      method: 'GET',
      url: '/v1/sessions/search?keyword=%E7%99%BB%E5%BD%95&agentId=9&sessionType=SIDE_TASK&dateFrom=2026-08-01&dateTo=2026-08-07',
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.items[0].sessionId).toBe(1);
    expect(body.data.truncated).toBe(true);
    expect(body.data).not.toHaveProperty('total');
    expect(body.data).not.toHaveProperty('page');
    expect(body.data).not.toHaveProperty('size');
    expect(body.data).not.toHaveProperty('path');
    expect(sessionService.searchMessages).toHaveBeenCalledWith(7, '登录', {
      agentId: 9, sessionType: 'SIDE_TASK', dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    await fastify.close();
  });

  it.each([
    'keyword=hi',
    'keyword=hi&dateFrom=2026-08-01',
    'keyword=hi&dateTo=2026-08-07',
  ])('GET /sessions/search forwards missing dates for service validation: %s', async (query) => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: `/v1/sessions/search?${query}` });
    expect(res.statusCode).toBe(200);
    expect(sessionService.searchMessages).toHaveBeenCalledWith(7, 'hi', {
      agentId: undefined,
      sessionType: undefined,
      dateFrom: query.includes('dateFrom=') ? '2026-08-01' : undefined,
      dateTo: query.includes('dateTo=') ? '2026-08-07' : undefined,
    });
    await fastify.close();
  });

  it('GET /sessions/:id/compaction 返回摘要现值，无记录时 data 为 null', async () => {
    const { fastify, compactionRecordService } = await app();

    // 无压缩记录：data 缺省（框架 Result.ok 对 null 省略 data 键），不算错
    const none = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/compaction' });
    expect(none.statusCode).toBe(200);
    const noneBody = JSON.parse(none.body);
    expect(noneBody.code).toBe(0);
    expect(noneBody.data ?? null).toBeNull();

    // 有记录：透传 summaryText / lastCompactedMsgId / compactCount / compactModel / updatedAt
    // updatedAt 用 MySQL dateStrings 的 'yyyy-MM-dd HH:mm:ss' 字符串形态，格式化结果与时区无关。
    (compactionRecordService.findBySessionId as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        summaryText: '这是上下文摘要',
        lastCompactedMsgId: 42,
        compactCount: 3,
        compactModel: 'gpt-test',
        updatedAt: '2026-10-06 12:00:00',
      });
    const got = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/1/compaction' })).body);
    expect(got.data).toEqual({
      summaryText: '这是上下文摘要',
      lastCompactedMsgId: 42,
      compactCount: 3,
      compactModel: 'gpt-test',
      updatedAt: '2026-10-06T12:00',
    });

    // 属主校验：越权会话拒绝（requireSessionOwner 抛 FORBIDDEN）
    const { fastify: f2, sessionService: svc2 } = await app();
    (svc2.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 1, userId: 999, agentId: 9 });
    const denied = await f2.inject({ method: 'GET', url: '/v1/sessions/1/compaction' });
    expect(denied.statusCode).not.toBe(200);
    expect(JSON.parse(denied.body).code).not.toBe(0);

    await fastify.close();
    await f2.close();
  });

  it('GET /sessions/:id/trace 透传分页锚点并钳制慢 / 贵阈值', async () => {
    const { fastify, runTraceService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace?beforeRunId=9&limit=50&slowMs=10&expensiveCost=99999' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).code).toBe(0);
    expect(runTraceService.buildTrace).toHaveBeenCalledWith(1, {
      beforeRunId: 9,
      limit: 50,
      slowMs: 1_000,
      expensiveCost: 1000,
      expensiveCostMicros: 1_000_000_000,
    });

    // 小数阈值原样透传：0.5 元 = 500000 micros，不能被整数 clamp 取整成 0
    vi.mocked(runTraceService.buildTrace).mockClear();
    await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace?expensiveCost=0.5' });
    expect(runTraceService.buildTrace).toHaveBeenCalledWith(1, expect.objectContaining({
      expensiveCost: 0.5,
      expensiveCostMicros: 500_000,
    }));

    // 缺省值：limit=5、slowMs=60s、贵阈值 0.5 元
    vi.mocked(runTraceService.buildTrace).mockClear();
    await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace' });
    expect(runTraceService.buildTrace).toHaveBeenCalledWith(1, {
      beforeRunId: null,
      limit: 5,
      slowMs: 60_000,
      expensiveCost: 0.5,
      expensiveCostMicros: 500_000,
    });

    // limit 下限也要钳：0 / 负值会让 service 把「本页被裁空」误判成「会话没有用户消息」，
    // 整会话调用倒进未归属且 hasMore=false
    for (const bad of ['0', '-5']) {
      vi.mocked(runTraceService.buildTrace).mockClear();
      await fastify.inject({ method: 'GET', url: `/v1/sessions/1/trace?limit=${bad}` });
      expect(vi.mocked(runTraceService.buildTrace).mock.calls[0][1]).toMatchObject({ limit: 1 });
    }

    // 越权会话拒绝（requireSessionOwner 抛 FORBIDDEN）
    const { fastify: f2, sessionService: svc2 } = await app();
    (svc2.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 1, userId: 999, agentId: 9 });
    const denied = await f2.inject({ method: 'GET', url: '/v1/sessions/1/trace' });
    expect(denied.statusCode).not.toBe(200);
    expect(JSON.parse(denied.body).code).not.toBe(0);

    await fastify.close();
    await f2.close();
  });

  // 记录详情下钻（技术方案 2026-10-22-run-trace-deep-dive §5.4）：两个端点按 key 分流，
  // 路径参数非法走空态 VO（200），不抛 404/500；归属复用 requireSessionOwner。
  it('GET /trace/records/tool/:toolCallId 透传 key，非法 toolCallId 走空态 VO', async () => {
    const { fastify, runTraceRecordService } = await app();
    const ok = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace/records/tool/call_1' });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).code).toBe(0);
    expect(JSON.parse(ok.body).data.toolCallId).toBe('call_1');
    expect(runTraceRecordService.buildToolRecord).toHaveBeenCalledWith(1, 'call_1');

    // 超长 toolCallId 由 Fastify 的 URL 上限先拒（414），路由内的长度钳制是深层防御：
    // 即使将来 URL 上限放宽，service 侧同样按空态 VO 处理，不会把超长串带进 LIKE 查询。
    vi.mocked(runTraceRecordService.buildToolRecord).mockClear();
    const long = 'x'.repeat(129);
    const tooLong = await fastify.inject({ method: 'GET', url: `/v1/sessions/1/trace/records/tool/${long}` });
    expect(tooLong.statusCode).toBe(414);
    expect(runTraceRecordService.buildToolRecord).not.toHaveBeenCalled();

    await fastify.close();
  });

  it('GET /trace/records/call/:llmCallId 原样透传，非法值由 service 判定落空态 VO（OD-3）', async () => {
    const { fastify, runTraceRecordService } = await app();
    const ok = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace/records/call/42' });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).code).toBe(0);
    expect(runTraceRecordService.buildCallRecord).toHaveBeenCalledWith(1, 42);

    for (const [raw, parsed] of [['0', 0], ['-5', -5], ['abc', Number.NaN], ['1.5', 1.5]] as const) {
      vi.mocked(runTraceRecordService.buildCallRecord).mockClear();
      const res = await fastify.inject({ method: 'GET', url: `/v1/sessions/1/trace/records/call/${raw}` });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).code).toBe(0);
      expect(runTraceRecordService.buildCallRecord).toHaveBeenCalledWith(1, parsed);
    }

    await fastify.close();
  });

  it('记录详情端点对越权会话拒绝（与 /trace 同一归属口径）', async () => {
    const { fastify, sessionService } = await app();
    (sessionService.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 1, userId: 999, agentId: 9 });
    const tool = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace/records/tool/call_1' });
    expect(tool.statusCode).not.toBe(200);
    expect(JSON.parse(tool.body).code).not.toBe(0);
    const call = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace/records/call/42' });
    expect(call.statusCode).not.toBe(200);
    expect(JSON.parse(call.body).code).not.toBe(0);
    await fastify.close();
  });

  it('PATCH /sessions/:id 切换 memoryInjectionDisabled（含 false）并回显到 VO', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getSession).mockResolvedValue(session({ memoryInjectionDisabled: 1 }) as never);
    const on = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { memoryInjectionDisabled: true } });
    expect(on.statusCode).toBe(200);
    expect(JSON.parse(on.body).data.memoryInjectionDisabled).toBe(true);
    expect(sessionService.updateMemoryInjectionDisabled).toHaveBeenCalledWith(1, true);

    // false 也必须触发写入（关闭开关），不能因为 `!= null` 短路被当成缺省跳过。
    const off = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { memoryInjectionDisabled: false } });
    expect(off.statusCode).toBe(200);
    expect(sessionService.updateMemoryInjectionDisabled).toHaveBeenCalledWith(1, false);
    await fastify.close();
  });

  it('PATCH /sessions/:id 更换与恢复会话头像（显式 null 才清空，非法值拒绝）', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getSession).mockResolvedValue(session() as never);

    const set = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { avatarUrl: '/uploads/a.png' } });
    expect(set.statusCode).toBe(200);
    expect(sessionService.updateAvatar).toHaveBeenCalledWith(1, '/uploads/a.png');

    // 恢复默认 = 显式 null；不传字段（undefined）不得误清
    const clear = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { avatarUrl: null } });
    expect(clear.statusCode).toBe(200);
    expect(sessionService.updateAvatar).toHaveBeenLastCalledWith(1, null);
    expect(sessionService.updateAvatar).toHaveBeenCalledTimes(2);

    const tooLong = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { avatarUrl: 'x'.repeat(501) } });
    expect(JSON.parse(tooLong.body).code).toBe(2001);
    const empty = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1', payload: { avatarUrl: '' } });
    expect(JSON.parse(empty.body).code).toBe(2001);
    expect(sessionService.updateAvatar).toHaveBeenCalledTimes(2);
    await fastify.close();
  });

  it('side-tasks recursive returns flattened descendants with parentSessionId', async () => {
    const { fastify, sessionService } = await app();
    const deep = session({ id: 30, parentSessionId: 20, permissionLevel: 'READ_ONLY', phase: 'RUNNING' });
    vi.mocked(sessionService.listDescendantSideTaskSessions).mockResolvedValue([deep as never]);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/side-tasks?recursive=1' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(30);
    expect(body.data[0].agentId).toBe(9);
    expect(body.data[0].parentSessionId).toBe(20);
    expect(body.data[0].permissionLevel).toBe('READ_ONLY');
    expect(sessionService.listDescendantSideTaskSessions).toHaveBeenCalledWith(1, 7);
    expect(sessionService.listSideTaskSessions).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('fork-preview returns cut-scoped messages and a page cursor', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.findOwnedMessage).mockResolvedValue({ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done' } as never);
    vi.mocked(sessionService.getForkPreview).mockResolvedValue({
      messages: [
        { id: 1, sessionId: 1, role: 'USER', content: 'q', createdAt: '2026-08-13 10:00:00' },
        { id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done', createdAt: '2026-08-13 10:01:00' },
      ],
      hasMore: true,
      nextBeforeMessageId: 1,
    });
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?forkFromMessageId=5' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(sessionService.getForkPreview).toHaveBeenCalledWith(1, 5, 5, null);
    expect(body.data.messages).toHaveLength(2);
    expect(body.data.messages[1].content).toBe('done');
    expect(body.data.hasMore).toBe(true);
    expect(body.data.nextBeforeMessageId).toBe(1);
    expect(body.data.compactionEvents).toEqual([]);
    await fastify.close();
  });

  it('fork-preview without cut point previews the whole history', async () => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview' });
    expect(res.statusCode).toBe(200);
    expect(sessionService.getForkPreview).toHaveBeenCalledWith(1, null, 5, null);
    expect(sessionService.findOwnedMessage).not.toHaveBeenCalled();
    expect(JSON.parse(res.body).data.messages).toEqual([]);
    await fastify.close();
  });

  it('fork-preview forwards the paging cursor when loading older rounds', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.findOwnedMessage).mockResolvedValue({ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'x' } as never);
    const res = await fastify.inject({
      method: 'GET',
      url: '/v1/sessions/1/fork-preview?forkFromMessageId=5&beforeMessageId=42',
    });
    expect(res.statusCode).toBe(200);
    expect(sessionService.getForkPreview).toHaveBeenCalledWith(1, 5, 5, 42);
    await fastify.close();
  });

  it('fork-preview drops compaction markers past the cut point', async () => {
    const { fastify, sessionService, compactionEvents } = await app();
    vi.mocked(sessionService.findOwnedMessage).mockResolvedValue({ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'x' } as never);
    // 两条标记：boundary=1 落在切点内（落库侧会复制，预览要保留）；boundary=99 落在切点外（不复制，预览要挡掉）
    vi.mocked(compactionEvents.listBySessionId).mockResolvedValue([
      { id: 1, sessionId: 1, triggerMode: 'AUTO', prevBoundaryMsgId: 0, boundaryMsgId: 1, compactedMessageCount: 1 },
      { id: 2, sessionId: 1, triggerMode: 'AUTO', prevBoundaryMsgId: 1, boundaryMsgId: 99, compactedMessageCount: 1 },
    ] as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?forkFromMessageId=5' });
    expect(res.statusCode).toBe(200);
    const events = JSON.parse(res.body).data.compactionEvents;
    expect(events).toHaveLength(1);
    expect(events[0].boundaryMsgId).toBe(1);
    await fastify.close();
  });

  it('fork-preview rejects a foreign or missing cut point before loading history', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.findOwnedMessage).mockResolvedValue(null as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?forkFromMessageId=99' });
    expect(JSON.parse(res.body).code).toBe(3030);
    expect(sessionService.getForkPreview).not.toHaveBeenCalled();
    const invalid = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?forkFromMessageId=0' });
    expect(JSON.parse(invalid.body).code).toBe(2001);
    expect(sessionService.getForkPreview).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('messages first page carries progress notes in ascending order', async () => {
    // 执行进展播报（2026-11-30 §3.7）：与 compactionEvents 同款只随首屏下发；
    // 仓库按 id 倒序取最近 N 条，路由反转为时间升序给客户端按锚点内联。
    const { fastify, sessionService, activityService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done', createdAt: '2026-11-30 10:01:00' }],
      hasMore: false,
      nextBeforeMessageId: null,
    } as never);
    vi.mocked(activityService.listProgressNotes).mockResolvedValue([
      { id: 31, sessionId: 1, type: 'progress_note', summary: '正在打包', detailJson: '{"anchorMsgId":810,"round":16}', status: 'SUCCESS', createdAt: '2026-11-30 10:02:00' },
      { id: 12, sessionId: 1, type: 'progress_note', summary: '正在编译', detailJson: '{"anchorMsgId":800,"round":15}', status: 'SUCCESS', createdAt: '2026-11-30 10:01:00' },
    ] as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data.progressNotes).toEqual([
      { id: 12, text: '正在编译', round: 15, anchorMsgId: 800, createdAt: '2026-11-30T10:01' },
      { id: 31, text: '正在打包', round: 16, anchorMsgId: 810, createdAt: '2026-11-30T10:02' },
    ]);
    await fastify.close();
  });

  it('messages paging and around-window requests do not carry progress notes', async () => {
    // 翻更早轮次 / 定位窗口时不重复带全量播报（与 compactionEvents 同口径）
    const { fastify, sessionService, activityService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [], hasMore: true, nextBeforeMessageId: 4,
    } as never);
    const older = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?beforeMessageId=5' });
    expect(JSON.parse(older.body).data.progressNotes).toBeUndefined();
    const around = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?aroundMessageId=5' });
    expect(JSON.parse(around.body).data.progressNotes).toBeUndefined();
    const forward = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?afterMessageId=5' });
    expect(JSON.parse(forward.body).data.progressNotes).toBeUndefined();
    expect(activityService.listProgressNotes).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('messages after-window returns the forward cursor', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{ id: 110, sessionId: 1, role: 'USER', content: '下一轮', createdAt: '2026-11-30 10:03:00' }],
      hasMore: false,
      nextBeforeMessageId: null,
      hasNewer: true,
      nextAfterMessageId: 110,
    } as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?afterMessageId=100' });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.hasNewer).toBe(true);
    expect(data.nextAfterMessageId).toBe(110);
    expect(data.messages.map((message: { id: number }) => message.id)).toEqual([110]);
    expect(sessionService.getMessagesByRounds).toHaveBeenCalledWith(1, 5, null, {
      aroundMessageId: null,
      afterMessageId: 100,
      compactMedia: true,
    });
    const mixed = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?beforeMessageId=5&afterMessageId=9' });
    expect(JSON.parse(mixed.body).code).toBe(2001);
    await fastify.close();
  });

  it('side-tasks default keeps direct children behavior', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.listSideTaskSessions).mockResolvedValue([session({ id: 20, parentSessionId: 1 })] as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/side-tasks' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data[0].id).toBe(20);
    expect(body.data[0].agentId).toBe(9);
    expect(sessionService.listDescendantSideTaskSessions).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('admin message compact omits diff payload and truncates tool output', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{
        id: 8,
        sessionId: 1,
        role: 'TOOL',
        content: `{"stdout":"${'a'.repeat(5000)}","exit_code":1}`,
        toolCallId: 'c1',
      }],
      hasMore: false,
      nextBeforeMessageId: null,
    });
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages?compact=true' });
    const body = JSON.parse(res.body);
    expect(sessionService.getFileChangeSummariesByMessageIds).toHaveBeenCalled();
    expect(sessionService.getFileChangesByMessageIds).not.toHaveBeenCalled();
    expect(body.data.messages[0].content.startsWith('Tool execution failed')).toBe(true);
    expect(body.data.messages[0].content.length).toBeLessThanOrEqual(4000);
    expect(body.data.messages[0].content).toContain('已截断');
    await fastify.close();
  });

  it('admin messages append in-flight tool calls only on the latest page', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      getMessagesByRounds: vi.fn(async () => ({
        messages: [{ id: 12, sessionId: 1, role: 'ASSISTANT', content: '先跑一下命令', toolCalls: null }],
        hasMore: false,
        nextBeforeMessageId: null,
      })),
      getFileChangesByMessageIds: vi.fn(async () => new Map()),
      getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
    } as unknown as SessionService;
    const inFlightToolRegistry = new InFlightToolRegistry();
    inFlightToolRegistry.start(1, {
      id: 'call-live',
      name: 'shell',
      arguments: JSON.stringify({ command: 'npm run build' }),
    });
    inFlightToolRegistry.start(1, {
      id: 'call-ask',
      name: 'ask_user_questions',
      arguments: JSON.stringify({ questions: [] }),
    });
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as never,
      agentLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), requireDefaultAgent: vi.fn(), listOptions: vi.fn(async () => []) } as never,
      modelLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as never,
      ...emptyAdminReadDeps,
      permissionService: { hasPermission: vi.fn(async () => true) },
      inFlightToolRegistry,
    });

    const latest = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/admin/sessions/1/messages',
    })).body);
    expect(latest.data.messages).toHaveLength(2);
    const pending = latest.data.messages[1];
    expect(pending.id).toBe('pending-tool-call-live');
    expect(pending.role).toBe('ASSISTANT');
    const toolCalls = JSON.parse(pending.toolCalls) as Array<{ id: string; name: string; status: string; input: { command?: string } }>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({ id: 'call-live', name: 'shell', status: 'running' });
    expect(toolCalls.some((call) => call.name === 'ask_user_questions')).toBe(false);
    expect(toolCalls[0].input.command).toBe('npm run build');

    // 执行结束（注销）后不再补卡片
    inFlightToolRegistry.finish(1, 'call-live');
    const after = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/admin/sessions/1/messages',
    })).body);
    expect(after.data.messages).toHaveLength(1);

    const older = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/admin/sessions/1/messages?beforeMessageId=5',
    })).body);
    expect(older.data.messages).toHaveLength(1);
    expect(older.data.messages[0].id).toBe(12);
    await fastify.close();
  });

  it('admin messages append pending ask_user_questions only on the latest page', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      getMessagesByRounds: vi.fn(async () => ({
        messages: [{ id: 10, sessionId: 1, role: 'ASSISTANT', content: '我来确认几件事', toolCalls: null }],
        hasMore: false,
        nextBeforeMessageId: null,
      })),
      getFileChangesByMessageIds: vi.fn(async () => new Map()),
      getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
    } as unknown as SessionService;
    const questionRegistry = {
      countPendingBySessionIds: vi.fn(() => new Map([[1, 1]])),
      getPendingForSession: vi.fn(() => [{
        requestId: 'req-live',
        questions: [{ question: '选哪个租户？' }],
        metadata: null,
      }]),
    };
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as never,
      agentLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), requireDefaultAgent: vi.fn(), listOptions: vi.fn(async () => []) } as never,
      modelLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as never,
      ...emptyAdminReadDeps,
      permissionService: { hasPermission: vi.fn(async () => true) },
      askUserQuestionsRegistry: questionRegistry,
    });

    const latest = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/admin/sessions/1/messages',
    })).body);
    expect(latest.data.messages).toHaveLength(2);
    const pending = latest.data.messages[1];
    expect(pending.id).toBe('pending-ask-req-live');
    expect(pending.role).toBe('ASSISTANT');
    const toolCalls = JSON.parse(pending.toolCalls) as Array<{ id: string; name: string; status: string; input: { questions: unknown[] } }>;
    expect(toolCalls[0]).toMatchObject({ id: 'req-live', name: 'ask_user_questions', status: 'running' });
    expect(toolCalls[0].input.questions).toEqual([{ question: '选哪个租户？' }]);

    const older = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/admin/sessions/1/messages?beforeMessageId=5',
    })).body);
    expect(older.data.messages).toHaveLength(1);
    expect(older.data.messages[0].id).toBe(10);
    await fastify.close();
  });

  it('admin message attachment endpoint streams image bytes and rejects bad index', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const sessionService = {
      getMessageAttachment: vi.fn(async () => ({ mime: 'image/png', bytes })),
    } as unknown as SessionService;
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as never,
      agentLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), requireDefaultAgent: vi.fn(), listOptions: vi.fn(async () => []) } as never,
      modelLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as never,
      ...emptyAdminReadDeps,
      permissionService: { hasPermission: vi.fn(async () => true) },
    });

    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages/42/attachments/0' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(res.headers['cache-control']).toContain('private');
    expect(res.rawPayload.equals(bytes)).toBe(true);
    expect(vi.mocked(sessionService.getMessageAttachment)).toHaveBeenCalledWith(1, 42, 0);

    const bad = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages/42/attachments/-1' });
    expect(JSON.parse(bad.body).code).not.toBe(0);
    expect(vi.mocked(sessionService.getMessageAttachment)).toHaveBeenCalledTimes(1);
    await fastify.close();
  });

  it('admin messages 在 compact=true 时启用紧凑投影', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      getMessagesByRounds: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
      getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
      getFileChangesByMessageIds: vi.fn(async () => new Map()),
    } as unknown as SessionService;
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as never,
      agentLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), requireDefaultAgent: vi.fn(), listOptions: vi.fn(async () => []) } as never,
      modelLookup: { findById: vi.fn(), findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as never,
      ...emptyAdminReadDeps,
      permissionService: { hasPermission: vi.fn(async () => true) },
    });

    await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages?compact=true' });
    expect(vi.mocked(sessionService.getMessagesByRounds)).toHaveBeenLastCalledWith(1, 5, null, { compactMedia: true });

    await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages' });
    expect(vi.mocked(sessionService.getMessagesByRounds)).toHaveBeenLastCalledWith(1, 5, null, { compactMedia: false });
    await fastify.close();
  });

  it('resolves agentName when create payload and session agentId are strings', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.createSession).mockResolvedValue(session({ agentId: '9' as unknown as number }));
    vi.mocked(sessionService.getSession).mockResolvedValue(session({ agentId: '9' as unknown as number }));
    const created = JSON.parse((await fastify.inject({
      method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: '9' },
    })).body);
    expect(created.data.agentName).toBe('Coder');
    // OD-3：route 原样透传 body.agentId，parseEntityId 收口到 service.createSession
    expect(vi.mocked(sessionService.createSession).mock.calls[0][1]).toBe('9');
    const detail = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/1' })).body);
    expect(detail.data.agentName).toBe('Coder');
    await fastify.close();
  });

  it('issuesUploadTicket', async () => {
    const { fastify } = await app();
    const res = await fastify.inject({ method: 'POST', url: '/v1/upload/ticket', payload: { contentType: 'image/png', fileName: 'a.png' } });
    expect(JSON.parse(res.body).data.key).toBe('uploads/1/1_a.png');
    await fastify.close();
  });

  it('creates session with client-declared source and rejects unknown/system source', async () => {
    const { fastify, sessionService } = await app();
    // 五个客户端可自报值全部放行，source 落在 createSession 的第 16 参
    // （第 17/18 参是 LOCAL 执行端绑定 targetDeviceId / targetDeviceName）
    for (const source of ['web', 'embed', 'desktop', 'cli', 'android']) {
      const created = JSON.parse((await fastify.inject({
        method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: 9, source },
      })).body);
      expect(created.code, `source=${source}`).toBe(0);
    }
    expect(vi.mocked(sessionService.createSession).mock.calls.map((args) => args[15]))
      .toEqual(['web', 'embed', 'desktop', 'cli', 'android']);
    expect(vi.mocked(sessionService.createSession).mock.calls.every((args) => {
      const opts = args[18] as { enforceClientModel?: boolean; enforceClientAgent?: boolean } | undefined;
      return opts?.enforceClientModel === true && opts?.enforceClientAgent === true;
    })).toBe(true);
    // 未知值 / 系统来源仍拒绝：系统来源只能由各通道内部调用方写入
    // （否则可把会话伪造进「信号哨兵」等分组，防伪造分组归属）
    for (const source of ['mobile', 'signal', 'feishu', 'dingtalk']) {
      const bad = JSON.parse((await fastify.inject({
        method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: 9, source },
      })).body);
      expect(bad.code, `source=${source} 应被拒`).toBe(2001);
    }
    expect(vi.mocked(sessionService.createSession).mock.calls).toHaveLength(5);
    await fastify.close();
  });

  it('PUT /v1/sessions/:id/source 只接受 embed（Embed 惰性接管）', async () => {
    const { fastify, sessionService } = await app();
    const ok = JSON.parse((await fastify.inject({
      method: 'PUT', url: '/v1/sessions/1/source', payload: { source: 'embed' },
    })).body);
    expect(ok.code).toBe(0);
    expect(vi.mocked(sessionService.markSessionSource).mock.calls).toHaveLength(1);
    // 无「把会话改判成桌面 / CLI / 安卓 / Web 建的」合法流程；系统来源更不可设置
    for (const source of ['web', 'desktop', 'cli', 'android', 'signal', 'mobile']) {
      const bad = JSON.parse((await fastify.inject({
        method: 'PUT', url: '/v1/sessions/1/source', payload: { source },
      })).body);
      expect(bad.code, `source=${source} 应被拒`).toBe(2001);
      expect(String(bad.message), `source=${source} 文案`).toContain("source 仅允许 'embed'");
    }
    expect(vi.mocked(sessionService.markSessionSource).mock.calls).toHaveLength(1);
    await fastify.close();
  });

  it('accepts cloud workspace under own root and rejects foreign channel workspaces', async () => {
    // N-5 回归：CLOUD 会话工作区会以 rw 挂进该用户的 docker 容器，用户自建会话只能
    // 指定本人每用户根之下的目录；他人通道工作区（如飞书私聊 private-8）必须被拒
    const { fastify, sessionService, root } = await app();
    mkdirSync(join(root, '7', 'projects', 'demo'), { recursive: true });
    mkdirSync(join(root, 'feishu-chat', 'bot-1', 'private-8'), { recursive: true });
    const own = JSON.parse((await fastify.inject({
      method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: 9, workspace: join(root, '7', 'projects', 'demo') },
    })).body);
    expect(own.code).toBe(0);
    expect(vi.mocked(sessionService.createSession).mock.calls[0][4]).toBe(join(root, '7', 'projects', 'demo'));

    const foreign = JSON.parse((await fastify.inject({
      method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: 9, workspace: join(root, 'feishu-chat', 'bot-1', 'private-8') },
    })).body);
    expect(foreign.code).toBe(2001);
    // 越界工作区不得进入 service 层（mock 的调用次数不增加）
    expect(vi.mocked(sessionService.createSession).mock.calls).toHaveLength(1);

    // LOCAL 模式的工作区是宿主机本机项目目录，不做每用户根校验
    const local = JSON.parse((await fastify.inject({
      method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: 9, executionMode: 'LOCAL', workspace: '/Users/someone/project' },
    })).body);
    expect(local.code).toBe(0);
    expect(vi.mocked(sessionService.createSession).mock.calls[1][4]).toBe('/Users/someone/project');
    await fastify.close();
  });

  it('GET /sessions/search-limits returns only the day cap and the scan cap', async () => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/search-limits' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    // 超时与并发是服务端内部参数，不透给客户端
    expect(body.data).toEqual({ maxDays: 90, scanSessions: 500 });
    expect(sessionService.getSearchLimits).toHaveBeenCalledTimes(1);
    await fastify.close();
  });

  it('GET /sessions/filter forwards keyword/groupKey and returns enriched rows with per-session matches', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.filterSessions).mockResolvedValueOnce({
      ids: [1, 2, 99],
      matches: new Map([
        [1, { titleHit: true, snippet: null }],
        [2, { titleHit: false, snippet: '正文命中' }],
        [99, { titleHit: true, snippet: null }],
      ]),
      partial: true,
      scannedSessions: 40,
    });
    // 99 在两次查询之间被删除：取整行时不在，结果与 matches 里都不出现
    vi.mocked(sessionService.listSessionsByIds).mockImplementation(async (ids: number[]) =>
      ids.filter((id) => id !== 99).map((id) => session({ id, title: `t${id}` })));
    const res = await fastify.inject({
      method: 'GET',
      url: '/v1/sessions/filter?keyword=%E7%99%BB%E5%BD%95&groupKey=LOCAL%3A%2Ftmp%2Fx',
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(vi.mocked(sessionService.filterSessions).mock.calls[0]).toEqual([7, '登录', 'LOCAL:/tmp/x']);
    expect(body.data.items.map((s: { id: number }) => s.id)).toEqual([1, 2]);
    expect(body.data.items[0].title).toBe('t1');
    // 与列表接口同一套富化：Agent 名称等照常带上
    expect(body.data.items[1].agentName).toBe('Coder');
    // 响应经 toJacksonJson（同 Jackson 默认口径）序列化：值为 null 的 snippet 字段不出现
    expect(body.data.matches).toEqual({
      '1': { titleHit: true },
      '2': { titleHit: false, snippet: '正文命中' },
    });
    expect(body.data.partial).toBe(true);
    expect(body.data.scannedSessions).toBe(40);
    await fastify.close();
  });

  it('GET /sessions/filter without groupKey searches all workspaces and skips loading rows when nothing matches', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.filterSessions).mockResolvedValueOnce({ ids: [], matches: new Map(), partial: false, scannedSessions: 0 });
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/filter?keyword=x' });
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(vi.mocked(sessionService.filterSessions).mock.calls[0]).toEqual([7, 'x', undefined]);
    expect(body.data).toEqual({ items: [], matches: {}, partial: false, scannedSessions: 0 });
    expect(sessionService.listSessionsByIds).not.toHaveBeenCalled();
    await fastify.close();
  })

  it('GET /sessions/filter forwards status=ARCHIVED to scope archived sessions', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.filterSessions).mockResolvedValueOnce({ ids: [], matches: new Map(), partial: false, scannedSessions: 0 });
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/filter?keyword=x&status=ARCHIVED' });
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(vi.mocked(sessionService.filterSessions).mock.calls[0]).toEqual([7, 'x', undefined, 'ARCHIVED']);
    await fastify.close();
  });

  it('serves focus buckets with paged done list', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.listFocusCandidates).mockResolvedValue([
      { id: 1, phase: 'RUNNING', unread: 0, lastActivityAt: null, updatedAt: '2026-12-01 10:00:00', createdAt: '2026-12-01 09:00:00' },
      { id: 2, phase: 'COMPLETED', unread: 0, lastActivityAt: null, updatedAt: '2026-12-02 10:00:00', createdAt: '2026-12-02 09:00:00' },
      { id: 3, phase: 'COMPLETED', unread: 0, lastActivityAt: null, updatedAt: '2026-12-03 10:00:00', createdAt: '2026-12-03 09:00:00' },
    ] as never);
    vi.mocked(sessionService.listSessionsByIds).mockImplementation(async (ids: number[]) => ids.map((id) => session({
      id,
      phase: id === 1 ? 'RUNNING' : 'COMPLETED',
      updatedAt: `2026-12-0${id} 10:00:00`,
    })));

    const first = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/focus?doneOffset=0&doneLimit=1' })).body);
    expect(first.code).toBe(0);
    expect(first.data.active.map((s: { id: number }) => s.id)).toEqual([1]);
    expect(first.data.done.items.map((s: { id: number }) => s.id)).toEqual([3]);
    expect(first.data.done.total).toBe(2);
    expect(first.data.done.hasMore).toBe(true);
    // 只按「非已完成 + 本页已完成」取整行，不富化全量历史任务
    expect(vi.mocked(sessionService.listSessionsByIds).mock.calls[0][0].sort()).toEqual([1, 3]);

    const second = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/focus?doneOffset=1&doneLimit=1' })).body);
    expect(second.data.done.items.map((s: { id: number }) => s.id)).toEqual([2]);
    expect(second.data.done.hasMore).toBe(false);
    await fastify.close();
  });

  it('lists attach dispatch snapshots for first paint after refresh', async () => {
    const snapshot = {
      sessionId: 1, revision: 12, mainState: 'IDLE', activeChildren: 2, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 0, canSendNow: true, canStopTask: true,
    };
    const snapshotsFor = vi.fn(async (rows: Array<{ id?: number | null }>) =>
      new Map(rows.map((row) => [Number(row.id), snapshot])));
    const { fastify } = await app({ dispatch: { snapshotsFor } });
    const res = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions' })).body);
    expect(res.code).toBe(0);
    expect(res.data[0].dispatch).toEqual(snapshot);
    expect(snapshotsFor).toHaveBeenCalledTimes(1);
    await fastify.close();
  });

  it('promotes completed sessions with background subagents to the focus active bucket', async () => {
    const snapshot = {
      sessionId: 2, revision: 5, mainState: 'IDLE', activeChildren: 1, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 0, canSendNow: true, canStopTask: true,
    };
    const snapshotsFor = vi.fn(async (rows: Array<{ id?: number | null }>) =>
      new Map(rows.filter((row) => Number(row.id) === 2).map((row) => [Number(row.id), snapshot])));
    const { fastify, sessionService } = await app({ dispatch: { snapshotsFor } });
    vi.mocked(sessionService.listFocusCandidates).mockResolvedValue([
      { id: 2, phase: 'COMPLETED', unread: 0, lastActivityAt: null, updatedAt: '2026-12-03 10:00:00', createdAt: '2026-12-03 09:00:00' },
      { id: 3, phase: 'COMPLETED', unread: 0, lastActivityAt: null, updatedAt: '2026-12-02 10:00:00', createdAt: '2026-12-02 09:00:00' },
    ] as never);
    vi.mocked(sessionService.listSessionsByIds).mockImplementation(async (ids: number[]) => ids.map((id) => session({
      id, phase: 'COMPLETED', updatedAt: '2026-12-03 10:00:00',
    })));
    const res = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/focus?doneOffset=0&doneLimit=10' })).body);
    expect(res.code).toBe(0);
    expect(res.data.active.map((s: { id: number }) => s.id)).toEqual([2]);
    expect(res.data.active[0].dispatch).toEqual(snapshot);
    expect(res.data.done.items.map((s: { id: number }) => s.id)).toEqual([3]);
    await fastify.close();
  });

  it('lists embed sessions via source/agentId filter with pagination', async () => {
    const { fastify, sessionService } = await app();
    const res = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/sessions?source=embed&agentId=9&offset=20&limit=30',
    })).body);
    expect(res.code).toBe(0);
    expect(res.data.items).toHaveLength(1);
    expect(res.data.items[0].source).toBe('embed');
    expect(res.data.total).toBe(1);
    expect(res.data.hasMore).toBe(false);
    expect(vi.mocked(sessionService.listSessionsByFilter).mock.calls[0]).toEqual([7, 9, 'embed', 20, 30]);
    await fastify.close();
  });

  it('rejects list without valid source when filter params present', async () => {
    const { fastify } = await app();
    const bad = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions?source=mobile' })).body);
    expect(bad.code).toBe(2001);
    const missing = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions?agentId=9' })).body);
    expect(missing.code).toBe(2001);
    const badAgent = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions?source=embed&agentId=abc' })).body);
    expect(badAgent.code).toBe(2001);
    await fastify.close();
  });

  it('keeps legacy list behavior when no filter params present', async () => {
    const { fastify, sessionService } = await app();
    const res = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions' })).body);
    expect(res.code).toBe(0);
    expect(Array.isArray(res.data)).toBe(true);
    expect(vi.mocked(sessionService.listSessionsByFilter)).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('marks session source lazily for embed takeover', async () => {
    const { fastify, sessionService } = await app();
    const ok = JSON.parse((await fastify.inject({
      method: 'PUT', url: '/v1/sessions/1/source', payload: { source: 'embed' },
    })).body);
    expect(ok.code).toBe(0);
    expect(ok.data.source).toBe('embed');
    expect(vi.mocked(sessionService.markSessionSource)).toHaveBeenCalledWith(1, 7, 'embed');
    const bad = JSON.parse((await fastify.inject({
      method: 'PUT', url: '/v1/sessions/1/source', payload: { source: 'mobile' },
    })).body);
    expect(bad.code).toBe(2001);
    const missing = JSON.parse((await fastify.inject({
      method: 'PUT', url: '/v1/sessions/1/source', payload: {},
    })).body);
    expect(missing.code).toBe(2001);
    await fastify.close();
  });

  it('supports admin session delete and archive operations', async () => {
    const { fastify, sessionService } = await app();
    expect((await fastify.inject({ method: 'DELETE', url: '/v1/admin/sessions/1' })).statusCode).toBe(200);
    expect(vi.mocked(sessionService.deleteSession)).toHaveBeenCalledWith(1);
    expect((await fastify.inject({ method: 'PUT', url: '/v1/admin/sessions/1/archive' })).statusCode).toBe(200);
    expect(vi.mocked(sessionService.archiveSession)).toHaveBeenCalledWith(1);
    await fastify.close();
  });

  it('rejects admin session operations without admin permission', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      deleteSession: vi.fn(),
      archiveSession: vi.fn(),
    } as unknown as SessionService;
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as unknown as UserLookup,
      agentLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as unknown as AgentLookup,
      modelLookup: { findByIds: vi.fn(async () => []) } as unknown as LlmModelLookup,
      permissionService: { hasPermission: vi.fn(async () => false) },
    });
    const deleted = JSON.parse((await fastify.inject({ method: 'DELETE', url: '/v1/admin/sessions/1' })).body);
    expect(deleted.code).toBe(1002);
    const archived = JSON.parse((await fastify.inject({ method: 'PUT', url: '/v1/admin/sessions/1/archive' })).body);
    expect(archived.code).toBe(1002);
    expect(vi.mocked(sessionService.deleteSession)).not.toHaveBeenCalled();
    expect(vi.mocked(sessionService.archiveSession)).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('lets session:read list sessions but rejects archive and delete', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      listSessionsForAdmin: vi.fn(async () => ({ records: [session()], total: 1, current: 1, size: 20 })),
      getSession: vi.fn(async () => session()),
      deleteSession: vi.fn(),
      archiveSession: vi.fn(),
    } as unknown as SessionService;
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => [{ id: 7, username: 'u', displayName: 'User' }]), listOptions: vi.fn(async () => []) } as unknown as UserLookup,
      agentLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => []) } as unknown as AgentLookup,
      modelLookup: { findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as unknown as LlmModelLookup,
      permissionService: { hasPermission: vi.fn(async (_userId: number, code: string) => code === 'session:read') },
    });
    const listed = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/admin/sessions' })).body);
    expect(listed.code).toBe(0);
    expect(listed.data.total).toBe(1);
    const deleted = JSON.parse((await fastify.inject({ method: 'DELETE', url: '/v1/admin/sessions/1' })).body);
    expect(deleted.code).toBe(1002);
    const archived = JSON.parse((await fastify.inject({ method: 'PUT', url: '/v1/admin/sessions/1/archive' })).body);
    expect(archived.code).toBe(1002);
    expect(vi.mocked(sessionService.deleteSession)).not.toHaveBeenCalled();
    expect(vi.mocked(sessionService.archiveSession)).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('lets scheduled-task:read load filter options without opening the session list', async () => {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    const sessionService = {
      listSessionsForAdmin: vi.fn(async () => ({ records: [], total: 0, current: 1, size: 20 })),
    } as unknown as SessionService;
    registerAdminSessionRoutes(fastify, {
      sessionService,
      userLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => [{ id: 7, username: 'u', displayName: 'User' }]) } as unknown as UserLookup,
      agentLookup: { findByIds: vi.fn(async () => []), listOptions: vi.fn(async () => [{ id: 9, name: 'Agent' }]) } as unknown as AgentLookup,
      modelLookup: { findByIds: vi.fn(async () => []), findDefault: vi.fn(async () => null) } as unknown as LlmModelLookup,
      permissionService: { hasPermission: vi.fn(async (_userId: number, code: string) => code === 'scheduled-task:read') },
    });
    const users = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/options/users' })).body);
    const agents = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/options/agents' })).body);
    expect(users.code).toBe(0);
    expect(users.data[0].username).toBe('u');
    expect(agents.code).toBe(0);
    expect(agents.data[0].name).toBe('Agent');
    const listed = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/admin/sessions' })).body);
    expect(listed.code).toBe(1002);
    expect(vi.mocked(sessionService.listSessionsForAdmin)).not.toHaveBeenCalled();
    await fastify.close();
  });

  // 消息详情端点（技术方案 2026-10-25-run-trace-content-and-prompt §5.4）：
  // 主键直查，非法参数走空态 VO（200）；归属复用 requireSessionOwner。
  it('GET /trace/records/message/:messageId 原样透传，非法值由 service 判定落空态 VO（OD-3）', async () => {
    const { fastify, runTraceRecordService } = await app();
    const ok = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/trace/records/message/55' });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).code).toBe(0);
    expect(JSON.parse(ok.body).data.messageId).toBe(55);
    expect(runTraceRecordService.buildMessageRecord).toHaveBeenCalledWith(1, 55);

    for (const [raw, parsed] of [['0', 0], ['-5', -5], ['abc', Number.NaN], ['1.5', 1.5]] as const) {
      vi.mocked(runTraceRecordService.buildMessageRecord).mockClear();
      const res = await fastify.inject({ method: 'GET', url: `/v1/sessions/1/trace/records/message/${raw}` });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).code).toBe(0);
      expect(runTraceRecordService.buildMessageRecord).toHaveBeenCalledWith(1, parsed);
    }

    await fastify.close();
  });

  // 建会话 CLOUD 工作区守卫（技术方案 2026-11-02）：本人根之外只放行受管机器人通道
  // 工作区——本人私聊直接放行，群工作区需参与性判定；他人私聊 / 未参与群 / 无关路径拒绝。
  it('POST /sessions 通道工作区守卫：本人私聊与参与群放行，他人私聊与未参与群拒绝', async () => {
    const created = await app({ participated: true });
    const { fastify, sessionService, root } = created;
    const feishuGroup = join(root, 'feishu-chat', 'bot-1', 'oc_chat');
    const ownPrivate = join(root, 'feishu-chat', 'bot-1', 'private-7');
    const otherPrivate = join(root, 'feishu-chat', 'bot-1', 'private-8');
    for (const dir of [feishuGroup, ownPrivate, otherPrivate]) mkdirSync(dir, { recursive: true });

    const json = async (workspace: string) => {
      const res = await fastify.inject({ method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: '9', workspace } });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    // 参与过的群工作区：放行
    expect((await json(feishuGroup)).body.code).toBe(0);
    const call = vi.mocked(sessionService.createSession).mock.calls.at(-1)!;
    expect(call[0]).toBe(7);
    expect(call[4]).toBe(feishuGroup);
    // 本人私聊工作区：放行
    expect((await json(ownPrivate)).body.code).toBe(0);
    await fastify.close();

    const rejected = await app({ participated: false });
    const jsonRejected = async (workspace: string) => {
      const res = await rejected.fastify.inject({ method: 'POST', url: '/v1/sessions', payload: { title: 't', agentId: '9', workspace } });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    // 未参与的群工作区：拒绝（200 信封 + PARAM_INVALID）
    expect((await jsonRejected(feishuGroup)).body.code).toBe(2001);
    // 他人私聊工作区：拒绝（N-5 归属）
    expect((await jsonRejected(otherPrivate)).body.code).toBe(2001);
    // 每用户根之外的无关路径：拒绝
    expect((await jsonRejected('/etc')).body.code).toBe(2001);
    expect(vi.mocked(rejected.sessionService.createSession)).not.toHaveBeenCalled();
    // 本人根内目录：放行（现行为不回退）
    expect((await jsonRejected(join(rejected.root, '7', 'my-ws'))).body.code).toBe(0);
    await rejected.fastify.close();
  });

  // 桌面端/CLI 创建 LOCAL 会话时绑定本机设备（技术方案 2026-11-05 §4.1-1/§4.1-7）。
  it('POST /sessions 透传并回显 LOCAL 目标设备绑定；空白值归 null', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.createSession).mockResolvedValueOnce(session({
      executionMode: 'LOCAL', targetDeviceId: 'dev-a', targetDeviceName: 'Mac A',
    }) as never);

    const res = await fastify.inject({
      method: 'POST', url: '/v1/sessions',
      payload: {
        title: 't', agentId: '9', executionMode: 'LOCAL', platform: 'darwin',
        targetDeviceId: 'dev-a', targetDeviceName: '  Mac A  ',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.targetDeviceId).toBe('dev-a');
    expect(body.data.targetDeviceName).toBe('Mac A');
    // 未注入在线判定回调：null 按 Jackson 口径省略（前端按缺省不展示）
    expect(body.data.targetDeviceOnline).toBeUndefined();
    const args = vi.mocked(sessionService.createSession).mock.calls.at(-1)!;
    expect(args[16]).toBe('dev-a');
    expect(args[17]).toBe('Mac A');

    // 空设备 ID / 空白设备名：归 null（视为未提供）
    await fastify.inject({
      method: 'POST', url: '/v1/sessions',
      payload: { title: 't', agentId: '9', executionMode: 'LOCAL', targetDeviceId: '', targetDeviceName: '   ' },
    });
    const blankArgs = vi.mocked(sessionService.createSession).mock.calls.at(-1)!;
    expect(blankArgs[16]).toBeNull();
    expect(blankArgs[17]).toBeNull();
    await fastify.close();
  });

  it('POST /sessions 拒绝非法 targetDeviceId 与超长 targetDeviceName', async () => {
    const { fastify, sessionService } = await app();
    const post = (payload: object) => fastify.inject({ method: 'POST', url: '/v1/sessions', payload });

    for (const bad of ['dev/a', 'dev a', 'a'.repeat(65), '设备-1']) {
      const res = await post({ title: 't', agentId: '9', executionMode: 'LOCAL', targetDeviceId: bad });
      expect(JSON.parse(res.body).code).toBe(2001);
    }
    const longName = await post({
      title: 't', agentId: '9', executionMode: 'LOCAL', targetDeviceId: 'dev-a', targetDeviceName: 'x'.repeat(129),
    });
    expect(JSON.parse(longName.body).code).toBe(2001);
    expect(sessionService.createSession).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('GET /sessions/:id 回显 targetDeviceOnline：在线 true / 离线 false / 未绑定与未注入 null', async () => {
    const online = await app({ hasDeviceConnection: (_uid, deviceId) => deviceId === 'dev-a' });
    const get = () => online.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    expect(JSON.parse((await get()).body).data.targetDeviceOnline).toBe(true);

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-b' }) as never,
    );
    expect(JSON.parse((await get()).body).data.targetDeviceOnline).toBe(false);

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(session({ executionMode: 'LOCAL' }) as never);
    expect(JSON.parse((await get()).body).data.targetDeviceOnline).toBeUndefined();
    await online.fastify.close();

    // 未注入回调（如非 WS 装配场景）保持 null（Jackson 口径省略字段），前端不展示在线态
    const plain = await app();
    vi.mocked(plain.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    const res = await plain.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });
    expect(JSON.parse(res.body).data.targetDeviceOnline).toBeUndefined();
    await plain.fastify.close();
  });

  it('GET /sessions/:id 回显 terminalHost：设备在线且有主机 → 值；离线 / 未绑定 → null（P2-15）', async () => {
    const { fastify, sessionService } = await app({
      hasDeviceConnection: (_uid, deviceId) => deviceId === 'dev-a',
      getTerminalHost: (_uid, deviceId) => (deviceId === 'dev-a' ? 'enabled' : null),
    });
    const get = () => fastify.inject({ method: 'GET', url: '/v1/sessions/1' });

    // 在线 + 主机 enabled：快照带值
    vi.mocked(sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    expect(JSON.parse((await get()).body).data.terminalHost).toBe('enabled');

    // 设备离线（hasDeviceConnection false）：强制 null；JSON 序列化按 Jackson 口径省略 null 字段
    vi.mocked(sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-b' }) as never,
    );
    expect(JSON.parse((await get()).body).data).not.toHaveProperty('terminalHost');

    // 未绑定：同样省略
    vi.mocked(sessionService.getSession).mockResolvedValueOnce(session({ executionMode: 'LOCAL' }) as never);
    expect(JSON.parse((await get()).body).data).not.toHaveProperty('terminalHost');
    await fastify.close();

    // 未注入回调（非 WS 装配场景）：字段缺省
    const plain = await app();
    vi.mocked(plain.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    const res = await plain.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });
    expect(JSON.parse(res.body).data.terminalHost).toBeUndefined();
    await plain.fastify.close();
  });

  it('GET /sessions/local-workspaces 聚合条目：路径尾段 / 设备沿用 / 在线三态 / isGit 归一；路由先于 :id 匹配', async () => {
    const rows: LocalWorkspaceSummaryRow[] = [
      {
        workspace: 'D:\\code\\proj-a',
        sessionCount: 3,
        activeSessions: 2,
        archivedSessions: 1,
        lastActiveAt: '2026-11-17 10:00:00',
        targetDeviceId: 'dev-a',
        targetDeviceName: 'DEV-A',
        platform: 'win32',
        shellPath: 'powershell.exe',
        osVersion: '11',
        isGit: 1,
      },
      {
        workspace: '/home/u/proj-b',
        sessionCount: 1,
        activeSessions: 0,
        archivedSessions: 1,
        lastActiveAt: '2026-11-16 09:00:00',
        targetDeviceId: null,
        targetDeviceName: null,
        platform: 'darwin',
        shellPath: '/bin/zsh',
        osVersion: '15',
        isGit: null,
      },
    ];
    const { fastify, sessionService } = await app({
      hasDeviceConnection: (_uid, deviceId) => deviceId === 'dev-a',
      getExecutorClientType: (_uid, deviceId) => (deviceId === 'dev-a' ? 'electron' : null),
      localWorkspaceRows: rows,
    });
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/local-workspaces' });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    // 路由顺序回归：聚合端点命中静态段，未落进 /sessions/:id（getSession 未被调用）
    expect(sessionService.getSession).not.toHaveBeenCalled();
    expect(vi.mocked(sessionService.listLocalWorkspaceSummaries).mock.calls[0]).toEqual([7]);
    expect(data).toHaveLength(2);
    expect(data[0].workspace).toBe('D:\\code\\proj-a');
    expect(data[0].name).toBe('proj-a');
    expect(data[0].sessionCount).toBe(3);
    expect(data[0].activeSessions).toBe(2);
    expect(data[0].archivedSessions).toBe(1);
    expect(data[0].lastActiveAt).toBe('2026-11-17 10:00:00');
    expect(data[0].targetDeviceId).toBe('dev-a');
    expect(data[0].targetDeviceName).toBe('DEV-A');
    expect(data[0].targetDeviceOnline).toBe(true);
    expect(data[0].executorClientType).toBe('electron');
    expect(data[0].platform).toBe('win32');
    expect(data[0].shell).toBe('powershell.exe');
    expect(data[0].osVersion).toBe('11');
    expect(data[0].isGit).toBe(true);
    // 未绑定工作区：设备 / 在线 / 执行端类型为空（序列化省略 null 字段），环境快照仍随代表会话带出
    expect(data[1].targetDeviceId ?? null).toBeNull();
    expect(data[1].targetDeviceOnline).toBeUndefined();
    expect(data[1].executorClientType).toBeUndefined();
    expect(data[1].isGit).toBeUndefined();
    expect(data[1].platform).toBe('darwin');
    expect(data[1].name).toBe('proj-b');
    await fastify.close();
  });

  it('GET /sessions/local-workspaces 未注入设备回调：在线态缺省，条目仍返回', async () => {
    const { fastify } = await app({
      localWorkspaceRows: [{
        workspace: '/home/u/proj-c',
        sessionCount: 1,
        activeSessions: 1,
        archivedSessions: 0,
        lastActiveAt: '2026-11-15 08:00:00',
        targetDeviceId: 'dev-c',
        targetDeviceName: null,
        platform: null,
        shellPath: null,
        osVersion: null,
        isGit: 0,
      }],
    });
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/local-workspaces' });
    const data = JSON.parse(res.body).data;
    expect(data).toHaveLength(1);
    expect(data[0].targetDeviceId).toBe('dev-c');
    expect(data[0].targetDeviceOnline).toBeUndefined();
    expect(data[0].isGit).toBe(false);
    await fastify.close();
  });

  it('GET /sessions/:id 回显 executorClientType：执行连接一致，离线/未绑定/未注入缺省', async () => {
    const online = await app({
      hasDeviceConnection: () => true,
      getExecutorClientType: (_uid, deviceId) => (deviceId === 'dev-a' ? 'cli' : deviceId === 'dev-web' ? 'browser' : null),
    });
    const get = () => online.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorClientType).toBe('cli');

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-b' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorClientType).toBeUndefined();

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-web' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorClientType).toBeUndefined();

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(session({ executionMode: 'LOCAL' }) as never);
    expect(JSON.parse((await get()).body).data.executorClientType).toBeUndefined();
    await online.fastify.close();

    const plain = await app();
    vi.mocked(plain.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    const res = await plain.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });
    expect(JSON.parse(res.body).data.executorClientType).toBeUndefined();
    await plain.fastify.close();
  });

  it('GET /sessions/:id 回显 executorAutoApprove：执行连接 yolo 为 true，非 yolo 为 false，未绑定/未注入缺省', async () => {
    const online = await app({
      hasDeviceConnection: () => true,
      getExecutorClientType: () => 'cli',
      getExecutorAutoApprove: (_uid, deviceId) => (deviceId === 'dev-a' ? true : deviceId === 'dev-offline' ? null : false),
    });
    const get = () => online.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorAutoApprove).toBe(true);

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-b' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorAutoApprove).toBe(false);

    // 绑定设备但执行连接离线（回调返回 null）：与「未判定」同口径，键被省略而不是 false
    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-offline' }) as never,
    );
    expect(JSON.parse((await get()).body).data.executorAutoApprove).toBeUndefined();

    vi.mocked(online.sessionService.getSession).mockResolvedValueOnce(session({ executionMode: 'LOCAL' }) as never);
    expect(JSON.parse((await get()).body).data.executorAutoApprove).toBeUndefined();
    await online.fastify.close();

    const plain = await app();
    vi.mocked(plain.sessionService.getSession).mockResolvedValueOnce(
      session({ executionMode: 'LOCAL', targetDeviceId: 'dev-a' }) as never,
    );
    const res = await plain.fastify.inject({ method: 'GET', url: '/v1/sessions/1' });
    expect(JSON.parse(res.body).data.executorAutoApprove).toBeUndefined();
    await plain.fastify.close();
  });

  it('messages summary mode 只下发元数据并标记 contentOmitted', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done', createdAt: '2026-12-23 10:00:00' }],
      hasMore: false,
      nextBeforeMessageId: null,
    } as never);
    vi.mocked(sessionService.getFileChangeVoSummariesByMessageIds).mockResolvedValueOnce(new Map([[5, [{
      id: 88, messageId: 5, sessionId: 1, filePath: 'src/a.ts', changeType: 'MODIFIED',
      linesAdded: 3, linesDeleted: 1, diffMode: 'SNAPSHOT', patchTruncated: 0,
    } as never]]]));
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?fileChangeMode=summary' });
    expect(res.statusCode).toBe(200);
    expect(sessionService.getFileChangeVoSummariesByMessageIds).toHaveBeenCalledWith(1, [5]);
    expect(sessionService.getFileChangesByMessageIds).not.toHaveBeenCalled();
    const change = JSON.parse(res.body).data.messages[0].fileChanges[0];
    expect(change).toMatchObject({ id: 88, path: 'src/a.ts', diffMode: 'SNAPSHOT', contentOmitted: true });
    expect(change).not.toHaveProperty('beforeContent');
    expect(change).not.toHaveProperty('afterContent');
    expect(change).not.toHaveProperty('patchContent');
    await fastify.close();
  });

  it('messages 缺省与 full 仍返回完整 diff（向后兼容）', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done', createdAt: '2026-12-23 10:00:00' }],
      hasMore: false,
      nextBeforeMessageId: null,
    } as never);
    const full = {
      id: 88, messageId: 5, sessionId: 1, filePath: 'src/a.ts', changeType: 'MODIFIED',
      linesAdded: 3, linesDeleted: 1, diffMode: 'SNAPSHOT', beforeContent: 'old', afterContent: 'new', patchTruncated: 0,
    } as never;
    vi.mocked(sessionService.getFileChangesByMessageIds).mockResolvedValue(new Map([[5, [full]]]));
    for (const url of ['/v1/sessions/1/messages', '/v1/sessions/1/messages?fileChangeMode=full']) {
      const res = await fastify.inject({ method: 'GET', url });
      const change = JSON.parse(res.body).data.messages[0].fileChanges[0];
      expect(change.beforeContent).toBe('old');
      expect(change.afterContent).toBe('new');
      expect(change.contentOmitted).toBeUndefined();
    }
    expect(sessionService.getFileChangeVoSummariesByMessageIds).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('messages fileChangeMode 非法取值在读取历史前拒绝', async () => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages?fileChangeMode=bogus' });
    expect(JSON.parse(res.body).code).toBe(2001);
    expect(sessionService.getMessagesByRounds).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('fork-preview summary mode 同样走摘要投影', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getForkPreview).mockResolvedValue({
      messages: [{ id: 6, sessionId: 1, role: 'ASSISTANT', content: 'done', createdAt: '2026-12-23 10:00:00' }],
      hasMore: false,
      nextBeforeMessageId: null,
    } as never);
    vi.mocked(sessionService.getFileChangeVoSummariesByMessageIds).mockResolvedValueOnce(new Map([[6, [{
      id: 99, messageId: 6, sessionId: 1, filePath: 'src/b.ts', changeType: 'CREATED',
      linesAdded: 2, linesDeleted: 0, diffMode: 'PATCH', patchTruncated: 1,
    } as never]]]));
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?fileChangeMode=summary' });
    expect(sessionService.getFileChangeVoSummariesByMessageIds).toHaveBeenCalledWith(1, [6]);
    expect(sessionService.getFileChangesByMessageIds).not.toHaveBeenCalled();
    const change = JSON.parse(res.body).data.messages[0].fileChanges[0];
    expect(change).toMatchObject({ id: 99, diffMode: 'PATCH', patchTruncated: true, contentOmitted: true });
    expect(change).not.toHaveProperty('patchContent');
    await fastify.close();
  });

  it('file-changes detail 按 id 返回完整 diff，去重保序并限定会话', async () => {
    const { fastify, sessionService } = await app();
    vi.mocked(sessionService.getFileChangesByIds).mockResolvedValueOnce([{
      id: 12, messageId: 5, sessionId: 1, filePath: 'src/a.ts', changeType: 'MODIFIED',
      linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b', patchTruncated: 0,
    } as never]);
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/file-changes?ids=12,12,34' });
    expect(res.statusCode).toBe(200);
    expect(sessionService.getFileChangesByIds).toHaveBeenCalledWith(1, [12, 34]);
    const change = JSON.parse(res.body).data[0];
    expect(change).toMatchObject({ id: 12, path: 'src/a.ts', beforeContent: 'a', afterContent: 'b' });
    expect(change.contentOmitted).toBeUndefined();
    await fastify.close();
  });

  it('file-changes detail 参数与会话归属校验', async () => {
    const { fastify, sessionService } = await app();
    const tooMany = Array.from({ length: 51 }, (_, i) => i + 1).join(',');
    const badUrls = [
      '/v1/sessions/1/file-changes',
      '/v1/sessions/1/file-changes?ids=',
      '/v1/sessions/1/file-changes?ids=0',
      '/v1/sessions/1/file-changes?ids=a,b',
      `/v1/sessions/1/file-changes?ids=${tooMany}`,
    ];
    for (const url of badUrls) {
      const res = await fastify.inject({ method: 'GET', url });
      expect(JSON.parse(res.body).code, url).toBe(2001);
    }
    expect(sessionService.getFileChangesByIds).not.toHaveBeenCalled();

    // 他人会话：先鉴权再查数据
    vi.mocked(sessionService.getSession).mockResolvedValueOnce(session({ userId: 8 }) as never);
    const foreign = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/file-changes?ids=12' });
    expect(JSON.parse(foreign.body).code).not.toBe(0);
    expect(sessionService.getFileChangesByIds).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('file-changes detail 支持 50 个 id 上限，跨会话 / 不存在的 id 返回空数组', async () => {
    const { fastify, sessionService } = await app();
    const ids = Array.from({ length: 50 }, (_, i) => i + 1);
    const ok = await fastify.inject({ method: 'GET', url: `/v1/sessions/1/file-changes?ids=${ids.join(',')}` });
    expect(JSON.parse(ok.body).code).toBe(0);
    expect(sessionService.getFileChangesByIds).toHaveBeenCalledWith(1, ids);
    expect(JSON.parse(ok.body).data).toEqual([]);

    vi.mocked(sessionService.getFileChangesByIds).mockResolvedValueOnce([]);
    const missing = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/file-changes?ids=999' });
    expect(JSON.parse(missing.body).code).toBe(0);
    expect(JSON.parse(missing.body).data).toEqual([]);
    await fastify.close();
  });

  it('fork-preview fileChangeMode 非法取值在读取预览前拒绝', async () => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/fork-preview?fileChangeMode=bogus' });
    expect(JSON.parse(res.body).code).toBe(2001);
    expect(sessionService.getForkPreview).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('file-changes detail 重复 ids 参数按非法参数处理，不落 500', async () => {
    const { fastify, sessionService } = await app();
    const res = await fastify.inject({ method: 'GET', url: '/v1/sessions/1/file-changes?ids=1&ids=2' });
    expect(JSON.parse(res.body).code).toBe(2001);
    expect(sessionService.getFileChangesByIds).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('GET /sessions/:id 返回 pendingQuestions，messages 最新页标注命中行且翻页不叠加', async () => {
    const pending = [{ requestId: 'call:1', questions: [{ id: 'q1' }], metadata: { source: 'ask' } }];
    const { fastify, sessionService } = await app({ pendingQuestions: pending });
    const detail = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/1' })).body);
    expect(detail.code).toBe(0);
    expect(detail.data.pendingQuestions).toEqual(pending);

    const stored = {
      id: 10, sessionId: 1, role: 'ASSISTANT', content: null,
      toolCalls: JSON.stringify([{
        id: 'call:1',
        function: { name: 'ask_user_questions', arguments: '{"questions":[{"id":"q1"}]}' },
      }]),
    };
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValueOnce({
      messages: [stored], hasMore: false, nextBeforeMessageId: null,
    } as never);
    const latest = JSON.parse((await fastify.inject({ method: 'GET', url: '/v1/sessions/1/messages' })).body);
    expect(latest.data.messages).toHaveLength(1);
    const calls = JSON.parse(latest.data.messages[0].toolCalls) as Array<Record<string, unknown>>;
    expect(calls[0].status).toBe('running');
    expect(calls[0].summary).toBe('向用户提问（等待回复，1 个问题）');

    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValueOnce({
      messages: [stored], hasMore: false, nextBeforeMessageId: null,
    } as never);
    const older = JSON.parse((await fastify.inject({
      method: 'GET', url: '/v1/sessions/1/messages?beforeMessageId=99',
    })).body);
    expect(older.data.messages).toHaveLength(1);
    const olderCalls = JSON.parse(older.data.messages[0].toolCalls) as Array<Record<string, unknown>>;
    expect(olderCalls[0].status).toBeUndefined();
    await fastify.close();
  });

  it('POST /sessions/:id/messages 受理成功并映射结构化错误码', async () => {
    const send = vi.fn(async () => ({
      ok: true, sessionId: 1, eventId: 'e1', messageId: 5, executionId: 'exec-1', queued: false,
    }));
    const ctx = await app({ sendSessionMessage: send });
    const ok = JSON.parse((await ctx.fastify.inject({
      method: 'POST',
      url: '/v1/sessions/1/messages',
      payload: { content: '你好', eventId: 'e1', modelId: 3 },
    })).body);
    expect(ok.code).toBe(0);
    expect(ok.data.ok).toBeUndefined();
    expect(ok.data).toMatchObject({ sessionId: 1, messageId: 5, executionId: 'exec-1', queued: false });
    expect(ok.data.ok).toBeUndefined();
    expect(send).toHaveBeenCalledWith({
      userId: 7, sessionId: 1, data: { content: '你好', eventId: 'e1', modelId: 3 }, clearTodos: true,
    });

    for (const [payload, phrase] of [
      [{}, /消息内容不能为空/],
      [{ content: '   ' }, /消息内容不能为空/],
      [{ content: 'hi', images: 'x' }, /images 必须为字符串数组/],
      [{ content: 'hi', eventId: 1 }, /eventId 必须为字符串/],
      [{ content: 'hi', modelId: 'bad' }, /modelId 必须为正整数/],
      [{ content: 'hi', modelId: true }, /modelId 必须为正整数/],
      [{ content: 'hi', modelId: 1.5 }, /modelId 必须为正整数/],
      [{ content: 'hi', agentsMdContent: 1 }, /agentsMdContent 必须为字符串或 null/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const res = JSON.parse((await ctx.fastify.inject({ method: 'POST', url: '/v1/sessions/1/messages', payload })).body);
      expect(res.code).toBe(ErrorCode.PARAM_INVALID.code);
      expect(res.message).toMatch(phrase);
    }
    expect(send).toHaveBeenCalledTimes(1);

    const failures: Array<[string, number]> = [
      ['SESSION_ALREADY_RUNNING', ErrorCode.SESSION_ALREADY_RUNNING.code],
      ['SESSION_BUSY', ErrorCode.SESSION_SEND_BUSY.code],
      ['BUDGET_EXCEEDED', ErrorCode.BUDGET_EXCEEDED.code],
      ['FORBIDDEN', ErrorCode.FORBIDDEN.code],
      ['PARAM_INVALID', ErrorCode.PARAM_INVALID.code],
    ];
    for (const [code, expected] of failures) {
      send.mockResolvedValueOnce({ ok: false, code, message: `err-${code}` });
      const res = JSON.parse((await ctx.fastify.inject({
        method: 'POST', url: '/v1/sessions/1/messages', payload: { content: 'hi' },
      })).body);
      expect(res.code).toBe(expected);
      expect(res.message).toBe(`err-${code}`);
    }
    await ctx.fastify.close();
  });

  it('POST /sessions/:id/questions/:requestId/answer 成功/失效/非法参数', async () => {
    const answer = vi.fn(async () => 'answered' as const);
    const ctx = await app({ answerSessionQuestion: answer });
    const answers = [{ question: 'Q', selectedLabels: ['A'] }];
    const ok = JSON.parse((await ctx.fastify.inject({
      method: 'POST', url: '/v1/sessions/1/questions/call%3A1/answer', payload: { answers },
    })).body);
    expect(ok.code).toBe(0);
    expect(ok.data).toEqual({ requestId: 'call:1', answered: true });
    expect(answer).toHaveBeenCalledWith(7, 1, 'call:1', answers);

    answer.mockResolvedValueOnce('not_pending');
    const stale = JSON.parse((await ctx.fastify.inject({
      method: 'POST', url: '/v1/sessions/1/questions/call%3A1/answer', payload: { answers },
    })).body);
    expect(stale.code).toBe(ErrorCode.QUESTION_NOT_PENDING.code);

    const callsBefore = answer.mock.calls.length;
    const badId = JSON.parse((await ctx.fastify.inject({
      method: 'POST', url: '/v1/sessions/1/questions/bad%24id/answer', payload: { answers },
    })).body);
    expect(badId.code).toBe(ErrorCode.QUESTION_NOT_PENDING.code);

    for (const payload of [
      {},
      { answers: {} },
      { answers: ['x'] },
      { answers: [{ question: 1 }] },
      { answers: [{ selectedLabels: 'A' }] },
      { answers: [{ selectedLabels: [1] }] },
      { answers: [{ customInput: 1 }] },
    ]) {
      const res = JSON.parse((await ctx.fastify.inject({
        method: 'POST', url: '/v1/sessions/1/questions/call%3A1/answer', payload,
      })).body);
      expect(res.code).toBe(ErrorCode.PARAM_INVALID.code);
    }
    expect(answer.mock.calls.length).toBe(callsBefore);
    await ctx.fastify.close();
  });
});
