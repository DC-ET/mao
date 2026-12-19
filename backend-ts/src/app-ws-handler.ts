/* eslint-disable @typescript-eslint/no-explicit-any */
import type { SessionDispatchCoordinator } from './session/session-dispatch-coordinator.js';
import type { AppConfig } from './config/app-config.js';
import type { JwtService } from './crypto/jwt.service.js';
import type { SessionService } from './session/session.service.js';
import type { MessageQueueService } from './session/message-queue.service.js';
import type { TaskTerminalService } from './session/task-terminal.service.js';
import type { ActivityService } from './session/activity.service.js';
import type { SessionActivityHeartbeat } from './session/session-activity-heartbeat.js';
import type { SessionTodoMapper } from './harness/todo/session-todo.mapper.js';
import type { ScheduledTaskService } from './schedule/scheduled-task.service.js';
import type { BudgetService, BudgetBlock } from './budget/budget.service.js';
import type { ApprovalRuleService } from './approval-rule/approval-rule.service.js';
import type { StreamingWsRegistry } from './session/ws/streaming-ws-registry.js';
import type { EmbedPageToolRegistry } from './harness/embed-page-tool-registry.js';
import type { LocalToolSessionRegistry } from './harness/local/local-tool-session-registry.js';
import type { RemoteFileProxyService } from './file/remote-file-proxy.service.js';
import type { AskUserQuestionsRegistry } from './harness/tool/ask-user-questions-registry.js';
import type { SessionTreeSignalPublisher } from './harness/approval/session-tree-signal-publisher.js';
import type { ApprovalRegistry } from './harness/approval/approval-registry.js';
import type { BackgroundSubagentManager } from './harness/delegate/background-subagent-manager.js';
import type { ShellSessionManager } from './harness/shell/shell-session-manager.js';
import type { SkillSyncService } from './harness/skill/skill-sync-service.js';
import type { LocalSkillRegistry } from './harness/skill/local-skill-registry.js';
import type { LocalAgentsMdRegistry } from './harness/core/local-agents-md-registry.js';
import type { McpSyncService } from './harness/mcp/local/mcp-sync-service.js';
import type { McpClientManager } from './harness/mcp/mcp-client-manager.js';
import type { MysqlAgentRepository } from './agent/agent.repository.js';
import type { MysqlLlmModelRepository } from './model/model.repository.js';
import type { MysqlUserRepository } from './user/user.repository.js';
import type { SessionTitleService } from './session/session-title.service.js';
import type { HarnessService } from './harness/core/harness-service.js';
import type { AgentLoop } from './harness/core/agent-loop.js';
import type { CompactionSignalBus } from './harness/core/compaction-signal-bus.js';
import type { OpenApiCallLogService } from './openapi/open-api-call-log.service.js';
import { createAgentExecutor } from './harness/core/agent-executor.js';

import { StreamingWsHandler, createScheduledLiveExecution, budgetBlockMessage } from './session/ws/streaming-ws-handler.js';

export interface WsHandlerDeps {
  cfg: AppConfig;
  jwt: JwtService;
  wsRegistry: StreamingWsRegistry;
  sessionTitleService: SessionTitleService;
  harnessService: HarnessService;
  agentLoop: AgentLoop;
  compactionSignalBus: CompactionSignalBus;
  sessionService: SessionService;
  taskTerminal: TaskTerminalService;
  userAgentModelService?: import('./model/user-agent-model.service.js').UserAgentModelService | null;
  messageQueueService: MessageQueueService;
  embedPageToolRegistry: EmbedPageToolRegistry;
  /** LOCAL 正文图片按需委托读取（方案 2026-11-18） */
  localFileFetch: import('./harness/local/local-file-fetch.service.js').LocalFileFetchService;
  /** LOCAL 发送字节委托读取（2026-11-25 R2 拉取协议）：delivery_read_result 交由 LocalDeliveryFetchService 处理 */
  localDeliveryFetch: import('./harness/local/delivery-fetch.service.js').LocalDeliveryFetchService;
  localToolSessions: LocalToolSessionRegistry;
  /** LOCAL 会话文件树远程代理（技术方案 2026-11-17）：file_op_result 入站完成 + 断线清理。 */
  remoteFileProxy: RemoteFileProxyService;
  askUserQuestionsRegistry: AskUserQuestionsRegistry;
  treeSignalPublisher: SessionTreeSignalPublisher;
  approvalRegistry: ApprovalRegistry;
  approvalRuleService: ApprovalRuleService;
  /** 用户对本地审批表态后抑制升级提醒。未注入时不外推。 */
  approvalEscalationSuppressor?: {
    suppressByRequest(sessionId: number, requestId: string): Promise<void>;
  } | null;
  activityService: ActivityService;
  activityHeartbeat: SessionActivityHeartbeat;
  todoMapper: SessionTodoMapper;
  dispatch?: SessionDispatchCoordinator;
  backgroundSubagentManager: BackgroundSubagentManager;
  shellManager: ShellSessionManager;
  skillSync: SkillSyncService;
  localSkills: LocalSkillRegistry;
  localAgentsMd: LocalAgentsMdRegistry;
  mcpSync: McpSyncService;
  routingMcpClient: McpClientManager;
  agentRepo: MysqlAgentRepository;
  modelRepo: MysqlLlmModelRepository;
  userRepo: MysqlUserRepository;
  agentExecutor: ReturnType<typeof createAgentExecutor>;
  budgetService: BudgetService;
  scheduledService: ScheduledTaskService;
  /** 触发进度卡服务（方案 2026-12-19，可选）：飞书 handler 装配晚于 WS handler，故经 ref 晚绑定。 */
  triggeredRunProgress?: { current: import('./session/channel-run-progress.js').ChannelRunProgressService | null };
  openTriggerSettle: { current: ((triggerId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => Promise<void>) | null };
  openCallSettle: { current: ((callLogId: number, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', queueWaitMs: number | null, messageId: number | null) => Promise<void>) | null };
  /** 会话 shell 环境包（技术方案 2026-12-04）：桌面内嵌终端按需拉取，与 tool_execute 帧同源。 */
  sessionShellEnvOf?: (input: {
    userId: number; sessionId: number; workspace: string | null | undefined; taskName?: string | null;
  }) => Promise<unknown | null>;
}

export function assembleWsHandler(deps: WsHandlerDeps): StreamingWsHandler {
  const {
    cfg, jwt, wsRegistry, sessionTitleService, harnessService, agentLoop, compactionSignalBus, sessionService, taskTerminal,
    userAgentModelService,
    messageQueueService, embedPageToolRegistry, localToolSessions, localFileFetch, localDeliveryFetch, remoteFileProxy, askUserQuestionsRegistry,
    treeSignalPublisher, approvalRegistry, approvalRuleService, approvalEscalationSuppressor, activityService,
    activityHeartbeat, todoMapper, backgroundSubagentManager, shellManager,
    skillSync, localSkills, localAgentsMd, mcpSync, routingMcpClient,
    agentRepo, modelRepo, userRepo, agentExecutor, budgetService, scheduledService,
    openTriggerSettle, openCallSettle, sessionShellEnvOf,
  } = deps;

  const wsHandler = new StreamingWsHandler({
    dispatch: deps.dispatch,
    registry: wsRegistry,
    titleService: sessionTitleService,
    harnessService,
    sessionService,
    taskTerminalService: taskTerminal,
    userAgentModelService: userAgentModelService ?? null,
    // 触发进度卡（方案 2026-12-19）：装配顺序晚于本构造，经 ref 晚绑定读取。
    triggeredRunProgress: deps.triggeredRunProgress == null
      ? null
      : {
          begin: (ctx: import('./session/channel-run-progress.js').TriggeredRunContext) => deps.triggeredRunProgress!.current?.begin(ctx) ?? Promise.resolve(null),
          complete: (ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, text: string, messageId?: number) => deps.triggeredRunProgress!.current?.complete(ctx, text, messageId) ?? Promise.resolve({ cardOwnsResult: false }),
          fail: (ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, reason: string) => deps.triggeredRunProgress!.current?.fail(ctx, reason) ?? Promise.resolve({ cardOwnsResult: false }),
          cancel: (ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, interrupted?: boolean) => deps.triggeredRunProgress!.current?.cancel(ctx, interrupted) ?? Promise.resolve({ cardOwnsResult: false }),
          claimFinalFallback: (sessionId: number, executionId: string | null | undefined, channel: 'feishu' | 'dingtalk') => deps.triggeredRunProgress!.current?.claimFinalFallback(sessionId, executionId, channel) ?? Promise.resolve('passthrough' as const),
          disposeHandle: (channel: 'feishu' | 'dingtalk', sessionId: number, executionId: string) => deps.triggeredRunProgress!.current?.disposeHandle(channel, sessionId, executionId),
        },
    messageQueueService,
    embedPageToolRegistry,
    localToolSessionRegistry: localToolSessions,
    localFileFetchService: localFileFetch,
    localDeliveryFetchService: localDeliveryFetch,
    remoteFileProxyService: remoteFileProxy,
    askUserQuestionsRegistry,
    treeSignalPublisher,
    approvalRegistry,
    approvalRuleService,
    approvalEscalationSuppressor,
    activityService,
    activityHeartbeat,
    sessionTodoMapper: todoMapper,
    agentLoop,
    compactionSignalBus,
    backgroundSubagentManager,
    shellSessionManager: shellManager,
    skillSyncService: skillSync,
    localSkillRegistry: localSkills,
    localAgentsMdRegistry: localAgentsMd,
    mcpSyncService: mcpSync,
    mcpClientManager: routingMcpClient,
    agentMapper: { selectById: (id: number) => agentRepo.findById(id) },
    llmModelMapper: {
      selectById: (id: number) => modelRepo.findById(id),
      selectDefault: () => modelRepo.findDefault(),
    },
    jwtService: jwt,
    // 账号状态检查（BUG-C3）：WS 首帧 auth 与连接内换发都与 REST preHandler 同一口径——
    // 停用/已删除账号的 token 不得建立或续期连接。WS 连接鉴权每连接仅一次，无需负缓存。
    accountStatusChecker: async (userId: number) => {
      let user: Awaited<ReturnType<typeof userRepo.findById>>;
      try {
        user = await userRepo.findById(userId);
      } catch {
        return true; // 查询异常不误伤：放行本次，下次再判
      }
      // findById 带 notDeleted()：null = 账号不存在/已删除，与刷新 token 口径一致（拒）
      if (user == null) return false;
      return !(user.status != null && user.status === 0);
    },
    agentExecutor: (fn: () => Promise<void>) => agentExecutor.submit(fn),
    mcpSyncTimeoutSeconds: cfg.app.mcp.syncTimeoutSeconds,
    sessionShellEnvOf,
    budgetGate: {
      checkAdmission: async (target: { userId: number | null; agentId: number | null }) => {
        const block = await budgetService.checkAdmission(target);
        return block == null ? null : {
          budgetId: block.budgetId,
          scope: block.scope,
          spend: block.spend,
          limitValue: block.limitValue,
          limitType: block.limitType,
        };
      },
      noticeQueueBlocked: (block: BudgetBlock, notifyUserId: number | null) => budgetService.noticeQueueBlocked(block, notifyUserId),
    },
    onScheduledTaskQueueConsumed: async (taskId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => {
      await scheduledService.settleQueuedExecution(taskId, status);
    },
    onOpenTriggerQueueConsumed: async (triggerId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => {
      await openTriggerSettle.current?.(triggerId, status);
    },
    onOpenApiCallQueueSettled: async (callLogId: number, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', queueWaitMs: number | null, messageId: number | null) => {
      await openCallSettle.current?.(callLogId, phase, queueWaitMs, messageId);
    },
  } as never);

  scheduledService.setLiveExecution(createScheduledLiveExecution(wsHandler));
  // busy 判定含 IM 通道占用（0.0.434）：IM 执行期间触发的任务走「排队」，由 IM 收尾接力消费。
  scheduledService.setSessionBusyCheck((sessionId) => wsHandler.hasCrossChannelBusy(sessionId));
  scheduledService.setBudgetCheck(async (target) => {
    const block = await budgetService.checkAdmission(target);
    return block == null ? null : { message: budgetBlockMessage(block) };
  });

  return wsHandler;
}
