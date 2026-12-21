import { describe, expect, it, vi } from 'vitest';
import { ModelService } from './model.service.js';
import type { LlmModel, LlmModelRepository, SessionModelRepository } from './types.js';

function modelFixture(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    id: 1,
    name: 'gpt-4o',
    provider: 'openai',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-stored',
    modelId: 'gpt-4o',
    modelType: 'text',
    authType: 'api_key',
    status: 1,
    ...overrides,
  };
}

function buildService(options: {
  repoModels?: LlmModel[];
  existingIds?: string[];
  fetchedIds?: string[];
  fetchError?: Error;
  resolvedEcpKey?: string;
} = {}) {
  const repoModels = options.repoModels ?? [];
  const fetchModels = vi.fn(async () => {
    if (options.fetchError) throw options.fetchError;
    return options.fetchedIds ?? ['z-model', 'a-model'];
  });
  const resolveApiKey = vi.fn(async () => options.resolvedEcpKey ?? 'ecp-token');
  const modelRepo = {
    findById: vi.fn(async (id: number) => repoModels.find((m) => m.id === id) ?? null),
    listModelIdsByType: vi.fn(async () => options.existingIds ?? []),
  } as unknown as LlmModelRepository;
  const sessionRepo = { reassignModelId: vi.fn() } as unknown as SessionModelRepository;
  const service = new ModelService(
    modelRepo,
    sessionRepo,
    { chat: vi.fn() },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { authResolver: { resolveApiKey }, fetchModels },
  );
  return { service, fetchModels, resolveApiKey, modelRepo };
}

describe('ModelService.fetchRemoteModels', () => {
  it('排序去重结果并标记已存在，编辑时排除当前模型自身', async () => {
    const { service, fetchModels } = buildService({
      repoModels: [modelFixture({ id: 3, modelId: 'a-model' })],
      existingIds: ['a-model', 'b-model'],
      fetchedIds: ['z-model', 'a-model', 'b-model'],
    });
    const result = await service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1/',
      apiProtocol: 'openai-compatible',
      modelType: 'text',
      apiKey: 'sk-form',
      authType: 'api_key',
      existingModelId: 3,
    }, 9);
    expect(fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.test/v1/',
      apiProtocol: '',
      apiKey: 'sk-form',
      clientImpersonation: 'none',
    });
    expect(result).toEqual({
      total: 3,
      models: [
        { id: 'a-model', existing: false },
        { id: 'b-model', existing: true },
        { id: 'z-model', existing: false },
      ],
    });
  });

  it('编辑时 Key 留空回落到库中已存 Key', async () => {
    const { service, fetchModels } = buildService({
      repoModels: [modelFixture({ id: 5, apiKey: 'sk-stored' })],
    });
    await service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1',
      modelType: 'text',
      apiKey: '',
      authType: 'api_key',
      existingModelId: 5,
    }, 9);
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-stored' }));
  });

  it('ECP 凭证方式用当前管理员的 ECP Token（不走固定 Key）', async () => {
    const { service, fetchModels, resolveApiKey } = buildService({ resolvedEcpKey: 'ecp-live-token' });
    await service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1',
      modelType: 'text',
      apiKey: '',
      authType: 'ecp',
    }, 42);
    expect(resolveApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ authType: 'ecp', apiKey: '' }),
      42,
    );
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'ecp-live-token' }));
  });

  it('新建且 Key 为空、地址非法、决策模型均直接拒绝', async () => {
    const { service, fetchModels } = buildService();
    await expect(service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1', modelType: 'text', apiKey: '', authType: 'api_key',
    }, 9)).rejects.toThrow(/请先填写 API Key/);
    await expect(service.fetchRemoteModels({
      baseUrl: 'ftp://x', modelType: 'text', apiKey: 'k', authType: 'api_key',
    }, 9)).rejects.toThrow(/API 地址/);
    await expect(service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1', modelType: 'decision', apiKey: 'k', authType: 'api_key',
    }, 9)).rejects.toThrow(/决策模型不支持拉取模型列表/);
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it('文生图不使用聊天协议（协议参数归一为空）', async () => {
    const { service, fetchModels } = buildService({ fetchedIds: ['gpt-image-1'] });
    await service.fetchRemoteModels({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: 'anthropic',
      modelType: 'image',
      apiKey: 'k',
      authType: 'api_key',
    }, 9);
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ apiProtocol: '' }));
  });
});
