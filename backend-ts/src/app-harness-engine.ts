/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AppConfig } from './config/app-config.js';
import type { JwtService } from './crypto/jwt.service.js';
import type { PathSandbox } from './harness/safety/path-sandbox.js';
import type { SessionTodoMapper } from './harness/todo/session-todo.mapper.js';
import type { ScheduledTaskService } from './schedule/scheduled-task.service.js';
import type { WatcherService } from './signal/watcher.service.js';
import type { SessionService } from './session/session.service.js';
import type { SessionRepository } from './session/session.repository.js';
import type { GitTokenResolver } from './session/types.js';
import type { ShellSessionManager, OutputManager } from './harness/shell/shell-session-manager.js';
import type { BackgroundTaskManager } from './harness/core/background-task-manager.js';
import type { RuntimeDataResolver } from './harness/runtime/runtime-data-resolver.js';
import type { ModelService } from './model/model.service.js';
import type { LlmAuthResolver } from './harness/llm/llm-auth.js';
import type { SystemSettingService } from './settings/settings.service.js';
import type { UserAgentModelService } from './model/user-agent-model.service.js';
import type { FeishuMessageService } from './feishu/message.service.js';
import type { MysqlFeishuMessageRepository } from './feishu/message.repository.js';
import type { DockerSendBytesBridge } from './harness/container/read-bytes-bridge.js';
import type { DingtalkMediaSendSupport } from './harness/tool/impl/dingtalk-tools.js';
import type { AgentDefinitionRegistry } from './harness/delegate/agent-definition-registry.js';
import type { SubagentExecutionMapper } from './harness/delegate/subagent-execution.mapper.js';
import type { LocalToolSessionRegistry } from './harness/local/local-tool-session-registry.js';
import type { LocalDeliveryFetchService } from './harness/local/delivery-fetch.service.js';
import type { SendFileStore } from './harness/tool/impl/send-media-tool.js';
import { toStaticUploadBase } from './harness/tool/impl/generate-image-tool.js';
import { DefaultFeaturedModelResolver } from './harness/tool/featured-model-resolver.js';
import type { SendDownloadTicketService } from './file/send-download-ticket.service.js';
import { SEND_DOWNLOAD_TICKET_TTL_MS } from './file/send-download-ticket.service.js';
import { harnessLog } from './harness/log.js';
import type { SubAgentVisibilityService } from './harness/delegate/subagent-visibility-service.js';
import type { BackgroundSubagentManager } from './harness/delegate/background-subagent-manager.js';
import type { MessageRepository } from './session/session.repository.js';
import type { SessionCompactionService } from './session/session-compaction.service.js';
import type { EmbedPageToolRegistry } from './harness/embed-page-tool-registry.js';
import type { McpToolsRegistry } from './harness/mcp/local/mcp-tools-registry.js';
import type { McpClientManager } from './harness/mcp/mcp-client-manager.js';
import type { HttpToolService } from './http-tool/http-tool.service.js';
import type { HttpApiExecutor } from './harness/tool/impl/http-api-executor.js';
import type { HarnessTuningSettings } from './settings/types.js';
import type { LlmAdapter } from './harness/llm/chat-request.js';
import type { PromptEngine } from './harness/core/prompt-engine.js';
import type { ContextManager } from './harness/core/context-manager.js';
import type { CompactionService } from './harness/core/compaction-service.js';
import type { CompactionArchiveService } from './harness/core/compaction-archive.service.js';
import type { CompactionConfig } from './harness/core/compaction-config.js';
import type { SessionHistoryLoader } from './harness/core/session-history-loader.js';
import type { ActiveContextCalculator } from './harness/core/active-context-calculator.js';
import type { SessionCompactionOrchestrator } from './harness/core/session-compaction-orchestrator.js';
import type { TokenEstimator } from './harness/core/token-estimator.js';
import type { CompactionModelResolver } from './harness/tool/compaction-model-resolver.js';
import type { LocalToolExecutor } from './harness/local/local-tool-executor.js';
import type { DangerAssessor } from './harness/tool/danger-assessor.js';
import type { ProxyApprover } from './harness/tool/proxy-approver.js';
import type { JevRiskAssessor } from './harness/tool/jev-risk-assessor.js';
import type { ApprovalModelResolver } from './harness/tool/approval-model-resolver.js';
import type { ApprovalRuleService } from './approval-rule/approval-rule.service.js';
import type { DockerToolRouter } from './harness/container/docker-tool-router.js';
import type { ApprovalRegistry } from './harness/approval/approval-registry.js';
import type { AskUserQuestionsRegistry } from './harness/tool/ask-user-questions-registry.js';
import type { InFlightToolRegistry } from './harness/core/in-flight-tool-registry.js';
import type { SessionTreeSignalPublisher } from './harness/approval/session-tree-signal-publisher.js';
import type { TaskNotificationDeliveryService } from './notification/task/delivery.service.js';
import type { OutboundSubscriptionService } from './openapi/outbound-subscription.service.js';
import type { SkillLoader } from './harness/skill/skill-loader.js';
import type { SkillSyncService } from './harness/skill/skill-sync-service.js';
import type { LocalSkillRegistry } from './harness/skill/local-skill-registry.js';
import type { LocalAgentsMdRegistry } from './harness/core/local-agents-md-registry.js';
import type { AgentExperienceService } from './agent/agent-experience.service.js';
import type { EnvironmentInfoProvider } from './harness/core/environment-info-provider.js';
import type { FileChangeRepository } from './session/session.repository.js';
import type { MysqlAgentRepository } from './agent/agent.repository.js';
import type { MysqlLlmModelRepository } from './model/model.repository.js';
import type { SessionActivityHeartbeat } from './session/session-activity-heartbeat.js';
import type { MemoryService } from './memory/memory.service.js';
import type { MemorySnapshotService } from './memory/memory-snapshot.service.js';
import type { McpLoadModeResolver } from './harness/mcp/workingset/mcp-load-mode.js';
import type { McpSyncService } from './harness/mcp/local/mcp-sync-service.js';
import type { RoutingMcpClientManager } from './harness/container/routing-mcp-client-manager.js';
import type { Db } from './db/db.js';

import { createDefaultToolRegistry } from './harness/tool/tool-registry.js';
import type { AgentReportSink } from './harness/tool/impl/report-issue-tool.js';
import type { AgentReportService } from './agent-report/agent-report.service.js';
import { createImageCallRecorder } from './usage/image-call-recorder.js';
import type { LlmCallService } from './usage/llm-call.service.js';
import { ToolDispatcher } from './harness/tool/tool-dispatcher.js';
import { createMcpReadOnlyLookup } from './harness/mcp/workingset/mcp-read-only-lookup.js';
import { CloudApprovalAssessor } from './harness/cloud-approval/cloud-approval-assessor.js';
import { CloudApprovalGate } from './harness/cloud-approval/cloud-approval-gate.js';
import { createCloudApprovalCallRecorder } from './usage/jev-call-recorder.js';
import type { CloudApprovalUserRepository } from './harness/cloud-approval/cloud-approval-user-repository.js';
import { CompactionSignalBus } from './harness/core/compaction-signal-bus.js';
import { AgentLoop } from './harness/core/agent-loop.js';
import { ProgressNoteService } from './harness/core/progress-note.service.js';
import type { ActivityService } from './session/activity.service.js';
import { HarnessService } from './harness/core/harness-service.js';
import { createChannelGroupTitleLookup } from './harness/core/channel-group-title.js';
import type { ExperienceIndexService } from './harness/experience/experience-index.service.js';
import { downloadFeishuMediaBuffer } from './feishu-media.js';
import { fetchFeishuMessageDetail } from './feishu/message-detail.js';
import { feishuSendTargetOf, sendFeishuFile, sendFeishuImage } from './feishu/media-sender.js';

export interface HarnessEngineDeps {
  cfg: AppConfig;
  apiPrefix: string;
  uploadDir: string;
  harnessTuning: HarnessTuningSettings;
  pathSandbox: PathSandbox;
  todoMapper: SessionTodoMapper;
  scheduledService: ScheduledTaskService;
  /** 信号哨兵服务晚绑定（V189）：harness 装配先于 openapi 装配，工具执行期经 thunk 取实例。 */
  getSignalWatcherService: () => WatcherService;
  sessionSvc: SessionService;
  sessionMap: SessionRepository;
  shellManager: ShellSessionManager;
  outputManager: OutputManager;
  backgroundTasks: BackgroundTaskManager;
  gitTokenResolver: GitTokenResolver;
  jwt: JwtService;
  userRepo: any;
  ecpInjector: any;
  companySsoInjector: any;
  larkUatInjector: any;
  settingService: SystemSettingService;
  userAgentModelService?: UserAgentModelService | null;
  runtimeResolver: RuntimeDataResolver;
  modelService: ModelService;
  /** LLM 出站凭证解析器（图片工具等 ecp 模式用）；缺省时只用模型配置的固定 Key。 */
  authResolver?: LlmAuthResolver;
  wechatBridges: any;
  feishuMessageService: FeishuMessageService;
  feishuMessageRepository: MysqlFeishuMessageRepository;
  /** 飞书群名称查询（feishu_chat.title 缓存，FeishuChatTitleService）：缺省时不注入飞书群名。 */
  feishuChatTitleService?: { titleOf(botId: string, chatId: string): Promise<string | null> } | null;
  getFeishuClient: (botId: number) => Promise<any>;
  sendBytesBridge: DockerSendBytesBridge;
  dingtalkMediaHolder: { current: DingtalkMediaSendSupport | null };
  definitionRegistry: AgentDefinitionRegistry;
  holder: { harness?: HarnessService; loop?: AgentLoop };
  subagentMapper: SubagentExecutionMapper;
  localToolSessions: LocalToolSessionRegistry;
  /** LOCAL 发送字节委托读取（2026-11-18-unified-send-media §6）。 */
  localDeliveryFetch: LocalDeliveryFetchService;
  /** 发送附件快照存储（2026-11-24-send-file-snapshot D3）：本地 / 多云分流与插表在实现里。必填。 */
  sendFileStore: SendFileStore;
  /**
   * 发送快照下载票据（2026-11-25）：通道发送失败时用它签发兜底下载链接。
   * 未注入 = 不给链接（工具行为同旧版）。
   */
  sendDownloadTickets?: SendDownloadTicketService | null;
  visibility: SubAgentVisibilityService;
  backgroundSubagentManager: BackgroundSubagentManager;
  messageRepo: MessageRepository;
  compactionSvc: SessionCompactionService;
  embedPageToolRegistry: EmbedPageToolRegistry;
  mcpToolsRegistry: McpToolsRegistry;
  routingMcpClient: McpClientManager;
  httpToolService: HttpToolService;
  httpApiExecutor: HttpApiExecutor;
  llmAdapter: LlmAdapter;
  promptEngine: PromptEngine;
  contextManager: ContextManager;
  compactionService: CompactionService;
  compactionArchiveService: CompactionArchiveService;
  compactionConfig: CompactionConfig;
  historyLoader: SessionHistoryLoader;
  activeContext: ActiveContextCalculator;
  orchestrator: SessionCompactionOrchestrator;
  tokenEstimator: TokenEstimator;
  compactionModelResolver: CompactionModelResolver;
  localToolExecutor: LocalToolExecutor;
  dangerAssessor: DangerAssessor;
  proxyApprover: ProxyApprover;
  jevRiskAssessor: JevRiskAssessor;
  approvalModelResolver: ApprovalModelResolver;
  approvalRuleService: ApprovalRuleService;
  dockerRouter: DockerToolRouter;
  /** 云端审批用户归属端口（2026-12-16）：findById + 按 session 回查 owner。 */
  cloudApprovalUserRepo: CloudApprovalUserRepository;
  approvalRegistry: ApprovalRegistry;
  askUserQuestionsRegistry: AskUserQuestionsRegistry;
  inFlightToolRegistry: InFlightToolRegistry;
  treeSignalPublisher: SessionTreeSignalPublisher;
  deliveryService: TaskNotificationDeliveryService;
  feishuAskMount: any;
  outboundSubscriptionService: OutboundSubscriptionService;
  skillLoader: SkillLoader;
  skillSync: SkillSyncService;
  localSkills: LocalSkillRegistry;
  localAgentsMd: LocalAgentsMdRegistry;
  agentRepo: MysqlAgentRepository;
  experienceService: AgentExperienceService;
  modelRepo: MysqlLlmModelRepository;
  fileChangeRepo: FileChangeRepository;
  envInfo: EnvironmentInfoProvider;
  db: Db;
  mcpSync: McpSyncService;
  mcpLoadModeResolver: McpLoadModeResolver;
  activityHeartbeat: SessionActivityHeartbeat;
  memoryService: MemoryService;
  /** 会话级长期记忆快照（V260）；缺省时 HarnessService 每轮实时查库（改造前行为）。 */
  memorySnapshotService?: MemorySnapshotService | null;
  wsRegistry: any;
  /** 团队经验库索引服务（技术方案 2026-10-24）：write_file/edit_file 落盘回调刷新索引。可选注入。 */
  experienceIndexService?: ExperienceIndexService | null;
  /**
   * 调用流水服务（技术方案 2026-11-24）：注入后 generate_image / edit_image 的每次调用
   * （含失败）记入 llm_call。可选依赖：未注入（精简装配 / 单测）时图片工具不记账。
   */
  llmCallService?: LlmCallService | null;
  /** 团队经验库挂载服务：buildContext 每轮幂等补挂（存量会话兜底）。可选注入。 */
  experienceMountService?: { syncForSession(workspace: string, agentId: number, enabled: boolean, refreshIndex?: boolean): void } | null;
  /** Agent 静默问题上报（2026-11-27）：report_issue 落库服务；缺省（精简装配/单测）时工具不注册。 */
  agentReportService?: AgentReportService | null;
  /**
   * 会话动态落库服务（技术方案 2026-11-30 §3.3）：执行进展播报旁路服务据此写 session_activity
   * （id 回填进实时事件，历史渲染才带得了锚点）。必填：缺省时播报只实时可见、不进历史。
   */
  activityService: ActivityService;
}

export interface HarnessEngineResult {
  toolRegistry: any;
  toolDispatcher: ToolDispatcher;
  compactionSignalBus: CompactionSignalBus;
  agentLoop: AgentLoop;
  harness: HarnessService;
}

export function assembleHarnessEngine(deps: HarnessEngineDeps): HarnessEngineResult {
  const d = deps as any;
  const { cfg, apiPrefix, uploadDir, harnessTuning } = d;

  // 飞书 Bot client 必存在获取（OD-8 去重）：Bot 不存在/未启用时统一报错文案。
  const requireFeishuClient = async (appId: string | number): Promise<any> => {
    const client = await d.getFeishuClient(Number(appId));
    if (client == null) throw new Error(`飞书Bot不存在或未启用: ${appId}`);
    return client;
  };
  const sendDownloadTickets = d.sendDownloadTickets ?? null;

  // 特色工具模型统一解析器（技术方案 2026-11-27 默认模型 + Agent 指定模型）：
  // 门控（HarnessService）与工具执行（generate_image / edit_image / text_to_speech）共用同一实例，
  // 避免两道门各查一套、口径漂移。运行期兜一层告警——缺依赖时 resolver 查询会抛错，
  // 门控逐能力 fail-closed（工具被隐藏），不能静默。
  if (d.modelRepo == null || d.agentRepo == null) {
    harnessLog('warn', '[featured-tools] modelRepo/agentRepo 未装配，特色工具闸口将逐能力 fail-closed（工具隐藏）');
  }
  const featuredModelResolver = new DefaultFeaturedModelResolver(d.modelRepo, d.agentRepo);

  // report_issue 落库端口（技术方案 2026-11-27 §5.3）：service 在装配上游已构造，直引即可。
  // 未注入（精简装配/单测）时 sink 为 null → 工具不注册（条件注册，缺省装配工具集不变）。
  const agentReportSink: AgentReportSink | null = d.agentReportService != null
    ? { report: (input) => d.agentReportService.reportFromTool(input) }
    : null;

  const toolRegistry = createDefaultToolRegistry({
    pathSandbox: d.pathSandbox,
    sessionTodoMapper: d.todoMapper,
    scheduledTaskService: d.scheduledService,
    getSignalWatcherService: d.getSignalWatcherService,
    sessionService: d.sessionSvc,
    sessionMapper: d.sessionMap,
    shellSessionManager: d.shellManager,
    outputManager: d.outputManager,
    backgroundTaskManager: d.backgroundTasks,
    gitTokenResolver: d.gitTokenResolver,
    jwtService: d.jwt,
    shellUserLookup: { findById: (id: number) => d.userRepo.findById(id) },
    shellEcpInjector: d.ecpInjector,
    shellCompanySsoInjector: d.companySsoInjector,
    shellLarkUatInjector: d.larkUatInjector,
    shellBaseUrlProvider: { getSiteBaseUrl: () => d.settingService.getSiteBaseUrl() },
    // host 模式浏览器直播录制：sidecar 靠 shell env 的 MAO_BROWSER_LIVE_RECORD 决定是否落盘
    shellBrowserLiveRecordProvider: {
      getBrowserLiveRecordEnabled: () => d.settingService.getBrowserLiveRecordEnabled(),
    },
    webSearch: () => d.settingService.getWebSearchConfig(),
    webPage: harnessTuning.webPage,
    runtimeDataResolver: d.runtimeResolver,
    imageModelLookup: featuredModelResolver,
    audioModelLookup: featuredModelResolver,
    llmAdapter: d.llmAdapter,
    agentReportSink,
    authResolver: d.authResolver,
    uploadDir,
    onFileChanged: d.experienceIndexService != null
      ? (absPath: string) => d.experienceIndexService!.refreshIfUnderRoot(absPath)
      : undefined,
    getUploadBaseUrl: async () => (await d.settingService.getUploadConfig()).baseUrl,
    uploadContextPath: apiPrefix,
    // 图片调用流水（2026-11-24）：接了 llmCallService 才开记账，否则两工具拿 null 记录器
    imageCallRecorder: d.llmCallService != null ? createImageCallRecorder(d.llmCallService) : null,
    weixinToolSupport: d.wechatBridges.toolSupport,
    weixinUploadService: d.wechatBridges.uploadService,
    weixinSendService: d.wechatBridges.sendService,
    feishuToolSupport: {
      resolveBotAppId: async (sessionId: number | null) => {
        if (sessionId == null) return null;
        const channel = await d.feishuMessageService.findSessionChannel(sessionId);
        return channel?.appId ?? null;
      },
    },
    feishuMediaDownloader: {
      download: async (appId: string, messageId: string, fileKey: string, type: 'image' | 'file', maxBytes: number) => {
        const client = await requireFeishuClient(appId);
        return downloadFeishuMediaBuffer(client, messageId, fileKey, type, maxBytes);
      },
    },
    feishuGroupMediaLookup: { findMediaByMessageId: (messageId: string) => d.feishuMessageRepository.findMediaByMessageId(messageId) } as never,
    feishuMessageDetailFetcher: {
      fetchMessageDetail: async (appId: string, messageId: string) => {
        const client = await requireFeishuClient(appId);
        const detail = await fetchFeishuMessageDetail(client, messageId);
        return detail == null ? null : { fileKey: detail.fileKey ?? null, fileName: detail.fileName ?? null, msgType: detail.msgType, postFiles: detail.postFiles ?? null };
      },
    },
    feishuMaxInboundFileBytes: Math.max(1, cfg.feishu.bot.file.maxInboundFileMb) * 1024 * 1024,
    feishuMediaSendSupport: {
      resolveSendTarget: async (sessionId: number | null) => {
        if (sessionId == null) return null;
        const channel = await d.feishuMessageService.findSessionChannel(sessionId);
        if (channel == null) return null;
        const target = feishuSendTargetOf(channel.appId, channel.chatId);
        // 边路回落到父会话时，p2p 消息落库要记到真正命中的会话上（边路在飞书侧没有行）
        target.sessionId = sessionId;
        const replyMessageId = await d.feishuMessageService.findReplyAnchorMessageId(sessionId, channel);
        if (replyMessageId != null) target.replyMessageId = replyMessageId;
        return target;
      },
      sendImage: async (target: any, image: any, sessionId: number | null) => {
        const client = await requireFeishuClient(target.appId);
        const messageId = await sendFeishuImage(client, target, image);
        if (messageId != null && sessionId != null && target.receiveIdType !== 'chat_id') {
          await d.feishuMessageService.recordP2pMessage(target.appId, messageId, sessionId, 'OUT');
        }
      },
      sendFile: async (target: any, fileName: string, file: any, sessionId: number | null) => {
        const client = await requireFeishuClient(target.appId);
        const messageId = await sendFeishuFile(client, target, fileName, file);
        if (messageId != null && sessionId != null && target.receiveIdType !== 'chat_id') {
          await d.feishuMessageService.recordP2pMessage(target.appId, messageId, sessionId, 'OUT');
        }
      },
    },
    sendBytesSupport: d.sendBytesBridge,
    localDeliveryFetchService: d.localDeliveryFetch,
    sendFileStore: d.sendFileStore,
    // 通道失败时的兜底下载链接（2026-11-25）：票据 + 站点 origin 拼出可直接下载的地址。
    // 拿不到 baseUrl 一律返回 null（不返回不可达链接），签发失败也不影响发送结果。
    sendDownloadLink: sendDownloadTickets == null
      ? null
      : async (fileId: string, userId: number) => {
        try {
          // 站点根地址优先（site 未配置时 getSiteBaseUrl 内部回落到 upload.baseUrl）；
          // 两者都没配 = 拿不到可达 origin，直接不返回链接
          const baseUrl = await d.settingService.getSiteBaseUrl();
          const origin = toStaticUploadBase(baseUrl ?? '', apiPrefix);
          if (origin === '') return null;
          const issued = sendDownloadTickets.issue(fileId, userId);
          const url = `${origin}${apiPrefix}/v1/files/send-download`
            + `?id=${encodeURIComponent(fileId)}&ticket=${encodeURIComponent(issued.ticket)}`;
          return { url, expiresAt: issued.expiresAt, ttlHours: Math.round(SEND_DOWNLOAD_TICKET_TTL_MS / 3_600_000) };
        } catch (e) {
          harnessLog('warn', 'send download link resolve failed', e);
          return null;
        }
      },
    dingtalkMediaSendSupport: {
      resolveSendTarget: (sessionId: number | null) => d.dingtalkMediaHolder.current?.resolveSendTarget(sessionId) ?? Promise.resolve(null),
      sendImage: async (target: any, bytes: any, fileName: string) => {
        if (d.dingtalkMediaHolder.current == null) throw new Error('钉钉通道未就绪');
        return d.dingtalkMediaHolder.current.sendImage(target, bytes, fileName);
      },
      sendFile: async (target: any, fileName: string, bytes: any) => {
        if (d.dingtalkMediaHolder.current == null) throw new Error('钉钉通道未就绪');
        return d.dingtalkMediaHolder.current.sendFile(target, fileName, bytes);
      },
    },
    definitionRegistry: d.definitionRegistry,
    get harnessService() { return d.holder.harness!; },
    get agentLoop() { return d.holder.loop!; },
    subagentExecutionMapper: d.subagentMapper,
    localToolSessionRegistry: d.localToolSessions,
    localToolExecutor: d.localToolExecutor,
    visibilityService: d.visibility,
    backgroundSubagentManager: d.backgroundSubagentManager,
    messageMapper: d.messageRepo as never,
    sessionCompactionService: d.compactionSvc,
    embedPageToolRegistry: d.embedPageToolRegistry,
    mcpToolsRegistry: d.mcpToolsRegistry,
    mcpClientManager: d.routingMcpClient,
    httpToolService: d.httpToolService,
    httpApiExecutor: d.httpApiExecutor,
    agentMapper: d.agentRepo as never,
  });

  // 云端审批（2026-12-16 技术方案）：评分器进程内单例（熔断状态按模型配置版本隔离），
  // 门接在 ToolDispatcher 所有执行分支之前；未注入（如精简测试装配）时零行为差异。
  const cloudApprovalAssessor = new CloudApprovalAssessor(
    d.llmCallService != null ? createCloudApprovalCallRecorder(d.llmCallService) : null,
  );
  const cloudApprovalGate = new CloudApprovalGate({
    settings: d.settingService,
    userRepo: d.cloudApprovalUserRepo,
    modelLookup: (id) => d.modelRepo.findById(id),
    assessor: cloudApprovalAssessor,
  });
  const toolDispatcher = new ToolDispatcher(
    toolRegistry, d.localToolExecutor, d.dangerAssessor, d.sessionMap,
    d.wsRegistry, d.askUserQuestionsRegistry, d.localToolSessions, d.treeSignalPublisher,
    d.backgroundTasks, d.deliveryService, d.feishuAskMount,
    d.proxyApprover, d.jevRiskAssessor, d.approvalModelResolver,
    (input: { userId: number; sessionId: number; requestId: string }) => d.outboundSubscriptionService.dispatchQuestionPending(input),
    d.approvalRuleService,
    d.dockerRouter,
    createMcpReadOnlyLookup({
      sessionMapper: d.sessionMap,
      loadModeResolver: d.mcpLoadModeResolver,
      toolsRegistry: d.mcpToolsRegistry,
    }),
    cloudApprovalGate,
  );
  const compactionSignalBus = new CompactionSignalBus();
  // 执行进展播报旁路服务（技术方案 2026-11-30 §3.3）：与 agent-loop 共用同一 LlmAdapter
  // （模型解析/出站凭证/重试全部复用），落库走会话动态表。无状态，全局一个实例即可。
  const progressNoteService = new ProgressNoteService(d.llmAdapter, d.activityService ?? null);
  const agentLoop = new AgentLoop(
    d.llmAdapter, d.promptEngine, d.contextManager, toolDispatcher, d.backgroundTasks,
    d.shellManager, d.activityHeartbeat, d.sessionSvc, d.orchestrator, d.activeContext, d.routingMcpClient,
    () => d.backgroundSubagentManager,
    compactionSignalBus,
    d.inFlightToolRegistry,
    progressNoteService,
  );
  d.holder.loop = agentLoop;
  d.holder.compactionSignalBus = compactionSignalBus;
  // 通道群聊名称查询：飞书读 feishu_chat.title 缓存（titleOf 内部 TTL 刷新 / 兜底），
  // 钉钉读 dingtalk_chat.title 快照（群入站回调 conversationTitle 落库）。
  const channelGroupTitleLookup = createChannelGroupTitleLookup({
    workspaceRoot: cfg.app.harness.workspaceRoot,
    feishuGroupTitle: d.feishuChatTitleService != null
      ? (appId: string, chatId: string) => d.feishuChatTitleService.titleOf(appId, chatId)
      : undefined,
    dingtalkGroupTitle: async (botId: number, conversationId: string) => {
      const row = await d.db.queryOne(
        'SELECT title FROM dingtalk_chat WHERE bot_id = ? AND conversation_id = ? LIMIT 1',
        [botId, conversationId],
      ) as { title?: string | null } | null;
      return row?.title ?? null;
    },
  });
  const harness = new HarnessService(
    agentLoop, toolRegistry, d.skillLoader, d.skillSync, d.localSkills, d.localAgentsMd,
    d.sessionMap, d.agentRepo as never, d.experienceService, d.modelRepo as never, d.fileChangeRepo as never,
    d.sessionSvc, d.compactionSvc, d.historyLoader, d.orchestrator,
    d.promptEngine, d.activeContext, d.compactionConfig, d.envInfo, d.db, d.routingMcpClient, d.mcpSync,
    {
      isEmbedSession: (sid: number) => d.embedPageToolRegistry.isEmbedSession(sid),
      isEmbedPageSession: (sid: number) => d.embedPageToolRegistry.isEmbedPageSession(sid),
    },
    d.memoryService,
    d.mcpLoadModeResolver,
    d.httpToolService,
    d.experienceMountService ?? null,
    cfg.app.harness.runtimeIdentityMode,
    featuredModelResolver,
    // report_issue 全局开关（2026-11-27 §3.3）：直读 settings（agentReportEnabled），每轮生效
    d.settingService,
    // 执行进展播报配置（2026-11-30 §3.4）：四键一次读齐 + fail-open，buildContext 快照
    d.settingService,
    // 用户级 Agent 模型偏好（2026-12-15）：buildContext 仅在 session.model_id 为空时兜底。
    d.userAgentModelService ?? null,
    // 会话级长期记忆快照（V260）：同一会话内记忆节冻结，不再每轮随记忆库变动。
    d.memorySnapshotService ?? null,
    // 通道群聊名称查询（工作区 → 群名称）：未注入时不向系统提示词注入群名称。
    channelGroupTitleLookup,
  );
  d.holder.harness = harness;

  return { toolRegistry, toolDispatcher, compactionSignalBus, agentLoop, harness };
}
