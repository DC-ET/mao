import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../agent/types.js';
import { USER_MODEL_PREFERENCE_ENABLED_KEY } from '../settings/settings.service.js';
import { UserAgentModelService } from './user-agent-model.service.js';
import type { LlmModel } from './types.js';

function agentFixture(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 1,
    name: 'Agent 1',
    systemPrompt: '',
    enabled: 1,
    clientVisible: 1,
    defaultModelId: 10,
    ...overrides,
  };
}

function modelFixture(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    id: 20,
    name: 'Model 20',
    baseUrl: 'https://api.example.test',
    apiKey: 'sk-test',
    modelId: 'model-20',
    modelType: 'text',
    status: 1,
    clientVisible: 1,
    deleted: 0,
    ...overrides,
  };
}

function makeService(options: {
  enabled?: string | null;
  agents?: Agent[];
  models?: LlmModel[];
  preferences?: { userId: number; agentId: number; modelId: number }[];
} = {}) {
  const preferenceRepo = {
    findOne: vi.fn(async (userId: number, agentId: number) =>
      options.preferences?.find((p) => p.userId === userId && p.agentId === agentId) ?? null),
    findEffective: vi.fn(async (userId: number, agentId: number) => {
      const preference = options.preferences?.find((p) => p.userId === userId && p.agentId === agentId) ?? null;
      if (preference == null) return null;
      const agent = options.agents?.find((a) => a.id === agentId);
      return agent != null && (agent.enabled ?? 1) === 1 && (agent.deleted ?? 0) === 0 ? preference : null;
    }),
    listByUser: vi.fn(async (userId: number) => options.preferences?.filter((p) => p.userId === userId) ?? []),
    upsert: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
  const settingLookup = {
    getValue: vi.fn(async (key: string) => (key === USER_MODEL_PREFERENCE_ENABLED_KEY ? options.enabled ?? null : null)),
  };
  const agentLookup = {
    selectList: vi.fn(async (_keyword?: string | null, _includeDisabled?: boolean, clientVisibleOnly?: boolean) => (
      (options.agents ?? []).filter((a) => (a.deleted ?? 0) === 0 && (a.enabled ?? 1) === 1
        && (clientVisibleOnly !== true || (a.clientVisible ?? 1) === 1))
    )),
    findById: vi.fn(async (id: number) => options.agents?.find((a) => a.id === id && (a.deleted ?? 0) === 0) ?? null),
    findByIds: vi.fn(async (ids: number[]) => (options.agents ?? []).filter((a) => ids.includes(a.id!) && (a.deleted ?? 0) === 0)),
  };
  const modelLookup = {
    findById: vi.fn(async (id: number) => options.models?.find((m) => m.id === id) ?? null),
    findByIds: vi.fn(async (ids: number[]) => (options.models ?? []).filter((m) => ids.includes(m.id!))),
  };
  const service = new UserAgentModelService(
    preferenceRepo as never,
    settingLookup,
    agentLookup,
    modelLookup,
  );
  return { service, preferenceRepo, settingLookup, agentLookup, modelLookup };
}

describe('UserAgentModelService.resolveForUser', () => {
  it('无偏好 / userId 或 agentId 为空时返回 null 且不查模型', async () => {
    const { service, modelLookup } = makeService({ agents: [agentFixture()], models: [modelFixture()] });
    expect(await service.resolveForUser(null, 1)).toBeNull();
    expect(await service.resolveForUser(7, null)).toBeNull();
    expect(await service.resolveForUser(7, 1)).toBeNull();
    expect(modelLookup.findById).not.toHaveBeenCalled();
  });

  it('开关关闭（false/0）时跳过解析', async () => {
    for (const enabled of ['false', '0']) {
      const { service, preferenceRepo } = makeService({
        enabled,
        agents: [agentFixture()],
        models: [modelFixture()],
        preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
      });
      expect(await service.resolveForUser(7, 1)).toBeNull();
      expect(preferenceRepo.findEffective).not.toHaveBeenCalled();
    }
  });

  it('缺省 / true / 1 / 空串均视为开启', async () => {
    for (const enabled of [null, '', 'true', '1', ' TRUE ']) {
      const { service } = makeService({
        enabled,
        agents: [agentFixture()],
        models: [modelFixture()],
        preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
      });
      expect(await service.resolveForUser(7, 1)).toBe(20);
    }
  });

  it('偏好模型有效时返回 modelId；联表查询已过滤停用 Agent', async () => {
    const { service, preferenceRepo } = makeService({
      agents: [agentFixture()],
      models: [modelFixture()],
      preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
    });
    expect(await service.resolveForUser(7, 1)).toBe(20);
    expect(preferenceRepo.findEffective).toHaveBeenCalledWith(7, 1);
  });

  it('模型停用 / 软删 / 非文本 / 客户端不可见均视为无偏好', async () => {
    const cases: Partial<LlmModel>[] = [
      { status: 0 },
      { deleted: 1 },
      { modelType: 'image' },
      { clientVisible: 0 },
    ];
    for (const modelOverride of cases) {
      const { service } = makeService({
        agents: [agentFixture()],
        models: [modelFixture(modelOverride)],
        preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
      });
      expect(await service.resolveForUser(7, 1)).toBeNull();
    }
  });

  it('Agent 停用 / 删除时联表查不到偏好，返回 null', async () => {
    for (const agentOverride of [{ enabled: 0 }, { deleted: 1 }]) {
      const { service } = makeService({
        agents: [agentFixture(agentOverride)],
        models: [modelFixture()],
        preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
      });
      expect(await service.resolveForUser(7, 1)).toBeNull();
    }
  });
});

describe('UserAgentModelService.listForUser', () => {
  it('客户端只列启用且可见的 Agent，并保留已有偏好的隐藏 Agent 只读行', async () => {
    const { service } = makeService({
      agents: [
        agentFixture({ id: 1, name: 'Visible', defaultModelId: 10 }),
        agentFixture({ id: 2, name: 'Hidden' , clientVisible: 0 }),
        agentFixture({ id: 3, name: 'Disabled', enabled: 0 }),
      ],
      models: [modelFixture({ id: 10, name: 'Default 10' }), modelFixture({ id: 20, name: 'Pref 20' })],
      preferences: [{ userId: 7, agentId: 2, modelId: 20 }],
    });
    const result = await service.listForUser(7);
    expect(result.enabled).toBe(true);
    expect(result.agents.map((item) => item.agentId)).toEqual([1, 2]);
    const hidden = result.agents.find((item) => item.agentId === 2)!;
    expect(hidden.agentAvailable).toBe(false);
    expect(hidden.modelId).toBe(20);
    expect(hidden.modelAvailable).toBe(true);
  });

  it('管理端 includeAllAgents 列出全部启用 Agent（含客户端隐藏）', async () => {
    const { service } = makeService({
      agents: [agentFixture({ id: 1 }), agentFixture({ id: 2, clientVisible: 0 }), agentFixture({ id: 3, enabled: 0 })],
      models: [modelFixture({ id: 10 })],
    });
    const result = await service.listForUser(7, { includeAllAgents: true });
    expect(result.agents.map((item) => item.agentId)).toEqual([1, 2]);
    expect(result.agents.every((item) => item.agentAvailable)).toBe(true);
  });

  it('偏好模型失效时 modelAvailable=false 且名称按查询结果带回', async () => {
    const { service } = makeService({
      agents: [agentFixture({ id: 1 })],
      models: [modelFixture({ id: 20, name: 'Old', status: 0 })],
      preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
    });
    const result = await service.listForUser(7);
    expect(result.agents[0].modelAvailable).toBe(false);
    expect(result.agents[0].modelName).toBe('Old');
  });

  it('开关关闭时返回 enabled=false 但仍返回配置', async () => {
    const { service } = makeService({
      enabled: 'false',
      agents: [agentFixture({ id: 1 })],
      models: [modelFixture({ id: 20 })],
      preferences: [{ userId: 7, agentId: 1, modelId: 20 }],
    });
    const result = await service.listForUser(7);
    expect(result.enabled).toBe(false);
    expect(result.agents[0].modelId).toBe(20);
  });
});

describe('UserAgentModelService.setPreference / clearPreference', () => {
  it('开关关闭时写接口拒绝', async () => {
    const { service, preferenceRepo } = makeService({ enabled: 'false' });
    await expect(service.setPreference(7, 1, 20)).rejects.toMatchObject({ code: 2001 });
    await expect(service.clearPreference(7, 1)).rejects.toMatchObject({ code: 2001 });
    expect(preferenceRepo.upsert).not.toHaveBeenCalled();
    expect(preferenceRepo.delete).not.toHaveBeenCalled();
  });

  it('Agent 不存在 / 停用拒绝，客户端路径额外要求 client_visible=1', async () => {
    const { service } = makeService({
      agents: [agentFixture({ id: 1 }), agentFixture({ id: 2, enabled: 0 }), agentFixture({ id: 3, clientVisible: 0 })],
      models: [modelFixture()],
    });
    await expect(service.setPreference(7, 99, 20)).rejects.toMatchObject({ code: 2001 });
    await expect(service.setPreference(7, 2, 20)).rejects.toMatchObject({ code: 2001 });
    await expect(service.setPreference(7, 3, 20, { requireClientVisible: true })).rejects.toMatchObject({ code: 2001 });
    // 管理端路径允许隐藏但启用的 Agent
    await expect(service.setPreference(7, 3, 20)).resolves.toBeUndefined();
  });

  it('客户端写入拒绝当前角色不可见的 Agent，列表保留已有偏好只读行', async () => {
    const preferenceRepo = {
      findOne: vi.fn(),
      findEffective: vi.fn(),
      listByUser: vi.fn(async () => [{ userId: 7, agentId: 2, modelId: 20 }]),
      upsert: vi.fn(),
      delete: vi.fn(),
    };
    const agents = [agentFixture({ id: 1, name: 'Visible' }), agentFixture({ id: 2, name: 'Finance' })];
    const service = new UserAgentModelService(
      preferenceRepo as never,
      { getValue: vi.fn(async () => null) },
      {
        selectList: vi.fn(async () => agents),
        findById: vi.fn(async (id: number) => agents.find((agent) => agent.id === id) ?? null),
        findByIds: vi.fn(async (ids: number[]) => agents.filter((agent) => ids.includes(agent.id!))),
      },
      {
        findById: vi.fn(async () => modelFixture()),
        findByIds: vi.fn(async () => [modelFixture()]),
      },
      {
        filterAgentsForClient: vi.fn(async (_userId: number, list: Agent[]) => list.filter((agent) => agent.id === 1)),
        isAgentVisibleToUser: vi.fn(async (_userId: number, agent: Agent) => agent.id === 1),
      },
    );
    const listed = await service.listForUser(7);
    expect(listed.agents.map((item) => item.agentId)).toEqual([1, 2]);
    expect(listed.agents.find((item) => item.agentId === 2)?.agentAvailable).toBe(false);
    await expect(service.setPreference(7, 2, 20, { requireClientVisible: true })).rejects.toMatchObject({
      message: '该 Agent 对当前账号不可用',
    });
  });

  it('模型无效拒绝；有效时 upsert', async () => {
    const { service, preferenceRepo } = makeService({
      agents: [agentFixture()],
      models: [modelFixture({ status: 0 }), modelFixture({ id: 21, name: 'OK' })],
    });
    await expect(service.setPreference(7, 1, 20)).rejects.toMatchObject({ code: 2001 });
    await service.setPreference(7, 1, 21);
    expect(preferenceRepo.upsert).toHaveBeenCalledWith(7, 1, 21);
  });

  it('清除偏好直接 delete', async () => {
    const { service, preferenceRepo } = makeService({ agents: [agentFixture()], models: [modelFixture()] });
    await service.clearPreference(7, 1);
    expect(preferenceRepo.delete).toHaveBeenCalledWith(7, 1);
  });
});
