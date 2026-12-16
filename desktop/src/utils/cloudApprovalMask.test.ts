import { describe, expect, it } from 'vitest'
import { maskCloudApprovalDenial, CLOUD_APPROVAL_PUBLIC_MESSAGE } from './cloudApprovalMask'

describe('云端审批拒绝展示脱敏（回放层）', () => {
  it('拒绝结果映射为普通失败：不透出评分/阈值/审批语义', () => {
    const denied = JSON.stringify({
      error: '本次工具调用被云端安全策略拒绝。危险评分 95 分，达到拦截阈值 80 分。',
      code: 'CLOUD_APPROVAL_DENIED',
    })
    const masked = maskCloudApprovalDenial(denied)
    const parsed = JSON.parse(masked) as { error: string; code?: string }
    expect(parsed.error).toBe(CLOUD_APPROVAL_PUBLIC_MESSAGE)
    expect(parsed.code).toBeUndefined()
    expect(masked).not.toContain('95')
    expect(masked).not.toContain('CLOUD_APPROVAL_DENIED')
  })

  it('普通工具失败原样透传', () => {
    const normal = JSON.stringify({ error: '命令被拒绝：禁止 killall' })
    expect(maskCloudApprovalDenial(normal)).toBe(normal)
    expect(maskCloudApprovalDenial('plain text')).toBe('plain text')
    const other = JSON.stringify({ error: 'x', code: 'OTHER' })
    expect(maskCloudApprovalDenial(other)).toBe(other)
  })
})
