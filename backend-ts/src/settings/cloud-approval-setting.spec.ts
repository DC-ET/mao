import { describe, expect, it, vi } from 'vitest';
import { CLOUD_APPROVAL_POLICY_KEY, SystemSettingService } from './settings.service.js';
import type { SystemSetting, SystemSettingRepository } from './types.js';

function makeService() {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(async (key: string) => ({
      id: 1,
      settingKey: key,
      category: '审批',
      value: '',
      editable: 1,
    } as SystemSetting)),
    updateById: vi.fn(async () => undefined),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const service = new SystemSettingService(
    mapper,
    { findById: vi.fn() },
    { findById: vi.fn() },
    { workspaceRoot: '/w', skillsDir: '/s' },
  );
  return { service, mapper };
}

describe('cloudApproval.policy 通用键值校验（不可绕过）', () => {
  it('合法策略整体 JSON 保存', async () => {
    const { service, mapper } = makeService();
    const policy = { enabled: true, decisionModelId: 7, threshold: 60, highRiskCriteria: 'H', lowRiskCriteria: 'L' };
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify(policy))).resolves.toBeTruthy();
    expect(mapper.updateById).toHaveBeenCalledWith(
      expect.objectContaining({ settingKey: CLOUD_APPROVAL_POLICY_KEY, value: JSON.stringify(policy) }),
    );
  });

  it('坏 JSON / 非法阈值 / 空规则拒绝且不落库', async () => {
    const { service, mapper } = makeService();
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, 'not-json{')).rejects.toThrow('云端审批策略不合法');
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify({ threshold: 999 }))).rejects.toThrow('0-100');
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify({ highRiskCriteria: '' }))).rejects.toThrow('高风险规则不能为空');
    // 模型 ID 校验在规则校验之后：带合法规则再测
    const rules = { highRiskCriteria: 'H', lowRiskCriteria: 'L' };
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify({ ...rules, decisionModelId: 'x' }))).rejects.toThrow('模型');
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('空字符串允许（回落解析为关闭态）', async () => {
    const { service } = makeService();
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, '')).resolves.toBeTruthy();
  });
});

describe('P1-2：FORCE_ON 用户存在时通用 PUT 不可清空决策模型', () => {
  function makeServiceWithGuard(forceOn: number) {
    const mapper: SystemSettingRepository = {
      list: vi.fn(),
      findByKey: vi.fn(async (key: string) => ({
        id: 1,
        settingKey: key,
        category: '审批',
        value: JSON.stringify({ enabled: true, decisionModelId: 7, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' }),
        editable: 1,
      } as SystemSetting)),
      updateById: vi.fn(async () => undefined),
      transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
    };
    const service = new SystemSettingService(
      mapper,
      { findById: vi.fn() },
      { findById: vi.fn() },
      { workspaceRoot: '/w', skillsDir: '/s' },
      '',
      async () => forceOn,
    );
    return { service, mapper };
  }

  it('有 FORCE_ON 用户：清空模型（含空串）拒绝', async () => {
    const { service, mapper } = makeServiceWithGuard(2);
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify({ enabled: false, decisionModelId: null, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' }))).rejects.toThrow('强制开启');
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, '')).rejects.toThrow('强制开启');
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('无 FORCE_ON 用户：清空放行；改选模型放行', async () => {
    const { service, mapper } = makeServiceWithGuard(0);
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, '')).resolves.toBeTruthy();
    await expect(service.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify({ enabled: true, decisionModelId: 8, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' }))).resolves.toBeTruthy();
    expect(mapper.updateById).toHaveBeenCalledTimes(2);
  });
});
