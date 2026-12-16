import { describe, expect, it } from 'vitest';
import {
  parseCloudApprovalPolicy,
  normalizeCloudApprovalPolicyInput,
  resolveCloudApprovalEnabled,
  normalizeCloudApprovalUserMode,
  defaultCloudApprovalPolicy,
} from './cloud-approval-policy.js';

describe('cloudApproval.policy 解析（V239）', () => {
  it('空值/损坏 JSON 回落关闭态', () => {
    expect(parseCloudApprovalPolicy(null).enabled).toBe(false);
    expect(parseCloudApprovalPolicy('').enabled).toBe(false);
    expect(parseCloudApprovalPolicy('not-json{').enabled).toBe(false);
    expect(parseCloudApprovalPolicy('[1,2]').enabled).toBe(false);
    expect(parseCloudApprovalPolicy('null').enabled).toBe(false);
  });

  it('合法 JSON 全字段解析', () => {
    const raw = JSON.stringify({
      enabled: true, decisionModelId: 7, threshold: 60,
      highRiskCriteria: 'H', lowRiskCriteria: 'L',
    });
    const parsed = parseCloudApprovalPolicy(raw);
    expect(parsed).toMatchObject({ enabled: true, decisionModelId: 7, threshold: 60, highRiskCriteria: 'H', lowRiskCriteria: 'L' });
  });

  it('非法阈值/缺失字段回落默认', () => {
    const parsed = parseCloudApprovalPolicy(JSON.stringify({ enabled: true, threshold: 200 }));
    expect(parsed.threshold).toBe(80);
    expect(parsed.highRiskCriteria).toBe(defaultCloudApprovalPolicy().highRiskCriteria);
    // 字符串模型 id 也接受（保存侧已校验为整数）
    expect(parseCloudApprovalPolicy(JSON.stringify({ decisionModelId: '9' })).decisionModelId).toBe(9);
    expect(parseCloudApprovalPolicy(JSON.stringify({ decisionModelId: 'x' })).decisionModelId).toBeNull();
  });
});

describe('策略草稿归一化（保存校验）', () => {
  it('合法草稿通过', () => {
    const n = normalizeCloudApprovalPolicyInput({ enabled: true, decisionModelId: 3, threshold: 0, highRiskCriteria: ' A ', lowRiskCriteria: ' B ' });
    expect(n).toMatchObject({ enabled: true, decisionModelId: 3, threshold: 0, highRiskCriteria: 'A', lowRiskCriteria: 'B' });
  });

  it('阈值必须 0-100 整数；规则非空；模型 ID 必须正整数', () => {
    expect(() => normalizeCloudApprovalPolicyInput({ threshold: 101 })).toThrow('0-100');
    expect(() => normalizeCloudApprovalPolicyInput({ threshold: -1 })).toThrow('0-100');
    expect(() => normalizeCloudApprovalPolicyInput({ threshold: 1.5 })).toThrow('0-100');
    expect(() => normalizeCloudApprovalPolicyInput({ highRiskCriteria: '  ' })).toThrow('高风险规则不能为空');
    expect(() => normalizeCloudApprovalPolicyInput({ highRiskCriteria: 'x', lowRiskCriteria: '' })).toThrow('低风险规则不能为空');
    // 模型 ID 校验在规则之后：带合法规则再测
    const rules = { highRiskCriteria: 'H', lowRiskCriteria: 'L' };
    expect(() => normalizeCloudApprovalPolicyInput({ ...rules, decisionModelId: 0 })).toThrow('有效的模型 ID');
    expect(() => normalizeCloudApprovalPolicyInput({ ...rules, decisionModelId: 'abc' })).toThrow('有效的模型 ID');
  });
});

describe('全局 × 用户三态优先级矩阵（技术方案 §4.1）', () => {
  const off = { ...defaultCloudApprovalPolicy(), enabled: false };
  const on = { ...defaultCloudApprovalPolicy(), enabled: true };

  it('跟随：全局关→不审批；全局开→审批', () => {
    expect(resolveCloudApprovalEnabled(off, 'INHERIT')).toBe(false);
    expect(resolveCloudApprovalEnabled(on, 'INHERIT')).toBe(true);
  });

  it('强制开启：两种全局态都审批', () => {
    expect(resolveCloudApprovalEnabled(off, 'FORCE_ON')).toBe(true);
    expect(resolveCloudApprovalEnabled(on, 'FORCE_ON')).toBe(true);
  });

  it('强制关闭：两种全局态都不审批', () => {
    expect(resolveCloudApprovalEnabled(off, 'FORCE_OFF')).toBe(false);
    expect(resolveCloudApprovalEnabled(on, 'FORCE_OFF')).toBe(false);
  });

  it('用户模式归一化：未知值回落 INHERIT', () => {
    expect(normalizeCloudApprovalUserMode('force_on')).toBe('FORCE_ON');
    expect(normalizeCloudApprovalUserMode('INHERIT')).toBe('INHERIT');
    expect(normalizeCloudApprovalUserMode('x')).toBe('INHERIT');
    expect(normalizeCloudApprovalUserMode(null)).toBe('INHERIT');
  });
});
