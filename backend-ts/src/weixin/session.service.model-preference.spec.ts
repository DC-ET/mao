import { describe, expect, it, vi } from 'vitest';
import { WeixinSessionService } from './session.service.js';
import { WEIXIN_MODEL_ID_KEY } from '../settings/settings.service.js';

function makeService(options: {
  preferenceModelId?: number | null;
  configuredModelId?: string | null;
  defaultModelId?: number | null;
} = {}) {
  const sessionService = { createSession: vi.fn(async () => ({ id: 1 })) };
  const sessionRepo = { findActiveByUserAndProjectKey: vi.fn(async () => null), updateById: vi.fn(), updateFields: vi.fn() };
  const agentService = { getAgent: vi.fn(), requireDefaultAgent: vi.fn(async () => ({ id: 5 })) };
  const modelService = {
    getModel: vi.fn(async (id: number) => ({ id, name: `model-${id}` })),
    getDefaultModel: vi.fn(async () => (options.defaultModelId == null ? null : { id: options.defaultModelId })),
  };
  const settingService = {
    getValue: vi.fn(async (key: string) => (key === WEIXIN_MODEL_ID_KEY ? options.configuredModelId ?? '' : null)),
  };
  const userAgentModelService = { resolveForUser: vi.fn(async () => options.preferenceModelId ?? null) };
  const service = new WeixinSessionService(
    sessionService as never,
    sessionRepo as never,
    agentService as never,
    modelService as never,
    settingService as never,
    userAgentModelService as never,
  );
  return { service, userAgentModelService, modelService };
}

describe('WeixinSessionService 用户模型偏好', () => {
  it('偏好优先于微信系统模型', async () => {
    const { service, userAgentModelService, modelService } = makeService({ preferenceModelId: 20, configuredModelId: '30' });
    expect(await service.resolveWeixinModelId(7, 5)).toBe(20);
    expect(userAgentModelService.resolveForUser).toHaveBeenCalledWith(7, 5);
    expect(modelService.getModel).not.toHaveBeenCalled();
  });

  it('无偏好时回落微信系统模型', async () => {
    const { service, modelService } = makeService({ preferenceModelId: null, configuredModelId: '30' });
    expect(await service.resolveWeixinModelId(7, 5)).toBe(30);
    expect(modelService.getModel).toHaveBeenCalledWith(30);
  });

  it('无偏好且未配置时回落全局默认', async () => {
    const { service } = makeService({ preferenceModelId: null, configuredModelId: '', defaultModelId: 99 });
    expect(await service.resolveWeixinModelId(7, 5)).toBe(99);
  });

  it('偏好命中时即使微信配置模型已删除也不解析它', async () => {
    const { service, modelService } = makeService({ preferenceModelId: 20, configuredModelId: '404' });
    modelService.getModel.mockImplementation(async () => { throw new Error('deleted'); });
    expect(await service.resolveWeixinModelId(7, 5)).toBe(20);
  });
});
