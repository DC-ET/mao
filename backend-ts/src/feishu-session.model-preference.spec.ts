import { describe, expect, it, vi } from 'vitest';
import { createFeishuSessionHelper } from './feishu-session.js';

function makeHelper(options: {
  preferenceModelId?: number | null;
  botModelId?: number | null;
  sessionModelId?: number | null;
  sessionUserId?: number | null;
  botModelError?: boolean;
  runtimeIdentityMode?: 'execution' | 'owner';
} = {}) {
  const feishuBots = { findById: vi.fn(async () => ({ id: 1, agentId: 5, modelId: options.botModelId ?? null })) };
  const sessionService = {
    getSession: vi.fn(async () => ({ id: 11, userId: options.sessionUserId ?? 7, agentId: 5, modelId: options.sessionModelId ?? null })),
  };
  const sessionRepo = { updateFields: vi.fn(async () => undefined) };
  const agentService = { getAgent: vi.fn(async () => ({ id: 5 })), requireDefaultAgent: vi.fn(async () => ({ id: 5 })) };
  const modelService = {
    getModel: vi.fn(async (id: number) => {
      if (options.botModelError === true) throw new Error('model deleted');
      return { id, name: `model-${id}` };
    }),
    getDefaultModel: vi.fn(async () => ({ id: 99, name: 'default' })),
  };
  const userAgentModelService = {
    resolveForUser: vi.fn(async () => options.preferenceModelId ?? null),
  };
  const helper = createFeishuSessionHelper({
    feishuBots: feishuBots as never,
    sessionService: sessionService as never,
    sessionRepo: sessionRepo as never,
    agentService: agentService as never,
    modelService: modelService as never,
    userAgentModelService: userAgentModelService as never,
    runtimeIdentityMode: options.runtimeIdentityMode,
    refreshChatTitle: vi.fn(),
  });
  return { helper, sessionRepo, modelService, userAgentModelService };
}

describe('applyFeishuBotConfig 用户模型偏好', () => {
  it('偏好命中时优先写回偏好模型，且不再解析机器人模型', async () => {
    const { helper, sessionRepo, modelService, userAgentModelService } = makeHelper({
      preferenceModelId: 20,
      botModelId: 30,
      botModelError: true,
    });
    await helper.applyFeishuBotConfig(11, 1, 42);
    expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(42, 5);
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(11, { modelId: 20 });
    expect(modelService.getModel).not.toHaveBeenCalled();
  });

  it('无偏好时回落机器人模型', async () => {
    const { helper, sessionRepo, modelService } = makeHelper({ preferenceModelId: null, botModelId: 30 });
    await helper.applyFeishuBotConfig(11, 1, 42);
    expect(modelService.getModel).toHaveBeenCalledWith(30);
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(11, { modelId: 30 });
  });

  it('未传执行身份时按会话归属用户解析', async () => {
    const { helper, userAgentModelService } = makeHelper({ preferenceModelId: 20, sessionUserId: 7 });
    await helper.applyFeishuBotConfig(11, 1);
    expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(7, 5);
  });

  it('owner 运行身份模式下忽略本轮执行用户，按会话归属解析', async () => {
    const { helper, userAgentModelService } = makeHelper({
      preferenceModelId: 20, sessionUserId: 7, runtimeIdentityMode: 'owner',
    });
    await helper.applyFeishuBotConfig(11, 1, 42);
    expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(7, 5);
  });

  it('未注入偏好服务时保持旧行为（机器人模型优先）', async () => {
    const feishuBots = { findById: vi.fn(async () => ({ id: 1, agentId: 5, modelId: 30 })) };
    const sessionService = { getSession: vi.fn(async () => ({ id: 11, userId: 7, agentId: 5, modelId: null })) };
    const sessionRepo = { updateFields: vi.fn(async () => undefined) };
    const modelService = { getModel: vi.fn(async (id: number) => ({ id })), getDefaultModel: vi.fn(async () => ({ id: 99 })) };
    const helper = createFeishuSessionHelper({
      feishuBots: feishuBots as never,
      sessionService: sessionService as never,
      sessionRepo: sessionRepo as never,
      agentService: { getAgent: vi.fn(async () => ({ id: 5 })) } as never,
      modelService: modelService as never,
      refreshChatTitle: vi.fn(),
    });
    await helper.applyFeishuBotConfig(11, 1, 42);
    expect(modelService.getModel).toHaveBeenCalledWith(30);
  });

  it('applyFeishuUserModelPreference 只按偏好写模型（失败卡重试路径）', async () => {
    const { helper, sessionRepo, userAgentModelService } = makeHelper({
      preferenceModelId: 20,
      sessionModelId: 88,
      sessionUserId: 7,
    });
    await helper.applyFeishuUserModelPreference(11, 42);
    expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(42, 5);
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(11, { modelId: 20 });
  });

  it('applyFeishuUserModelPreference 无偏好时不写模型', async () => {
    const { helper, sessionRepo } = makeHelper({ preferenceModelId: null, sessionModelId: 88 });
    await helper.applyFeishuUserModelPreference(11, 42);
    expect(sessionRepo.updateFields).not.toHaveBeenCalled();
  });
});
