import { describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_DECISION_MODEL_ID_KEY,
  SystemSettingService,
} from './settings.service.js';
import type { ModelLookup, SystemSetting, SystemSettingRepository } from './types.js';

function makeService(model: Awaited<ReturnType<ModelLookup['findById']>>) {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(async () => ({
      id: 1,
      settingKey: APPROVAL_DECISION_MODEL_ID_KEY,
      category: '审批',
      value: '',
      editable: 1,
    } as SystemSetting)),
    updateById: vi.fn(async () => undefined),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const modelLookup: ModelLookup = { findById: vi.fn(async () => model) };
  const service = new SystemSettingService(
    mapper,
    { findById: vi.fn() },
    modelLookup,
    { workspaceRoot: '/w', skillsDir: '/s' },
  );
  return { service, mapper, modelLookup };
}

const usableModel = {
  id: 7,
  modelType: 'decision',
  status: 1,
  authType: 'api_key',
  deleted: 0,
  baseUrl: 'https://api.typesafe.ai/v1/systemone',
  modelId: 'jev-latest',
  apiKey: 'sk',
};

describe('approval.decisionModelId 保存校验（2026-12-11）', () => {
  it('空值放行：关闭前置决策', async () => {
    const { service, mapper } = makeService(usableModel);
    await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, '')).resolves.toBeTruthy();
    expect(mapper.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ settingKey: APPROVAL_DECISION_MODEL_ID_KEY, value: '' }),
    );
  });

  it('非数字 / 非正整数拒绝', async () => {
    const { service, mapper } = makeService(usableModel);
    await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, 'abc')).rejects.toThrow('有效的模型 ID');
    await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, '0')).rejects.toThrow('有效的模型 ID');
    await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, '-1')).rejects.toThrow('有效的模型 ID');
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('模型不存在 / 已删除 / 停用 / 非 decision / 非 api_key 均拒绝', async () => {
    const cases = [
      null,
      { ...usableModel, deleted: 1 },
      { ...usableModel, status: 0 },
      { ...usableModel, modelType: 'text' },
      { ...usableModel, authType: 'ecp' },
      { ...usableModel, authType: null },
    ];
    for (const model of cases) {
      const { service, mapper } = makeService(model);
      await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, '7'))
        .rejects.toThrow('不是可用的决策模型');
      expect(mapper.updateById).not.toHaveBeenCalled();
    }
  });

  it('端点 / 模型名 / API Key 缺失时拒绝', async () => {
    for (const model of [
      { ...usableModel, baseUrl: '  ' },
      { ...usableModel, modelId: '' },
      { ...usableModel, apiKey: null },
    ]) {
      const { service } = makeService(model);
      await expect(service.update(APPROVAL_DECISION_MODEL_ID_KEY, '7'))
        .rejects.toThrow('缺少端点、模型名或 API Key');
    }
  });

  it('合法 decision 模型放行并写入 id', async () => {
    const { service, mapper } = makeService(usableModel);
    await service.update(APPROVAL_DECISION_MODEL_ID_KEY, '7');
    expect(mapper.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ settingKey: APPROVAL_DECISION_MODEL_ID_KEY, value: '7' }),
    );
  });
});
