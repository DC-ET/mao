import { randomUUID } from 'node:crypto';
import type { ChatMessage, ChatRequest, ChatUsage, LlmAdapter, StreamCallback, StreamChunk, ToolCall } from '../llm/chat-request.js';
import { EmptyResponseExhaustedException } from '../llm/empty-response-exhausted.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { harnessLog } from '../log.js';
import type { AgentEventListener } from './agent-event-listener.js';
import type { AgentExecutionContext } from './agent-execution-context.js';
import type { ActiveContextCalculator } from './active-context-calculator.js';
import { isPrivateSubagentCall, PRIVATE_SUBAGENT_RESULT, sharedToolCalls } from './subagent-history.js';
import { SubagentResultInputs } from './subagent-result-inputs.js';
import type { BackgroundTaskManager } from './background-task-manager.js';
import type { BackgroundSubagentManager } from '../delegate/background-subagent-manager.js';
import { CompactionConfig } from './compaction-config.js';
import { CompactionCancelledException, CompactionContextOverflowException, CompactionPayloadOverflowException } from './compaction-service.js';
import type { ContextManager } from './context-manager.js';
import type { PromptEngine } from './prompt-engine.js';
import type { SessionCompactionOrchestrator } from './session-compaction-orchestrator.js';
import { CompactionStateReloadException } from './session-compaction-orchestrator.js';
import type { CompactionSignalBus } from './compaction-signal-bus.js';
import type { SessionActivityHeartbeat, SessionService } from '../deps.js';
import { contextManifestJson } from './context-manifest.js';
import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import { FileChangeDiffUtil } from '../tool/file-change-diff-util.js';
import { ToolCallContext } from '../tool/tool-call-context.js';
import { ToolCancelContext } from '../tool/tool-cancel-context.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../../usage/llm-call-context.js';
import type { ToolDispatcher } from '../tool/tool-dispatcher.js';
import { ToolImageResultProcessor } from '../tool/tool-image-result-processor.js';
import { toolResultMeta, type ToolApprovalMark, type ToolResult } from '../tool/tool-result.js';
import { buildApprovalContextSnapshot } from '../tool/approval-context-snapshot.js';
import { collectRecentApprovalCalls } from '../cloud-approval/recent-approval-calls.js';
import { CLOUD_APPROVAL_DENIED_CODE } from '../cloud-approval/cloud-approval-gate.js';
import { maskCloudApprovalDenial } from '../../session/util/cloud-approval-mask.js';
import { ToolResultSummarizer } from '../../session/util/tool-result-summarizer.js';
import type { Tool } from '../tool/tool.js';
import type { ShellSessionManager } from '../shell/shell-session-manager.js';
import type { McpClientManager } from '../mcp/mcp-client-manager.js';
import { NoProgressGuard, NoProgressLoopException } from './no-progress-guard.js';
import { ProgressNoteTrigger } from './progress-note.js';
import type { ProgressNoteConfig } from './progress-note.js';
import type { ProgressNoteService } from './progress-note.service.js';
import { noticeFromTaskToolResult } from './todo-state-notice.js';
import type { InFlightToolRegistry } from './in-flight-tool-registry.js';
import { errorText } from '../../common/errors.js';

/**
 * 单次执行内「体积压缩」最多尝试次数（含成功那次）。
 * compact() 在摘要不合规/CAS 未推进时返回 false 而不是抛错，若不设上限，
 * 每个工具轮都会重试一次全量历史压缩（40MB × 轮数），成本随工具轮数放大。
 */
const MAX_PAYLOAD_COMPACTION_ATTEMPTS = 2;

export interface MessagePersistenceCallback {
  onSaveAssistantMessage(
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[] | null | undefined,
    usageOrResults?: ChatUsage | Record<string, string>,
    usage?: ChatUsage,
  ): void | Promise<void>;
  onSaveToolMessage(toolCallId: string, content: string, metadataJson?: string | null): void | Promise<void>;
  onSaveToolRound?(
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[],
    toolMessages: ToolMessageSave[],
    toolResults: Record<string, string>,
    usage?: ChatUsage,
  ): void | Promise<void>;
  /**
   * 工具轮两段式落库·事务①（技术方案 2026-12-19 §3.2.1-1）：executeToolCalls 之前先落
   * ASSISTANT(toolCalls) 行，执行中被杀时 DB 留下「ASSISTANT 缺 TOOL」标准形态，
   * 恢复时 cleanupIncompleteTail 自动补占位。返回 assistant message id 供事务②回写与
   * 取消路径定位；返回 null 表示落库失败（降级：事务②回退单事务旧口径）。
   */
  onSaveAssistantRound?(
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[],
    usage?: ChatUsage,
  ): number | null | void | Promise<number | null | void>;
  /**
   * 工具轮两段式落库·事务②（技术方案 2026-12-19 §3.2.2-1）：INSERT TOOL 行 + UPDATE 事务①
   * ASSISTANT 行的 toolCalls JSON 回写带 summary 副本 + subagent DELIVERED + file changes。
   * toolCalls 为带 summary 的脱敏最终副本；privateIds 供把对应 TOOL content 改写为
   * PRIVATE_SUBAGENT_RESULT。仅在 onSaveAssistantRound 成功返回 id 后调用。
   */
  onSaveToolResults?(
    assistantId: number,
    toolCalls: ToolCall[],
    toolMessages: ToolMessageSave[],
    toolResults: Record<string, string>,
    privateIds: Set<string>,
  ): void | Promise<void>;
  /**
   * 取消占位补写（技术方案 2026-12-19 §3.2.1-4）：仅补「尚未有 TOOL 结果」的 toolCallId
   * （调用方已过滤）；stoppedByUser 决定占位文案档位。落库形态与 MISSING_TOOL_RESULT_PLACEHOLDER
   * 相同（TOOL 消息 + toolCallId 配对），恢复时 cleanupIncompleteTail 的 foundIds 命中即跳过，
   * 不会双写。
   */
  onSaveCancelPlaceholders?(
    toolCallIds: Array<{ toolCallId: string; toolName: string | null }>,
    stoppedByUser: boolean,
  ): void | Promise<void>;
}

/** 占位文案两档（技术方案 §3.2.3）：只带工具名、不带参数（参数可能含凭据，原文在 ASSISTANT.toolCalls）。 */
export function cancelPlaceholderText(toolName: string | null, stoppedByUser: boolean): string {
  const tool = toolName ? `工具 ${toolName} 的调用` : '工具调用';
  return stoppedByUser
    ? `[系统] ${tool}已被用户主动停止（执行中止，结果可能未及保存或状态未知）。请勿假定已成功；是否继续由用户决定。`
    : `[系统] ${tool}没有对应输出（执行被中断或结果未保存）。请勿假定已成功；如仍需要请先核实实际状态再决定是否重试。`;
}

export interface ToolMessageSave {
  toolCallId: string;
  content: string;
  metadataJson: string | null;
  /** 后端截断事实（结果 JSON 顶层 truncated===true）：历史回放走 metadataJson，实时事件走此布尔并入 meta。 */
  resultTruncated?: boolean;
}

/**
 * 取消原因：USER=用户主动停止（占位文案写「已被用户停止」）；DRAIN=排空/停机（通用中断文案）；
 * SIGNAL=信号哨兵插队打断（V244，同样走通用中断文案，不谎称用户主动停止）。
 */
export type CancelReason = 'USER' | 'DRAIN' | 'SIGNAL';

export class AgentLoop {
  private readonly cancelFlags = new Map<number, AtomicBoolean>();
  /** 取消原因（技术方案 2026-12-19 §3.2.1-4）：与 flag 分开记录，缺省视为通用中断。 */
  private readonly cancelReasons = new Map<number, CancelReason>();

  constructor(
    private readonly llmAdapter: LlmAdapter,
    private readonly promptEngine: PromptEngine,
    private readonly contextManager: ContextManager,
    private readonly toolDispatcher: ToolDispatcher,
    private readonly backgroundTaskManager: BackgroundTaskManager,
    private readonly shellSessionManager: ShellSessionManager,
    private readonly activityHeartbeat: SessionActivityHeartbeat,
    private readonly sessionService: SessionService,
    private readonly sessionCompactionOrchestrator: SessionCompactionOrchestrator,
    private readonly activeContextCalculator: ActiveContextCalculator,
    private readonly mcpClientManager: McpClientManager,
    private readonly backgroundSubagentManager?: (() => BackgroundSubagentManager | null | undefined) | null,
    private readonly compactionSignalBus?: CompactionSignalBus | null,
    /** 进行中的工具调用登记表：管理后台会话详情需要，见 in-flight-tool-registry.ts */
    private readonly inFlightTools?: InFlightToolRegistry | null,
    /** 执行进展播报旁路服务（技术方案 2026-11-30）：未装配（精简装配 / 单测）时机制整体关闭。 */
    private readonly progressNoteService?: ProgressNoteService | null,
  ) {}

  registerCancelFlag(sessionId: number): AtomicBoolean {
    const flag = new AtomicBoolean(false);
    this.cancelFlags.set(sessionId, flag);
    return flag;
  }

  /**
   * 本实例正在执行的会话 id（取消标志的生命周期与一次执行严格对齐）。
   * 覆盖全部执行入口：桌面 WS、飞书/钉钉/微信入站、定时任务、子代理、崩溃恢复续跑——
   * 渠道入站执行不经过 StreamingWsHandler，只看它的 claim 集合会漏判"实例仍忙碌"。
   */
  listActiveSessionIds(): number[] {
    return [...this.cancelFlags.keys()];
  }

  getCancelFlag(sessionId: number | null | undefined): AtomicBoolean | undefined {
    return sessionId != null ? this.cancelFlags.get(sessionId) : undefined;
  }

  requestCancel(sessionId: number, reason?: CancelReason): void {
    if (reason) this.cancelReasons.set(sessionId, reason);
    this.getCancelFlag(sessionId)?.set(true);
  }

  /** 本实例内的取消原因（不查 DB 相位；占位文案按 loop 内可得信息区分）。 */
  getCancelReason(sessionId: number | null | undefined): CancelReason | undefined {
    return sessionId != null ? this.cancelReasons.get(sessionId) : undefined;
  }

  removeCancelFlag(sessionId: number): void {
    this.cancelFlags.delete(sessionId);
    this.cancelReasons.delete(sessionId);
  }

  private async isCancelled(context: AgentExecutionContext): Promise<boolean> {
    if (context.cancelFlag?.get()) return true;
    const sessionId = context.sessionId;
    if (sessionId != null) {
      const flag = this.cancelFlags.get(sessionId);
      if (flag?.get()) return true;
      if (await this.isTerminalPhaseInDb(sessionId)) {
        const f = flag ?? new AtomicBoolean(false);
        if (!flag) this.cancelFlags.set(sessionId, f);
        f.set(true);
        return true;
      }
    }
    return false;
  }

  private async isTerminalPhaseInDb(sessionId: number): Promise<boolean> {
    try {
      const session = await this.sessionService.getSession(sessionId);
      return session.phase === 'FAILED' || session.phase === 'CANCELLED';
    } catch (e) {
      if (e instanceof BusinessException && e.code === ErrorCode.SESSION_NOT_FOUND.code) {
        return true;
      }
      return false;
    }
  }

  private resolveCancelFlag(context: AgentExecutionContext): AtomicBoolean | undefined {
    const sessionFlag = context.sessionId != null ? this.cancelFlags.get(context.sessionId) : undefined;
    const inherited = context.cancelFlag ?? undefined;
    if (sessionFlag) {
      if (inherited?.get()) sessionFlag.set(true);
      return sessionFlag;
    }
    return inherited;
  }

  private async sleepMs(ms: number, cancelFlag?: { get(): boolean } | null): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (cancelFlag?.get()) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  async execute(
    context: AgentExecutionContext,
    listener: AgentEventListener,
    persistenceCallback?: MessagePersistenceCallback | null,
  ): Promise<void> {
    let round = 0;
    const reviewing = context.backgroundReview === true;
    if (reviewing) {
      context.backgroundReviewReply = undefined;
      context.backgroundReviewThinking = null;
      context.backgroundReviewHasToolRounds = false;
      // 外层可能在 buildContext / 执行前压缩之后才设置唤醒模式。
      context.preparedRequest = null;
    }
    let emptyResponseCount = 0;
    const heartbeatSessionId = context.sessionId;
    // 长工具调用期间轮级 touch 不会触发，这里挂独立心跳，避免执行中被误判为孤儿会话。
    this.activityHeartbeat.start(heartbeatSessionId);
    // 双向清理（技术方案 5.4）：丢弃上一轮执行结束前未被消费的陈旧手动信号，
    // 否则下一次执行首个工具轮边界会发生一次用户未请求的压缩。
    if (heartbeatSessionId != null) this.compactionSignalBus?.clear(heartbeatSessionId);
    try {
      let pendingSave: string | null = null;
      let pendingThinking: string | null = null;
      let pendingSaveUsage: ChatUsage | null = null;
      let pendingSaveToolCalls: ToolCall[] | null = null;
      let roundOpen = false;

      await this.ensureContextAnchorLoaded(context);
      // 无进展循环止损（技术方案 2026-10-21 §4.6）：一次执行一个 guard；用历史扫描的尾部
      // 状态 seed，让无新用户消息的崩溃恢复 / 压缩后重载继续计数，而不是从 0 重来。
      const subagentInputs = new SubagentResultInputs(context);
      const noProgress = new NoProgressGuard(context.noProgressTail);
      // 执行进展播报（技术方案 2026-11-30 §3.2）：一次执行一个触发器；压缩不重置（播报针对的
      // 是模型行为，不是窗口内容）。context.progressNote 为 null（全局关 / 微信 / 子代理门禁）
      // 或未装配 service 时整个机制短路，连状态机都不建。
      const progressNoteConfig: ProgressNoteConfig | null = !reviewing && context.progressNote?.enabled === true
        ? {
            silentRounds: context.progressNote.silentRounds,
            cooldownRounds: context.progressNote.cooldownRounds,
            maxPerExecution: context.progressNote.maxPerExecution,
          }
        : null;
      const progressNote = progressNoteConfig != null && this.progressNoteService != null
        ? new ProgressNoteTrigger()
        : null;
      // 在途标志：上一枚播报的 LLM 调用还没回来就不触发下一枚（45s 超时有界，不会永久堵住）。
      let noteInFlight = false;
      // 上一次成功展示的播报文本与轮次：下一条只描述这之后的增量（null = 本次执行首条）。
      // 播报文本不进上下文，模型不知道上次对用户说过什么，必须由这里显式回传。
      let lastNoteText: string | null = null;
      let lastNoteRound: number | null = null;

      while (true) {
        round++;
        context.currentRound = round;
        listener.onRoundStart?.(round);
        roundOpen = true;
        const usageBeforeRound: ChatUsage = { ...context.totalUsage };
        /** 收掉当前轮：onRoundStart/onRoundEnd 必须成对。取消路径统一走这里。 */
        const closeRound = () => {
          if (!roundOpen) return;
          roundOpen = false;
          listener.onRoundEnd?.(round);
        };
        /** 取消收尾：丢弃本轮未完成用量（消息已 rollback，不应记为正常完成），并关轮。 */
        const abortRound = () => {
          context.totalUsage = usageBeforeRound;
          closeRound();
        };
        const sessionId = context.sessionId;
        this.activityHeartbeat.touch(sessionId);
        const cancelFlag = this.resolveCancelFlag(context);
        if (await this.isCancelled(context)) {
          cancelFlag?.set(true);
          abortRound();
          break;
        }

        const bgResults = await Promise.resolve(this.backgroundTaskManager.consumeCompletedResults(sessionId ?? null));
        if (Object.keys(bgResults).length > 0) {
          let sb = '<后台任务结果>\n';
          for (const [taskId, result] of Object.entries(bgResults)) {
            sb += `任务 ${taskId}：${result}\n`;
          }
          sb += '</后台任务结果>';
          context.addSystemMessage(sb);
          context.preparedRequest = null;
        }

        const bgSubagentManager = this.backgroundSubagentManager?.();
        if (bgSubagentManager && sessionId != null) {
          await subagentInputs.collect(bgSubagentManager, sessionId, round === 1);
        }

        const request = context.preparedRequest ?? await this.promptEngine.buildRequest(context);
        context.preparedRequest = null;

        const preRequestMaxMsgId = context.sessionId != null
          ? await this.sessionService.getMaxMessageId(context.sessionId) : 0;
        const messagesCoveredThisRound = context.messages.length;
        const estimatedTokens = this.computeActiveTokens(context, request);
        this.persistContextSnapshot(context, estimatedTokens);
        listener.onContextWindow?.(estimatedTokens, context.lastPromptTokens > 0 ? context.lastPromptTokens : 0, context.contextManifest);

        const currentRound = round;
        let reviewFinalReply: { content: string; thinkingContent: string | null } | undefined;
        let validResponse = false;
        let emptyResponseEncountered = false;
        /** 本轮是否有正文说明（播报静默轮判定）：onComplete 里取，closeRound 后消费。
         *  必须在此捕获而非事后读 pendingSave——持久化块会把它清空（:487-490）。 */
        let hadNarration = false;
        const emptyBackoffMs = { v: 0 };
        const emptyRetryInfo = { attempt: 0, maxRetries: 10 };
        const thinkingActive = { v: false };
        const emittedEarlyStarts = new Set<string>();
        // 首片无 id 时合成的占位 id。真实 id 到达前不下发 start / args，避免注册表留下永不完成的孤儿调用。
        const provisionalToolCallIds = new Set<string>();
        // thinking_start 惰性发送：仅当模型真正输出首个推理增量时才标记思考开始。
        // 之前在每轮 LLM 调用前无条件发送，模型不输出推理内容时（纯工具调用轮很常见），
        // thinking 状态会横跨整轮，导致前端把上一轮已完成的思考块重新点亮为“思考中”。
        try {
          const contentBuilder: string[] = [];
          const thinkingBuilder: string[] = [];
          const toolCalls: ToolCall[] = [];

          const afterStream: Promise<unknown>[] = [];
          // 旁路落库（context anchor / assistant 消息）失败只记日志、不向上抛：
          // afterStream 要到 stream() 返回后才被 await，这期间任何一次失败都会被
          // Node 判为 unhandledRejection（默认直接终止进程，2026-11-02 MySQL 瞬断事故）。
          const trackAfterStream = (task: unknown): void => {
            afterStream.push(Promise.resolve(task).catch((e) => {
              harnessLog('warn', `Agent loop afterStream task failed for session ${sessionId}: ${errorText(e)}`);
            }));
          };
          const callback: StreamCallback = {
            onChunk: (chunk: StreamChunk) => {
              const delta = chunk.choices?.[0]?.delta;
              if (!delta) return;
              if (delta.reasoningContent) {
                if (!thinkingActive.v) {
                  thinkingActive.v = true;
                  listener.onThinkingStart?.();
                }
                thinkingBuilder.push(delta.reasoningContent);
                listener.onThinkingDelta?.(delta.reasoningContent);
              }
              if (delta.content) {
                if (thinkingActive.v) {
                  thinkingActive.v = false;
                  listener.onThinkingEnd?.();
                }
                contentBuilder.push(delta.content);
                listener.onContentDelta(delta.content);
              }
              if (delta.toolCalls) {
                for (const tc of delta.toolCalls) {
                  const merged = this.mergeToolCall(toolCalls, tc, listener, emittedEarlyStarts, provisionalToolCallIds);
                  if (merged?.id && merged.function && !provisionalToolCallIds.has(merged.id)) {
                    listener.onToolCallArgsDelta?.(merged.id, merged.function.arguments ?? '');
                  }
                }
              }
            },
            onComplete: (usage: ChatUsage) => {
              if (thinkingActive.v) {
                thinkingActive.v = false;
                listener.onThinkingEnd?.();
              }
              context.addUsage(usage);
              const content = contentBuilder.join('');
              // 播报口径：该轮 assistant content 去空白后非空即「有说明」（thinking 不算，IM 不展示）。
              hadNarration = content.trim() !== '';
              const thinkingContent = thinkingBuilder.length > 0 ? thinkingBuilder.join('') : null;
              // 后台唤醒要求非空自然语言收尾：纯空白且无工具调用按空响应退避重试，不再作为静默成功。
              const hasValidOutput = toolCalls.length > 0 || (reviewing ? content.trim() !== '' : content !== '');
              if (hasValidOutput) {
                // 收到有效输出即复位计数，保证"连续 10 次空响应"语义
                validResponse = true;
                emptyResponseCount = 0;
                context.addAssistantMessage(content, toolCalls, thinkingContent);
                if (usage && usage.promptTokens > 0) {
                  const promptTokens = usage.promptTokens;
                  const anchorMsgId = preRequestMaxMsgId > 0 ? preRequestMaxMsgId : context.contextAnchorMsgId;
                  context.lastPromptTokens = promptTokens;
                  context.contextAnchorMsgId = anchorMsgId;
                  context.messagesCoveredByAnchor = messagesCoveredThisRound;
                  if (context.sessionId != null && anchorMsgId > 0) {
                    trackAfterStream(this.sessionService.updateContextAnchor(context.sessionId, promptTokens, anchorMsgId));
                  }
                  this.persistContextSnapshot(context, promptTokens);
                  listener.onContextWindow?.(promptTokens, promptTokens, context.contextManifest);
                }
                if (toolCalls.length > 0) {
                  for (const tc of toolCalls) {
                    // 与 Java 版一致：流结束时用完整参数刷新监听器缓存。
                    // 监听器会去重 start 事件，但摘要器随后需要这里的最终 arguments。
                    listener.onToolCallStart(tc);
                  }
                  context.pendingToolCalls = toolCalls;
                }
                if (toolCalls.length === 0) {
                  if (reviewing) {
                    // 后台唤醒的最终自然语言回复由外层事务连同触发来源元数据、IM 投递队列与终态原子落库。
                    reviewFinalReply = { content, thinkingContent };
                  } else if (persistenceCallback) {
                    trackAfterStream(persistenceCallback.onSaveAssistantMessage(content, thinkingContent, toolCalls, usage));
                  }
                } else {
                  pendingSave = content;
                  pendingThinking = thinkingContent;
                  pendingSaveUsage = usage;
                  pendingSaveToolCalls = toolCalls;
                }
              } else {
                // LLM 返回了空响应（无 content、无 tool_calls，可能有思考或无思考）。
                // 指数退避重试，最多 10 次。
                // 注意：空响应轮不更新 context anchor、不向 afterStream 压 promise——
                // 否则 EmptyResponseExhaustedException 会在 catch 中 rethrow，
                // afterStream 永远不会被 await，形成 unhandled rejection 与错误锚点。
                emptyResponseCount++;
                const emptyMaxRetries = 10;
                const backoffSeconds = Math.min(30, Math.pow(2, emptyResponseCount - 1));
                emptyBackoffMs.v = backoffSeconds * 1000;
                emptyRetryInfo.attempt = emptyResponseCount;
                emptyRetryInfo.maxRetries = emptyMaxRetries;
                harnessLog('warn',
                  `Agent loop round ${currentRound} for session ${sessionId}: empty LLM response`
                  + ` (thinking=${thinkingContent?.length ?? 0} chars, retry=${emptyResponseCount}/${emptyMaxRetries})`,
                );
                if (emptyResponseCount >= emptyMaxRetries) {
                  // 专用异常类型：适配器须原样透传，不得包装成流中断或触发整轮流重试
                  throw new EmptyResponseExhaustedException();
                }
                emptyResponseEncountered = true;
              }
            },
            onError: (t: unknown) => {
              harnessLog('error', 'LLM call failed', t);
              throw t;
            },
            onStreamReset: () => {
              if (thinkingActive.v) {
                thinkingActive.v = false;
                listener.onThinkingEnd?.();
              }
              contentBuilder.length = 0;
              thinkingBuilder.length = 0;
              toolCalls.length = 0;
              emittedEarlyStarts.clear();
              provisionalToolCallIds.clear();
              listener.onLlmStreamReset?.();
            },
            onWaiting: (phase, elapsed) => listener.onLlmWaiting?.(phase, elapsed),
            onRetry: (reason, statusCode, attempt, maxRetries, delaySeconds) => {
              listener.onLlmRetry?.(reason, statusCode, attempt, maxRetries, delaySeconds);
            },
          };

          await LlmCallContext.runAsync({
            scene: LLM_CALL_SCENES.AGENT,
            userId: context.executionUserId ?? context.userId ?? null,
            sessionId: context.sessionId ?? null,
            agentId: context.agentId ?? null,
          }, async () => {
            await this.llmAdapter.stream(request, context.modelConfig!, callback, cancelFlag ?? null);
          });
          await Promise.all(afterStream);
          if (reviewing && !validResponse && !emptyResponseEncountered && !cancelFlag?.get()) {
            throw new Error('后台检查未收到完整的模型响应');
          }
          if (validResponse && bgSubagentManager && sessionId != null && !cancelFlag?.get()) {
            await subagentInputs.markSeen(bgSubagentManager, sessionId, request);
          }
          if (reviewFinalReply !== undefined && !(await this.isCancelled(context))) {
            context.backgroundReviewReply = reviewFinalReply.content;
            context.backgroundReviewThinking = reviewFinalReply.thinkingContent;
          }
        } catch (e) {
          if (thinkingActive.v) {
            thinkingActive.v = false;
            listener.onThinkingEnd?.();
          }
          if (e instanceof Error && e.message.includes('Cancelled by user')) {
            harnessLog('info', `Agent loop round ${currentRound} cancelled by user for session ${sessionId}`);
            abortRound();
            break;
          }
          throw e;
        }

        const pendingCalls = context.pendingToolCalls;
        if (!pendingCalls || pendingCalls.length === 0) {
          if (emptyResponseEncountered) {
            // 空响应：指数退避后重试下一轮，通知客户端重试事件
            const backoffSeconds = Math.ceil(emptyBackoffMs.v / 1000);
            listener.onLlmRetry?.('empty_response', null, emptyRetryInfo.attempt, emptyRetryInfo.maxRetries, backoffSeconds);
            if (emptyBackoffMs.v > 0) {
              await this.sleepMs(emptyBackoffMs.v, cancelFlag ?? null);
            }
            context.clearPendingToolCalls();
            // 与正常轮次对齐：start/end 必须成对，否则前端回合状态错乱
            closeRound();
            continue;
          }
          // 迟到的结果由外层收尾后重新调度；纯文本终止不等待、也不再空跑模型。
          closeRound();
          // 纯文本收尾不再有下一工具轮。已回执「已排队」的手动整理必须在退出前消费，
          // 否则 finally 清信号会让这次整理既不发生、也没有失败回执。
          // 压缩被取消时不能 abortRound：本轮已 closeRound，onComplete 已 addUsage、
          // assistant 消息已落库，取消的只是附带压缩动作；回滚用量会让 onMessageEnd
          // 把「零增量」报给客户端，与 DB 里持久化的 tokenCount 不一致。
          await this.consumeManualCompaction(context, listener, persistenceCallback, cancelFlag ?? null);
          break;
        }

        const toolResults: Record<string, string> = {};
        const pendingToolSaves: ToolMessageSave[] = [];
        // 两段式落库·事务①（技术方案 2026-12-19 §3.2.1-2）：工具执行前先落 ASSISTANT 行。
        // 此刻 toolCalls 尚无 summary（summary 在 executeToolCalls 之后赋值，由事务②回写）。
        // 落库失败不中断执行：记 warn、本轮降级为未预落库，事务②回退单事务旧口径。
        let assistantRoundId: number | null = null;
        if (pendingSaveToolCalls && persistenceCallback?.onSaveAssistantRound) {
          try {
            // 快照副本：sharedToolCalls 无私有调用时返回原数组引用，而 tc.summary 在工具执行后
            // 原地赋值——不快照会让「事务①无 summary」的语义失效（历史 JSON 被事后污染）。
            assistantRoundId = (await persistenceCallback.onSaveAssistantRound(
              pendingSave, pendingThinking,
              sharedToolCalls(pendingSaveToolCalls, new Set()).map((tc) => ({ ...tc })),
              pendingSaveUsage ?? undefined,
            )) ?? null;
          } catch (e) {
            harnessLog('warn', `Agent loop pre-persist assistant round failed for session ${sessionId}: ${errorText(e)}`);
            assistantRoundId = null;
          }
        }
        await this.executeToolCalls(pendingCalls, context, listener, pendingToolSaves, toolResults, cancelFlag ?? null, noProgress, subagentInputs);
        this.activityHeartbeat.touch(context.sessionId);

        let cancelAfterPersist = false;
        if (await this.isCancelled(context)) {
          cancelFlag?.set(true);
          // 取消竞态窗口：工具已全部执行完、真实结果已进 pendingToolSaves，取消信号在
          // executeToolCalls 返回后才到（isCancelled 内含 DB 相位查询，窗口非空）。此时结果真实
          // 存在，按方案 §3.2.1-4「已有结果的轮不回滚不补占位」：走正常事务②落库，落完即停，
          // 绝不写「未产生结果」占位——否则会把已成功的非幂等操作误标为未执行，诱发恢复后重复执行。
          const completedIds = new Set(pendingToolSaves.map((s) => s.toolCallId));
          // 用 pendingCalls（context.pendingToolCalls，类型确定）而非 pendingSaveToolCalls——
          // 后者在 stream 回调闭包内赋值，TS 控制流会把外层局部窄化成 null，?? [] 推断为 never[]。
          const allCalls: ToolCall[] = pendingCalls ?? [];
          const allCompleted = allCalls.length > 0
            && allCalls.every((tc) => tc.id != null && completedIds.has(tc.id));
          if (allCompleted && persistenceCallback && pendingSaveToolCalls) {
            cancelAfterPersist = true;
          } else {
            // 中断在结果产生前（常见：长工具执行中被用户停止/排空）：内存回滚 + 事务①行保留 +
            // 无结果 id 补取消占位（completedIds 内的 id 已有真实结果，不补占位）。
            await this.rollbackIncompleteRound(context, pendingSaveToolCalls, persistenceCallback, assistantRoundId, completedIds);
            pendingSave = null;
            pendingThinking = null;
            pendingSaveUsage = null;
            pendingSaveToolCalls = null;
            context.clearPendingToolCalls();
            abortRound();
            break;
          }
        }

        // DB 只存脱敏副本。若工具返回后、送模前发生压缩重载，仍须把本轮真实结果交给当前执行。
        const privateCalls = pendingCalls.filter(isPrivateSubagentCall);
        const liveResults = privateCalls.length ? context.messages.slice(-pendingCalls.length)
          .filter(m => m.role === 'tool' && privateCalls.some(call => call.id === m.toolCallId)) : [];
        if (pendingSaveToolCalls && persistenceCallback) {
          // 仅脱敏持久化副本；当前 run 的真实工具结果仍参与下一请求和送模确认。
          const privateIds = new Set<string>();
          pendingSaveToolCalls = sharedToolCalls(pendingSaveToolCalls, privateIds);
          if (privateIds.size) {
            pendingThinking = null;
            for (const save of pendingToolSaves) {
              if (!privateIds.has(save.toolCallId)) continue;
              save.content = PRIVATE_SUBAGENT_RESULT;
              save.metadataJson = null;
              toolResults[save.toolCallId] = PRIVATE_SUBAGENT_RESULT;
            }
          }
          if (persistenceCallback.onSaveToolResults && assistantRoundId != null) {
            // 两段式·事务②（技术方案 2026-12-19 §3.2.2-1）：此刻 pendingSaveToolCalls 已带
            // summary（executeToolCalls 后赋值），随本调用 UPDATE 回写事务①的 toolCalls JSON。
            await Promise.resolve(persistenceCallback.onSaveToolResults(
              assistantRoundId, pendingSaveToolCalls, pendingToolSaves,
              toolResults, privateIds,
            ));
          } else if (persistenceCallback.onSaveToolRound && assistantRoundId == null) {
            // 降级/兼容口径（§3.2.2-2）：仅事务①未落（assistantRoundId=null：失败或回调未装配）时
            // 回退整轮单事务；assistantRoundId 已落却缺 onSaveToolResults 的残缺装配不回退旧整轮，避免双 ASSISTANT。
            await Promise.resolve(persistenceCallback.onSaveToolRound(
              pendingSave, pendingThinking, pendingSaveToolCalls, pendingToolSaves,
              toolResults, pendingSaveUsage ?? undefined,
            ));
          } else {
            await Promise.resolve(persistenceCallback.onSaveAssistantMessage(
              pendingSave, pendingThinking, pendingSaveToolCalls, toolResults, pendingSaveUsage ?? undefined,
            ));
            for (const toolSave of pendingToolSaves) {
              await Promise.resolve(persistenceCallback.onSaveToolMessage(
                toolSave.toolCallId, toolSave.content, toolSave.metadataJson,
              ));
            }
          }
          if (reviewing) context.backgroundReviewHasToolRounds = true;
          pendingSave = null;
          pendingThinking = null;
          pendingSaveUsage = null;
          pendingSaveToolCalls = null;
        } else if (pendingToolSaves.length > 0 && persistenceCallback) {
          for (const toolSave of pendingToolSaves) {
            await Promise.resolve(persistenceCallback.onSaveToolMessage(
              toolSave.toolCallId, toolSave.content, toolSave.metadataJson,
            ));
          }
        }

        if (cancelAfterPersist) {
          // 取消信号在工具全部完成后才到：结果已随事务②/降级口径真实落库，不回滚、不补占位，
          // 取消只停止后续轮次（与 no-progress 已持久化后的取消收尾同口径）。
          pendingSave = null;
          pendingThinking = null;
          pendingSaveUsage = null;
          pendingSaveToolCalls = null;
          context.clearPendingToolCalls();
          abortRound();
          break;
        }

        context.clearPendingToolCalls();
        closeRound();
        // 执行进展播报（技术方案 2026-11-30 §3.2）：只挂工具轮路径——空响应轮走退避重试
        // continue、纯文本收尾 break，都到不了这里。
        if (progressNote != null) progressNote.observeRound(hadNarration);

        // 无进展止损判定（技术方案 2026-10-21 §4.6）：必须在消息落库与 closeRound 之后、
        // 压缩之前——保证最后一次重复调用可复盘、onRoundStart/End 成对，且提醒能进入下一轮请求。
        // 不在工具派发前预判，避免「结果本来会变化」的误杀（代价是第 15 次调用仍会真实执行）。
        noProgress.endRound(pendingCalls[pendingCalls.length - 1]?.id ?? '');
        const noProgressAction = noProgress.takeAction();
        if (noProgressAction?.kind === 'nudge') {
          harnessLog('warn',
            `[no-progress] nudge session=${sessionId} round=${round} streak=${noProgress.streak}`
            + ` tools=${noProgress.toolNames.join(',')} digest=${noProgress.digest}`
            + ` argsLength=${noProgress.argsLength}`);
          context.noProgressNotices.push({
            afterToolCallId: noProgressAction.afterToolCallId,
            text: noProgressAction.text,
          });
          // 下一轮必须重新渲染，否则会命中压缩时预构建的旧请求而看不到提醒。
          context.preparedRequest = null;
        }
        if (noProgressAction?.kind === 'abort') {
          if (await this.isCancelled(context)) {
            // 落库 / closeRound 期间用户点了停止：按 CANCELLED 收尾，不记成 FAILED。
            // 消息与用量已持久化，不回滚。
            cancelFlag?.set(true);
            break;
          }
          harnessLog('error',
            `[no-progress] abort session=${sessionId} round=${round} streak=${noProgress.streak}`
            + ` tools=${noProgress.toolNames.join(',')} digest=${noProgress.digest}`
            + ` argsLength=${noProgress.argsLength}`);
          throw new NoProgressLoopException(noProgress.toolNames, noProgress.streak);
        }

        // 手动压缩信号消费（技术方案 5.4 / 决策 12）：必须置于 midLoopAllowed 门外——
        // enabled=false 只关「自动整理」，不得连带禁用用户显式的手动压缩。
        // 与纯文本收尾同理：工具轮消息与用量已落库，压缩被取消只是附带动作失败，
        // 不能 abortRound 回滚已持久化的轮次用量。
        const noProgressEpochBeforeCompaction = context.noProgressEpoch;
        if (await this.consumeManualCompaction(context, listener, persistenceCallback, cancelFlag ?? null)) {
          break;
        }
        const loopConfig = context.compactionConfig;
        const midLoopAllowed = loopConfig != null
          && loopConfig.enabled
          && persistenceCallback != null
          && context.sessionId != null;
        if (midLoopAllowed && loopConfig) {
          try {
            const nextRequest = await this.promptEngine.buildRequest(context);
            const nextRequestTokens = loopConfig.loopMidwayCompact ? this.computeActiveTokens(context, nextRequest) : 0;
            const nextRequestBytes = context.lastRequestBytes;
            if (loopConfig.loopMidwayCompact) {
              // 快照落库与 context_window 事件只服务于「按 token 水位中途压缩」；
              // 只开体积触发时不做这两件事，避免每个工具轮都写库 + 推 WS。
              this.persistContextSnapshot(context, nextRequestTokens);
              listener.onContextWindow?.(nextRequestTokens, context.lastPromptTokens > 0 ? context.lastPromptTokens : 0, context.contextManifest);
            }
            const effectiveContextWindow = CompactionConfig.resolveEffectiveContextWindow(context.modelConfig, loopConfig);
            const effectiveTriggerBytes = CompactionConfig.resolveEffectiveTriggerBytes(context.modelConfig, loopConfig);
            // 体积检查不受 loopMidwayCompact 限制（技术方案 2026-10-22 §5.5）：
            // 该开关只控制“每个工具轮是否查 token 水位”，体积是防止上游 413 的硬保护。
            // 同一次执行内体积压缩只做一次，避免“压缩后仍超 → 再压缩”的空转。
            const trigger = CompactionConfig.shouldTrigger({
              tokens: nextRequestTokens,
              payloadBytes: context.payloadCompactionDone ? 0 : nextRequestBytes,
              triggerWindowTokens: effectiveContextWindow,
              effectiveTriggerBytes,
              config: loopConfig,
            });
            const payloadAttempt = trigger === 'payload' || trigger === 'both';
            if (trigger != null && payloadAttempt && context.payloadCompactionAttempts >= MAX_PAYLOAD_COMPACTION_ATTEMPTS) {
              // 连续失败后不再每轮重试：否则每个工具轮都会追加一次 40MB 级历史压缩调用，
              // 失败成本被工具轮数放大。告警只打一条，避免每轮刷日志。
              if (!context.payloadCompactionCapLogged) {
                context.payloadCompactionCapLogged = true;
                harnessLog('warn', `Mid-loop payload compaction disabled after ${MAX_PAYLOAD_COMPACTION_ATTEMPTS} failed attempts:`
                  + ` sessionId=${context.sessionId}, requestBytes=${nextRequestBytes}`);
              }
            } else if (trigger != null) {
              // 先计数再调用：compact() 抛异常（413/5xx/超时）不会走到下面，
              // 若在返回后才自增，异常路径永远不消耗名额 → 每个工具轮无限重试。
              if (payloadAttempt) context.payloadCompactionAttempts += 1;
              const compacted = await this.sessionCompactionOrchestrator.compact(
                context.sessionId!, context, nextRequest, listener, loopConfig, true, cancelFlag ?? null,
                nextRequestTokens, 'mid_loop', false, nextRequestBytes);
              // 只有真正压缩成功才用掉「本次执行一次体积压缩」的名额：
              // 空历史/摘要未过校验/CAS 未推进时 compact 返回 false，允许有限次重试。
              if (compacted) {
                if (payloadAttempt) context.payloadCompactionDone = true;
                context.preparedRequest = await this.promptEngine.buildRequest(context);
              }
            }
          } catch (e) {
            if (e instanceof CompactionContextOverflowException || e instanceof CompactionPayloadOverflowException
              || e instanceof CompactionStateReloadException) throw e;
            if (e instanceof CompactionCancelledException) {
              // 本轮已 closeRound 且消息/用量已落库，取消的只是压缩动作，不回滚用量
              cancelFlag?.set(true);
              break;
            }
            harnessLog('warn', 'Mid-loop compaction failed, continuing with the original next request', e);
          }
        }
        // 压缩会重写历史窗口：applyHistory 重算后会自增 epoch，此时无条件按重放结果重置 guard。
        // 用 epoch 而不是 tail 引用/null 判断——窗口内没有完整工具轮时 tail 恒为 null，
        // 压缩前后都为 null 会漏掉重置，让运行时 streak 与重放结果分叉。
        if (context.noProgressEpoch !== noProgressEpochBeforeCompaction) {
          noProgress.resetFrom(context.noProgressTail);
          if (liveResults.length) {
            // CAS 竞争后本轮工具可能仍在窗口内；仅还原匹配的结果，已越过边界的补成完整配对。
            const missing: ToolCall[] = [];
            for (const call of privateCalls) {
              const live = liveResults.find(m => m.toolCallId === call.id);
              if (!live) continue;
              const replay = context.messages.find(m => m.role === 'tool' && m.toolCallId === call.id);
              if (replay) replay.content = live.content;
              else missing.push(call);
            }
            if (missing.length) {
              context.addAssistantMessage('', missing);
              context.messages.push(...liveResults.filter(m => missing.some(call => call.id === m.toolCallId)));
            }
            context.preparedRequest = null;
          }
        }

        // 执行进展播报触发（技术方案 2026-11-30 §3.2）：置于压缩块之后——快照优先取压缩
        // 刚重建的 preparedRequest（仅压缩成功才非空，:589）。同步判定 + 同步取锚点
        // （此刻本轮 assistant 消息已落库，锚点即轮边界；与 :249-250 的 preRequestMaxMsgId
        // 同源取法，一次索引查询，15 轮一次可忽略），随后 void 异步闭包即发即忘，主循环不等。
        // 锚点取该轮 assistant 消息 id（getLastAssistantMessageId）而非 max(message.id)：
        // 工具轮落库顺序是先 ASSISTANT 后 TOOL（harness-service.ts persistToolRound），
        // max(id) 是工具消息 id，而桌面端把工具消息合并进 assistant 消息，按它做锚点
        // 内联渲染会静默失效。
        if (progressNote != null && !noteInFlight && progressNote.takeAction(progressNoteConfig!)) {
          noteInFlight = true;
          // 锚点查询失败只降级为 null（该条仅实时可见、不进历史内联）：
          // 锚点是纯展示字段，一次索引查询抖动绝不能炸掉整个执行。
          // 轮次必须同步捕获：闭包内 noteSnapshot 为 null 时要 await buildRequest，
          // 期间主循环已经推进，事后读 round 会把播报记到下一轮（锚点与轮次错配）。
          const noteRound = round;
          let noteAnchorMsgId: number | null = null;
          if (sessionId != null && this.sessionService.getLastAssistantMessageId != null) {
            try {
              noteAnchorMsgId = (await this.sessionService.getLastAssistantMessageId(sessionId)) ?? null;
            } catch (e) {
              harnessLog('warn', `Progress note anchor lookup failed for session ${sessionId}: ${(e as Error).message}`);
            }
          }
          const noteSnapshot = context.preparedRequest ?? null;
          // 增量区间：上次成功播报之后的第一轮到本轮。首条播报（lastNoteRound=null）整体概述。
          const notePreviousText = lastNoteText;
          const notePreviousRound = lastNoteRound;
          const noteRoundFrom = lastNoteRound == null ? null : lastNoteRound + 1;
          void (async () => {
            // 快照为 null（本次没有压缩成功）时闭包里现取：前缀更新鲜仍命中缓存。
            const request = noteSnapshot ?? await this.promptEngine.buildRequest(context);
            const text = await this.progressNoteService!.generate({
              sessionId: sessionId ?? null,
              request,
              modelConfig: context.modelConfig!,
              listener,
              round: noteRound,
              anchorMsgId: noteAnchorMsgId,
              cancelFlag: this.getCancelFlag(sessionId) ?? null,
              userId: context.executionUserId ?? context.userId ?? null,
              agentId: context.agentId ?? null,
              previousNote: notePreviousText,
              previousRound: notePreviousRound,
              roundFrom: noteRoundFrom,
              roundTo: noteRound,
            });
            // 只在真正展示后推进基线：空结果 / 取消 / 异常都没说给用户听，
            // 下一条播报仍要覆盖那段进展。
            if (text != null) {
              lastNoteText = text;
              lastNoteRound = noteRound;
            }
          })()
            // 闭包兜底：generate 内部已全捕获，这里防 buildRequest 抛漏（与 afterStream 同规）。
            .catch((e) => {
              harnessLog('warn', `Progress note task failed for session ${sessionId}: ${errorText(e)}`);
            })
            .finally(() => {
              noteInFlight = false;
            });
        }
      }

      listener.onMessageEnd(context.totalUsage);
    } finally {
      const sessionId = context.sessionId;
      this.activityHeartbeat.stop(heartbeatSessionId);
      if (sessionId != null) {
        this.cancelFlags.delete(sessionId);
        this.compactionSignalBus?.clear(sessionId);
        this.shellSessionManager.closeByConversation(sessionId);
        this.mcpClientManager.closeSession(sessionId);
        this.inFlightTools?.clear(sessionId);
      }
    }
  }

  /** 没有 WS listener 的执行（定时任务兜底等）也要把构成快照留下。listener 再写一次是同一份 JSON。 */
  private persistContextSnapshot(context: AgentExecutionContext, tokens: number): void {
    if (context.sessionId == null) return;
    void this.sessionService.updateContextTokens(
      context.sessionId, tokens, contextManifestJson(context.contextManifest),
    ).catch(() => {});
  }

  /**
   * 消费运行中的手动压缩信号。工具轮边界与纯文本收尾共用。
   * 前提与空闲路径对齐（持久化回调 + 会话 id + 配置对象）；不满足时不消费，留给 finally 清理。
   * @returns 压缩被用户取消时为 true，调用方应中止循环。
   */
  private async consumeManualCompaction(
    context: AgentExecutionContext,
    listener: AgentEventListener,
    persistenceCallback: MessagePersistenceCallback | null | undefined,
    cancelFlag: AtomicBoolean | null,
  ): Promise<boolean> {
    const loopConfig = context.compactionConfig;
    if (!(this.compactionSignalBus && context.sessionId != null
      && persistenceCallback != null && loopConfig
      && this.compactionSignalBus.consume(context.sessionId))) {
      return false;
    }
    try {
      const manualRequest = await this.promptEngine.buildRequest(context);
      const manualTokens = this.computeActiveTokens(context, manualRequest);
      this.persistContextSnapshot(context, manualTokens);
      listener.onContextWindow?.(manualTokens, context.lastPromptTokens > 0 ? context.lastPromptTokens : 0, context.contextManifest);
      await this.sessionCompactionOrchestrator.compact(
        context.sessionId, context, manualRequest, listener, loopConfig, true, cancelFlag,
        manualTokens, 'manual', true, context.lastRequestBytes);
      context.preparedRequest = await this.promptEngine.buildRequest(context);
      return false;
    } catch (e) {
      if (e instanceof CompactionContextOverflowException || e instanceof CompactionPayloadOverflowException
        || e instanceof CompactionStateReloadException) throw e;
      if (e instanceof CompactionCancelledException) {
        cancelFlag?.set(true);
        return true;
      }
      harnessLog('warn', 'Manual compaction at loop boundary failed, continuing with the next request', e);
      return false;
    }
  }

  private async ensureContextAnchorLoaded(context: AgentExecutionContext): Promise<void> {
    if (context.sessionId == null) return;
    if (context.lastPromptTokens > 0 && context.contextAnchorMsgId > 0) return;
    try {
      const anchor = await this.sessionService.loadContextAnchor(context.sessionId);
      context.lastPromptTokens = anchor.lastPromptTokens;
      context.contextAnchorMsgId = anchor.contextAnchorMsgId;
    } catch (e) {
      // 会话已删（SESSION_NOT_FOUND）属正常态：锚点保持 0，压缩阈值按首轮处理，静默。
      // 其它错误（DB 瞬断等）静默会让压缩阈值失效且无从排查——记 warn（每轮至多一条，
      // 锚点加载成功后不再进此分支，不会刷屏）。
      if (e instanceof BusinessException && e.code === ErrorCode.SESSION_NOT_FOUND.code) return;
      harnessLog('warn', `[agent-loop] loadContextAnchor failed for session ${context.sessionId}, compaction threshold disabled this round: ${errorText(e)}`);
    }
  }

  private computeActiveTokens(context: AgentExecutionContext, request: ChatRequest): number {
    return this.activeContextCalculator.activeFromMessageSuffix(
      context.lastPromptTokens,
      context.contextAnchorMsgId,
      context.messages,
      context.messagesCoveredByAnchor,
      request,
    );
  }

  /**
   * 取消路径收尾（技术方案 2026-12-19 §3.2.1-4）：内存回滚保留；事务①已落的 ASSISTANT 行
   * 保留不删，并为其补「取消占位」TOOL 消息，让历史如实呈现「该轮工具被停止」。
   * 文案按取消原因区分：USER 写「已被用户主动停止」，DRAIN/缺省写通用中断（排空会话将
   * 随恢复续跑，误标「用户已取消」会让恢复后的 Agent 不敢续做）。
   * assistantRoundId == null（事务①未落/失败降级）时退回纯内存回滚，与现状一致。
   */
  private async rollbackIncompleteRound(
    context: AgentExecutionContext,
    toolCalls: ToolCall[] | null,
    persistenceCallback: MessagePersistenceCallback | null | undefined,
    assistantRoundId: number | null,
    completedIds: Set<string>,
  ): Promise<void> {
    if (!toolCalls?.length) return;
    const toolCallIds = new Set(toolCalls.map((tc) => tc.id).filter((id): id is string => id != null));
    context.messages = context.messages.filter((m) => !(m.role === 'tool' && m.toolCallId && toolCallIds.has(m.toolCallId)));
    const assistantMsg = (() => {
      for (let i = context.messages.length - 1; i >= 0; i--) {
        const msg = context.messages[i];
        if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
          return msg;
        }
      }
      return null;
    })();
    if (assistantRoundId != null && persistenceCallback?.onSaveCancelPlaceholders
      && assistantMsg && assistantMsg.toolCalls?.length) {
      const reason = this.getCancelReason(context.sessionId);
      const stoppedByUser = reason === 'USER';
      // 只补「本轮没有真实结果」的 id（completedIds 来自 pendingToolSaves 内存口径）；
      // 已有结果的工具不补「未产生结果」占位，避免把成功操作误标为未执行。
      const pendingIds = toolCalls
        .filter((tc) => tc.id != null && !completedIds.has(tc.id))
        .map((tc) => ({ toolCallId: tc.id as string, toolName: tc.function?.name ?? null }));
      if (pendingIds.length > 0) {
        try {
          await Promise.resolve(persistenceCallback.onSaveCancelPlaceholders(pendingIds, stoppedByUser));
          for (const { toolCallId, toolName } of pendingIds) {
            context.messages.push({
              role: 'tool',
              toolCallId,
              content: cancelPlaceholderText(toolName, stoppedByUser),
            });
          }
        } catch (e) {
          harnessLog('warn', `Agent loop cancel placeholder persist failed for session ${context.sessionId}: ${errorText(e)}`);
        }
      }
      return;
    }
    // 未预落库（或回调未装配新方法）：维持现状口径，ASSISTANT 轮整轮从内存移除。
    if (assistantMsg) context.messages.splice(context.messages.indexOf(assistantMsg), 1);
  }

  private async executeToolCalls(
    pendingCalls: ToolCall[],
    context: AgentExecutionContext,
    listener: AgentEventListener,
    pendingToolSaves: ToolMessageSave[],
    toolResults: Record<string, string>,
    cancelFlag: AtomicBoolean | null,
    noProgress: NoProgressGuard,
    subagentInputs: SubagentResultInputs,
  ): Promise<void> {
    const runOne = async (tc: ToolCall): Promise<ToolResult> => {
      const sessionId = context.sessionId;
      if (sessionId != null) {
        this.inFlightTools?.start(sessionId, {
          id: tc.id ?? '',
          name: tc.function?.name ?? '',
          arguments: tc.function?.arguments ?? '',
        });
      }
      try {
        // 1GB 发送（2026-11-25 R4）：本轮取消信号随工具调用下传，send_file 逐块检查
        const dispatch = () => this.dispatchTool(tc, context);
        return await ToolCancelContext.run(cancelFlag, () => ToolCallContext.run(tc.id, () =>
          tc.function?.name === 'wait_subagents' && tc.id ? subagentInputs.wait(tc.id, dispatch) : dispatch()));
      } finally {
        // 同步抛错 / 异步失败 / 正常返回都要注销，否则后台会一直挂着「执行中」卡片
        if (sessionId != null && tc.id) this.inFlightTools?.finish(sessionId, tc.id);
      }
    };

    if (pendingCalls.length === 1) {
      if (cancelFlag?.get()) return;
      const tc = pendingCalls[0];
      const result = await runOne(tc);
      const rawResult = result.content;
      this.observeTodoStateNotice(tc, rawResult, context);
      const toolSave = this.processToolResult(rawResult, tc, context, result.approvalMark);
      if (cancelFlag?.get()) return;
      // 摘要基于脱敏文本（P1-1）：评分/阈值只留在工具消息原文里，模型上下文仍读原文
      tc.summary = ToolResultSummarizer.summarize(
        tc.function?.name ?? '', tc.function?.arguments ?? '', maskCloudApprovalDenial(toolSave.content),
      ) ?? undefined;
      if (tc.id) toolResults[tc.id] = rawResult;
      context.addToolResult(tc.id!, toolSave.content);
      listener.onToolCallResult(tc.id!, rawResult, { ...toolResultMeta(result), resultTruncated: toolSave.resultTruncated });
      pendingToolSaves.push(toolSave);
      this.observeNoProgress(noProgress, tc, toolSave, context);
      return;
    }

    if (cancelFlag?.get()) return;
    const results = await Promise.all(pendingCalls.map((tc) => runOne(tc)));
    if (cancelFlag?.get()) return;
    for (let i = 0; i < pendingCalls.length; i++) {
      const tc = pendingCalls[i];
      const result = results[i];
      const rawResult = result.content;
      this.observeTodoStateNotice(tc, rawResult, context);
      const toolSave = this.processToolResult(rawResult, tc, context, result.approvalMark);
      tc.summary = ToolResultSummarizer.summarize(
        tc.function?.name ?? '', tc.function?.arguments ?? '', maskCloudApprovalDenial(toolSave.content),
      ) ?? undefined;
      if (tc.id) toolResults[tc.id] = rawResult;
      context.addToolResult(tc.id!, toolSave.content);
      listener.onToolCallResult(tc.id!, rawResult, { ...toolResultMeta(result), resultTruncated: toolSave.resultTruncated });
      pendingToolSaves.push(toolSave);
      this.observeNoProgress(noProgress, tc, toolSave, context);
    }
  }

  /** 把本轮每个已落库的工具结果交给无进展 guard（含图片附件，保证与历史重放同源）。 */
  private observeNoProgress(
    guard: NoProgressGuard,
    tc: ToolCall,
    toolSave: ToolMessageSave,
    context: AgentExecutionContext,
  ): void {
    guard.observeCall({
      toolName: tc.function?.name ?? '',
      argumentsJson: tc.function?.arguments ?? '',
      resultContent: toolSave.content,
      attachment: tc.id ? context.toolAttachments.get(tc.id) ?? null : null,
    });
  }

  /**
   * task_* 工具执行后重建台账 notice（技术方案 2026-11-25 §3.2.3 刷新点 2）。
   * 解析对象取 processToolResult 改写前的 rawResult 原始 JSON；解析成功（外层非 null）
   * 才赋值，且 notice 为 null 时同样赋值（台账删空 → 清空旧值，勿留幽灵台账）；
   * 解析失败 / 非 task 工具不赋值，保留旧值。并发时序注：同轮多个 task_* 并发执行，
   * 最后处理的调用未必对应最后一次 DB 操作，notice 可能落后一个操作，下一轮自愈。
   */
  private observeTodoStateNotice(tc: ToolCall, rawResult: string, context: AgentExecutionContext): void {
    const parsed = noticeFromTaskToolResult(tc.function?.name ?? '', rawResult);
    if (parsed != null) context.todoStateNotice = parsed.notice;
  }

  private processToolResult(
    rawResult: string, tc: ToolCall, context: AgentExecutionContext,
    approvalMark?: ToolApprovalMark | null,
  ): ToolMessageSave {
    const diffStripped = FileChangeDiffUtil.stripPrivateDiff(rawResult) ?? rawResult;
    const supportsVision = context.modelConfig?.supportsVision === true;
    const processed = ToolImageResultProcessor.process(diffStripped, supportsVision);
    if (processed.attachment && tc.id) {
      context.registerToolAttachment(tc.id, processed.attachment);
    }
    // 技术方案 5.6：嗅探结果 JSON 顶层 truncated===true（grep/glob/read_file 等口径统一），
    // 命中即落 metadataJson（历史回放）并带回布尔（实时事件走 meta 通道）。非 JSON 静默跳过。
    const resultTruncated = sniffResultTruncated(rawResult);
    return {
      toolCallId: tc.id!,
      content: processed.sanitizedContent ?? '',
      metadataJson: mergeResultTruncated(mergeApprovalMark(processed.metadataJson, approvalMark), resultTruncated),
      resultTruncated: resultTruncated || undefined,
    };
  }

  private async dispatchTool(tc: ToolCall, context: AgentExecutionContext): Promise<ToolResult> {
    const toolName = tc.function?.name ?? '';
    const argumentsJson = tc.function?.arguments ?? '';
    if (!this.isToolAllowed(toolName, context)) {
      return {
        callId: tc.id ?? '',
        status: 'error',
        content: `Tool execution failed: 工具 '${toolName}' 不在当前允许的工具集内，无法调用。`,
        errorMessage: 'tool not allowed',
      };
    }
    const result = await this.toolDispatcher.dispatchInvocation({
      callId: tc.id ?? '',
      toolName,
      argumentsJson,
      executionMode: context.executionMode ?? null,
      sessionId: context.sessionId ?? null,
      userId: context.userId ?? null,
      executionUserId: context.executionUserId ?? null,
      runtimeUserId: context.runtimeUserId ?? context.executionUserId ?? context.userId ?? null,
      // 容器键第二维（2026-11-07 复合容器方案 §5.6）：按轮快照，轮中切 Agent 不影响本轮路由
      agentId: context.agentId ?? null,
      workspace: context.workspace ?? null,
      permissionLevel: context.permissionLevel ?? null,
      modelConfig: context.modelConfig ?? null,
      sessionTools: context.tools ?? null,
      // LOCAL 一律构建快照（而非仅 PROXY 时）：dispatcher 每次从 DB 重读最新级别，
      // 用户执行中切换到 PROXY 时 context 里的级别可能是旧值
      contextSnapshot: context.executionMode === 'LOCAL' ? buildApprovalContextSnapshot(context.messages) : null,
      // 云端审批（2026-12-16）：CLOUD 模式才携带历史与拒绝键；LOCAL 分支内 gate 不运行，传了也多余
      recentCalls: context.executionMode === 'LOCAL'
        ? null
        : this.recentApprovalCallsFor(context, tc.id ?? ''),
      deniedApprovalKeys: context.executionMode === 'LOCAL' ? null : context.cloudDeniedApprovalKeys,
    });
    // 拒绝记录（精确短路）：本执行内同参重试不再评分。识别云端审批拒绝码（含黑名单
    // 拒绝——同码入集合无害：gate 里黑名单检查先于短路，重试仍返回黑名单错误）。
    if (context.executionMode !== 'LOCAL' && isCloudApprovalDenial(result.content)) {
      context.cloudDeniedApprovalKeys.add(`${toolName}\u0000${argumentsJson}`);
    }
    return result;
  }

  /**
   * 同会话最近 5 次需审批调用（懒构建一次；技术方案 §3.1）。
   * excludeIds 传整批待执行 + 当前调用 ID——整批 toolCalls 已先落 assistant 消息，
   * 不排除会自引用本批尚未执行的调用。
   */
  private recentApprovalCallsFor(context: AgentExecutionContext, currentCallId: string) {
    if (context.cloudApprovalRecentCache == null) {
      const excludeIds = new Set<string>((context.pendingToolCalls ?? []).map((c) => c.id ?? ''));
      if (currentCallId !== '') excludeIds.add(currentCallId);
      context.cloudApprovalRecentCache = collectRecentApprovalCalls(context.messages, excludeIds);
    }
    return context.cloudApprovalRecentCache;
  }

  private isToolAllowed(toolName: string, context: AgentExecutionContext): boolean {
    if (!context.tools) return true;
    return context.tools.some((t: Tool) => t.getName() === toolName);
  }

  private mergeToolCall(
    existing: ToolCall[],
    delta: ToolCall,
    listener: AgentEventListener | null,
    emittedEarlyStarts: Set<string>,
    provisionalIds: Set<string>,
  ): ToolCall | null {
    let merged = this.findMergeTarget(existing, delta, provisionalIds);
    if (merged) {
      // 首片无 id 时已合成 call-uuid。后续分片带回真实 id 后必须写回，
      // 否则只带 id、不带 index 的参数分片对不上，命令会被截断并拆成第二条调用。
      if (delta.id && merged.id !== delta.id) {
        const previousId = merged.id;
        merged.id = delta.id;
        if (previousId) {
          provisionalIds.delete(previousId);
          // 占位 id 若已下发过 start，把「已下发」记到真实 id 上，避免 onComplete 再开一张卡。
          if (emittedEarlyStarts.delete(previousId)) emittedEarlyStarts.add(delta.id);
        }
      }
      this.applyToolCallDelta(merged, delta);
    } else if (delta.id || delta.index != null) {
      // 无 id、仅 index 的分片（部分 OpenAI 兼容网关不回传 id）必须按新 tool call 追加，
      // 否则 findMergeTarget 按 index 落空且 push 分支要求 id，整段调用被静默丢弃。
      if (!delta.id) {
        // 追加时即合成稳定 id：派发、toolResults 簿记、TOOL 消息配对（normalizeChatMessages
        // 的 deferredTools）、serializeToolCall 全都要求 id 非空，缺 id 时第 2 轮起工具结果
        // 会被整体剥掉、严格网关还会因 tool_calls[].id 缺失 400。
        // 不能用 index 推导——同一 index 会在后续轮次复用，配对表会跨轮错并；随机 id 由本条
        // 调用持有终身，同 index 的后续分片经 findMergeTarget 归并到同一对象。
        // 真实 id 到达前记为 provisional：不下发 start，避免合成 id 在注册表里变成孤儿。
        delta.id = `call-${randomUUID()}`;
        provisionalIds.add(delta.id);
      }
      existing.push(delta);
      merged = delta;
    }
    // 占位 id 等到真实 id 写回（或流结束由 onComplete 用最终 id 下发）再通知监听器。
    if (merged?.id && merged.function?.name && !provisionalIds.has(merged.id) && !emittedEarlyStarts.has(merged.id)) {
      emittedEarlyStarts.add(merged.id);
      listener?.onToolCallStart(merged);
    }
    return merged ?? null;
  }

  private findMergeTarget(existing: ToolCall[], delta: ToolCall, provisionalIds: Set<string>): ToolCall | undefined {
    if (delta.id) {
      const byId = existing.find((tc) => tc.id === delta.id);
      if (byId) return byId;
      // 首片无 id 的调用已被合成 id 占位：后续分片带回真实 id 时按 index 归并，
      // 否则同一调用会被拆成两条 tool call 重复派发
      if (delta.index != null) {
        const byIndex = existing.find((tc) => tc.index === delta.index);
        if (byIndex) return byIndex;
      }
      // 真实 id 首片不带 index（部分网关的参数分片无 index 字段）：byId/byIndex 都落空时，
      // 恰有一条未写回真实 id 的占位调用，它就是归并目标——否则同一调用会被拆成两条
      // 重复派发（占位参数截断 + 无名尾巴），用户命令实际未被完整执行。
      // 多条占位时无法判定归属，保持旧行为。
      // 兜底仅限「不带 index」的分片：带 index 且 byIndex 落空 = 流式协议上的新调用，
      // 必须走 push 分支——并入占位会吞掉第二条调用并把第一条参数拼坏
      // （2026-11-22 逻辑 BUG 审查 BUG-1，docs/code-review/2026-11/2026-11-22-logic-bug-review-01.md）。
      if (delta.index == null) {
        const provisional = existing.filter((tc) => tc.id != null && provisionalIds.has(tc.id));
        if (provisional.length === 1) return provisional[0];
      }
      return undefined;
    }
    if (delta.index != null) {
      return existing.find((tc) => tc.index === delta.index) ?? existing[delta.index];
    }
    return existing.length > 0 ? existing[existing.length - 1] : undefined;
  }

  private applyToolCallDelta(target: ToolCall, delta: ToolCall): void {
    if (!target.function) target.function = { name: '', arguments: '' };
    if (!delta.function) return;
    if (delta.function.name) {
      // name 按规范一次性完整传输；部分网关会分片，此时只接受首个非空值，
      // 追加拼接会把 "read_" + "_file" 拼成 "read__file"
      if (!target.function.name) {
        target.function.name = delta.function.name;
      }
    }
    if (delta.function.arguments) {
      target.function.arguments = (target.function.arguments ?? '') + delta.function.arguments;
    }
  }
}

/** 把 AI 审批标记合并进工具消息 metadata（与图片附件等既有 key 共存），供持久化与前端徽标展示。 */
function mergeApprovalMark(metadataJson: string | null, approvalMark?: ToolApprovalMark | null): string | null {
  if (!approvalMark) return metadataJson;
  let root: Record<string, unknown> = {};
  if (metadataJson != null && metadataJson.trim() !== '') {
    try {
      const parsed = JSON.parse(metadataJson) as unknown;
      if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      // 既有 metadata 不是 JSON 对象时丢弃，审批标记优先保留
    }
  }
  root.approvalMark = approvalMark;
  return JSON.stringify(root);
}

/** 结果 JSON 可 parse 且顶层 `truncated === true` 判为后端截断；非 JSON / 缺字段返回 false。 */
function sniffResultTruncated(rawResult: string): boolean {
  try {
    const parsed = JSON.parse(rawResult) as unknown;
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).truncated === true;
  } catch {
    return false;
  }
}

/** 云端审批拒绝识别：结果 JSON 带 CLOUD_APPROVAL_DENIED_CODE 即命中（黑名单同码，但黑名单不经 Jev 且 gate 前置返回，同码入集合无副作用）。 */
function isCloudApprovalDenial(rawResult: string): boolean {
  try {
    const parsed = JSON.parse(rawResult) as unknown;
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).code === CLOUD_APPROVAL_DENIED_CODE;
  } catch {
    return false;
  }
}

/** 把截断标识并入工具消息 metadata（与 approvalMark / 图片附件等既有 key 共存），供历史回放展示徽标。 */
function mergeResultTruncated(metadataJson: string | null, truncated: boolean): string | null {
  if (!truncated) return metadataJson;
  let root: Record<string, unknown> = {};
  if (metadataJson != null && metadataJson.trim() !== '') {
    try {
      const parsed = JSON.parse(metadataJson) as unknown;
      if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      // 既有 metadata 非 JSON 对象时丢弃，截断标识优先保留
    }
  }
  root.resultTruncated = true;
  return JSON.stringify(root);
}
