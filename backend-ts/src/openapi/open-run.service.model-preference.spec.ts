import { describe, expect, it, vi } from 'vitest';
import { OpenRunService, type OpenRunDeps } from './open-run.service.js';
import type { Message, Session } from '../domain/types.js';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 11, userId: 7, agentId: 5, executionMode: 'CLOUD', phase: 'IDLE',
    permissionLevel: 'READ_ONLY', status: 'ACTIVE', sessionType: 'NORMAL',
    ...overrides,
  } as Session;
}

function message(id: number): Message {
  return { id, sessionId: 11, role: 'USER', content: 'hello' } as Message;
}

function makeHarness(options: { preferenceModelId?: number | null } = {}) {
  const sessionService = {
    getSession: vi.fn(async () => session({ modelId: 88 })),
    updatePhase: vi.fn(async () => undefined),
    saveMessage: vi.fn(async () => message(101)),
    createSession: vi.fn(async () => session({ id: 99 })),
    updateModelId: vi.fn(async () => undefined),
  };
  const userAgentModelService = {
    resolveForUser: vi.fn(async () => options.preferenceModelId ?? null),
  };
  const deps: OpenRunDeps = {
    sessionService: sessionService as unknown as OpenRunDeps['sessionService'],
    messageQueueService: { enqueue: vi.fn(async () => undefined), enqueueSignal: vi.fn(async () => 'inserted' as const) },
    harnessService: { executeFromEvent: vi.fn(async () => undefined) },
    taskTerminalService: { finishExecution: vi.fn(async () => undefined) },
    agentLookup: { findById: vi.fn(async () => ({ id: 5, name: 'A', enabled: 1 })) },
    userAgentModelService,
    isSessionBusy: vi.fn(() => false),
    liveExecution: vi.fn(async () => undefined),
    budgetCheck: vi.fn(async () => null),
  };
  return { service: new OpenRunService(deps), sessionService, userAgentModelService, deps };
}

describe('OpenRunService 用户模型偏好', () => {
  it('复用会话 model_id 非空时仍按发起用户偏好写回', async () => {
    const h = makeHarness({ preferenceModelId: 20 });
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    expect(result.queued).toBe(false);
    expect(h.userAgentModelService.resolveForUser).toHaveBeenCalledWith(7, 5);
    expect(h.sessionService.updateModelId).toHaveBeenCalledWith(11, 20);
    // liveExecution 收到的是写回后的 session
    const liveSession = (h.deps.liveExecution as ReturnType<typeof vi.fn>).mock.calls[0][0] as Session;
    expect(liveSession.modelId).toBe(20);
  });

  it('无偏好时不覆盖会话已有模型', async () => {
    const h = makeHarness({ preferenceModelId: null });
    await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    expect(h.sessionService.updateModelId).not.toHaveBeenCalled();
    const liveSession = (h.deps.liveExecution as ReturnType<typeof vi.fn>).mock.calls[0][0] as Session;
    expect(liveSession.modelId).toBe(88);
  });

  it('忙碌排队路径不在入队时写偏好（由队列消费方负责）', async () => {
    const h = makeHarness({ preferenceModelId: 20 });
    (h.deps.isSessionBusy as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const result = await h.service.run({ userId: 7, agentId: 5, message: 'go', sessionId: 11, source: 'API' });
    expect(result.queued).toBe(true);
    expect(h.sessionService.updateModelId).not.toHaveBeenCalled();
  });
});
