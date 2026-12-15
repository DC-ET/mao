import type { ChatMessage, ToolCall } from '../llm/chat-request.js';

/** 共享历史仅保留工具配对，不信任旧 summary（可能包含任务、结果或错误原文）。 */
export const PRIVATE_SUBAGENT_RESULT = '后台子代理查询记录（参数及结果仅本次执行可见）';

export function isPrivateSubagentCall(call: ToolCall): boolean {
  return call?.function?.name === 'wait_subagents' || call?.function?.name === 'check_subagent';
}

export function sharedToolCalls(calls: ToolCall[], privateIds: Set<string>): ToolCall[] {
  if (!calls.some(isPrivateSubagentCall)) return calls;
  return calls.map(call => {
    if (!isPrivateSubagentCall(call)) return call;
    if (call.id) privateIds.add(call.id);
    return { id: call.id, type: call.type, function: { name: call.function!.name, arguments: '{}' },
      summary: PRIVATE_SUBAGENT_RESULT };
  });
}

/** 标识仅在当前 run 可用的通知；对象展开可保留，JSON 和模型协议不序列化 Symbol。 */
export const privateSubagentNotice = Symbol('privateSubagentNotice');

/** 压缩请求从实时上下文派生，不能只防 DB 回放；也不能原地改写主模型下一轮的输入。 */
export function sharedCompactionMessages(messages: ChatMessage[]): ChatMessage[] {
  const ids = new Set<string>();
  const shared = messages.filter(m => !(privateSubagentNotice in m)).map(m => {
    if (!m.toolCalls) return m;
    const calls = sharedToolCalls(m.toolCalls, ids);
    return calls === m.toolCalls ? m : { ...m, toolCalls: calls, reasoningContent: undefined };
  });
  return shared.map(m => m.role === 'tool' && m.toolCallId && ids.has(m.toolCallId)
    ? { role: 'tool', toolCallId: m.toolCallId, content: PRIVATE_SUBAGENT_RESULT } : m);
}
