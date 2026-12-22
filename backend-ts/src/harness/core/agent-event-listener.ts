import type { ChatRequest, ChatUsage, ToolCall } from '../llm/chat-request.js';
import type { ToolCallResultMeta } from '../tool/tool-result.js';
import type { ContextManifest } from './context-manifest.js';

export interface AgentEventListener {
  onContentDelta(delta: string): void;
  onToolCallStart(toolCall: ToolCall): void;
  onToolCallResult(toolCallId: string, result: string, meta?: ToolCallResultMeta): void;
  onMessageEnd(usage: ChatUsage): void;
  onRoundStart?(round: number): void;
  onRoundEnd?(round: number): void;
  onError(t: unknown): void;
  onContextWindow?(estimatedTokens: number, actualTokens: number, manifest?: ContextManifest | null): void;
  onCompactionStart?(type: string, messageCount: number, estimatedTokens: number): void;
  onCompactionEnd?(type: string, summaryTokens: number, savedTokens: number, durationMs: number): void;
  onCompactionPersisted?(
    eventId: number,
    triggerMode: string,
    prevBoundaryMsgId: number,
    boundaryMsgId: number,
    compactedMessageCount: number,
    summaryTokens: number,
    savedTokens: number,
    durationMs: number,
    /** 边界消息的实时锚点（2026-12-22）：执行中气泡没有落库 id，分隔线靠它认领。 */
    boundaryToolCallId?: string | null,
  ): void;
  onThinkingStart?(): void;
  onThinkingEnd?(): void;
  onLlmWaiting?(phase: string, elapsedSeconds: number): void;
  onLlmStreamReset?(): void;
  onLlmRetry?(reason: string, statusCode: number | null, attempt: number, maxRetries: number, delaySeconds: number): void;
  onToolCallArgsDelta?(toolCallId: string, argumentsJson: string): void;
  onThinkingDelta?(delta: string): void;
  /** 执行进展播报（技术方案 2026-11-30）：静默轮旁路生成的一句进展说明，只用于展示。 */
  onProgressNote?(note: ProgressNote): void;
}

/**
 * 播报载荷。id 为 session_activity 行 id（落库失败时 null——该条仅实时可见，不进历史）；
 * anchorMsgId 为触发轮 assistant 消息 id（桌面端按它在消息流里内联渲染；取不到时为 null）；
 * round 为触发轮轮次。IM 卡片只取 text，其余忽略。
 */
export interface ProgressNote {
  id: number | null;
  text: string;
  round: number;
  anchorMsgId: number | null;
}

export class NoopAgentEventListener implements AgentEventListener {
  onContentDelta(): void {}
  onToolCallStart(): void {}
  onToolCallResult(): void {}
  onMessageEnd(): void {}
  onError(): void {}
}
