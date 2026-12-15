import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../domain/types.js';
import { ScheduledTaskService } from './scheduled-task.service.js';

function makeService(options: { modelId?: number | null; sessionModelId?: number | null } = {}) {
  const sessionService = {
    getSession: vi.fn(),
    findSession: vi.fn(),
    updatePhase: vi.fn(),
    updateModelId: vi.fn(async () => undefined),
    saveMessage: vi.fn(),
    getMessages: vi.fn(),
  };
  const service = new ScheduledTaskService(
    {} as never,
    sessionService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const resolver = { resolveForUser: vi.fn(async () => options.modelId ?? null) };
  service.setUserAgentModelPreference(resolver);
  return { service, sessionService, resolver };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return { id: 11, userId: 7, agentId: 5, modelId: 88, ...overrides } as Session;
}

describe('ScheduledTaskService 用户模型偏好注入', () => {
  const callApply = (service: ScheduledTaskService, session: Session, userId: number) => (
    service as unknown as { applyUserAgentModelPreference(s: Session, u: number): Promise<void> }
  ).applyUserAgentModelPreference(session, userId);

  it('有偏好且与会话当前模型不同：写回并同步内存会话', async () => {
    const { service, sessionService, resolver } = makeService({ modelId: 20, sessionModelId: 88 });
    const session = makeSession();
    await callApply(service, session, 7);
    expect(resolver.resolveForUser).toHaveBeenCalledWith(7, 5);
    expect(sessionService.updateModelId).toHaveBeenCalledWith(11, 20);
    expect(session.modelId).toBe(20);
  });

  it('无偏好 / 开关关闭（resolver 返回 null）不写回', async () => {
    const { service, sessionService } = makeService({ modelId: null });
    await callApply(service, makeSession(), 7);
    expect(sessionService.updateModelId).not.toHaveBeenCalled();
  });

  it('模型相同不重复写回', async () => {
    const { service, sessionService } = makeService({ modelId: 20 });
    await callApply(service, makeSession({ modelId: 20 }), 7);
    expect(sessionService.updateModelId).not.toHaveBeenCalled();
  });

  it('未注入偏好服务时保持旧行为', async () => {
    const { service, sessionService } = makeService();
    service.setUserAgentModelPreference(null);
    await callApply(service, makeSession(), 7);
    expect(sessionService.updateModelId).not.toHaveBeenCalled();
  });

  it('session.agentId 为空时跳过', async () => {
    const { service, sessionService, resolver } = makeService({ modelId: 20 });
    const session = makeSession({ agentId: null } as Partial<Session>);
    await callApply(service, session, 7);
    expect(resolver.resolveForUser).not.toHaveBeenCalled();
    expect(sessionService.updateModelId).not.toHaveBeenCalled();
  });

  it('updateModelId 失败只告警不抛出，且不修改内存模型', async () => {
    const { service, sessionService } = makeService({ modelId: 20 });
    sessionService.updateModelId.mockRejectedValue(new Error('model disabled'));
    const session = makeSession({ modelId: 88 });
    await expect(callApply(service, session, 7)).resolves.toBeUndefined();
    expect(session.modelId).toBe(88);
  });
});
