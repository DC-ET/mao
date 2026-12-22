import type { ChatMessage, ChatRequest, ToolCall } from '../llm/chat-request.js';
import type { Message, SessionService } from '../deps.js';
import type { AgentExecutionContext } from './agent-execution-context.js';
import type { CompactionArchiveService } from './compaction-archive.service.js';
import { isRealUserMessage } from './compaction-service.js';
import { isMultimodalContentParts } from '../../common/multimodal-content.js';
import type { ContextManager } from './context-manager.js';
import { MessageHistoryNormalizer } from './message-history-normalizer.js';
import { PRIVATE_SUBAGENT_RESULT, sharedToolCalls } from './subagent-history.js';
import { PersistedChatMessage } from './persisted-chat-message.js';
import { ToolAttachmentLoader } from './tool-attachment-loader.js';
import { scanNoProgressNotices } from './no-progress-notice.js';
import { buildTodoStateNotice } from './todo-state-notice.js';
import type { SessionTodoMapper } from '../todo/session-todo.mapper.js';
import { harnessLog } from '../log.js';

export interface HistorySnapshot {
  snapshotMessageIds: number[];
  normalizedEntities: Message[];
  persistedMessages: PersistedChatMessage[];
}

export class SessionHistoryLoader {
  constructor(
    private readonly sessionService: SessionService,
    private readonly contextManager: ContextManager,
    private readonly compactionArchiveService: CompactionArchiveService,
    // 任务台账 notice 的查库依赖（技术方案 2026-11-25 §3.2.3）。可选依赖：缺省时
    // applyHistory 不重建 notice（保持 null），既有测试一行不用改——与 PromptEngine 的
    // workspaceRulesSnapshot 可选注入先例同款处理。
    private readonly sessionTodoMapper: SessionTodoMapper | null = null,
  ) {}

  async loadHistoryAfterBoundary(sessionId: number, boundary: number): Promise<HistorySnapshot> {
    const rawMessages = await this.sessionService.getMessagesAfterId(sessionId, boundary);
    // 快照 id 必须与持久化消息同源。孤儿 TOOL 会被归一化丢掉；若仍把原始 id 放进快照，
    // isCompletePhysicalPrefix 会因缺 id 永远拒绝压缩，边界推不过这条孤儿。
    // 完成卡只供 UI 展示，即使没有可领取结果（HELD / 其他主体 / 分批领取）也不能当作助手历史。
    // 在归一化前剔除：模型、压缩边界快照和可回读归档共用同一集合，子代理结果只能经账本领取。
    const normalized = MessageHistoryNormalizer.normalizeEntities(
      rawMessages.filter((m) => !isBackgroundCompletionCard(m)), parseToolCallsJson);
    const ids = new Set<string>();
    const shared = normalized.map(m => {
      if (m.role !== 'ASSISTANT' || !m.toolCalls) return m;
      const calls = parseToolCallsJson(m.toolCalls);
      const safe = sharedToolCalls(calls, ids);
      return safe === calls ? m : { ...m, toolCalls: JSON.stringify(safe), thinkingContent: null, metadata: null };
    }).map(m => m.role === 'TOOL' && m.toolCallId && ids.has(m.toolCallId)
      ? { ...m, content: PRIVATE_SUBAGENT_RESULT, metadata: null, thinkingContent: null } : m);
    const snapshotMessageIds = shared.map((m) => m.id!);
    const persistedMessages = shared.map((message, i) => new PersistedChatMessage(
      message.id!,
      // 存量消息的原文仅用于边界 CAS，不进入模型或可回读归档。
      normalized[i].content ?? '',
      this.toChatMessage(message),
    ));
    return { snapshotMessageIds, normalizedEntities: shared, persistedMessages };
  }

  async applyHistory(
    context: AgentExecutionContext, summary: string | null | undefined, history: HistorySnapshot,
  ): Promise<void> {
    const incremental = MessageHistoryNormalizer.normalizeChatMessages(
      history.persistedMessages.map((p) => p.chatMessage),
    );
    // D6（技术方案 2026-11-04 §5.7）：归档目录保持会话归属；非归属身份执行时不注入回读提示，
    // 否则模型会去读一个当前身份不可达的路径（误导 > 收益）。
    const sameIdentity = (context.runtimeUserId ?? context.userId ?? null) === (context.userId ?? null);
    const archiveHint = sameIdentity
      ? this.compactionArchiveService.buildArchiveHint(context.executionMode, context.userId, context.sessionId)
      : null;
    const latestUserMessage = await this.resolveLatestUserMessage(context, summary, incremental);
    // 跨压缩边界的日期参照（技术方案 2026-10-12 §5.2）：窗口内第一条用户消息的「上一条
    // 用户消息」日期，让跨天提示能判出「边界前的会话与边界后的首条消息日期不同」。
    // 窗口内无用户消息（首轮 / 边界已跨过全部用户消息）时为 null，由 sessionBaseYmd 兜底比较。
    context.previousUserYmdBefore = await this.resolvePreviousUserYmdBefore(context, history);
    context.messages.length = 0;
    context.messages.push(...this.contextManager.prependSessionSummary(
      summary, incremental, archiveHint, latestUserMessage));
    if (context.ephemeralSystemMessages.length > 0) {
      context.messages.push(...context.ephemeralSystemMessages);
    }
    context.sessionSummary = summary;
    context.toolAttachments.clear();
    for (const [k, v] of Object.entries(ToolAttachmentLoader.loadAllFromMessages(history.normalizedEntities))) {
      context.toolAttachments.set(k, v);
    }
    // 无进展提醒（技术方案 2026-10-21 §4.4.1）：消息与附件都就绪后重算渲染锚点与尾部状态。
    // 必须清空旧值——压缩会重写窗口，沿用上一窗口的提醒会与重放结果分叉。
    const noProgress = scanNoProgressNotices(context.messages, context.toolAttachments);
    context.noProgressNotices = noProgress.notices;
    context.noProgressTail = noProgress.tail;
    context.noProgressEpoch += 1;
    // 任务台账 notice（技术方案 2026-11-25 §3.2.3 刷新点 1）：本函数同时被执行开始
    // （harness-service）与压缩重载（session-compaction-orchestrator）调用，一个钩子覆盖
    // 两条路径。以 DB 为权威重建；查库失败降级为 null 不阻断（与 resolvePreviousUserYmdBefore
    // 同构容错）——这是提示增强，不能因 DB 抖动打挂 buildContext 与压缩重载。
    context.todoStateNotice = await this.resolveTodoStateNotice(context);
  }

  private async resolveTodoStateNotice(context: AgentExecutionContext): Promise<string | null> {
    if (context.sessionId == null || this.sessionTodoMapper == null) return null;
    try {
      return buildTodoStateNotice(await this.sessionTodoMapper.listBySession(context.sessionId));
    } catch (e) {
      harnessLog('warn',
        `Failed to rebuild todo state notice for session ${context.sessionId}: ${(e as Error).message}`);
      return null;
    }
  }

  private async resolveLatestUserMessage(
    context: AgentExecutionContext,
    summary: string | null | undefined,
    incremental: ChatMessage[],
  ): Promise<ChatMessage | null> {
    if (summary == null || summary.trim() === '') return null;
    if (incremental.some(isRealUserMessage)) return null;
    if (context.sessionId == null || this.sessionService.getLastUserMessage == null) return null;
    const last = await this.sessionService.getLastUserMessage(context.sessionId);
    if (last == null) return null;
    const message = this.toChatMessage(last);
    return isRealUserMessage(message) ? message : null;
  }

  /**
   * 窗口内第一条用户消息之前最近的一条现存用户消息日期（技术方案 2026-10-12 §5.2）。
   * 取 normalizedEntities 里第一条 USER 的 id：normalizeChatMessages 可能丢弃孤儿 TOOL，
   * 但 USER 的 id 顺序不变，用它做上界最稳妥。
   * 查询失败只降级为 null（回落 sessionBaseYmd 比较）：这是提示增强，不能因 DB 抖动
   * 打挂 buildContext 与压缩重载（与 harness-service.resolveSessionBaseYmd 同构容错）。
   */
  private async resolvePreviousUserYmdBefore(
    context: AgentExecutionContext,
    history: HistorySnapshot,
  ): Promise<string | null> {
    if (context.sessionId == null || this.sessionService.getPreviousUserStamp == null) return null;
    const firstUser = history.normalizedEntities.find((m) => m.role?.toUpperCase() === 'USER' && m.id != null);
    if (firstUser?.id == null) return null;
    let previous: Pick<Message, 'id' | 'createdAt'> | null = null;
    try {
      previous = await this.sessionService.getPreviousUserStamp(context.sessionId, firstUser.id);
    } catch (e) {
      harnessLog('warn',
        `Failed to resolve previous user stamp for session ${context.sessionId}: ${(e as Error).message}`);
      return null;
    }
    const ymd = previous?.createdAt ? String(previous.createdAt).slice(0, 10) : '';
    return ymd.length === 10 ? ymd : null;
  }

  toChatMessage(message: Message): ChatMessage {
    const msg: ChatMessage = {
      role: message.role?.toLowerCase(),
      content: parseContent(message.content),
    };
    if (message.toolCallId) msg.toolCallId = message.toolCallId;
    // 发送日期随历史消息下发（技术方案 2026-10-12 §5.2）：仅用于提示词渲染的
    // `<date-change>` 跨天提示比较，不写入任何协议请求体（ChatMessage.senderYmd 注释约定）。
    // created_at 是写入端墙钟字符串，直接截取前 10 位与写入端同口径，不引入二次时区偏移。
    if (message.createdAt) {
      const ymd = String(message.createdAt).slice(0, 10);
      if (ymd.length === 10) msg.senderYmd = ymd;
    }
    if (message.toolCalls) {
      try {
        msg.toolCalls = parseToolCallsJson(message.toolCalls);
      } catch (e) {
        harnessLog('warn', `Failed to parse tool_calls for message ${message.id}`, e);
      }
    }
    // DeepSeek thinking 模式要求带 tools 的多轮请求回传历史 assistant 的 reasoning_content，
    // 崩溃恢复 / compaction 重载历史时需从持久化的 thinking_content 还原，否则后续请求 400。
    if (message.thinkingContent) msg.reasoningContent = message.thinkingContent;
    return msg;
  }
}

function isBackgroundCompletionCard(message: Message): boolean {
  if (message.role?.toUpperCase() !== 'ASSISTANT' || !message.metadata) return false;
  try {
    return JSON.parse(message.metadata)?.backgroundSubagentCompletion != null;
  } catch {
    // 损坏的展示卡元数据也不能让其正文进入模型。
    return message.metadata.includes('backgroundSubagentCompletion');
  }
}

export function parseToolCallsJson(json: string): ToolCall[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed as ToolCall[] : [];
  } catch {
    return [];
  }
}

function parseContent(raw: string | null | undefined): unknown {
  if (raw == null) return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      // 只有每个元素都是含 type 的多模态 content part 才按数组解析；
      // 用户发送的纯文本 JSON 数组（如 [1,2,3]、["a","b"]、[]）在 DB 中与多模态数组无法区分，
      // 若不校验结构会被误当作 content part 数组发给 LLM，产生 400 或内容损毁。
      if (isMultimodalContentParts(parsed)) return parsed;
      return raw;
    } catch {
      return raw;
    }
  }
  return raw;
}

