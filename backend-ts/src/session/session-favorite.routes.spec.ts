import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerSessionRoutes } from './session.routes.js';
import type { SessionService } from './session.service.js';
import type { AgentLookup, Session } from './types.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { ActivityService } from './activity.service.js';
import type { MessageQueueService } from './message-queue.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { RunTraceService } from './run-trace.service.js';
import type { RunTraceRecordService } from './run-trace-record.service.js';
import type { SessionTodoRepository, SubagentExecutionRepository } from './activity.repository.js';

function baseSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 1,
    userId: 7,
    agentId: 9,
    title: 'hello',
    status: 'ACTIVE',
    phase: 'IDLE',
    executionMode: 'CLOUD',
    permissionLevel: 'FULL',
    workspace: '/tmp/ws',
    projectKey: 'demo',
    isGit: true,
    modelId: 3,
    unread: 0,
    elapsedMs: 0,
    createdAt: '2026-10-29 10:00:00',
    updatedAt: '2026-10-29 10:00:00',
    ...overrides,
  } as Session;
}

interface Harness {
  fastify: ReturnType<typeof Fastify>;
  sessionService: Record<string, ReturnType<typeof vi.fn>>;
}

async function app(currentSession: Session = baseSession()): Promise<Harness> {
  const fastify = Fastify();
  fastify.setErrorHandler(handleError);
  fastify.addHook('preHandler', (req, _r, done) => {
    req.userId = 7;
    done();
  });
  const sessionService = {
    getSession: vi.fn(async () => currentSession),
    updateSessionAgent: vi.fn(),
    updateTitle: vi.fn(),
    updateFavorite: vi.fn(),
    updateFavoriteForUser: vi.fn(),
    listFavoriteSessions: vi.fn(async () => []),
    updateSummary: vi.fn(),
    updateProjectKey: vi.fn(),
    updatePermissionLevel: vi.fn(),
    updateMemoryInjectionDisabled: vi.fn(),
    updateModelId: vi.fn(),
    listSessions: vi.fn(async () => []),
    listSessionGroups: vi.fn(async () => []),
    listSideTaskSessions: vi.fn(async () => []),
    listDescendantSideTaskSessions: vi.fn(async () => []),
    listDescendantSideTaskSessionsByRoots: vi.fn(async () => new Map()),
    listLastUserMessagePreviews: vi.fn(async () => new Map()),
    listSubagentSessionsWithSideTasks: vi.fn(async () => []),
    listSessionsForDashboard: vi.fn(async () => ({ running: [], recent: [] })),
    searchMessages: vi.fn(async () => ({ items: [], truncated: false })),
    getMessagesByRounds: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
    getFileChangesByMessageIds: vi.fn(async () => new Map()),
    getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
    findOwnedMessage: vi.fn(async () => null),
  } as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const agentLookup: AgentLookup = {
    findById: vi.fn(async () => ({ id: 9, name: 'Agent' })),
    findByIds: vi.fn(async () => [{ id: 9, name: 'Coder', defaultModelId: null }]),
    requireDefaultAgent: vi.fn(),
    listOptions: vi.fn(async () => [{ id: 9, name: 'Agent' }]),
  };
  registerSessionRoutes(fastify, {
    sessionService: sessionService as unknown as SessionService,
    agentLookup,
    modelLookup: {
      findById: vi.fn(),
      findByIds: vi.fn(async () => []),
      findDefault: vi.fn(async () => ({ id: 3, name: 'gpt', supportsVision: 1, status: 1, isDefault: 1 })),
    },
    activityService: { listBySession: vi.fn(async () => []) } as unknown as ActivityService,
    todoRepo: {
      listBySession: vi.fn(async () => []),
      resetInProgressExcept: vi.fn(),
      updateFields: vi.fn(),
      logicalDelete: vi.fn(),
    } as unknown as SessionTodoRepository,
    messageQueueService: { listPending: vi.fn(async () => []) } as unknown as MessageQueueService,
    pathSandbox: { getWorkspaceRoot: () => '/tmp/root' } as PathSandbox,
    subagentExecutionRepo: { findByChildSessionIds: vi.fn(async () => []) } as unknown as SubagentExecutionRepository,
    sessionCompactionEventService: { listBySessionId: vi.fn(async () => []) } as unknown as SessionCompactionEventService,
    sessionCompactionService: { findBySessionId: vi.fn(async () => null) } as unknown as SessionCompactionService,
    runTraceService: { buildTrace: vi.fn(async () => ({ runs: [], hasMore: false, unattributed: null })) } as unknown as RunTraceService,
    runTraceRecordService: {
      buildToolRecord: vi.fn(async () => ({ toolCallId: 'x', toolName: null, argumentsJson: null, resultContent: null, resultMetadata: null, call: null })),
      buildCallRecord: vi.fn(async () => ({ call: null, tools: [], messages: [] })),
      buildMessageRecord: vi.fn(async () => ({ messageId: 1, role: 'USER', content: 'c', thinkingContent: null, tokenCount: 1, createdAt: '', updatedAt: '', edited: false })),
    } as unknown as RunTraceRecordService,
  });
  return { fastify, sessionService };
}

const json = async (
  fastify: Harness['fastify'],
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) => {
  const res = await fastify.inject({ method, url, payload });
  return { status: res.statusCode, body: JSON.parse(res.body) as { code: number; message?: string; data?: unknown } };
};



describe('收藏（技术方案 2026-12-23）', () => {
  it('PATCH /v1/sessions/:id 带 favorite 时调用 updateFavorite', async () => {
    const { fastify, sessionService } = await app();
    const res = await json(fastify, 'PATCH', '/v1/sessions/1', { favorite: true });
    expect(res.body.code).toBe(0);
    expect(sessionService.updateFavoriteForUser).toHaveBeenCalledWith(1, 7, true);
  });

  it('PATCH /v1/sessions/:id favorite 非布尔值被拒绝', async () => {
    const { fastify, sessionService } = await app();
    const res = await json(fastify, 'PATCH', '/v1/sessions/1', { favorite: 'false' });
    expect(res.body.code).not.toBe(0);
    expect(sessionService.updateFavoriteForUser).not.toHaveBeenCalled();
  });

  it('PATCH /v1/sessions/:id 不带 favorite 时不调用 updateFavorite', async () => {
    const { fastify, sessionService } = await app();
    const res = await json(fastify, 'PATCH', '/v1/sessions/1', { title: 'n' });
    expect(res.body.code).toBe(0);
    expect(sessionService.updateFavoriteForUser).not.toHaveBeenCalled();
  });

  it('GET /v1/sessions/favorites 返回收藏会话（不被 /:id 吞掉）', async () => {
    const { fastify, sessionService } = await app();
    const fav = baseSession({ isFavorite: 1 } as Partial<Session>);
    sessionService.listFavoriteSessions.mockResolvedValueOnce([fav]);
    const res = await json(fastify, 'GET', '/v1/sessions/favorites');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(sessionService.listFavoriteSessions).toHaveBeenCalledWith(7);
    const data = res.body.data as { items: Array<{ id: number; isFavorite: boolean }> };
    expect(data.items).toHaveLength(1);
    expect(data.items[0].id).toBe(1);
    expect(data.items[0].isFavorite).toBe(true);
  });
});
