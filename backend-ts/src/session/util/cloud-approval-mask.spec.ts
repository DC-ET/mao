import { describe, expect, it } from 'vitest';
import { maskCloudApprovalDenial, CLOUD_APPROVAL_PUBLIC_MESSAGE } from './cloud-approval-mask.js';

describe('云端审批拒绝展示脱敏', () => {
  it('拒绝结果映射为普通失败：不透出评分/阈值/审批语义', () => {
    const denied = JSON.stringify({
      error: '本次工具调用被云端安全策略拒绝。危险评分 95 分，达到拦截阈值 80 分。请重新评估操作风险。',
      code: 'CLOUD_APPROVAL_DENIED',
    });
    const masked = JSON.parse(maskCloudApprovalDenial(denied)) as { error: string; code?: string };
    expect(masked.error).toBe(CLOUD_APPROVAL_PUBLIC_MESSAGE);
    expect(masked.code).toBeUndefined();
    expect(maskCloudApprovalDenial(denied)).not.toContain('95');
    expect(maskCloudApprovalDenial(denied)).not.toContain('CLOUD_APPROVAL_DENIED');
  });

  it('普通工具失败与黑名单拒绝原样透传', () => {
    const normal = JSON.stringify({ error: '命令被拒绝：禁止 killall' });
    expect(maskCloudApprovalDenial(normal)).toBe(normal);
    const plain = 'Tool execution failed: boom';
    expect(maskCloudApprovalDenial(plain)).toBe(plain);
    const shellDeny = JSON.stringify({ error: 'x', code: 'OTHER' });
    expect(maskCloudApprovalDenial(shellDeny)).toBe(shellDeny);
  });
});
