import type { ChatUsage, ContentPart, SessionTodo } from '../../domain/types.js';
import type { ToolCall } from '../../harness/llm/chat-request.js';
import { sendToSessionAudienceCompat, type StreamingWsRegistry } from './streaming-ws-registry.js';
import { mapToolToType } from '../activity/activity-type-mapper.js';
import { ToolResultSummarizer } from '../util/tool-result-summarizer.js';
import { maskCloudApprovalDenial } from '../util/cloud-approval-mask.js';
import { buildUserContentParts } from '../util/image-url-annotation.js';
import { FileChangeDiffUtil } from '../../harness/tool/file-change-diff-util.js';
import { ToolImageResultProcessor } from '../../harness/tool/tool-image-result-processor.js';
import type { ToolCallResultMeta } from '../../harness/tool/tool-result.js';
import { USER_HIDDEN_TOOL_NAMES } from '../../harness/tool/user-hidden-tools.js';
import type { ContextManifest } from '../../harness/core/context-manifest.js';
import type { ProgressNote } from '../../harness/core/agent-event-listener.js';
import { contextManifestJson } from '../../harness/core/context-manifest.js';
import { wsEvent } from './ws-event.js';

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
  onCompactionPersisted?(eventId: number, triggerMode: string, prevBoundaryMsgId: number, boundaryMsgId: number, compactedMessageCount: number, summaryTokens: number, savedTokens: number, durationMs: number, boundaryToolCallId?: string | null): void;
  onThinkingStart?(): void;
  onThinkingEnd?(): void;
  onThinkingDelta?(delta: string): void;
  onLlmWaiting?(phase: string, elapsedSeconds: number): void;
  onLlmStreamReset?(): void;
  onLlmRetry?(reason: string, statusCode: number | null, attempt: number, maxRetries: number, delaySeconds: number): void;
  onToolCallArgsDelta?(toolCallId: string, argumentsDelta: string): void;
  /** 执行进展播报（2026-11-30 §3.5.2）：静默轮旁路生成的一句进展说明。 */
  onProgressNote?(note: ProgressNote): void;
}

const TASK_TOOLS = new Set(['task_create', 'task_update', 'task_delete', 'task_list']);
const FILE_TOOLS = new Set(['write_file', 'edit_file']);

/**
 * 流式 delta 合帧：content/thinking 拼接、tool args 全量快照降频，均按固定节拍下发。
 * 前端消费语义不变（content 是纯追加、args 是全量替换），仅减少帧数与出流量。
 * 其他类型事件发送前强制 flush，保证与流式 delta 的到达顺序一致。
 */
const DELTA_FLUSH_INTERVAL_MS = 40;

/** 需要合帧的流式事件类型。 */
type StreamDeltaType = 'content_delta' | 'thinking_delta';

interface PendingDelta {
  type: StreamDeltaType | 'tool_call_args_delta';
  /** content/thinking 为待拼接文本；tool args 为全量快照。 */
  payload: string;
  toolCallId?: string;
}

export interface WsListenerDeps {
  registry: StreamingWsRegistry;
  activityService: {
    record(
      sessionId: number,
      type: string,
      target: string | null,
      summary: string | null,
      detailJson: string | null,
      status: string,
      durationMs: number | null,
    ): Promise<{ id: number }>;
  };
  activityHeartbeat: { touch(sessionId: number): void };
  sessionTodoMapper: { selectBySessionId(sessionId: number): Promise<SessionTodo[]> };
  sessionService: {
    updateContextTokens(sessionId: number, tokens: number, manifestJson?: string | null): Promise<void>;
    updateRuntimeStatus?(sessionId: number, runtimeStatus: unknown | null): Promise<void>;
  };
}

export class WsStreamingEventListener implements AgentEventListener {
  private readonly toolCallInfo = new Map<string, [string, string | null]>();
  /** 每类（args 按 toolCallId 细分）最多一条在途合帧。 */
  private readonly pendingDeltas = new Map<string, PendingDelta>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly deps: WsListenerDeps,
    private readonly sessionId: number,
    private readonly userId: number,
    private readonly executionId: string,
    private readonly supportsVision: boolean,
    private readonly fanoutToSubscribers = false,
  ) {
    // 登记会话当前在途执行：崩溃恢复 / 通道入站等执行不经 WS handler 提交，
    // 订阅快照只能从这里取到新 executionId，前端据此重绑后才不会把恢复执行的流式帧当陈旧帧丢弃。
    this.deps.registry.setSessionExecution?.(this.sessionId, this.executionId);
  }

  /** 释放定时器；执行结束/流重置时调用，未 flush 的尾部 delta 会随之一并发出。 */
  dispose(): void {
    this.flushDeltas();
    if (this.flushTimer != null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  onContentDelta(delta: string): void {
    this.enqueueDelta({ type: 'content_delta', payload: delta });
  }

  onToolCallStart(toolCall: ToolCall): void {
    const toolCallId = toolCall.id ?? '';
    const toolName = toolCall.function?.name ?? '';
    const args = toolCall.function?.arguments ?? null;
    const alreadySent = this.toolCallInfo.has(toolCallId);
    this.toolCallInfo.set(toolCallId, [toolName, args]);
    this.deps.registry.trackActiveToolCall(this.sessionId, this.executionId, toolCallId, toolName, args ?? '');
    if (alreadySent) return;
    // 用户隐藏工具（report_issue，技术方案 2026-11-27 §6.3 #1）：登记照做
    // （结果回调要从 toolCallInfo 恢复工具名、重连重放按名过滤），但不向用户发送任何事件。
    if (USER_HIDDEN_TOOL_NAMES.has(toolName)) return;
    this.send('tool_call_start', {
      tool_call_id: toolCallId,
      tool_name: toolName,
      arguments: toolCall.function?.arguments ?? '',
    });
  }

  onToolCallResult(toolCallId: string, result: string, meta?: ToolCallResultMeta): void {
    this.deps.registry.completeActiveToolCall(this.sessionId, toolCallId);
    const info = this.toolCallInfo.get(toolCallId);
    this.toolCallInfo.delete(toolCallId);
    const toolName = info?.[0] ?? null;
    // 用户隐藏工具（§6.3 #2）：completeActiveToolCall 照常（注册表清理），
    // 但跳过 tool_call_result 发送与 recordActivity（不落 session_activity 行 → 活动流天然无痕迹）。
    // report_issue 本就不在 TASK_TOOLS / FILE_TOOLS 集合，pushTodos / pushFileChange 天然不触发。
    if (toolName != null && USER_HIDDEN_TOOL_NAMES.has(toolName)) return;
    const argumentsJson = info?.[1] ?? null;
    const publicResult = FileChangeDiffUtil.stripPrivateDiff(result) ?? result;
    const processed = ToolImageResultProcessor.process(publicResult, this.supportsVision);
    // 云端审批拒绝（2026-12-16）：面向客户端的实时事件映射为普通工具失败——不透出
    // 评分/阈值/审批语义；详细错误与错误码只留在内部工具消息（模型上下文）里。
    const displayResult = maskCloudApprovalDenial(processed.sanitizedContent ?? publicResult);
    const preview = processed.preview;
    // status 优先取执行层 meta（事实），meta 缺失时回退启发式 isErrorResult（旧路径/防御）
    const isError = meta?.status === 'error' || (meta == null && isErrorResult(displayResult));
    const summary = ToolResultSummarizer.summarize(toolName, argumentsJson, displayResult);
    const data: Record<string, unknown> = {
      tool_call_id: toolCallId,
      result: displayResult,
      status: isError ? 'error' : 'success',
    };
    if (toolName) data.tool_name = toolName;
    if (preview) data.preview = preview;
    if (summary) data.summary = summary;
    if (meta?.approvalMark) data.approval_mark = meta.approvalMark;
    if (meta?.resultTruncated === true) data.result_truncated = true;
    this.send('tool_call_result', data);

    void this.recordActivity(toolName, argumentsJson, summary, isError, toolCallId, meta);
    if (toolName && TASK_TOOLS.has(toolName)) {
      void this.pushTodos();
    }
    if (toolName && FILE_TOOLS.has(toolName) && !isError) {
      this.pushFileChange(toolCallId, result);
    }
  }

  onMessageEnd(usage: ChatUsage): void {
    // 尾部 delta 在 message_end 前发出（send 内部会先 flush），并清掉定时器，
    // 避免流结束后定时器还残留一个空拍。
    this.dispose();
    this.send('message_end', {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
    });
    this.persistRuntimeStatus(null);
  }

  // 轮边界只下发、不落库：round 是本次执行从 1 计的内存序号（崩溃恢复会重新从 1 计），
  // 仅供桌面渲染「当前执行第几轮」的临时行；持久序号以 REST 轨迹的 seq 为准。
  onRoundStart(round: number): void {
    this.send('round_start', { round });
  }

  onRoundEnd(round: number): void {
    this.send('round_end', { round });
  }

  onError(t: unknown): void {
    this.dispose();
    const message = t instanceof Error ? t.message : 'Agent 执行异常';
    this.send('error', { message: message || 'Agent 执行异常' });
    this.persistRuntimeStatus(null);
  }

  onContextWindow(estimatedTokens: number, actualTokens: number, manifest?: ContextManifest | null): void {
    const data: Record<string, unknown> = { estimated: estimatedTokens, actual: actualTokens };
    const manifestJson = contextManifestJson(manifest);
    if (manifestJson != null) data.manifest = JSON.parse(manifestJson);
    this.send('context_window', data);
    // 与推送同一份快照落库。null 表示本轮没有可展示的构成，清空旧快照，避免刷新后对不上水位。
    void this.deps.sessionService.updateContextTokens(this.sessionId, estimatedTokens, manifestJson).catch(() => {});
  }
  onCompactionStart(type: string, messageCount: number, estimatedTokens: number): void {
    const data = { type, messageCount, estimatedTokens };
    this.send('compaction_start', data);
    // 清掉上一轮模型调用留下的等待/重试，只保留本次压缩。压缩自己的等待会随后再写入。
    this.persistRuntimeStatus({ compacting: data, llmWaiting: null, llmRetry: null });
  }
  onCompactionEnd(type: string, summaryTokens: number, savedTokens: number, durationMs: number): void {
    this.send('compaction_end', { type, summaryTokens, savedTokens, durationMs });
    this.persistRuntimeStatus(null);
  }
  onCompactionPersisted(eventId: number, triggerMode: string, prevBoundaryMsgId: number, boundaryMsgId: number, compactedMessageCount: number, summaryTokens: number, savedTokens: number, durationMs: number, boundaryToolCallId?: string | null): void {
    const data: Record<string, unknown> = {
      id: eventId, triggerMode, prevBoundaryMsgId, boundaryMsgId, compactedMessageCount, summaryTokens, savedTokens, durationMs,
    };
    // 执行中的气泡是本地占位、没有落库 id，实时分隔线靠 toolCallId 认领（2026-12-22）；
    // REST 历史路径仍按 boundaryMsgId 经 absorbedToolMsgIds 锚定，不依赖该字段。
    if (boundaryToolCallId) data.toolCallId = boundaryToolCallId;
    this.send('compaction_marker', data);
  }
  onProgressNote(note: ProgressNote): void {
    // 执行进展播报（2026-11-30 §3.5.2）：实时通道只下发展示所需字段。
    // 载荷禁用 executionId 键名——send() 会对每个事件统一盖章 executionId，撞名会被覆盖，
    // 桌面端陈旧执行门禁（isStaleExecution）正是按它比对 activeExecutionIds。
    this.send('progress_note', { id: note.id, text: note.text, round: note.round, anchorMsgId: note.anchorMsgId });
  }
  onThinkingStart(): void {
    this.dispose();
    this.deps.registry.setSessionThinking(this.sessionId, true);
    this.send('thinking_start', {});
  }

  onThinkingEnd(): void {
    this.dispose();
    this.deps.registry.setSessionThinking(this.sessionId, false);
    this.send('thinking_end', {});
  }

  onThinkingDelta(delta: string): void {
    this.enqueueDelta({ type: 'thinking_delta', payload: delta });
  }
  onLlmWaiting(phase: string, elapsedSeconds: number): void {
    const payload = { phase, elapsedSeconds };
    this.send('llm_waiting', payload);
    // 等待与重试互斥，但不得整列盖掉 compacting 等其它瞬态字段。
    this.persistRuntimeStatus({ llmWaiting: payload, llmRetry: null });
  }  onLlmStreamReset(): void {
    this.dispose();
    this.toolCallInfo.clear();
    this.deps.registry.clearActiveToolCalls(this.sessionId);
    this.send('llm_stream_reset', {});
  }
  onLlmRetry(reason: string, statusCode: number | null, attempt: number, maxRetries: number, delaySeconds: number): void {
    const payload: Record<string, unknown> = { reason, attempt, maxRetries, delaySeconds };
    if (statusCode != null) payload.statusCode = statusCode;
    this.send('llm_retry', payload);
    this.persistRuntimeStatus({ llmRetry: payload, llmWaiting: null });
  }  onToolCallArgsDelta(toolCallId: string, argumentsDelta: string): void {
    const info = this.toolCallInfo.get(toolCallId);
    if (info) info[1] = argumentsDelta;
    // 用户隐藏工具（§6.3 #3）：toolCallInfo 快照照更新（结果回调要用），注册表与下发跳过。
    if (info && USER_HIDDEN_TOOL_NAMES.has(info[0])) return;
    this.deps.registry.updateActiveToolCallArguments(this.sessionId, toolCallId, argumentsDelta);
    // 上游回调的是"合并后的完整 arguments"，直接降频为全量快照下发（前端按全量替换消费）。
    this.enqueueDelta({ type: 'tool_call_args_delta', payload: argumentsDelta, toolCallId });
  }

  /** 合帧入队：key = 类型（tool args 追加 toolCallId），content/thinking 拼接、args 用最新全量覆盖。 */
  private enqueueDelta(delta: PendingDelta): void {
    const key = delta.toolCallId != null ? `${delta.type}:${delta.toolCallId}` : delta.type;
    const pending = this.pendingDeltas.get(key);
    if (pending && delta.type !== 'tool_call_args_delta') {
      pending.payload += delta.payload;
    } else {
      this.pendingDeltas.set(key, delta);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer != null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushDeltas();
    }, DELTA_FLUSH_INTERVAL_MS);
  }

  private flushDeltas(): void {
    if (this.pendingDeltas.size === 0) return;
    const batch = [...this.pendingDeltas.values()];
    this.pendingDeltas.clear();
    for (const delta of batch) {
      if (delta.type === 'tool_call_args_delta') {
        this.send('tool_call_args_delta', { tool_call_id: delta.toolCallId, arguments: delta.payload });
      } else {
        this.send(delta.type, { delta: delta.payload });
      }
    }
  }

  private send(type: string, data: Record<string, unknown>): void {
    // 非 delta 事件发送前强制 flush，保证流式 delta 与其他事件的到达顺序一致。
    this.flushDeltas();
    this.deps.activityHeartbeat.touch(this.sessionId);
    sendToSessionAudienceCompat(
      this.deps.registry,
      this.sessionId,
      this.userId,
      wsEvent(type, this.sessionId, { ...data, executionId: this.executionId }),
      this.fanoutToSubscribers,
    );
  }

  private persistRuntimeStatus(runtimeStatus: unknown | null): void {
    void this.deps.sessionService.updateRuntimeStatus?.(this.sessionId, runtimeStatus).catch(() => {});
  }

  private async recordActivity(
    toolName: string | null,
    argumentsJson: string | null,
    summary: string | null,
    isError: boolean,
    toolCallId: string,
    meta?: ToolCallResultMeta,
  ): Promise<void> {
    try {
      const activityType = mapToolToType(toolName);
      const target = extractActivityTarget(toolName, argumentsJson);
      const activitySummary = summary ?? toolName;
      const status = isError ? 'ERROR' : 'SUCCESS';
      // detail_json 冗余 toolCallId 与审批标记：轨迹按 tool_call_id 归属，消息 metadataJson 缺失时兜底
      const detail = JSON.stringify({
        toolCallId,
        ...(meta?.approvalMark ? { approvalMark: meta.approvalMark } : {}),
      });
      // 耗时以执行层 ToolResult.durationMs 为权威（本地计量，LOCAL 委托工具随 meta 回传）
      const durationMs = meta?.durationMs ?? null;
      const activity = await this.deps.activityService.record(
        this.sessionId, activityType, target, activitySummary, detail, status, durationMs,
      );
      this.send('activity', {
        id: activity.id, type: activityType, target, summary: activitySummary, status,
        duration_ms: durationMs,
      });
    } catch { /* ignore */ }
  }
  private async pushTodos(): Promise<void> {
    try {
      const todos = await this.deps.sessionTodoMapper.selectBySessionId(this.sessionId);
      this.send('todo_updated', {
        todos: todos.map((t) => ({ id: t.id, content: t.content, status: t.status })),
      });
    } catch { /* ignore */ }
  }
  private pushFileChange(toolCallId: string, result: string): void {
    try {
      const resultNode = JSON.parse(result) as Record<string, unknown>;
      if (resultNode.file_change && resultNode.success) {
        const fc = resultNode.file_change as Record<string, unknown>;
        const changeData: Record<string, unknown> = {
          path: fc.path, type: fc.type, lines_added: fc.lines_added, lines_deleted: fc.lines_deleted, tool_call_id: toolCallId,
        };
        const diff = resultNode[FileChangeDiffUtil.PRIVATE_DIFF_FIELD] as Record<string, unknown> | undefined;
        if (diff && typeof diff === 'object') {
          for (const key of ['diff_mode', 'before_content', 'after_content', 'patch_content', 'patch_truncated', 'diff_unavailable_reason']) {
            if (diff[key] != null) changeData[key] = diff[key];
          }
        }        this.send('file_change', changeData);
      }
    } catch { /* ignore */ }
  }
}

/**
 * Fallback 错误启发式：meta 缺失（旧路径/防御）时才使用，勿新增消费方。
 * 执行层的权威判定在 normalizeToolResult（harness/tool/tool-result.ts）。
 */
function isErrorResult(result: string | null): boolean {  if (result == null) return false;
  try {
    const node = JSON.parse(result) as Record<string, unknown>;
    if ('error' in node) return true;
    // completed=false：命令仍在运行，exit_code -1 是占位
    if (node.completed === false) return false;
    if ('exit_code' in node && Number(node.exit_code) !== 0) return true;
  } catch { /* ignore */ }
  return false;
}

function extractActivityTarget(toolName: string | null, argumentsJson: string | null): string | null {
  if (!toolName || !argumentsJson) return null;
  try {
    const node = JSON.parse(argumentsJson) as Record<string, unknown>;
    switch (toolName.toLowerCase()) {
      case 'read_file':
      case 'write_file':
      case 'edit_file':
        return typeof node.path === 'string' ? node.path : null;
      case 'shell':
        return typeof node.command === 'string' ? node.command : null;
      // 自定义 HTTP 工具：内层 slug 进 target（§9.4 管理统计聚合依据）；
      // http_describe target 为 null，天然不计入调用统计。
      case 'http_call':
        return typeof node.tool === 'string' ? node.tool : null;
      case 'glob':
      case 'list':
        return typeof node.pattern === 'string' ? node.pattern : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function contentParts(text: string, images: string[]): ContentPart[] {
  // 委托统一实现：行为 = 原 parts 组装 + 图片 URL 注入（技术方案 2026-10-22 §5.2）
  return buildUserContentParts(text, images);
}
