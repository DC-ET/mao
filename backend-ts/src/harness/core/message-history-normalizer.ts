import type { ChatMessage, ToolCall } from '../llm/chat-request.js';
import type { Message } from '../deps.js';
import { harnessLog } from '../log.js';

/** 发给模型的占位 tool 结果：补齐缺失的 tool_call 配对，避免网关 400 把会话卡死。 */
export const MISSING_TOOL_RESULT_PLACEHOLDER =
  '[系统] 该工具调用没有对应输出（执行中断或结果未保存）。请勿假定已成功；如仍需要请重试。';

/**
 * 落库占位文案（技术方案 2026-12-19 §3.2.3）：带工具名（解析失败回落通用文案）、不带参数
 * （参数可能含凭据；参数原文已在 ASSISTANT.toolCalls 承载）。与取消占位共用同一落库形态。
 */
export function missingToolResultText(toolName: string | null): string {
  const tool = toolName ? `工具 ${toolName} 的调用` : '该工具调用';
  return `[系统] ${tool}没有对应输出（执行被服务重启中断或结果未保存）。请勿假定已成功；如仍需要请先核实实际状态再决定是否重试。`;
}

/**
 * 判断 TOOL 行内容是否为系统补写的占位（技术方案 2026-12-19 §3.2.3）：占位现带工具名。
 * 按「行首 [系统] + 已知占位句式」锚定判定，避免真实工具输出（如 read_file 读到含旧占位
 * 文案的日志）正文里出现同一句就被误判；旧数据（无工具名的原文案）与用户停止档同样命中。
 */
// 裸「工具调用」备选：agent-loop 的 cancelPlaceholderText(null 名) 用裸「工具调用没有对应输出」，
// 与 normalizer 的「该工具调用」回落不同，需一并命中（评审 P2-2）。
const MISSING_OUTPUT_PLACEHOLDER_RE = /^\[系统\] (?:工具 .+ 的调用|该工具调用|工具调用)没有对应输出/;
// USER 档新旧两版措辞都要识别：旧版「…已被用户主动停止，未产生结果」；新版软化绝对化表述为
// 「…已被用户主动停止（执行中止，结果可能未及保存或状态未知）」（评审 P1-1：取消竞态窄窗口下工具可能已完成）。
const USER_STOPPED_PLACEHOLDER_RE = /^\[系统\] (?:工具 .+ 的调用|工具调用)已被用户主动停止(?:，未产生结果|（执行中止，)/;

export function isMissingToolResultContent(content: string | null | undefined): boolean {
  if (!content) return false;
  if (content === MISSING_TOOL_RESULT_PLACEHOLDER) return true;
  return MISSING_OUTPUT_PLACEHOLDER_RE.test(content) || USER_STOPPED_PLACEHOLDER_RE.test(content);
}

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
