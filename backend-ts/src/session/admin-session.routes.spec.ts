import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerAdminSessionRoutes } from './admin-session.routes.js';
import type { Session } from './types.js';
import type { ActivityService } from './activity.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';

function baseSession(): Session {
  return {
    id: 1, userId: 7, agentId: 9, title: 'hello', status: 'ACTIVE', phase: 'IDLE',
    executionMode: 'CLOUD', permissionLevel: 'FULL', workspace: '/tmp/ws', unread: 0,
  } as Session;
}

interface Harness {
  fastify: ReturnType<typeof Fastify>;
  sessionService: {
    getSession: ReturnType<typeof vi.fn>;
    getMessagesByRounds: ReturnType<typeof vi.fn>;
    getFileChangesByMessageIds: ReturnType<typeof vi.fn>;
    getFileChangeSummariesByMessageIds: ReturnType<typeof vi.fn>;
  };
  activityService: { listProgressNotes: ReturnType<typeof vi.fn>; listProgressNotesPage: ReturnType<typeof vi.fn> };
  compactionEventService: { listBySessionId: ReturnType<typeof vi.fn> };
  questionRegistry: { countPendingBySessionIds: ReturnType<typeof vi.fn> };
  recovery: { preview: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn> };
  permissionService: { hasPermission: ReturnType<typeof vi.fn> };
}

function buildApp(opts: { canWrite?: boolean; canRead?: boolean } = {}): Harness {
  const fastify = Fastify();
  fastify.setErrorHandler(handleError);
  fastify.addHook('preHandler', (req, _r, done) => {
    req.userId = 1;
    done();
  });
  const permissionService = {
    hasPermission: vi.fn(async (_userId: number, code: string) => {
      if (code === 'session:write') return opts.canWrite ?? true;
      if (code === 'session:read') return opts.canRead ?? true;
      return true;
    }),
  };
  const sessionService = {
    getSession: vi.fn(async () => baseSession()),
    getMessagesByRounds: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
    getFileChangesByMessageIds: vi.fn(async () => new Map()),
    getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
    deleteSession: vi.fn(),
    archiveSession: vi.fn(),
  };
  const activityService = {
    listProgressNotes: vi.fn(async () => []),
    listProgressNotesPage: vi.fn(async () => ({ records: [], nextBeforeId: null })),
  };
  const compactionEventService = { listBySessionId: vi.fn(async () => []) };
  const questionRegistry = {
    countPendingBySessionIds: vi.fn(() => new Map()),
    getPendingForSession: vi.fn(() => []),
  };
  const recovery = {
    preview: vi.fn(async (windowHours: number) => ({
      windowHours, total: 1, recoverableCount: 1, truncated: false,
      items: [{ sessionId: 431, willRecover: true, skipReason: null }],
    })),
    run: vi.fn(async (sessionIds: number[]) => ({ accepted: sessionIds, skipped: [] })),
  };
  registerAdminSessionRoutes(fastify, {
    sessionService: sessionService as never,
    userLookup: { findByIds: vi.fn(), listOptions: vi.fn() } as never,
    agentLookup: { findByIds: vi.fn(), listOptions: vi.fn() } as never,
    modelLookup: { findById: vi.fn(), findByIds: vi.fn(), findDefault: vi.fn() } as never,
    activityService: activityService as unknown as ActivityService,
    sessionCompactionEventService: compactionEventService as unknown as SessionCompactionEventService,
    permissionService,
    askUserQuestionsRegistry: questionRegistry,
    failedSessionRecovery: recovery,
  });
  return {
    fastify,
    sessionService,
    activityService,
    compactionEventService,
    questionRegistry,
    recovery,
    permissionService,
  };
}

describe('admin session read routes', () => {
  it('messages first page carries compaction events and ascending progress notes', async () => {
    const { fastify, sessionService, activityService, compactionEventService } = buildApp();
    vi.mocked(sessionService.getMessagesByRounds).mockResolvedValue({
      messages: [{ id: 5, sessionId: 1, role: 'ASSISTANT', content: 'done' }],
      hasMore: false,
      nextBeforeMessageId: null,
    } as never);
    vi.mocked(compactionEventService.listBySessionId).mockResolvedValue([
      { id: 3, sessionId: 1, triggerMode: 'AUTO', boundaryMsgId: 5, compactedMessageCount: 4, createdAt: '2026-12-02 10:00:00' },
    ] as never);
    vi.mocked(activityService.listProgressNotes).mockResolvedValue([
      { id: 31, sessionId: 1, type: 'progress_note', summary: '正在打包', detailJson: '{"anchorMsgId":810,"round":16}', createdAt: '2026-12-02 10:02:00' },
      { id: 12, sessionId: 1, type: 'progress_note', summary: '正在编译', detailJson: '{"anchorMsgId":800,"round":15}', createdAt: '2026-12-02 10:01:00' },
    ] as never);

    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages' });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.messages).toHaveLength(1);
    expect(data.compactionEvents).toEqual([
      expect.objectContaining({ id: 3, triggerMode: 'AUTO', boundaryMsgId: 5, compactedMessageCount: 4, createdAt: '2026-12-02T10:00' }),
    ]);
    expect(data.progressNotes).toEqual([
      { id: 12, text: '正在编译', round: 15, anchorMsgId: 800, createdAt: '2026-12-02T10:01' },
      { id: 31, text: '正在打包', round: 16, anchorMsgId: 810, createdAt: '2026-12-02T10:02' },
    ]);
    expect(activityService.listProgressNotes).toHaveBeenCalledWith(1);
    expect(compactionEventService.listBySessionId).toHaveBeenCalledWith(1);
    await fastify.close();
  });

  it('messages older page omits compaction events and progress notes', async () => {
    const { fastify, activityService, compactionEventService } = buildApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/messages?beforeMessageId=5' });
    const data = JSON.parse(res.body).data;
    expect(data.compactionEvents).toBeUndefined();
    expect(data.progressNotes).toBeUndefined();
    expect(activityService.listProgressNotes).not.toHaveBeenCalled();
    expect(compactionEventService.listBySessionId).not.toHaveBeenCalled();
    await fastify.close();
  });

  it('progress-notes returns newest-first records and the next cursor', async () => {
    const { fastify, activityService } = buildApp();
    vi.mocked(activityService.listProgressNotesPage).mockResolvedValue({
      records: [{ id: 31, sessionId: 1, summary: '正在打包', detailJson: '{"anchorMsgId":810,"round":16}', createdAt: '2026-12-02 10:02:00' }],
      nextBeforeId: 31,
    } as never);
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/progress-notes?beforeId=100&limit=2' });
    expect(res.statusCode).toBe(200);
    expect(activityService.listProgressNotesPage).toHaveBeenCalledWith(1, 100, 2);
    expect(JSON.parse(res.body).data).toEqual({
      records: [{ id: 31, text: '正在打包', round: 16, anchorMsgId: 810, createdAt: '2026-12-02T10:02' }],
      nextBeforeId: 31,
    });
    await fastify.close();
  });

  it('progress-notes validates the cursor and clamps the page size', async () => {
    const { fastify, activityService } = buildApp();
    const invalid = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/progress-notes?beforeId=0' });
    expect(JSON.parse(invalid.body).code).toBe(2001);
    expect(activityService.listProgressNotesPage).not.toHaveBeenCalled();

    await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/1/progress-notes?limit=999' });
    expect(activityService.listProgressNotesPage).toHaveBeenLastCalledWith(1, null, 200);
    await fastify.close();
  });

  it('all admin read endpoints require session:read before loading data', async () => {
    const { fastify, sessionService, activityService } = buildApp({ canRead: false });
    for (const suffix of ['messages', 'progress-notes']) {
      const res = await fastify.inject({ method: 'GET', url: `/v1/admin/sessions/1/${suffix}` });
      expect(res.statusCode).toBe(403);
    }
    expect(sessionService.getSession).not.toHaveBeenCalled();
    expect(sessionService.getMessagesByRounds).not.toHaveBeenCalled();
    expect(activityService.listProgressNotesPage).not.toHaveBeenCalled();
    await fastify.close();
  });
});

describe('admin session recovery routes', () => {
  it('previewPassesWindowAndIgnoresLegacyScope', async () => {
    const { fastify, recovery } = buildApp();
    const res = await fastify.inject({
      method: 'GET',
      url: '/v1/admin/sessions/recover-failed/preview?windowHours=72&scope=ALL_402_403',
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.windowHours).toBe(72);
    expect(body.data.scope).toBeUndefined();
    expect(recovery.preview).toHaveBeenCalledWith(72);
  });

  it('previewClampsWindow', async () => {
    const { fastify, recovery } = buildApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/recover-failed/preview?windowHours=999' });
    expect(res.statusCode).toBe(200);
    expect(recovery.preview).toHaveBeenCalledWith(168);
  });

  it('previewIgnoresUnknownScope', async () => {
    const { fastify, recovery } = buildApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/recover-failed/preview?scope=EVERYTHING' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).code).toBe(0);
    expect(recovery.preview).toHaveBeenCalledWith(24);
  });

  it('previewRequiresSessionWrite', async () => {
    const { fastify } = buildApp({ canWrite: false });
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/recover-failed/preview' });
    expect(res.statusCode).toBe(403);
  });

  it('runDelegatesToService', async () => {
    const { fastify, recovery } = buildApp();
    const res = await fastify.inject({
      method: 'POST',
      url: '/v1/admin/sessions/recover-failed/run',
      payload: { sessionIds: [431, 473], scope: 'QUOTA' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data).toEqual({ accepted: [431, 473], skipped: [] });
    expect(recovery.run).toHaveBeenCalledWith([431, 473]);
  });

  it('runValidatesSessionIdsShape', async () => {
    const { fastify } = buildApp();
    const notArray = await fastify.inject({
      method: 'POST', url: '/v1/admin/sessions/recover-failed/run', payload: { sessionIds: 431 },
    });
    expect(JSON.parse(notArray.body).code).toBe(2001);
    const notPositive = await fastify.inject({
      method: 'POST', url: '/v1/admin/sessions/recover-failed/run', payload: { sessionIds: [0, -1] },
    });
    expect(JSON.parse(notPositive.body).code).toBe(2001);
  });

  it('runRequiresSessionWrite', async () => {
    const { fastify } = buildApp({ canWrite: false });
    const res = await fastify.inject({
      method: 'POST', url: '/v1/admin/sessions/recover-failed/run', payload: { sessionIds: [431] },
    });
    expect(res.statusCode).toBe(403);
  });

  it('routesAreStaticAndNotSwallowedByParamRoute', async () => {
    // /v1/admin/sessions/:id 与 recover-failed/* 同前缀：find-my-way 静态段优先，
    // 该用例防回归「新增静态路由被 :id 吞掉」。
    const { fastify } = buildApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/recover-failed/preview' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data).toHaveProperty('items');
  });
});

describe('admin session recovery routes without service injected', () => {
  function buildBareApp() {
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => {
      req.userId = 1;
      done();
    });
    const permissionService = { hasPermission: vi.fn(async () => true) };
    const sessionService = { getSession: vi.fn(async () => baseSession()) };
    registerAdminSessionRoutes(fastify, {
      sessionService: sessionService as never,
      userLookup: { findByIds: vi.fn(), listOptions: vi.fn() } as never,
      agentLookup: { findByIds: vi.fn(), listOptions: vi.fn() } as never,
      modelLookup: { findById: vi.fn(), findByIds: vi.fn(), findDefault: vi.fn() } as never,
      activityService: { listProgressNotes: vi.fn(async () => []), listProgressNotesPage: vi.fn(async () => ({ records: [], nextBeforeId: null })) } as unknown as ActivityService,
      sessionCompactionEventService: { listBySessionId: vi.fn(async () => []) } as unknown as SessionCompactionEventService,
      permissionService,
    });
    return fastify;
  }

  it('previewReturnsEmptyListWhenDisabled', async () => {
    const fastify = buildBareApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/sessions/recover-failed/preview' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data).toEqual({
      windowHours: 24, total: 0, recoverableCount: 0, truncated: false, items: [],
    });
  });

  it('runFailsLoudlyWhenDisabled', async () => {
    const fastify = buildBareApp();
    const res = await fastify.inject({
      method: 'POST', url: '/v1/admin/sessions/recover-failed/run', payload: { sessionIds: [431] },
    });
    expect(JSON.parse(res.body).code).toBe(5001);
  });
});
