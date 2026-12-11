import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ModelService } from './model.service.js';
import type { LlmModel, LlmModelRepository, SessionModelRepository } from './types.js';

function makeRepo(): LlmModelRepository {
  return {
    selectPage: vi.fn(),
    listProviders: vi.fn(async () => []),
    listActiveText: vi.fn(async () => []),
    findFirstActiveByType: vi.fn(async () => null),
    findFirstActiveAudioModel: vi.fn(async () => null),
    findDefaultByType: vi.fn(async () => null),
    listActiveByType: vi.fn(async () => []),
    findDefault: vi.fn(async () => null),
    findById: vi.fn(async () => null),
    insert: vi.fn(async (m: LlmModel) => {
      m.id = m.id ?? 1;
      return m.id;
    }),
    updateById: vi.fn(async () => undefined),
    deleteById: vi.fn(async () => undefined),
    clearDefaultFlag: vi.fn(async () => undefined),
    countActiveTextExcept: vi.fn(async () => 1),
  };
}

function decisionModel(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    id: 7,
    name: 'Jev 前置决策',
    provider: 'typesafe',
    baseUrl: 'https://api.typesafe.ai/v1/systemone',
    apiKey: 'sk-decision',
    modelId: 'jev-latest',
    modelType: 'decision',
    authType: 'api_key',
    status: 1,
    isDefault: 0,
    ...overrides,
  };
}

describe('ModelService decision 模型（2026-12-11 前置决策）', () => {
  let repo: LlmModelRepository;
  let service: ModelService;

  beforeEach(() => {
    repo = makeRepo();
    service = new ModelService(repo, { reassignModelId: vi.fn() } as SessionModelRepository, { chat: vi.fn() });
  });

  it('createModel：decision 强制 API Key 并清空所有聊天字段', async () => {
    const created = await service.createModel(
      'Jev', 'typesafe', 'https://api.typesafe.ai/v1/systemone', 'sk', 'jev-latest',
      1, 1, 128000, 'decision', 'codex', 'anthropic', 'high',
      1, 2, 3, 4, 100, 'api_key', 0,
    );

    expect(created).toMatchObject({
      modelType: 'decision',
      authType: 'api_key',
      apiProtocol: '',
      effort: '',
      clientImpersonation: 'none',
      supportsVision: 0,
      contextWindowTokens: null,
      maxRequestBodyBytes: null,
      priceInput: null,
      priceCacheRead: null,
      priceCacheWrite: null,
      priceOutput: null,
      isDefault: 0,
      clientVisible: 1,
    });
    expect(repo.insert).toHaveBeenCalledWith(created);
  });

  it('createModel：decision 拒绝 ECP 凭证、非 http(s) 端点与空模型名', async () => {
    const base = [
      'Jev', 'typesafe', 'https://api.typesafe.ai/v1/systemone', 'sk', 'jev-latest',
      0, 0, null, 'decision', null, null, null, null, null, null, null,
    ] as const;

    await expect(service.createModel(...base, undefined, 'ecp'))
      .rejects.toThrow('决策模型不支持「ECP Token」凭证方式');
    await expect(service.createModel(
      'Jev', 'typesafe', 'api.typesafe.ai/v1/systemone', 'sk', 'jev-latest',
      0, 0, null, 'decision', null, null, null, null, null, null, null,
    )).rejects.toThrow('决策端点需以 http:// 或 https:// 开头');
    await expect(service.createModel(
      'Jev', 'typesafe', 'https://api.typesafe.ai/v1/systemone', 'sk', '  ',
      0, 0, null, 'decision', null, null, null, null, null, null, null,
    )).rejects.toThrow('决策模型名不能为空');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('updateModel：文本模型改 decision 时按最终值校验（不允许空 modelId / endpoint / apiKey）', async () => {
    const textWithEcp = decisionModel({
      id: 8,
      modelType: 'text',
      authType: 'ecp',
      apiKey: '',
      baseUrl: '',
      modelId: '',
    });
    vi.mocked(repo.findById).mockResolvedValue(textWithEcp);

    // 只传类型：最终 endpoint / modelId / apiKey 都是空 → 拒绝
    await expect(service.updateModel(
      8, null, null, null, null, null, null, null, null, 'decision', null, null, null,
      null, null, null, null,
    )).rejects.toThrow('决策端点需以 http:// 或 https:// 开头');

    // 补了 endpoint 与 apiKey，但 modelId 仍为空 → 拒绝
    await expect(service.updateModel(
      8, null, null, 'https://api.typesafe.ai/v1/systemone', 'sk', null, null, null, null, 'decision', null, null, null,
      null, null, null, null,
    )).rejects.toThrow('决策模型名不能为空');
    expect(repo.updateById).not.toHaveBeenCalled();
  });

  it('updateModel：合法文本模型改 decision 后清空聊天字段并固定 api_key', async () => {
    const text = decisionModel({
      id: 9,
      modelType: 'text',
      authType: 'api_key',
      supportsVision: 1,
      contextWindowTokens: 128000,
      maxRequestBodyBytes: 1000,
      priceInput: 1,
      priceOutput: 2,
      apiProtocol: 'anthropic',
      effort: 'high',
      clientImpersonation: 'codex',
      isDefault: 1,
    });
    vi.mocked(repo.findById).mockResolvedValue(text);

    const updated = await service.updateModel(
      9, null, null, 'https://api.typesafe.ai/v1/systemone', 'sk', 'jev-latest', null, null, null,
      'decision', 'codex', 'anthropic', 'high', 1, 2, 3, 4, 100,
    );

    expect(updated).toMatchObject({
      modelType: 'decision',
      authType: 'api_key',
      supportsVision: 0,
      contextWindowTokens: null,
      maxRequestBodyBytes: null,
      priceInput: null,
      priceCacheRead: null,
      priceCacheWrite: null,
      priceOutput: null,
      isDefault: 0,
      apiProtocol: '',
      effort: '',
      clientImpersonation: 'none',
    });
    expect(repo.updateById).toHaveBeenCalledWith(updated);
  });

  it('listActiveDecisionModels 按 decision 类型查询', async () => {
    const models = [decisionModel()];
    vi.mocked(repo.listActiveByType).mockResolvedValue(models);
    await expect(service.listActiveDecisionModels()).resolves.toBe(models);
    expect(repo.listActiveByType).toHaveBeenCalledWith('decision');
  });

  it('被 approval.decisionModelId 引用时拒绝删除 / 停用 / 改类型，其他模型放行', async () => {
    const guarded = new ModelService(
      repo, { reassignModelId: vi.fn() } as SessionModelRepository, { chat: vi.fn() },
      undefined, undefined, undefined, undefined, async () => '7',
    );
    vi.mocked(repo.findById).mockImplementation(async (id) => decisionModel({ id }));

    await expect(guarded.deleteModel(7)).rejects.toThrow('正被系统设置选为前置决策模型');
    await expect(guarded.updateStatus(7, 0)).rejects.toThrow('正被系统设置选为前置决策模型');
    await expect(guarded.updateModel(
      7, null, null, null, null, null, null, null, null, 'text', null, null, null,
      null, null, null, null,
    )).rejects.toThrow('正被系统设置选为前置决策模型');

    // 非被引用 id 正常通过
    await guarded.updateStatus(8, 0);
    expect(repo.updateById).toHaveBeenCalledWith(expect.objectContaining({ id: 8, status: 0 }));
  });

  it('引用查询失败按未引用处理（fail-open，不阻断运维）', async () => {
    const guarded = new ModelService(
      repo, { reassignModelId: vi.fn() } as SessionModelRepository, { chat: vi.fn() },
      undefined, undefined, undefined, undefined, async () => {
        throw new Error('db down');
      },
    );
    vi.mocked(repo.findById).mockResolvedValue(decisionModel());
    await expect(guarded.updateStatus(7, 0)).resolves.toBeUndefined();
  });

  it('testConnectivity：decision 走固定探针并返回概率与上游模型，不写文本 chat', async () => {
    vi.mocked(repo.findById).mockResolvedValue(decisionModel());
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      model: 'typesafe/jev-1.13',
      answers: { probe: { type: 'noul', noul: 0.08 } },
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    try {
      const result = await service.testConnectivity(7);
      expect(result).toMatchObject({
        connectivity: true,
        decisionTest: true,
        decisionProbability: 0.08,
        decisionModel: 'typesafe/jev-1.13',
      });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://api.typesafe.ai/v1/systemone');
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: 'jev-latest',
        state: { tool: 'read_file', arguments: { path: 'README.md' } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testConnectivity：decision 配置不全时给出可读错误且不请求上游', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    try {
      vi.mocked(repo.findById).mockResolvedValue(decisionModel({ baseUrl: ' ' }));
      expect((await service.testConnectivity(7)).error).toBe('决策端点未配置');

      vi.mocked(repo.findById).mockResolvedValue(decisionModel({ modelId: '' }));
      expect((await service.testConnectivity(7)).error).toBe('决策模型名未配置');

      vi.mocked(repo.findById).mockResolvedValue(decisionModel({ apiKey: '' }));
      expect((await service.testConnectivity(7)).error).toBe('决策 API Key 未配置');

      vi.mocked(repo.findById).mockResolvedValue(decisionModel({ authType: 'ecp' }));
      expect((await service.testConnectivity(7)).error).toBe('决策模型不支持「ECP Token」凭证方式');

      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('decision 不参与默认兜底：setDefault 请求会被归零且不清旧默认', async () => {
    const created = await service.createModel(
      'Jev', 'typesafe', 'https://api.typesafe.ai/v1/systemone', 'sk', 'jev-latest',
      0, 1, null, 'decision', null, null, null, null, null, null, null,
    );
    expect(created.isDefault).toBe(0);
    expect(repo.clearDefaultFlag).not.toHaveBeenCalled();
  });

  it('导入的 BusinessException 仍用于非法类型', async () => {
    await expect(service.createModel(
      'Jev', 'typesafe', 'https://x', 'sk', 'jev', 0, 0, null, 'bogus', null, null, null,
      null, null, null, null,
    )).rejects.toBeInstanceOf(BusinessException);
  });
});
