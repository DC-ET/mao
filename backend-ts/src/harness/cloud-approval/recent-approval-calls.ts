import type { ChatMessage } from '../llm/chat-request.js';
import type { CloudApprovalRecentCall } from './cloud-approval-assessor.js';
import { classifyToolCall } from './cloud-approval-classifier.js';
import { MAX_RECENT_CALLS } from './cloud-approval-gate.js';

/**
 * 云端审批历史快照（技术方案 §3.1）：倒序扫描当前会话可见历史，取最近 5 次
 * 「需审批」的调用尝试（已有关联 TOOL 消息，不表示执行成功）。
 *
 * 只读名称与参数：不送结果、用户消息、思考、摘要或附件。压缩后不足五次就少传，
 * 不查全库、不跨会话补齐。excludeIds 为整批待执行 ID（先落消息后执行，防同批自引用）。
 * 免审动作先按与 gate 一致的分类函数过滤，再取最近 5 次，恢复时间正序。
 */
export function collectRecentApprovalCalls(
  messages: ChatMessage[],
  excludeIds: ReadonlySet<string>,
): CloudApprovalRecentCall[] {
  const picked: CloudApprovalRecentCall[] = [];
  for (let i = messages.length - 1; i >= 0 && picked.length < MAX_RECENT_CALLS; i--) {
    const message = messages[i];
    const toolCalls = message.toolCalls;
    if (!toolCalls || toolCalls.length === 0) continue;
    for (let j = toolCalls.length - 1; j >= 0 && picked.length < MAX_RECENT_CALLS; j--) {
      const call = toolCalls[j];
      const callId = call.id ?? '';
      const toolName = call.function?.name ?? '';
      if (callId === '' || toolName === '') continue;
      if (excludeIds.has(callId)) continue;
      if (classifyToolCall(toolName, call.function?.arguments ?? '') !== 'review') continue;
      picked.push({ tool: toolName, arguments: parseArgumentsSafe(call.function?.arguments ?? '') });
    }
  }
  return picked.reverse();
}

function parseArgumentsSafe(argumentsJson: string): unknown {
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return argumentsJson;
  }
}
