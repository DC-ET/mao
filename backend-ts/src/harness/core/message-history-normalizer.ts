import type { ChatMessage, ToolCall } from '../llm/chat-request.js';
import type { Message } from '../deps.js';
import { harnessLog } from '../log.js';

/** 发给模型的占位 tool 结果：补齐缺失的 tool_call 配对，避免网关 400 把会话卡死。 */
export const MISSING_TOOL_RESULT_PLACEHOLDER =
  '[系统] 该工具调用没有对应输出（执行中断或结果未保存）。请勿假定已成功；如仍需要请重试。';

export const MessageHistoryNormalizer = {
  /**
   * 入参恒为非空数组（OD-2 契约收口）：调用方不再需要 `?? 入参` 兜底。
   * 泛型保留调用方的元素类型（session/types.Message 与 harness/deps.Message
   * 字段必填性不同，原先靠 `as Message[]` 掩盖）。
   */
  normalizeEntities<T extends Message>(messages: T[], parseToolCalls: (json: string) => ToolCall[]): T[] {
    if (messages.length < 2) return messages;

    const deferredTools = collectDeferredToolMessages(messages);
    if (deferredTools.size === 0) return messages;

    const normalized: T[] = [];
    for (const msg of messages) {
      if (msg.role === 'TOOL') continue;
      normalized.push(msg);
      if (msg.role === 'ASSISTANT' && msg.toolCalls) {
        appendMatchingToolMessages(normalized, deferredTools, extractToolCallIds(msg.toolCalls, parseToolCalls));
      }
    }
    if (deferredTools.size > 0) {
      harnessLog('warn', `Dropping ${deferredTools.size} orphaned tool messages without a preceding assistant tool_calls`);
    }
    return normalized;
  },

  /** 数组本身可空（LLM adapter 在 messages 为 null 时也会调）；元素类型不可能为 null。 */
  ensureContentPresent(messages: ChatMessage[] | null | undefined): void {
    if (messages == null) return;
    for (const msg of messages) {
      if (msg.content == null) {
        msg.content = '';
      }
    }
  },

  /** 入参恒为非空数组（OD-2 契约收口）：调用方不再需要 `?? 入参` 兜底。 */
  normalizeChatMessages(messages: ChatMessage[]): ChatMessage[] {
    if (messages.length === 0) return messages;
    if (!hasToolCallsOrToolMessages(messages)) return messages;

    const deferredTools = new Map<string, ChatMessage>();
    for (const msg of messages) {
      if (msg.role === 'tool' && msg.toolCallId != null && msg.toolCallId !== '') {
        deferredTools.set(msg.toolCallId, msg);
      }
    }

    const normalized: ChatMessage[] = [];
    let filled = 0;
    for (const msg of messages) {
      if (msg.role === 'tool') continue;
      normalized.push(msg);
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        for (const toolCall of msg.toolCalls) {
          if (toolCall.id == null || toolCall.id === '') continue;
          const toolMsg = deferredTools.get(toolCall.id);
          if (toolMsg) {
            deferredTools.delete(toolCall.id);
            normalized.push(toolMsg);
          } else {
            normalized.push({
              role: 'tool',
              toolCallId: toolCall.id,
              content: MISSING_TOOL_RESULT_PLACEHOLDER,
            });
            filled++;
          }
        }
      }
    }
    if (deferredTools.size > 0) {
      harnessLog('warn', `Dropping ${deferredTools.size} orphaned tool messages without a preceding assistant tool_calls`);
    }
    if (filled > 0) {
      harnessLog('warn', `Filled ${filled} missing tool output(s) before sending history to the LLM`);
    }
    return normalized;
  },
};

export function ensureContentPresent(messages: ChatMessage[] | null | undefined): void {
  MessageHistoryNormalizer.ensureContentPresent(messages);
}

function hasToolCallsOrToolMessages(messages: ChatMessage[]): boolean {
  for (const msg of messages) {
    if (msg.role === 'tool') return true;
    if (msg.role === 'assistant' && msg.toolCalls != null && msg.toolCalls.length > 0) return true;
  }
  return false;
}

function collectDeferredToolMessages(messages: Message[]): Map<string, Message> {
  const deferred = new Map<string, Message>();
  for (const msg of messages) {
    if (msg.role === 'TOOL' && msg.toolCallId != null) {
      deferred.set(msg.toolCallId, msg);
    }
  }
  return deferred;
}

function appendMatchingToolMessages(normalized: Message[], deferred: Map<string, Message>, ids: string[]): void {
  for (const id of ids) {
    const toolMsg = deferred.get(id);
    if (toolMsg) {
      deferred.delete(id);
      normalized.push(toolMsg);
    }
  }
}

function extractToolCallIds(toolCallsJson: string, parseToolCalls: (json: string) => ToolCall[]): string[] {
  const ids: string[] = [];
  try {
    const toolCalls = parseToolCalls(toolCallsJson);
    for (const tc of toolCalls) {
      if (tc.id != null) ids.push(tc.id);
    }
  } catch (e) {
    harnessLog('warn', `Failed to parse tool_calls while normalizing message history: ${(e as Error).message}`);
  }
  return ids;
}
