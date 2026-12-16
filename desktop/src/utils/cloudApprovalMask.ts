/**
 * 云端审批拒绝的展示脱敏（2026-12-16 技术方案 §3.2）。
 *
 * 后端工具消息保留详细错误（含评分/阈值）与稳定错误码 CLOUD_APPROVAL_DENIED_CODE，
 * 供模型上下文与续跑使用；桌面端历史回放把 TOOL 消息内容渲染进工具卡片时统一映射为
 * 普通工具失败，不透出审批标记、原因或评分。与后端 session/util/cloud-approval-mask.ts 同口径。
 */
export const CLOUD_APPROVAL_PUBLIC_MESSAGE = '本次工具调用被安全策略拒绝。请改用更安全的替代方案。';

/** 命中云端审批拒绝码时返回脱敏 JSON；其余原文返回。 */
export function maskCloudApprovalDenial(rawResult: string): string {
  const marker = '"code":"CLOUD_APPROVAL_DENIED"'
  if (!rawResult.includes('CLOUD_APPROVAL_DENIED') || !rawResult.includes(marker)) return rawResult
  return JSON.stringify({ error: CLOUD_APPROVAL_PUBLIC_MESSAGE })
}
