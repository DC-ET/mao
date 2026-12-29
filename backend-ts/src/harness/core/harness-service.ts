import { randomUUID } from 'node:crypto';
import { nowSql } from '../../common/datetime.js';
import { hasText } from '../../common/case.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { harnessLog } from '../log.js';
import { isPageWriteTool } from '../page-tool-kinds.js';
import { boolish, llmModelToConfig, wsEvent } from '../deps.js';
import type {
  Agent, AgentMapper, AgentExperienceService, FileChange, FileChangeMapper, LlmModel, LlmModelMapper,
  Message, Session, SessionActivityHeartbeat, SessionCompaction, SessionCompactionEvent,
  SessionCompactionService, SessionMapper, SessionService, StreamingWsRegistry, TaskTerminalService,
  ActivityService,
} from '../deps.js';
import type { AgentEventListener } from './agent-event-listener.js';
import { AgentLoop, type MessagePersistenceCallback, type ToolMessageSave, cancelPlaceholderText } from './agent-loop.js';
import { PRIVATE_SUBAGENT_RESULT } from './subagent-history.js';

/**
 * 恢复续跑中断告知文案（技术方案 2026-12-19 §4.2-4）：条件式表述（不断言「是服务中断」），
 * 因为接入点 runRecovery 同时收口批量失败恢复（管理员手动重试）与子代理父会话恢复。
 */
export const INTERRUPT_RESUME_NOTICE = [
  '系统提示：本次执行是一次恢复续跑，此前同一任务可能经历过执行中断（服务重启、排空或失败后重试）。',
  '历史中若出现「没有对应输出」的工具调用占位，说明该调用在结果保存前被打断，实际执行状态未知；',
  '此前发起的 shell 会话与后台任务均已失效，无法续读其输出。',
  '对重启服务、部署、发送消息、写入数据等非幂等操作，必须先核实当前实际状态',
  '（进程是否已在运行、数据是否已写入、消息是否已发出），再决定是否重试；禁止仅凭任务目标直接重发。',
].join('');
import type { Db } from '../../db/db.js';
import { AgentExecutionContext } from './agent-execution-context.js';
import { CompactionConfig } from './compaction-config.js';
import type { EnvironmentInfoProvider } from './environment-info-provider.js';
import type { ChannelGroupTitleLookup } from './channel-group-title.js';
import type { LocalAgentsMdRegistry } from './local-agents-md-registry.js';
import type { PromptEngine } from './prompt-engine.js';
import type { SessionHistoryLoader } from './session-history-loader.js';
import type { SessionCompactionOrchestrator } from './session-compaction-orchestrator.js';
import { CompactionCancelledException, CompactionContextOverflowException, CompactionPayloadOverflowException } from './compaction-service.js';
import { CompactionStateReloadException } from './session-compaction-orchestrator.js';
import { resolveRuntimeUserId } from './runtime-identity.js';
import type { ActiveContextCalculator } from './active-context-calculator.js';
import type { ToolRegistry } from '../tool/tool-registry.js';
import type { Tool } from '../tool/tool.js';
import { isWeixinChannelTool } from '../tool/weixin-channel-tool.js';
import { isDingtalkChannelSession, isDingtalkChannelTool } from '../tool/dingtalk-channel-tool.js';
import { isFeishuChannelSession, isFeishuChannelTool } from '../tool/feishu-channel-tool.js';
import { FileChangeDiffUtil } from '../tool/file-change-diff-util.js';
import type { SkillLoader } from '../skill/skill-loader.js';
import type { SkillSyncService } from '../skill/skill-sync-service.js';
import type { LocalSkillRegistry } from '../skill/local-skill-registry.js';
import type { LocalSkillRef, SkillDocument } from '../skill/skill-document.js';
import type { McpClientManager } from '../mcp/mcp-client-manager.js';
import type { McpSyncService } from '../mcp/local/mcp-sync-service.js';
import { McpToolAdapter } from '../mcp/mcp-tool-adapter.js';
import type { McpLoadModeResolver } from '../mcp/workingset/mcp-load-mode.js';
import { buildMcpWorkingSet, type McpWorkingSet } from '../mcp/workingset/mcp-working-set.js';
import type { McpConnectionError, McpServer, McpToolRef } from '../mcp/entity/mcp-server.js';
import { HTTP_TOOL_NAMES } from '../tool/tool-registry.js';
import {
  FEATURED_TOOL_NAMES,
  parseFeaturedTools,
  resolveFeaturedToolNames,
  type FeaturedToolModelLookup,
} from '../tool/featured-tools.js';
import { REPORT_ISSUE_TOOL_NAME } from '../tool/user-hidden-tools.js';
import { buildCustomHttpToolCatalog } from './custom-http-tools-catalog.js';
import type { HttpTool } from '../../http-tool/types.js';
import { WEIXIN_PROJECT_KEY } from '../../domain/types.js';
import { shanghaiYmd } from '../../common/json.js';
import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import type { ChatRequest, ChatUsage, ToolCall } from '../llm/chat-request.js';
import type { MemoryHint } from '../../memory/types.js';

const ASK_USER_QUESTIONS = 'ask_user_questions';
/** 工作集模式的两个内置入口工具：只在该模式注入，全量模式不出现。 */
const MCP_WORKING_SET_TOOL_NAMES = new Set(['mcp_call', 'mcp_describe']);
/** 自定义 HTTP 工具入口：默认工具集中先剔除，仅当用户有启用工具时按会话推入（§5.4）。 */
const HTTP_TOOL_ENTRY_NAMES = new Set<string>(HTTP_TOOL_NAMES);

/** 自定义 HTTP 工具装配依赖（HttpToolService 满足；未注入时零查库、零行为差异）。 */
export interface CustomHttpToolAssemblyPort {
  listEnabledForAgent(agent: Pick<Agent, 'httpToolIds'>): Promise<HttpTool[]>;
}

export class HarnessService {
  constructor(
    private readonly agentLoop: AgentLoop,
    private readonly toolRegistry: ToolRegistry,
    private readonly skillLoader: SkillLoader,
    private readonly skillSyncService: SkillSyncService,
    private readonly localSkillRegistry: LocalSkillRegistry,
    private readonly localAgentsMdRegistry: LocalAgentsMdRegistry,
    private readonly sessionMapper: SessionMapper,
    private readonly agentMapper: AgentMapper,
    private readonly experienceService: AgentExperienceService,
    private readonly llmModelMapper: LlmModelMapper,
    private readonly fileChangeMapper: FileChangeMapper,
    private readonly sessionService: SessionService,
    private readonly sessionCompactionService: SessionCompactionService,
    private readonly sessionHistoryLoader: SessionHistoryLoader,
    private readonly sessionCompactionOrchestrator: SessionCompactionOrchestrator,
    private readonly promptEngine: PromptEngine,
    private readonly activeContextCalculator: ActiveContextCalculator,
    private readonly compactionConfig: CompactionConfig,
    private readonly environmentInfoProvider: EnvironmentInfoProvider,
    private readonly db?: Db | null,
    private readonly mcpClientManager?: McpClientManager | null,
    private readonly mcpSyncService?: McpSyncService | null,
    private readonly embedSessionLookup?: {
      isEmbedSession(sessionId: number): boolean;
      /** embed 会话且连接声明了页面能力（缺省开启）；工具过滤的唯一口径，见 filterPageTools 调用点。 */
      isEmbedPageSession?(sessionId: number): boolean;
    } | null,
    private readonly memoryInjection?: { listForInjection(userId: number, projectKey: string | null, workspace: string | null): Promise<MemoryHint[]> } | null,
    /** MCP 加载模式解析（工作集 / 全量）。未注入时维持全量注入，行为与改造前一致。 */
    private readonly mcpLoadModeResolver?: McpLoadModeResolver | null,
    /**
     * 自定义 HTTP 工具装配（技术方案 2026-10-19 §5.4）。未注入时维持改造前行为：
     * 入口工具已在默认工具集中被剔除，任何会话都看不到 http_describe / http_call。
     */
    private readonly httpToolService?: CustomHttpToolAssemblyPort | null,
    /**
     * 团队经验库挂载兜底（技术方案 2026-10-24 §3.3）：buildContext 每轮幂等补挂，
     * 覆盖升级前存量 CLOUD 会话（有路标无链接，Agent 首写会建出真实目录）。
     * 未注入时不补挂，行为与仅会话创建时挂载一致。
     */
    private readonly experienceMount?: { syncForSession(workspace: string, agentId: number, enabled: boolean, refreshIndex?: boolean): void } | null,
    /**
     * 运行身份开关（技术方案 2026-11-04 §5.10）：execution=执行期资源跟随本次发言者（默认）；
     * owner=跟随会话归属（应急回退）。唯一分叉点，仅影响 buildContext 的 runtimeUserId 计算。
     */
    private readonly runtimeIdentityMode: 'execution' | 'owner' = 'execution',
    /**
     * 特色工具模型可用性查询（技术方案 2026-11-27 §5.2）：Agent 配置 ∩ 模型可用性决定
     * 是否把 generate_image / edit_image / text_to_speech 留在 context.tools。
     * 未注入（精简装配 / 单测）时跳过过滤，保持改造前行为。
     */
    private readonly featuredToolModels?: FeaturedToolModelLookup | null,
    /**
     * report_issue 全局开关读取（技术方案 2026-11-27 §3.3）：与 agent.report_issue_enabled AND。
     * 每轮直读、不缓存——admin 改完下一轮会话即生效。未注入（精简装配/单测）时视为开启，
     * 工具是否可用完全由注册与否（agentReportSink 条件注册）决定。
     */
    private readonly agentReportSwitch?: { agentReportEnabled(): Promise<boolean> } | null,
    /**
     * 执行进展播报配置读取（技术方案 2026-11-30 §3.4）：buildContext 时一次读齐四键，
     * 与 agentReportEnabled 同为「admin 改完下一轮会话生效」范式；返回 null = 全局关闭
     * （读取侧已做 fail-open）。未注入（精简装配 / 单测）时机制整体关闭
     * （context.progressNote=null），行为与改造前一致。
     */
    private readonly progressNoteSettings?: { loadProgressNoteConfig(): Promise<{ silentRounds: number; cooldownRounds: number; maxPerExecution: number } | null> } | null,
    /** 用户级 Agent 模型偏好解析（技术方案 2026-12-15）：未注入时跳过，行为与改造前一致。 */
    private readonly userAgentModelPreference?: {
      resolveForUser(userId: number | null | undefined, agentId: number | null | undefined): Promise<number | null>;
    } | null,
    /**
     * 会话级长期记忆快照（前缀缓存稳定化）：把首次注入的记忆在会话维度冻结，
     * 同一会话内自动抽取 / 用户编辑记忆不再改写 system prompt 的「长期记忆」节。
     * 未注入（精简装配 / 单测）时维持改造前行为：每轮实时查库。
     */
    private readonly memorySnapshot?: {
      resolve(
        sessionId: number,
        identity: { userId: number; projectKey: string | null },
        load: () => Promise<MemoryHint[]>,
      ): Promise<MemoryHint[]>;
    } | null,
    /**
     * 通道群聊名称查询（工作区 → 群名称）：buildContext 解析群名称写入 context.channelGroupTitle，
     * PromptEngine 在「工作环境」节消费。未注入（精简装配 / 单测）时不注入群名称。
     */
    private readonly channelGroupTitle?: ChannelGroupTitleLookup | null,
  ) {}

  /**
   * report_issue 两级开关（2026-11-27 §3.3）：全局 settings 键 AND agent.report_issue_enabled。
   * 未注册（精简装配未注入 agentReportSink）时零开销直返；开关读取失败 fail-open 记 warn
   * （上报是带外运维信号，读库抖动不该打断会话，也不能让一次抖动永久关停上报）。
   */
  private async filterReportIssueTool(tools: Tool[], agent: Agent, sessionId: number): Promise<Tool[]> {
    if (!tools.some((t) => t.getName() === REPORT_ISSUE_TOOL_NAME)) return tools;
    let globallyEnabled = true;
    if (this.agentReportSwitch != null) {
      try {
        globallyEnabled = await this.agentReportSwitch.agentReportEnabled();
      } catch (e) {
        harnessLog('warn', `[agent-report] 全局开关读取失败，按开启处理（session=${sessionId}）: ${(e as Error).message}`);
      }
    }
    if (globallyEnabled && agent.reportIssueEnabled !== 0) return tools;
    return tools.filter((t) => t.getName() !== REPORT_ISSUE_TOOL_NAME);
  }

  /** 运行身份（技术方案 2026-11-04 §5.2）：execution 下为本次发言者，owner 下为会话归属。 */
  private runtimeUserFor(session: Session, executionUserId?: number | null): number | null {
    return resolveRuntimeUserId(session, executionUserId, this.runtimeIdentityMode);
  }

  /** 运行身份落库（§5.2）：失败仅告警不阻断本轮；身份以内存值为准。 */
  private async persistRuntimeUser(sessionId: number, runtimeUserId: number | null): Promise<void> {
    if (runtimeUserId == null) return;
    const touch = this.sessionService.touchRuntimeUser;
    if (touch == null) return;
    try {
      await touch.call(this.sessionService, sessionId, runtimeUserId);
    } catch (e) {
      harnessLog('warn', `touchRuntimeUser failed for session ${sessionId}: ${(e as Error).message}`);
    }
  }

  /** 身份段显示名（best-effort 主键查询；db 不可用/查询失败返回 null，不阻断构建）。 */
  private async resolveUserDisplayName(userId: number | null): Promise<string | null> {
    if (userId == null || this.db == null) return null;
    try {
      const row = await this.db.queryOne<{ displayName: string | null }>(
        'SELECT display_name FROM `user` WHERE id = ?', [userId]);
      return row?.displayName ?? null;
    } catch {
      return null;
    }
  }

  prepareMessage(_sessionId: number, _userContent: unknown): string {
    return randomUUID();
  }

  async executeFromEvent(
    sessionId: number, _eventId: string, listener: AgentEventListener, cancelFlag?: AtomicBoolean | null,
    executionUserId?: number | null,
  ): Promise<void> {
    await this.execute(sessionId, null, listener, cancelFlag, executionUserId ?? null);
  }

  async execute(
    sessionId: number, _userContent: string | null, listener: AgentEventListener, cancelFlag?: AtomicBoolean | null,
    executionUserId?: number | null,
    /** 恢复续跑标志（技术方案 2026-12-19 §4.2-3）：true 时首轮请求注入中断告知。 */
    opts?: { resumedAfterInterrupt?: boolean },
  ): Promise<void> {
    // 运行身份由 buildContext 计算并落库（技术方案 2026-11-04 §5.2）：把本次发言者透传进去，
    // 先落身份再同步技能/构建，崩溃恢复窗口最小。
    const context = await this.buildContext(sessionId, listener, cancelFlag, false, executionUserId ?? null);
    if (executionUserId != null) context.executionUserId = executionUserId;
    if (opts?.resumedAfterInterrupt === true) {
      context.interruptionNotice = INTERRUPT_RESUME_NOTICE;
    }
    const persistenceCallback = this.createPersistenceCallback(sessionId, context);
    try {
      await this.agentLoop.execute(context, listener, persistenceCallback);
    } finally {
      if (cancelFlag != null) this.agentLoop.removeCancelFlag(sessionId);
    }
  }

  createPersistenceCallback(targetSessionId: number, context: AgentExecutionContext): MessagePersistenceCallback {
    return {
      onSaveAssistantMessage: (
        content: string | null | undefined,
        thinkingContent: string | null | undefined,
        toolCalls: ToolCall[] | null | undefined,
        toolResultsOrUsage?: Record<string, string> | ChatUsage,
        usage?: ChatUsage,
      ) => {
        return this.persistAssistant(targetSessionId, context, content, thinkingContent, toolCalls, toolResultsOrUsage, usage);
      },
      onSaveToolMessage: (toolCallId: string, content: string, metadataJson?: string | null) => {
        return this.sessionService.saveMessage(targetSessionId, 'TOOL', content, null, toolCallId, null, 0, null, metadataJson).then(() => undefined);
      },
      onSaveToolRound: this.db ? (
        content, thinkingContent, toolCalls, toolMessages, toolResults, usage,
      ) => this.persistToolRound(
        targetSessionId, context, content, thinkingContent, toolCalls, toolMessages, toolResults, usage,
      ) : undefined,
      // 两段式落库（技术方案 2026-12-19 §3.2.2）：事务①先落 ASSISTANT，事务②幂等 upsert TOOL
      // 并回写带 summary 的 toolCalls JSON。事务①失败（返回 null）时 loop 自动降级走 onSaveToolRound。
      onSaveAssistantRound: this.db && this.sessionService.saveAssistantRound ? (
        content, thinkingContent, toolCalls, usage,
      ) => this.persistAssistantRound(
        targetSessionId, context, content, thinkingContent, toolCalls, usage,
      ) : undefined,
      onSaveToolResults: this.db && this.sessionService.upsertToolResult ? (
        assistantId, toolCalls, toolMessages, toolResults, privateIds,
      ) => this.persistToolResults(
        targetSessionId, context, assistantId, toolCalls, toolMessages, toolResults, privateIds,
      ) : undefined,
      // db 门控与另外两个回调一致：db 为 null（无库装配）时事务①不会成功、assistantRoundId 恒 null，
      // loop 也不会调到本回调；这里再显式收窄，避免无库环境误装配。
      onSaveCancelPlaceholders: this.db && this.sessionService.saveCancelPlaceholders ? (
        toolCallIds, stoppedByUser,
      ) => this.persistCancelPlaceholders(targetSessionId, toolCallIds, stoppedByUser) : undefined,
    };
  }

  private async persistAssistant(
    targetSessionId: number,
    context: AgentExecutionContext,
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[] | null | undefined,
    toolResultsOrUsage?: Record<string, string> | ChatUsage,
    usage?: ChatUsage,
  ): Promise<void> {
    let toolResults: Record<string, string> = {};
    let resolvedUsage: ChatUsage | undefined = usage;
    if (toolResultsOrUsage && typeof toolResultsOrUsage === 'object' && 'promptTokens' in toolResultsOrUsage) {
      resolvedUsage = toolResultsOrUsage as ChatUsage;
    } else if (toolResultsOrUsage && typeof toolResultsOrUsage === 'object') {
      toolResults = toolResultsOrUsage as Record<string, string>;
    }
    let toolCallsJson: string | null = null;
    if (toolCalls && toolCalls.length > 0) {
      // 自产普通对象（LLM JSON.parse 产物，无环），stringify 不会抛
      toolCallsJson = JSON.stringify(toolCalls);
    }
    const tokenCount = resolvedUsage?.totalTokens ?? 0;
    const modelId = context.modelConfig?.id ?? null;
    const savedMsg = toolCallsJson == null && this.db
      ? await this.persistFinalAssistant(targetSessionId, content, thinkingContent, tokenCount, modelId)
      : await this.sessionService.saveMessage(
        targetSessionId, 'ASSISTANT', content ?? null, thinkingContent, null, toolCallsJson, tokenCount, modelId);
    if (toolCalls && toolCalls.length > 0 && Object.keys(toolResults).length > 0) {
      await this.saveFileChanges(savedMsg.id!, targetSessionId, toolCalls, toolResults);
    }
  }

  private async persistFinalAssistant(
    targetSessionId: number,
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    tokenCount: number,
    modelId: number | null,
  ): Promise<{ id?: number }> {
    if (!this.db) throw new Error('Database is required for final assistant persistence');
    return this.db.transaction(async (tx) => {
      const id = await tx.insert('message', {
        sessionId: targetSessionId,
        role: 'ASSISTANT',
        content: content ?? null,
        thinkingContent: thinkingContent ?? null,
        toolCallId: null,
        toolCalls: null,
        tokenCount,
        modelId,
        metadata: null,
        sourceSessionId: null,
        deleted: 0,
      });
      await tx.execute(
        `UPDATE subagent_execution SET final_message_id = ?
         WHERE child_session_id = ? AND status IN ('RUNNING', 'RECOVERING')
         ORDER BY id DESC LIMIT 1`,
        [id, targetSessionId],
      );
      await tx.execute('UPDATE session SET updated_at = ? WHERE id = ?', [nowSql(), targetSessionId]);
      return { id };
    });
  }

  /**
   * 两段式·事务①（技术方案 2026-12-19 §3.2.2-1）：工具执行前仅 insert ASSISTANT(toolCalls) 行。
   * 此刻 toolCalls 无 summary；异常向上抛给 loop（loop 降级并继续执行），本方法不吞错。
   */
  private async persistAssistantRound(
    targetSessionId: number,
    context: AgentExecutionContext,
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[],
    usage?: ChatUsage,
  ): Promise<number> {
    const toolCallsJson = JSON.stringify(toolCalls);
    return this.sessionService.saveAssistantRound!(
      targetSessionId, content ?? null, thinkingContent ?? null, toolCallsJson,
      usage?.totalTokens ?? 0, context.modelConfig?.id ?? null,
    );
  }

  /**
   * 两段式·事务②（技术方案 2026-12-19 §3.2.2-1/2）：回写带 summary 的 toolCalls JSON +
   * 幂等 upsert 全部 TOOL 行 + subagent DELIVERED 标记 + file changes。TOOL 逐条独立写入，
   * 同 toolCallId 已有行（占位符/压缩重载竞态残留）则 UPDATE 覆盖，防双行。
   *
   * 原子性说明（评审 2026-12-19 P1-3）：与旧 persistToolRound 的单 db.transaction 不同，
   * 这里是逐条自动提交（updateAssistantToolCalls → upsertToolResult 循环 → markSubagentDelivered），
   * 不再持有行锁/FOR UPDATE。刻意接受以换取 upsert 幂等与压缩重载竞态下的覆盖语义。部分失败
   * （某条 upsert/DELIVERED 抛错）会使 execute reject、会话 FAILED，但可自愈：恢复执行前
   * runRecovery 统一 cleanupIncompleteTail 给缺的 TOOL 补占位、已有行 foundIds 命中跳过，
   * PENDING subagent 由 subagent-recovery-coordinator 重投（DELIVERED 的 CAS UPDATE
   * `WHERE delivery_status='PENDING'` 保证不双投）；saveFileChanges 本就在旧事务外，非本次回归。
   */
  private async persistToolResults(
    targetSessionId: number,
    context: AgentExecutionContext,
    assistantId: number,
    toolCalls: ToolCall[],
    toolMessages: ToolMessageSave[],
    toolResults: Record<string, string>,
    privateIds: Set<string>,
  ): Promise<void> {
    const toolCallsJson = JSON.stringify(toolCalls);
    await this.sessionService.updateAssistantToolCalls!(targetSessionId, assistantId, toolCallsJson);
    const toolCallIds = toolCalls.map((call) => call.id).filter((id): id is string => Boolean(id));
    const toolMessageIds = new Map<string, number>();
    for (const tool of toolMessages) {
      const content = privateIds.has(tool.toolCallId) ? PRIVATE_SUBAGENT_RESULT : tool.content;
      const metadata = privateIds.has(tool.toolCallId) ? null : tool.metadataJson;
      const id = await this.sessionService.upsertToolResult!(targetSessionId, tool.toolCallId, content, metadata);
      toolMessageIds.set(tool.toolCallId, id);
    }
    await this.markSubagentDelivered(targetSessionId, assistantId, toolCallIds, toolMessageIds);
    if (Object.keys(toolResults).length > 0) {
      await this.saveFileChanges(assistantId, targetSessionId, toolCalls, toolResults);
    }
  }

  /** subagent 结果账本 PENDING→DELIVERED（自 persistToolRound 搬移，事务②内执行）。 */
  private async markSubagentDelivered(
    targetSessionId: number,
    assistantId: number,
    toolCallIds: string[],
    toolMessageIds: Map<string, number>,
  ): Promise<void> {
    if (!this.db || toolCallIds.length === 0) return;
    const placeholders = toolCallIds.map(() => '?').join(',');
    const rows = await this.db.query<{ id: number; parentToolCallId: string }>(
      `SELECT id, parent_tool_call_id FROM subagent_execution
       WHERE parent_session_id = ? AND delivery_status = 'PENDING'
         AND invocation_type = 'DELEGATE'
         AND parent_tool_call_id IN (${placeholders})`,
      [targetSessionId, ...toolCallIds],
    );
    const now = nowSql();
    for (const execution of rows) {
      const toolMessageId = toolMessageIds.get(execution.parentToolCallId);
      if (toolMessageId == null) continue;
      await this.db.execute(
        `UPDATE subagent_execution SET delivery_status = 'DELIVERED',
         parent_result_delivered_at = ?, parent_assistant_message_id = ?, parent_tool_message_id = ?
         WHERE id = ? AND delivery_status = 'PENDING' AND invocation_type = 'DELEGATE'`,
        [now, assistantId, toolMessageId, execution.id],
      );
    }
    await this.db.execute('UPDATE session SET updated_at = ? WHERE id = ?', [nowSql(), targetSessionId]);
  }

  /** 取消占位补写（技术方案 2026-12-19 §3.2.1-4）：文案与 agent-loop 取消分支同源两档。 */
  private async persistCancelPlaceholders(
    targetSessionId: number,
    toolCallIds: Array<{ toolCallId: string; toolName: string | null }>,
    stoppedByUser: boolean,
  ): Promise<void> {
    await this.sessionService.saveCancelPlaceholders!(
      targetSessionId,
      toolCallIds.map((item) => item.toolCallId),
      stoppedByUser,
      (id) => cancelPlaceholderText(
        toolCallIds.find((item) => item.toolCallId === id)?.toolName ?? null,
        stoppedByUser,
      ),
    );
  }

  private async persistToolRound(
    targetSessionId: number,
    context: AgentExecutionContext,
    content: string | null | undefined,
    thinkingContent: string | null | undefined,
    toolCalls: ToolCall[],
    toolMessages: ToolMessageSave[],
    toolResults: Record<string, string>,
    usage?: ChatUsage,
  ): Promise<void> {
    if (!this.db) throw new Error('Database is required for tool round persistence');
    const toolCallsJson = JSON.stringify(toolCalls);
    const toolCallIds = toolCalls.map((call) => call.id).filter((id): id is string => Boolean(id));
    const assistantId = await this.db.transaction(async (tx) => {
      const id = await tx.insert('message', {
        sessionId: targetSessionId,
        role: 'ASSISTANT',
        content: content ?? null,
        thinkingContent: thinkingContent ?? null,
        toolCallId: null,
        toolCalls: toolCallsJson,
        tokenCount: usage?.totalTokens ?? 0,
        modelId: context.modelConfig?.id ?? null,
        metadata: null,
        sourceSessionId: null,
        deleted: 0,
      });
      const toolMessageIds = new Map<string, number>();
      for (const tool of toolMessages) {
        toolMessageIds.set(tool.toolCallId, await tx.insert('message', {
          sessionId: targetSessionId,
          role: 'TOOL',
          content: tool.content,
          thinkingContent: null,
          toolCallId: tool.toolCallId,
          toolCalls: null,
          tokenCount: 0,
          modelId: null,
          metadata: tool.metadataJson,
          sourceSessionId: null,
          deleted: 0,
        }));
      }
      if (toolCallIds.length > 0) {
        const placeholders = toolCallIds.map(() => '?').join(',');
        const rows = await tx.query<{ id: number; parentToolCallId: string }>(
          `SELECT id, parent_tool_call_id FROM subagent_execution
           WHERE parent_session_id = ? AND delivery_status = 'PENDING'
             AND invocation_type = 'DELEGATE'
             AND parent_tool_call_id IN (${placeholders}) FOR UPDATE`,
          [targetSessionId, ...toolCallIds],
        );
        const now = nowSql();
        for (const execution of rows) {
          const toolMessageId = toolMessageIds.get(execution.parentToolCallId);
          if (toolMessageId == null) continue;
          await tx.execute(
            `UPDATE subagent_execution SET delivery_status = 'DELIVERED',
             parent_result_delivered_at = ?, parent_assistant_message_id = ?, parent_tool_message_id = ?
             WHERE id = ? AND delivery_status = 'PENDING' AND invocation_type = 'DELEGATE'`,
            [now, id, toolMessageId, execution.id],
          );
        }
      }
      await tx.execute('UPDATE session SET updated_at = ? WHERE id = ?', [nowSql(), targetSessionId]);
      return id;
    });
    if (Object.keys(toolResults).length > 0) {
      await this.saveFileChanges(assistantId, targetSessionId, toolCalls, toolResults);
    }
  }

  async executePrepared(context: AgentExecutionContext, listener: AgentEventListener): Promise<void> {
    const persistence = this.createPersistenceCallback(context.sessionId!, context);
    await this.agentLoop.execute(context, listener, persistence);
  }

  async buildContext(
    sessionId: number, listener?: AgentEventListener | null, cancelFlag?: AtomicBoolean | null,
    skipAutoCompact = false,
    /** 本次执行身份（发言者）；缺省 null=无发言者语义（WS/定时任务/恢复等回落会话归属）。 */
    executionUserId?: number | null,
  ): Promise<AgentExecutionContext> {
    const session = await this.sessionMapper.selectById(sessionId);
    if (session == null) throw new BusinessException(ErrorCode.SESSION_NOT_FOUND);
    const agent = await this.agentMapper.selectById(session.agentId!);
    if (agent == null) throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
    const executionMode = session.executionMode ?? 'CLOUD';
    // 运行身份（技术方案 2026-11-04 §5.2）：先算身份、落库，再同步技能/构建（恢复窗口最小）。
    // 注意必须在模型解析前算：偏好兜底需要按本轮运行身份取用户。
    const runtimeUserId = this.runtimeUserFor(session, executionUserId);
    // 模型解析链：会话显式指定优先（不可解析保持报错）；未指定时偏好 → Agent 默认模型（不可解析时跳过）→ 全局默认模型
    let llmModel: LlmModel | null;
    if (session.modelId != null) {
      llmModel = await this.resolveModel(session.modelId);
    } else {
      const preferenceModelId = this.userAgentModelPreference != null
        ? await this.userAgentModelPreference.resolveForUser(runtimeUserId, session.agentId)
        : null;
      llmModel = preferenceModelId != null ? await this.resolveModel(preferenceModelId) : null;
      if (llmModel == null) {
        llmModel = agent.defaultModelId != null ? await this.llmModelMapper.selectById(agent.defaultModelId) : null;
      }
      if (llmModel == null) {
        llmModel = await this.resolveModel(null);
      }
    }
    if (llmModel == null) throw new BusinessException(ErrorCode.MODEL_NOT_FOUND);

    await this.persistRuntimeUser(sessionId, runtimeUserId);
    // 身份段只在两侧不一致时渲染：显示名查询也只在需要时做（避免私聊/定时任务每轮多一次查库）。
    const identityMismatch = runtimeUserId != null && (session.userId ?? null) !== runtimeUserId;
    const runtimeUserDisplayName = identityMismatch ? await this.resolveUserDisplayName(runtimeUserId) : null;
    // 本轮技能同步失败的技能名（§5.3 D7）：从可用清单剔除，避免「清单有、路径读不到」。
    let syncFailed: ReadonlySet<string> = new Set<string>();
    // 顶层同步失败（如 mkdir 权限/磁盘错误）：本轮全部技能不可信，清单置空（不引导模型撞墙）。
    let skillSyncHardFailed = false;
    if (executionMode.toUpperCase() === 'CLOUD') {
      try {
        const syncResult = await this.skillSyncService.syncToSession(agent, runtimeUserId, sessionId);
        syncFailed = new Set(syncResult.failed);
        // 发布检查点（方案 §5.3/§9.3）：统一带 owner/runtimeUser，便于 grep 观测身份漂移。
        harnessLog('info', `[skill-sync] session=${sessionId} owner=${session.userId ?? null}`
          + ` runtimeUser=${runtimeUserId ?? null} failed=${JSON.stringify([...syncFailed])}`);
      } catch (e) {
        skillSyncHardFailed = true;
        harnessLog('warn', `[skill-sync] session=${sessionId} owner=${session.userId ?? null}`
          + ` runtimeUser=${runtimeUserId ?? null} hard-failed: ${(e as Error).message}`);
      }
    }

    const context = new AgentExecutionContext();
    context.cancelFlag = cancelFlag;
    // 日期锚定（技术方案 2026-10-12 §5.1）：系统提示 current-date 节取本会话首条现存用户
    // 消息的日期，跨天不重算；无用户消息（信号 / 定时任务首轮 / 空会话）回落服务器当天，
    // 与改造前行为完全一致。每轮重新解析，首条被软删后下一轮自动自愈。
    context.sessionBaseYmd = await this.resolveSessionBaseYmd(sessionId);
    context.sessionId = sessionId;
    context.userId = session.userId;
    // 只提供与调度快照同口径的排队数，不读取正文，也不以此快照决定队列准入。
    if (this.db && session.sessionType !== 'SUBAGENT') {
      try {
        const row = await this.db.queryOne<{ n: number }>(
          "SELECT COUNT(*) AS n FROM message_queue WHERE session_id=? AND deleted=0 AND status='PENDING'", [sessionId]);
        if (row?.n != null) context.backgroundQueuedCount = Number(row.n);
      } catch (e) {
        harnessLog('warn', `Failed to load queue count for session ${sessionId}`, e);
      }
    }
    // 运行身份（技术方案 2026-11-04 §5.2/§5.4）：执行期资源（技能/路径/工具/记忆）一律取它；
    // userId 保留会话归属语义（权限、审计、订阅）。
    context.runtimeUserId = runtimeUserId;
    context.runtimeUserDisplayName = runtimeUserDisplayName;
    context.agentId = agent.id;
    context.projectKey = session.projectKey;
    // 通道判定的事实源（与 progressNoteExcluded 读 session.source 同一行会话）。
    // 客户端在飞书 / 钉钉工作区新建的会话 source 不是 feishu / dingtalk。
    context.source = session.source ?? null;
    context.systemPrompt = agent.systemPrompt;
    context.experiences = await this.experienceService.listEnabledContents(agent.id!);
    // 团队经验库路标（技术方案 2026-10-24 §3.6）：仅 Agent 开关启用且 CLOUD 会话注入。
    // LOCAL 的文件工具跑在用户本机，够不到服务器共享目录，注入路标只会引导 Agent 撞墙。
    context.experienceLibrary = (agent.experienceLibraryEnabled ?? 1) === 1
      && executionMode.toUpperCase() === 'CLOUD'
      ? { agentId: agent.id! }
      : null;
    // 挂载兜底：升级前创建的存量 CLOUD 会话没走过 createSession 的挂载逻辑，
    // 若只注入路标不补链接，Agent 首次写入会在工作区建出真实目录（经验入假库且
    // 永久阻塞后续挂载）。refreshIndex=false：链接已正确时短路（lstat+readlink），
    // 不在每轮 LLM 请求里全量扫库；链接缺失/错指才走完整挂载（含索引引导）。
    // 注意此处 context.workspace 尚未赋值（在下方 environmentInfo 之后统一装配），用 session.workspace。
    if (context.experienceLibrary != null && hasText(session.workspace)) {
      try {
        this.experienceMount?.syncForSession(session.workspace!, context.experienceLibrary.agentId, true, false);
      } catch (e) {
        harnessLog('warn', `experience mount backstop failed for session ${sessionId}: ${(e as Error).message}`);
      }
    }
    // 长期记忆注入（技术方案 5.2）：整段独立 try-catch——查询失败仅记 warn、memories 置 null，
    // 不阻断会话启动。注意降级逻辑与技能同步的 CLOUD 分支 try-catch 无关，勿对齐那个样板。
    context.memories = await this.loadMemories(session, runtimeUserId);
    context.agentName = agent.name;
    context.executionMode = executionMode;
    context.localSkillsDir = executionMode.toUpperCase() === 'LOCAL' ? session.localSkillsDir ?? null : null;
    context.permissionLevel = session.permissionLevel;
    context.workspace = session.workspace;
    if (this.channelGroupTitle != null && hasText(session.workspace)) {
      try {
        context.channelGroupTitle = await this.channelGroupTitle.titleOf(session.workspace!);
      } catch (e) {
        harnessLog('warn', `Failed to load channel group title for session ${sessionId}: ${(e as Error).message}`);
      }
    }
    const environmentInfo = await this.environmentInfoProvider.fromSessionOrDetect(session);
    context.isGit = environmentInfo.isGit;
    context.platform = environmentInfo.platform;
    context.shellPath = environmentInfo.shell;
    context.osVersion = environmentInfo.osVersion;
    context.modelConfig = llmModelToConfig(llmModel);
    context.modelConfig.supportsVision = boolish(llmModel.supportsVision) === true;

    const effectiveConfig = this.resolveCompactionConfig(agent);
    context.compactionConfig = effectiveConfig;
    // 执行进展播报配置快照（技术方案 2026-11-30 §3.4）：与 compactionConfig 同排读一次，
    // 执行中不改（改 settings 下一轮会话生效）。渠道门禁：微信无进度卡、子代理无交互
    // 展示面——两者不生成播报（门禁命中连设置都不读，直接置 null）。
    // 子代理执行同样走 buildContext（harness/delegate/background-subagent-manager.ts），
    // sessionType 即判据；微信会话 source 在建会话时写入（weixin/session.service.ts），
    // 勿与消息事件里的 source 字段混为一谈。
    const progressNoteExcluded = session.sessionType === 'SUBAGENT' || session.source === 'weixin';
    // 端口自身已 fail-open，这里只兜「端口实现抛异常」的极端情况：按关闭处理，不阻断会话启动
    // （播报是展示增益，不是必需品；回归 spec progressNoteConfigSurvivesPortFailure 明确钉住该容忍）。
    const progressNoteConfig = progressNoteExcluded
      ? null
      : (await this.progressNoteSettings?.loadProgressNoteConfig().catch((e) => {
          harnessLog('warn', `[progress-note] config load threw for session ${sessionId}: ${(e as Error).message}`);
          return null;
        })) ?? null;
    context.progressNote = progressNoteConfig == null ? null : { enabled: true, ...progressNoteConfig };
    const compactionRecord = await this.sessionCompactionService.loadValidated(sessionId);
    const boundary = this.sessionCompactionService.boundaryOf(compactionRecord);
    const summary = compactionRecord?.summaryText ?? null;
    if (this.sessionService.cleanupIncompleteTailAfterId) {
      await this.sessionService.cleanupIncompleteTailAfterId(sessionId, boundary);
    }
    const history = await this.sessionHistoryLoader.loadHistoryAfterBoundary(sessionId, boundary);
    await this.sessionHistoryLoader.applyHistory(context, summary, history);

    const anchor = await this.sessionService.loadContextAnchor(sessionId);
    context.lastPromptTokens = anchor.lastPromptTokens;
    context.contextAnchorMsgId = anchor.contextAnchorMsgId;

    let sessionTools = HarnessService.filterToolsForSession(
      this.toolRegistry.getAllTools(), session.projectKey, session.workspace, session.source,
    );
    // 页面工具按读 / 写分别门控（口径见 shared/contracts/src/page.ts）：
    // 读类（inspect/observe/screenshot/wait）只要绑定了 embed 页面连接就提供，不受开关控制；
    // 写/操作类还要求该连接声明了页面能力（page.enabled，缺省 false）。
    // 其他会话（桌面/CLOUD 他端、微信、子代理）与未绑定连接的会话一律不可见也不可调用。
    // isEmbedSession 为必填方法；isEmbedPageSession 可选（存量注入不提供），
    // 缺失/非 true 一律按写能力关闭收敛（fail-closed）。
    const isEmbedSession = this.embedSessionLookup?.isEmbedSession?.(sessionId) === true;
    const pageOpsEnabled = this.embedSessionLookup?.isEmbedPageSession?.(sessionId) === true;
    sessionTools = HarnessService.filterPageTools(sessionTools, isEmbedSession, pageOpsEnabled);
    // 特色工具（技术方案 2026-11-27 §5.2 + 默认模型/Agent 指定模型）：Agent 配置 ∩ 模型可用性。
    // 未配置时全部隐藏；配置了但模型不可用/绑定失效/查询失败时逐能力 fail-closed；原地过滤保持 registry 顺序。
    // agent 行已含 imageModelId/audioModelId（SELECT * 自动映射），直接透传解析器，不重复查库。
    const featured = parseFeaturedTools(agent.featuredTools);
    if (featured.length > 0 || this.featuredToolModels != null) {
      const allowed = await resolveFeaturedToolNames(featured, this.featuredToolModels ?? null, agent);
      const beforeFeaturedFilter = sessionTools.length;
      sessionTools = sessionTools.filter(
        (tool) => !FEATURED_TOOL_NAMES.has(tool.getName()) || allowed.has(tool.getName()),
      );
      const hidden = beforeFeaturedFilter - sessionTools.length;
      // 未配置且无工具被隐藏时每轮都是噪声：降为 debug；实际有配置/过滤才记 info。
      harnessLog(featured.length > 0 || hidden > 0 ? 'info' : 'debug',
        `[featured-tools] session=${sessionId} agent=${agent.id ?? null}`
        + ` configured=${JSON.stringify(featured)} injected=${JSON.stringify([...allowed])}`
        + ` hidden=${hidden}`);
    }
    // report_issue 两级开关（技术方案 2026-11-27 §3.3）：全局 settings 键 AND
    // agent.report_issue_enabled，默认全开；任一关闭则工具不进 context.tools，
    // prompt 的「问题上报」section（prompt-engine 按 context.tools 条件注入）随之不出现，天然一致。
    sessionTools = await this.filterReportIssueTool(sessionTools, agent, sessionId);
    // 工作集工具只按模式注入：先从默认工具集中剔除，避免全量模式凭空多出两个模型可见工具。
    sessionTools = sessionTools.filter((tool) => !MCP_WORKING_SET_TOOL_NAMES.has(tool.getName()));
    // 自定义 HTTP 工具入口同样先剔除；用户有启用工具时在 MCP 块之后条件推入（§5.4）。
    sessionTools = sessionTools.filter((tool) => !HTTP_TOOL_ENTRY_NAMES.has(tool.getName()));
    const mcpWarnings: string[] = [];
    let cloudMcpBound = false;
    if (this.mcpSyncService) {
      try {
        const mcpUserId = session.sharedWorkspaceId != null
          ? (runtimeUserId ?? session.userId ?? null)
          : (session.userId ?? null);
        const mcpServers = await this.mcpSyncService.loadAgentServers(agent, mcpUserId);
        if (mcpServers.length > 0) {
          // 通道群会话 MCP 仍绑归属者；共享工作区会话跟本次运行身份（技术方案 2026-12-23 D17）。
          if (session.sharedWorkspaceId == null && runtimeUserId != null && (session.userId ?? null) !== runtimeUserId) {
            harnessLog('warn', `[mcp-identity] mcp session runtimeUser=${runtimeUserId} != owner=${session.userId ?? null}`
              + ` (session=${sessionId}): MCP tools stay bound to owner container (§7 known gap)`);
          }
          // 模式解析放在 server 清单非空判断之后：未配置 MCP 的用户零查库、零行为差异。
          const loadMode = this.mcpLoadModeResolver != null
            ? await this.mcpLoadModeResolver.resolve(mcpUserId)
            : 'full';
          if (executionMode.toUpperCase() === 'LOCAL') {
            const localTools = this.mcpSyncService.getLocalSessionTools(sessionId);
            if (loadMode === 'full') {
              for (const ref of localTools) {
                sessionTools.push(new McpToolAdapter(ref, this.mcpClientManager ?? null));
              }
            } else {
              const connectionErrors = this.mcpSyncService.getLocalConnectionErrors(sessionId);
              this.applyMcpWorkingSet(
                context, sessionTools, mcpServers, localTools, connectionErrors,
              );
              // 与 CLOUD 的 cloudResult.warnings 同口径：失败原因同时进尾部 system-notice，
              // 不只藏在工作集标题里（设计 §5.2 / §5.5）。
              for (const error of connectionErrors) {
                const message = `${error.serverName}: ${error.reason}`;
                if (!mcpWarnings.includes(message)) mcpWarnings.push(message);
              }
            }
          } else if (this.mcpClientManager) {
            // 透传取消标志：buildContext 在 LLM 首轮之前连接 MCP，用户此时点「停止」
            // 唯一的出口就在这里。不传会让连接挂起整次执行，执行体到不了 finally，
            // WS handler 的 claim/future 永久残留（线上 session 2026 即此态）。
            const cloudResult = await this.mcpSyncService.connectForCloud(sessionId, mcpServers, this.mcpClientManager, cancelFlag ?? null);
            cloudMcpBound = true;
            if (loadMode === 'full') {
              for (const ref of cloudResult.tools) {
                sessionTools.push(new McpToolAdapter(ref, this.mcpClientManager));
              }
            } else {
              this.applyMcpWorkingSet(
                context, sessionTools, mcpServers, cloudResult.tools, cloudResult.failedServers,
              );
            }
            mcpWarnings.push(...cloudResult.warnings);
          } else {
            harnessLog('warn', `MCP client manager unavailable for session ${sessionId}, skipping CLOUD MCP injection`);
          }
        }
      } catch (e) {
        harnessLog('warn', `MCP tool injection failed for session ${sessionId}: ${(e as Error).message}`);
        mcpWarnings.push('MCP 工具加载失败：' + (e as Error).message);
      }
    }
    // 自定义 HTTP 工具（§5.4）：按 Agent 关联装配——agent.httpToolIds → 启用工具 → 入口工具 + 目录。
    // 全模式一致（SERVER_ONLY_TOOLS 后端直连、无审批门），渠道会话不特判；无关联零查库。
    if (this.httpToolService) {
      try {
        const httpTools = await this.httpToolService.listEnabledForAgent(agent);
        if (httpTools.length > 0) {
          const httpEntryTools = [...HTTP_TOOL_NAMES]
            .map((name) => this.toolRegistry.getTool(name))
            .filter((tool): tool is Tool => tool != null);
          if (httpEntryTools.length > 0) {
            sessionTools.push(...httpEntryTools);
            context.customHttpTools = buildCustomHttpToolCatalog(httpTools);
          } else {
            harnessLog('warn', `Custom HTTP tool entries not registered, skip assembly for session ${sessionId}`);
          }
        }
      } catch (e) {
        // 装配失败不阻断会话启动：本轮不注入自定义工具（失败即不可用，不暴露半截目录）。
        harnessLog('warn', `Custom HTTP tool assembly failed for session ${sessionId}: ${(e as Error).message}`);
      }
    }
    context.tools = sessionTools;

    try {
    const systemSkillNames = await this.skillSyncService.resolveSystemSkillNames(agent, runtimeUserId);
    const userSkillNames = this.skillSyncService.getUserSkillNames(runtimeUserId ?? 0);
    const syncableNames = new Set<string>(userSkillNames);
    const mergedSkillNames: string[] = [];
    for (const name of systemSkillNames) {
      syncableNames.add(name);
      mergedSkillNames.push(name);
    }
    for (const userSkill of userSkillNames) {
      if (!mergedSkillNames.includes(userSkill)) mergedSkillNames.push(userSkill);
    }
    if (context.executionMode?.toUpperCase() === 'LOCAL') {
      HarnessService.mergeLocalUnsyncedSkills(
        mergedSkillNames, syncableNames, this.localSkillRegistry.get(sessionId), context);
      context.agentsMdContent = this.localAgentsMdRegistry.get(sessionId);
    }
    // 同步失败的技能本轮剔除（§5.3 D7）：spawn/清单只反映「真实可读」的技能集，
    // 不允许出现「清单有技能、路径不存在」的组合把错误暴露给模型。
    // 顶层同步失败时整轮不列技能（链接未建立，任何技能路径都不可读）。
    context.availableSkillNames = skillSyncHardFailed
      ? []
      : (syncFailed.size === 0 ? mergedSkillNames : mergedSkillNames.filter((name) => !syncFailed.has(name)));

    const skillDocMap = new Map<string, SkillDocument>();
    for (const doc of this.skillLoader.getAllDocuments()) skillDocMap.set(doc.name, doc);
    for (const doc of this.skillSyncService.getUserSkillDocuments(runtimeUserId ?? 0)) {
      skillDocMap.set(doc.name, doc);
    }
    for (const ref of context.localUnsyncedSkills) {
      if (!skillDocMap.has(ref.name)) {
        skillDocMap.set(ref.name, { name: ref.name, description: ref.description });
      }
    }
    context.availableSkillDocs = skillDocMap;

    if (mcpWarnings.length > 0) {
      // CLOUD 快照语义下「连接失败但沿用上次快照工具」也会走到这里：
      // notice 同时告知模型该 server 当前不可用（调用可能失败），与缓存优先的取舍对应。
      context.addSystemMessage('⚠ ' + mcpWarnings.join('；')
        + '。相关 MCP 工具不可用或调用可能失败，请勿调用；如需恢复请检查服务器配置后新开会话。');
    }

    if (!skipAutoCompact && effectiveConfig.enabled && history.persistedMessages.length > 0) {
      const normalRequest = await this.buildNormalRequest(context);
      // 触发值以锚点记录的真实 prompt usage 为下限，避免内部估算器低估导致压缩永不触发
      const activeTokensHint = Math.max(
        context.lastPromptTokens,
        this.activeContextCalculator.activeFromMessageSuffix(
          context.lastPromptTokens, context.contextAnchorMsgId,
          context.messages, context.messagesCoveredByAnchor, normalRequest),
      );
      try {
        // 必须在压缩前记下体积：compact() 成功后会重建请求并覆盖 lastRequestBytes。
        const bytesBeforeCompact = context.lastRequestBytes;
        const compacted = await this.sessionCompactionOrchestrator.compact(
          sessionId, context, normalRequest, listener ?? null, effectiveConfig, false, cancelFlag ?? null,
          activeTokensHint, 'request_start', false, bytesBeforeCompact);
        // 本次请求体积已越线时，说明这一次压缩就承担了「体积压缩」名额：
        // 同一次执行内 mid-loop 不再重复压（技术方案 §5.4）。
        const triggerBytes = CompactionConfig.resolveEffectiveTriggerBytes(context.modelConfig, effectiveConfig);
        if (compacted && triggerBytes > 0 && bytesBeforeCompact >= triggerBytes) {
          context.payloadCompactionDone = true;
        }
        context.preparedRequest = await this.buildNormalRequest(context);
      } catch (e) {
        if (e instanceof CompactionContextOverflowException
          || e instanceof CompactionPayloadOverflowException
          || e instanceof CompactionCancelledException
          || e instanceof CompactionStateReloadException) {
          throw e;
        }
        context.preparedRequest = await this.buildNormalRequest(context);
        harnessLog('warn', 'Session compaction failed; continuing with a request rebuilt from current context', e);
      }
    } else {
      context.preparedRequest = await this.buildNormalRequest(context);
    }
    return context;
    } catch (e) {
      if (cloudMcpBound) await this.closeBoundCloudMcp(sessionId);
      throw e;
    }
  }

  /**
   * 工作集模式注入：生成结构化工作集 + 把 mcp_call / mcp_describe 放进本轮工具集。
   * 两个工具未注册（精简装配 / 单测）时不渲染 section——否则模型会被提示调用不存在的工具。
   */
  private applyMcpWorkingSet(
    context: AgentExecutionContext,
    sessionTools: Tool[],
    servers: McpServer[],
    refs: McpToolRef[],
    connectionErrors: McpConnectionError[],
  ): void {
    const workingSetTools = [...MCP_WORKING_SET_TOOL_NAMES]
      .map((name) => this.toolRegistry.getTool(name))
      .filter((tool): tool is Tool => tool != null);
    if (workingSetTools.length === 0) {
      harnessLog('warn', `MCP working set tools not registered, skip working set for session ${context.sessionId}`);
      return;
    }
    context.mcpWorkingSet = buildMcpWorkingSet(servers, refs, connectionErrors);
    sessionTools.push(...workingSetTools);
  }

  /** buildContext 在连上云端 MCP 之后失败时回收连接。成功路径仍由 AgentLoop / WS finally 关闭。 */
  private async closeBoundCloudMcp(sessionId: number): Promise<void> {    if (!this.mcpClientManager) return;
    try {
      await this.mcpClientManager.closeSession(sessionId);
    } catch (e) {
      harnessLog('warn', `Failed to close MCP clients after buildContext error for session ${sessionId}`, e);
    }
  }

  /**
   * 空闲手动压缩（技术方案 5.4 决策 11）。调用方（handleCompactNow）已全程持有 executionClaims，
   * 发送被 session_already_running 拒绝，故此处无需再抢锁。skipAutoCompact=true 避免「自动一次+手动一次」
   * 双重压缩；force=true 越过阈值与 enabled 门（自动关闭≠禁止人工动作）；triggerMode='manual' 留痕。
   * 已知限制：压缩为单次 LLM 短任务，无取消通道。无论成功失败都回收 buildContext 连上的云 MCP，避免泄漏。
   */
  async requestCompaction(
    sessionId: number, listener: AgentEventListener | null, executionUserId?: number | null,
  ): Promise<boolean> {
    try {
      const context = await this.buildContext(sessionId, listener, null, true, executionUserId ?? null);
      if (executionUserId != null) context.executionUserId = executionUserId;
      const preparedRequest = context.preparedRequest ?? await this.buildNormalRequest(context);
      const config = context.compactionConfig ?? this.compactionConfig;
      const activeTokensHint = Math.max(
        context.lastPromptTokens,
        this.activeContextCalculator.activeFromMessageSuffix(
          context.lastPromptTokens, context.contextAnchorMsgId,
          context.messages, context.messagesCoveredByAnchor, preparedRequest),
      );
      return await this.sessionCompactionOrchestrator.compact(
        sessionId, context, preparedRequest, listener, config,
        false, null, activeTokensHint, 'manual', true, context.lastRequestBytes);
    } finally {
      await this.closeBoundCloudMcp(sessionId);
    }
  }

  /**
   * 日期锚点解析（技术方案 2026-10-12 §5.1）：首条现存用户消息的 `created_at` 前 10 位。
   * created_at 是写入端墙钟字符串（nowSql 写、dateStrings 读），直接截取与写入端同口径，
   * 不引入二次时区偏移；无用户消息或查询失败时回落 shanghaiYmd()，与改造前一致。
   */
  private async resolveSessionBaseYmd(sessionId: number): Promise<string> {
    try {
      const first = this.sessionService.getFirstUserStamp == null
        ? null
        : await this.sessionService.getFirstUserStamp(sessionId);
      const ymd = first?.createdAt ? String(first.createdAt).slice(0, 10) : '';
      return ymd.length === 10 ? ymd : shanghaiYmd();
    } catch (e) {
      harnessLog('warn', `Failed to resolve session base date for session ${sessionId}: ${(e as Error).message}`);
      return shanghaiYmd();
    }
  }

  /** 记忆查询降级：任何异常都不阻断会话启动（技术方案 5.2 第 3 点）。 */
  private async loadMemories(session: Session, runtimeUserId: number | null): Promise<MemoryHint[] | null> {
    // 注入与抽取必须同源（技术方案 2026-11-04 D5）：都取运行身份，否则 B 的记忆会写进 A。
    const userId = runtimeUserId ?? session.userId;
    if (this.memoryInjection == null || userId == null) return null;
    // 单会话关闭长期记忆注入（技术方案 5.1）：为真直接短路，memories=null → longTermMemoriesHint 自然不渲染。
    // 生效时机=下一次执行（本方法在 buildContext 一次性装载），运行中会话改开关不影响本轮，不做请求级回读。
    if (boolish(session.memoryInjectionDisabled) === true) return null;
    const projectKey = session.projectKey ?? null;
    const load = (): Promise<MemoryHint[]> =>
      this.memoryInjection!.listForInjection(userId, projectKey, session.workspace ?? null);
    // 会话级快照（V260）：同一会话内首次装载后冻结，记忆库变动不改写本会话的「长期记忆」节。
    if (this.memorySnapshot != null && session.id != null) {
      try {
        return await this.memorySnapshot.resolve(session.id, { userId, projectKey }, load);
      } catch (e) {
        // 快照读写异常（DB 抖动等）退化为实时查库，行为回到改造前，不阻断会话启动。
        harnessLog('warn', `Failed to resolve memory snapshot session=${session.id},`
          + ` falling back to live lookup: ${(e as Error).message}`);
      }
    }
    try {
      return await load();
    } catch (e) {
      harnessLog('warn', `Failed to load memories for session ${session.id}: ${(e as Error).message}`);
      return null;
    }
  }

  private buildNormalRequest(context: AgentExecutionContext): Promise<ChatRequest> {
    return this.promptEngine.buildRequest(context);
  }

  static filterToolsForSession(
    tools: Tool[],
    projectKey: string | null | undefined,
    workspace?: string | null,
    source?: string | null,
  ): Tool[] {
    const result = [...tools];
    if (projectKey === WEIXIN_PROJECT_KEY) {
      return result.filter((t) => t.getName() !== ASK_USER_QUESTIONS && !isFeishuChannelTool(t) && !isDingtalkChannelTool(t));
    }
    // 钉钉会话不提供提问，也不暴露飞书 / 微信通道工具。有 source 时只认 dingtalk。
    if (isDingtalkChannelSession(projectKey, workspace, source)) {
      return result.filter((t) => t.getName() !== ASK_USER_QUESTIONS && !isWeixinChannelTool(t) && !isFeishuChannelTool(t));
    }
    // 飞书会话屏蔽 ask_user_questions：进度卡表单作答易把任务挂起，体验差。微信与钉钉通道工具不暴露。
    if (isFeishuChannelSession(projectKey, workspace, source)) {
      return result.filter((t) => t.getName() !== ASK_USER_QUESTIONS && !isWeixinChannelTool(t) && !isDingtalkChannelTool(t));
    }
    return result.filter((t) => !isWeixinChannelTool(t) && !isFeishuChannelTool(t) && !isDingtalkChannelTool(t));
  }

  /**
   * 页面工具过滤（读 / 写分别门控，口径见 shared/contracts/src/page.ts）：
   * - 非 embed 会话：剥掉全部 page_*；
   * - embed 会话且写能力开启：全部保留；
   * - embed 会话但写能力关闭：只剥写/操作类，读类保留（始终提供）。
   * pageOpsEnabled 缺省 true，保持存量两参调用（embed 即全开）的语义。
   */
  static filterPageTools(tools: Tool[], isEmbedSession: boolean, pageOpsEnabled = true): Tool[] {
    if (!isEmbedSession) return tools.filter((t) => !t.getName().startsWith('page_'));
    if (pageOpsEnabled) return [...tools];
    return tools.filter((t) => !isPageWriteTool(t.getName()));
  }

  static mergeLocalUnsyncedSkills(
    mergedSkillNames: string[],
    syncableNames: Set<string>,
    localSkills: LocalSkillRef[] | null | undefined,
    context: AgentExecutionContext,
  ): void {
    if (!localSkills || localSkills.length === 0) return;
    const unsynced: LocalSkillRef[] = [];
    for (const ref of localSkills) {
      if (!ref?.name || ref.name.trim() === '') continue;
      if (!syncableNames.has(ref.name)) {
        if (!mergedSkillNames.includes(ref.name)) mergedSkillNames.push(ref.name);
        unsynced.push(ref);
      }
    }
    context.localUnsyncedSkills = unsynced;
  }

  private resolveCompactionConfig(agent: { configJson?: string | null }): CompactionConfig {
    if (!hasText(agent.configJson)) return this.compactionConfig;
    try {
      const node = JSON.parse(agent.configJson!) as Record<string, unknown>;
      const compactionNode = node.compaction as Record<string, unknown> | undefined;
      if (!compactionNode) return this.compactionConfig;
      const merged = new CompactionConfig();
      merged.enabled = this.compactionConfig.enabled;
      merged.contextWindowTokens = this.compactionConfig.contextWindowTokens;
      merged.triggerRatio = this.compactionConfig.triggerRatio;
      merged.triggerPayloadBytes = this.compactionConfig.triggerPayloadBytes;
      merged.maxSummaryTokens = this.compactionConfig.maxSummaryTokens;
      merged.loopMidwayCompact = this.compactionConfig.loopMidwayCompact;
      if (compactionNode.enabled != null) merged.enabled = Boolean(compactionNode.enabled);
      if (compactionNode.contextWindowTokens != null) merged.contextWindowTokens = Number(compactionNode.contextWindowTokens);
      if (compactionNode.triggerRatio != null) merged.triggerRatio = Number(compactionNode.triggerRatio);
      if (compactionNode.triggerPayloadBytes != null) merged.triggerPayloadBytes = Number(compactionNode.triggerPayloadBytes);
      if (compactionNode.maxSummaryTokens != null) merged.maxSummaryTokens = Number(compactionNode.maxSummaryTokens);
      if (compactionNode.loopMidwayCompact != null) merged.loopMidwayCompact = Boolean(compactionNode.loopMidwayCompact);
      // agent 级覆盖没有后台表单校验：triggerRatio=0 会让「tokens >= floor(window×0)」恒成立，
      // 每个工具轮都触发一次压缩。这里与系统设置同口径收口，非法值退回全局默认。
      if (!(merged.triggerRatio > 0 && merged.triggerRatio <= 1)) merged.triggerRatio = this.compactionConfig.triggerRatio;
      if (!Number.isFinite(merged.triggerPayloadBytes) || merged.triggerPayloadBytes < 0) {
        merged.triggerPayloadBytes = this.compactionConfig.triggerPayloadBytes;
      }
      // 同口径收口 contextWindowTokens / maxSummaryTokens：resolveEffectiveContextWindow 只保护
      // 模型声明值，config 侧原样返回——0/负数/NaN 会让 shouldTrigger 的
      // `triggerWindowTokens > 0` 门恒 false，token 维度自动压缩被静默关闭；NaN 还会原样
      // 写进 handoff 指令（「正文控制在约 NaN tokens 以内」）。
      if (!Number.isFinite(merged.contextWindowTokens) || merged.contextWindowTokens <= 0) {
        merged.contextWindowTokens = this.compactionConfig.contextWindowTokens;
      }
      if (!Number.isFinite(merged.maxSummaryTokens) || merged.maxSummaryTokens <= 0) {
        merged.maxSummaryTokens = this.compactionConfig.maxSummaryTokens;
      }
      return merged;
    } catch (e) {
      harnessLog('warn', 'Failed to parse agent compaction config, using defaults', e);
      return this.compactionConfig;
    }
  }

  private async saveFileChanges(
    messageId: number, sessionId: number, toolCalls: ToolCall[], toolResults: Record<string, string>,
  ): Promise<void> {
    const merged = new Map<string, FileChange>();
    for (const tc of toolCalls) {
      const toolName = tc.function?.name;
      if (toolName !== 'write_file' && toolName !== 'edit_file') continue;
      const result = toolResults[tc.id!];
      if (result == null) continue;
      try {
        const resultNode = JSON.parse(result) as Record<string, unknown>;
        if (!resultNode.file_change || resultNode.success !== true) continue;
        const fc = resultNode.file_change as Record<string, unknown>;
        const p = String(fc.path);
        const diff = resultNode[FileChangeDiffUtil.PRIVATE_DIFF_FIELD] as Record<string, unknown> | undefined;
        const existing = merged.get(p);
        if (existing) {
          existing.linesAdded = (existing.linesAdded ?? 0) + Number(fc.lines_added ?? 0);
          existing.linesDeleted = (existing.linesDeleted ?? 0) + Number(fc.lines_deleted ?? 0);
          if (fc.type === 'CREATED') existing.type = 'CREATED';
          mergeDiffPayload(existing, diff);
        } else {
          const change: FileChange = {
            messageId, sessionId, path: p, type: String(fc.type),
            linesAdded: Number(fc.lines_added ?? 0),
            linesDeleted: Number(fc.lines_deleted ?? 0),
          };
          applyDiffPayload(change, diff);
          merged.set(p, change);
        }
      } catch (e) {
        harnessLog('debug', `Failed to parse file_change from tool result for tool ${toolName}`, e);
      }
    }
    for (const fc of merged.values()) {
      try {
        await this.fileChangeMapper.insert(fc);
      } catch (e) {
        harnessLog('warn', `Failed to save file change record for ${fc.path}`, e);
      }
    }
  }

  async executeSideFirstMessage(
    parentSessionId: number,
    sideSessionId: number,
    contextMode: 'fork' | 'summary' | 'none',
    listener: AgentEventListener,
    cancelFlag?: AtomicBoolean | null,
    executionUserId?: number | null,
  ): Promise<void> {
    if (contextMode === 'fork') {
      await this.forkParentMessages(parentSessionId, sideSessionId);
    }
    // fork 后边路会话已有完整历史消息，buildContext 会自动加载；summary/none 不改消息表
    const context = await this.buildContext(sideSessionId, listener, cancelFlag, false, executionUserId ?? null);
    if (executionUserId != null) context.executionUserId = executionUserId;
    if (contextMode === 'summary') {
      const contextSummary = await this.generateContextSummary(parentSessionId);
      if (hasText(contextSummary)) {
        context.systemPrompt = (context.systemPrompt ?? '')
          + '\n\n<主任务背景摘要>\n' + contextSummary + '\n</主任务背景摘要>\n'
          + '以上是主任务的最近对话摘要，本次边路任务的结果不需要反馈到主任务。';
        context.preparedRequest = null;
      }
    }
    // contextMode === 'none': 跳过任何上下文注入
    const persistenceCallback = this.createPersistenceCallback(sideSessionId, context);
    await this.agentLoop.execute(context, listener, persistenceCallback);
    if (cancelFlag != null) this.agentLoop.removeCancelFlag(sideSessionId);
  }

  /**
   * 物理复制主会话的消息、file_change、压缩状态到边路会话。
   * 复制逻辑参考 promoteSideTaskToMainSession 中的事务内消息复制模式。
   *
   * forkFromMessageId 非空时按轮截断：只复制该消息及其之前的内容（该 ID 即被点击那一轮的
   * 助手最终回复）。切点落在压缩边界之前时不复制压缩状态——边路任务从第一条消息起就是
   * 原始历史，保留压缩标记会谎称「前面是摘要」。
   */
  async forkParentMessages(
    parentSessionId: number,
    sideSessionId: number,
    forkFromMessageId?: number | null,
  ): Promise<void> {
    if (!this.db) throw new Error('Database is required for fork parent messages');
    await this.db.transaction(async (tx) => {
      // 1. 复制消息：服务端 INSERT ... SELECT 一次搬运内容，网络只回传旧/新 id 做映射，
      //    避免长会话数万条逐条 insert 与整段正文往返（消息按 created_at, id 顺序插入，
      //    新表自增 id 顺序与源顺序一致）。
      const cutSql = forkFromMessageId == null ? '' : ' AND id <= ?';
      const sourceParams: unknown[] = forkFromMessageId == null
        ? [parentSessionId]
        : [parentSessionId, forkFromMessageId];
      const oldMessages = await tx.query<{ id: number }>(
        `SELECT id FROM \`message\` WHERE session_id = ? AND deleted = 0${cutSql} ORDER BY created_at ASC, id ASC`,
        sourceParams,
      );
      const targetMax = await tx.queryOne<{ maxId: number }>(
        `SELECT COALESCE(MAX(id), 0) AS maxId FROM \`message\` WHERE session_id = ?`,
        [sideSessionId],
      );
      if (oldMessages.length > 0) {
        await tx.execute(
          `INSERT INTO \`message\` (
             session_id, sender_user_id, role, content, thinking_content, tool_call_id, tool_calls,
             token_count, model_id, metadata, source_session_id, created_at, deleted
           )
           SELECT ?, sender_user_id, role, content, thinking_content, tool_call_id, tool_calls,
             token_count, model_id, metadata, ?, created_at, 0
           FROM \`message\` WHERE session_id = ? AND deleted = 0${cutSql}
           ORDER BY created_at ASC, id ASC`,
          [sideSessionId, parentSessionId, ...sourceParams],
        );
      }
      const newMessages = oldMessages.length === 0
        ? []
        : await tx.query<{ id: number }>(
            `SELECT id FROM \`message\` WHERE session_id = ? AND deleted = 0 AND id > ? ORDER BY id ASC`,
            [sideSessionId, Number(targetMax?.maxId ?? 0)],
          );
      if (newMessages.length !== oldMessages.length) {
        throw new Error(
          `forkParentMessages: copied message count mismatch (source=${oldMessages.length}, copied=${newMessages.length})`,
        );
      }
      const messageIdMap = new Map<number, number>();
      for (let i = 0; i < oldMessages.length; i++) {
        messageIdMap.set(oldMessages[i].id, newMessages[i].id);
      }

      // 2. 复制 file_change（通过 messageIdMap 重映射 messageId），批量写入
      const fileChanges = await tx.query<FileChange>(
        `SELECT * FROM message_file_change WHERE session_id = ? ORDER BY id ASC`,
        [parentSessionId],
      );
      const copiedFileChanges: Record<string, unknown>[] = [];
      for (const change of fileChanges) {
        if (change.messageId == null) continue;
        const mappedMessageId = messageIdMap.get(change.messageId);
        if (mappedMessageId == null) continue;
        copiedFileChanges.push({
          messageId: mappedMessageId,
          sessionId: sideSessionId,
          filePath: (change as { filePath?: string }).filePath ?? change.path,
          changeType: (change as { changeType?: string }).changeType ?? change.type,
          linesAdded: change.linesAdded,
          linesDeleted: change.linesDeleted,
          diffMode: change.diffMode,
          beforeContent: change.beforeContent,
          afterContent: change.afterContent,
          patchContent: change.patchContent,
          patchTruncated: change.patchTruncated == null ? null : change.patchTruncated ? 1 : 0,
          diffUnavailableReason: change.diffUnavailableReason,
        });
      }
      if (copiedFileChanges.length > 0) {
        await tx.insertMany('message_file_change', copiedFileChanges);
      }

      // 3. 复制压缩状态：压缩记录与压缩事件同进同退。
      //    边界重映射不到（切点落在边界之前，被摘要覆盖的消息没被复制过来）时整体不复制，
      //    否则边路任务会顶着「前面是摘要」的标记跑纯原始历史。
      const compaction = await tx.queryOne<SessionCompaction>(
        `SELECT * FROM session_compaction WHERE session_id = ?`,
        [parentSessionId],
      );
      const mappedBoundary = compaction?.lastCompactedMsgId != null
        ? messageIdMap.get(compaction.lastCompactedMsgId) ?? null
        : null;
      if (compaction != null && mappedBoundary != null) {
        await tx.insert('session_compaction', {
          sessionId: sideSessionId,
          summaryText: compaction.summaryText,
          lastCompactedMsgId: mappedBoundary,
          compactCount: compaction.compactCount,
          inputTokens: compaction.inputTokens,
          outputTokens: compaction.outputTokens,
          compactModel: compaction.compactModel,
        });

        // 4. 复制压缩事件（标记锚点），边界字段一并经 messageIdMap 重映射
        const events = await tx.query<SessionCompactionEvent>(
          `SELECT * FROM session_compaction_event WHERE session_id = ? ORDER BY boundary_msg_id ASC, id ASC`,
          [parentSessionId],
        );
        for (const event of events) {
          if (event.boundaryMsgId == null) continue;
          const mappedBoundaryMsgId = messageIdMap.get(event.boundaryMsgId);
          if (mappedBoundaryMsgId == null) continue;
          // prev 边界为 0 表示无前序边界，保持 0；非 0 但映射不到同样回落 0
          const prev = event.prevBoundaryMsgId ?? 0;
          const mappedPrevBoundary = prev > 0 ? messageIdMap.get(prev) ?? 0 : 0;
          await tx.insert('session_compaction_event', {
            sessionId: sideSessionId,
            triggerMode: event.triggerMode,
            prevBoundaryMsgId: mappedPrevBoundary,
            boundaryMsgId: mappedBoundaryMsgId,
            compactedMessageCount: event.compactedMessageCount,
            promptTokens: event.promptTokens,
            cachedTokens: event.cachedTokens,
            completionTokens: event.completionTokens,
            summaryTokens: event.summaryTokens,
            savedTokens: event.savedTokens,
            durationMs: event.durationMs,
            compactModel: event.compactModel,
          });
        }
      }
    });
  }

  private async generateContextSummary(parentSessionId: number): Promise<string | null> {
    try {
      const messages = this.sessionService.getMessages
        ? await this.sessionService.getMessages(parentSessionId) : [];
      if (messages.length === 0) return null;
      const fromIndex = Math.max(0, messages.length - 10);
      const recent = messages.slice(fromIndex);
      let sb = '以下是主任务最近的对话摘要：\n\n';
      for (const msg of recent) {
        // 多模态消息落库 content 是含 base64 data URI 的 JSON 数组字符串，
        // 先提取纯文本再截断，避免把 base64 乱码注入边路任务 system prompt
        const text = this.sessionService.extractVisibleText
          ? this.sessionService.extractVisibleText(msg.content ?? null)
          : msg.content;
        if (text != null && hasText(text)) {
          const truncated = text.length > 300 ? text.slice(0, 300) + '...' : text;
          sb += `[${msg.role}]: ${truncated}\n`;
        }
      }
      return sb;
    } catch (e) {
      harnessLog('warn', 'Failed to generate context summary for side task', e);
      return null;
    }
  }

  async resolveModel(modelId: number | null): Promise<LlmModel | null> {
    if (modelId != null) return this.llmModelMapper.selectById(modelId);
    return this.llmModelMapper.selectDefault ? this.llmModelMapper.selectDefault() : null;
  }
}

function applyDiffPayload(change: FileChange, diff: Record<string, unknown> | null | undefined): void {
  if (!diff || typeof diff !== 'object') return;
  change.diffMode = textOrNull(diff, 'diff_mode');
  change.beforeContent = textOrNull(diff, 'before_content');
  change.afterContent = textOrNull(diff, 'after_content');
  change.patchContent = textOrNull(diff, 'patch_content');
  change.patchTruncated = booleanOrFalse(diff, 'patch_truncated');
  change.diffUnavailableReason = textOrNull(diff, 'diff_unavailable_reason');
}

function mergeDiffPayload(existing: FileChange, diff: Record<string, unknown> | null | undefined): void {
  if (!diff || typeof diff !== 'object') return;
  const mode = textOrNull(diff, 'diff_mode');
  if (mode == null) return;
  if (existing.diffMode == null) {
    applyDiffPayload(existing, diff);
    return;
  }
  if (existing.diffMode === 'SNAPSHOT' && mode === 'SNAPSHOT') {
    const after = textOrNull(diff, 'after_content');
    if (after != null) existing.afterContent = after;
    existing.patchTruncated = existing.patchTruncated === true || booleanOrFalse(diff, 'patch_truncated');
    return;
  }
  if (existing.diffMode === 'PATCH' || mode === 'PATCH') {
    existing.diffMode = 'PATCH';
    let patch = textOrNull(diff, 'patch_content');
    if (patch == null && mode === 'SNAPSHOT') patch = '[snapshot diff omitted after patch-mode aggregation]\n';
    let current = existing.patchContent ?? null;
    if (current == null && existing.beforeContent != null && existing.afterContent != null) {
      current = '[snapshot diff omitted before patch-mode aggregation]\n';
    }
    existing.patchContent = joinPatch(current, patch);
    existing.beforeContent = null;
    existing.afterContent = null;
    existing.patchTruncated = existing.patchTruncated === true || booleanOrFalse(diff, 'patch_truncated');
    return;
  }
  if (mode === 'UNSUPPORTED') {
    existing.diffMode = 'UNSUPPORTED';
    existing.beforeContent = null;
    existing.afterContent = null;
    existing.patchContent = null;
    existing.patchTruncated = false;
    existing.diffUnavailableReason = textOrNull(diff, 'diff_unavailable_reason');
  }
}

function joinPatch(current: string | null | undefined, patch: string | null | undefined): string | null | undefined {
  if (!hasText(current)) return patch;
  if (!hasText(patch)) return current;
  return current + '\n' + patch;
}

function textOrNull(node: Record<string, unknown>, field: string): string | null {
  const value = node[field];
  return value == null ? null : String(value);
}

function booleanOrFalse(node: Record<string, unknown>, field: string): boolean {
  return node[field] === true;
}
