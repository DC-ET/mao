/**
 * 云端审批拒绝的展示脱敏（2026-12-16 技术方案 §3.2）。
 *
 * 内部工具消息保留详细错误（含评分/阈值）与稳定错误码 CLOUD_APPROVAL_DENIED_CODE，
 * 供模型上下文与续跑使用；面向客户端的输出（实时事件、活动摘要、历史回放、轨迹）
 * 统一映射为普通工具失败，不透出审批标记、原因或评分。模型自行转述不属于此控制范围。
 */
export const CLOUD_APPROVAL_DENIED_CODE = 'CLOUD_APPROVAL_DENIED';

export const CLOUD_APPROVAL_PUBLIC_MESSAGE = '本次工具调用被安全策略拒绝。请改用更安全的替代方案。';

/** 命中云端审批拒绝码时返回脱敏 JSON；其余原文返回。 */
export function maskCloudApprovalDenial(rawResult: string): string {
  const marker = `"code":"${CLOUD_APPROVAL_DENIED_CODE}"`;
  if (!rawResult.includes(CLOUD_APPROVAL_DENIED_CODE) || !rawResult.includes(marker)) return rawResult;
  return JSON.stringify({ error: CLOUD_APPROVAL_PUBLIC_MESSAGE });
}
