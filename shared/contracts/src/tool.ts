/**
 * 内置工具元数据契约。
 */
export interface ToolVO {
  name: string;
  description: string;
}

/**
 * 工具审批放行标记（ToolResult.approvalMark.mode）：
 * llm = 审批模型拍板；jev = 前置决策低风险放行；rule = 审批规则静默放行；
 * yolo = LOCAL 执行端 --yolo 整体自动放行（2026-12-30）。
 */
export type ToolApprovalMarkMode = 'llm' | 'jev' | 'rule' | 'yolo';

/** 审批标记模式全集：解析 / 校验白名单共用单一来源（后端、桌面、管理后台）。 */
export const TOOL_APPROVAL_MARK_MODES: readonly ToolApprovalMarkMode[] = ['llm', 'jev', 'rule', 'yolo'];

/** 校验任意值是否为合法的 ToolApprovalMarkMode（桌面 / 管理后台解析 metadata 共用）。 */
export function isToolApprovalMarkMode(value: unknown): value is ToolApprovalMarkMode {
  return typeof value === 'string' && (TOOL_APPROVAL_MARK_MODES as readonly string[]).includes(value);
}
