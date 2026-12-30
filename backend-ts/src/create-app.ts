import { SessionDispatchCoordinator } from './session/session-dispatch-coordinator.js';
import { createReviewIm } from './session/background-review-im.js';
import { BackgroundReviewRunner } from './session/background-review-runner.js';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fastifyLoggerOptions } from './common/structured-logger.js';
import { loadConfig, type AppConfig } from './config/app-config.js';
import { corsForRequest } from './config/cors-policy.js';
import { loadTrustedProxyAddresses } from './config/trusted-proxy.js';
import { createPool, dbTimeoutsFromConfig, Db } from './db/db.js';
import { runFlywayIfEnabled } from './db/flyway.js';
import { JwtService } from './crypto/jwt.service.js';
import { hashPassword, matchesPassword } from './crypto/password.js';
import { AuthService } from './auth/auth.service.js';
import { LoginLockout } from './auth/login-lockout.js';
import { LdapAuthService } from './auth/ldap-auth.service.js';
import { FeishuAuthService } from './auth/feishu-auth.service.js';
import { MysqlFeishuOauthStateRepository } from './auth/feishu-oauth.repository.js';
import { EcpAuthService } from './auth/ecp-auth.service.js';
import { createEcpCredentialsInjector } from './auth/ecp-credentials-injector.js';
import { EcpClient } from './auth/ecp.client.js';
import { EcpIdentityRepository } from './auth/ecp-identity.repository.js';
import { createLarkUatInjector } from './auth/lark-uat-injector.js';
import { MysqlEcpOauthStateRepository } from './auth/ecp-oauth.repository.js';
import { MysqlEcpSessionRepository } from './auth/ecp-session.repository.js';
import { MysqlCompanySsoTokenRepository } from './auth/company-sso-token.repository.js';
import { createCompanySsoTokenInjector } from './auth/company-sso-token-injector.js';
import { createEcpTokenProvider } from './auth/ecp-token-provider.js';
import { createLlmAuthResolver } from './harness/llm/llm-auth.js';
import { MysqlUserRepository } from './user/user.repository.js';
import { UserService } from './user/user.service.js';
import { createDefaultUserAvatarFactory } from './user/default-avatar.js';
import { GitCredentialService, assertGitCredentialSecret } from './user/git-credential.service.js';
import { SystemGitCredentialService } from './user/system-git-credential.service.js';
import { DefaultGitTokenResolver } from './user/git-token-resolver.js';
import { MysqlEnvVariableRepository } from './env/env-variable.repository.js';
import { EnvVariableService } from './env/env-variable.service.js';
import {
  MysqlPermissionRepository,
  MysqlRolePermissionRepository,
  MysqlRoleRepository,
  MysqlUserRoleRepository,
} from './permission/permission.repository.js';
import { PermissionService } from './permission/permission.service.js';
import { MysqlAgentExperienceRepository, MysqlAgentRepository, MysqlAgentSuggestedQuestionRepository } from './agent/agent.repository.js';
import { AgentExperienceService } from './agent/agent-experience.service.js';
import { AgentSuggestedQuestionService } from './agent/agent-suggested-question.service.js';
import { AgentService } from './agent/agent.service.js';
import { AgentRoleVisibilityRepository } from './agent/agent-role-visibility.repository.js';
import { AgentRoleVisibilityService } from './agent/agent-role-visibility.service.js';
import { MysqlMcpServerLookup } from './agent/mcp-validator.js';
import { MysqlLlmModelRepository, MysqlSessionModelRepository } from './model/model.repository.js';
import { MysqlUserAgentModelRepository } from './model/user-agent-model.repository.js';
import { UserAgentModelService } from './model/user-agent-model.service.js';
import { OpenAiChatClient } from './model/llm-chat.client.js';
import { OpenAiSpeechChatClient } from './harness/llm/openai-speech-llm-adapter.js';
import { AnthropicChatClient } from './model/anthropic-chat.client.js';
import { ResponsesChatClient } from './model/responses-chat.client.js';
import type { LlmChatClient, LlmModelConfig } from './model/types.js';
import { ModelService } from './model/model.service.js';
import { MysqlSystemSettingRepository } from './settings/settings.repository.js';
import { SystemSettingService, APPROVAL_DECISION_MODEL_ID_KEY, CLOUD_APPROVAL_POLICY_KEY } from './settings/settings.service.js';
import { runSettingsBootstrap } from './settings/settings-bootstrap.js';
import { MysqlUserCommandRepository } from './command/command.repository.js';
import { UserCommandService } from './command/command.service.js';
import {
  MysqlUserOnboardingPreferenceRepository,
  MysqlUserTaskPanelPreferenceRepository,
  MysqlUserWeixinPreferenceRepository,
} from './preference/preference.repository.js';
import { UserWeixinPreferenceService } from './preference/weixin-preference.service.js';
import { UserTaskPanelPreferenceService } from './preference/task-panel-preference.service.js';
import { ToolService } from './tool/tool.service.js';
import { MysqlAuditLogRepository } from './audit/audit.repository.js';
import { AuditLogService } from './audit/audit.service.js';
import { PathSandbox } from './harness/safety/path-sandbox.js';
import { SessionRepository, MessageRepository, FileChangeRepository } from './session/session.repository.js';
import { FailedSessionRecoveryService } from './session/failed-session-recovery.service.js';
import { SessionCompactionRepository, SessionCompactionEventRepository } from './session/session-compaction.repository.js';
import { SessionCompactionService } from './session/session-compaction.service.js';
import { SessionCompactionEventService } from './session/session-compaction-event.service.js';
import { GitOperationService } from './session/git-operation.service.js';
import { SessionService } from './session/session.service.js';
import { SessionTitleService } from './session/session-title.service.js';
import { ActivityService } from './session/activity.service.js';
import { RunTraceService } from './session/run-trace.service.js';
import { RunTraceRecordService } from './session/run-trace-record.service.js';
import { SessionActivityRepository, SessionTodoRepository, SubagentExecutionRepository } from './session/activity.repository.js';
import { MessageQueueService } from './session/message-queue.service.js';
import { MessageQueueRepository } from './session/message-queue.repository.js';
import { SessionActivityHeartbeat } from './session/session-activity-heartbeat.js';
import { ApprovalRuleRepository } from './approval-rule/approval-rule.repository.js';
import { ApprovalRuleService } from './approval-rule/approval-rule.service.js';
import { EnvironmentInfoProvider } from './harness/core/environment-info-provider.js';
import { FileEntityRepository, FileService } from './file/file.service.js';
import { WorkspaceBrowseService } from './file/workspace-browse.service.js';
import { WorkspaceGitService } from './file/workspace-git.service.js';
import { GitWriteOperationService } from './file/git-write-operation.service.js';
import { GitCommitMessageService } from './file/git-commit-message.service.js';
import { UploadTicketService } from './upload/upload-ticket.service.js';
import { SendFileEntityRepository, SendFileService } from './file/send-file.service.js';
import { SendDownloadTicketService } from './file/send-download-ticket.service.js';
import { SkillBundleService } from './skill/skill-bundle.service.js';
import { UserSkillService } from './skill/user-skill.service.js';
import { SkillDocService } from './skill/skill-doc.service.js';
import { SkillSyncService } from './harness/skill/skill-sync-service.js';
import { SkillViewService } from './harness/skill/skill-view.service.js';
import { SkillLoader } from './harness/skill/skill-loader.js';
import { BuiltinSkillCatalog, assertMutableRootSeparate, locateBuiltinRoot } from './harness/skill/builtin-skill-catalog.js';
import { ScheduledTaskDbStore } from './schedule/scheduled-task.store.js';
import { FeedbackRepository } from './feedback/feedback.repository.js';
import { FeedbackDbLookup, FeedbackService } from './feedback/feedback.service.js';
import { AgentReportRepository } from './agent-report/agent-report.repository.js';
import { AgentReportService } from './agent-report/agent-report.service.js';
import { ReleaseService } from './release/release.service.js';
import { McpSyncService } from './harness/mcp/local/mcp-sync-service.js';
import { HttpApiExecutor } from './harness/tool/impl/http-api-executor.js';
import { DangerAssessor } from './harness/tool/danger-assessor.js';
import { ProxyApprover } from './harness/tool/proxy-approver.js';
import { JevRiskAssessor } from './harness/tool/jev-risk-assessor.js';
import { DecisionModelResolver } from './harness/tool/decision-model-resolver.js';
import { ApprovalModelResolver } from './harness/tool/approval-model-resolver.js';
import { BudgetRepository, BudgetSpendStore } from './budget/budget.repository.js';
import { BudgetService } from './budget/budget.service.js';
import { AskUserQuestionsRegistry } from './harness/tool/ask-user-questions-registry.js';
import { InFlightToolRegistry } from './harness/core/in-flight-tool-registry.js';
import { AgentLoop } from './harness/core/agent-loop.js';
import { HarnessService } from './harness/core/harness-service.js';
import { WorkspaceRulesSnapshotRepository } from './harness/core/workspace-rules-snapshot.repository.js';
import { WorkspaceRulesSnapshotService } from './harness/core/workspace-rules-snapshot.service.js';
import { MemorySnapshotRepository } from './memory/memory-snapshot.repository.js';
import { MemorySnapshotService } from './memory/memory-snapshot.service.js';
import { ExperienceIndexService, EXPERIENCE_ROOT_SUBDIR } from './harness/experience/experience-index.service.js';
import { ExperienceMountService } from './harness/experience/experience-mount.service.js';
import { CompactionSignalBus } from './harness/core/compaction-signal-bus.js';
import { BackgroundTaskManager } from './harness/core/background-task-manager.js';
import { createAgentExecutor } from './harness/core/agent-executor.js';
import { LocalAgentsMdRegistry } from './harness/core/local-agents-md-registry.js';
import { RuntimeDataResolver } from './harness/runtime/runtime-data-resolver.js';
import { ChannelWorkspaceLabelService } from './file/channel-workspace-label.service.js';
import { FeishuBotAvatarService } from './feishu/bot-avatar.service.js';
import { ShellSessionManager, OutputManager } from './harness/shell/shell-session-manager.js';
import { SessionTodoMapper } from './harness/todo/session-todo.mapper.js';
import { LocalSkillRegistry } from './harness/skill/local-skill-registry.js';
import { LocalToolSessionRegistry } from './harness/local/local-tool-session-registry.js';
import { SessionShellEnvBuilder } from './harness/local/session-shell-env.js';
import { LocalFileFetchService } from './harness/local/local-file-fetch.service.js';
import { LocalDeliveryFetchService } from './harness/local/delivery-fetch.service.js';
import { RemoteFileProxyService } from './file/remote-file-proxy.service.js';
import { LocalToolExecutor } from './harness/local/local-tool-executor.js';
import { AgentDefinitionRegistry } from './harness/delegate/agent-definition-registry.js';
import { SubagentExecutionMapper } from './harness/delegate/subagent-execution.mapper.js';
import { SubagentInvocationService } from './harness/delegate/subagent-invocation.service.js';
import { SubagentResultDeliveryService } from './harness/delegate/subagent-result-delivery.service.js';
import { ApprovalRegistry } from './harness/approval/approval-registry.js';
import { SessionTreeSignalPublisher } from './harness/approval/session-tree-signal-publisher.js';
import { StreamingWsRegistry, sendToSessionAudienceCompat } from './session/ws/streaming-ws-registry.js';
import { wsEvent } from './session/ws/ws-event.js';
import { toSessionVO } from './session/session-vo.js';
import type { LlmModelRef, Session } from './session/types.js';
import { EmbedPageToolRegistry, resolveEmbedPageToolTimeoutMs } from './harness/embed-page-tool-registry.js';
import { TerminalManager } from './harness/terminal/terminal-manager.js';
import { TerminalWsHandler } from './harness/terminal/terminal-ws-handler.js';
import type { RemoteTerminalInfo } from './harness/terminal/remote-terminal.js';
import type { TerminalCloseReason } from './harness/terminal/terminal-manager.js';
import { LocalTerminalRelay } from './harness/terminal/local-terminal-relay.js';
import { TerminalHostHandler } from './harness/terminal/terminal-host-handler.js';
import { WebhookSecretCipher } from './notification/task/webhook-secret-cipher.js';
import { LlmUsageRepository, LlmUsageService } from './usage/llm-usage.service.js';
import { LlmCallRepository } from './usage/llm-call.repository.js';
import { LlmCallService } from './usage/llm-call.service.js';
import { createImageCallRecorder } from './usage/image-call-recorder.js';
import { createJevCallRecorder } from './usage/jev-call-recorder.js';
import { CloudApprovalUserRepository } from './harness/cloud-approval/cloud-approval-user-repository.js';
import { RecordingLlmChatClient } from './usage/recording-llm-chat-client.js';
import { MysqlFeishuBindingRepository } from './feishu/binding.repository.js';
import { FeishuInboundProcessor } from './feishu/inbound-processor.js';
import { MysqlFeishuPendingBindingRepository } from './feishu/pending-binding.repository.js';
import type { FeishuPendingBindingMessage } from './feishu/pending-binding.repository.js';
import { replayFeishuPendingMessage } from './feishu/pending-replay.js';
import { createFeishuPendingBindingRecovery } from './feishu/pending-binding-recovery.js';
import { completePendingAfterBind, feishuUnionIdOf } from './channel-bind/bind-flow.js';
import { registerFeishuPendingBindingRoutes } from './feishu/binding.routes.js';
import type { DingtalkMediaSendSupport } from './harness/tool/impl/dingtalk-tools.js';
import { FeishuAskFormStore } from './feishu/ask-form-store.js';
import { FeishuActiveProgressRegistry } from './feishu/active-progress.js';
import { createFeishuAskMount } from './feishu/ask-mount.js';
import { createPlatformQueueRelay, registerUploadStatic, createTerminalAudit } from './app-utils.js';
import { createRunningChannelResolver } from './feishu/inbound-queue-view.js';
import type { FeishuNormalizedMessage } from './feishu/types.js';
import { MysqlApiTokenRepository, MysqlOutboundDeliveryRepository, MysqlOutboundSubscriptionRepository, MysqlWebhookTriggerRepository } from './openapi/openapi.repository.js';
import { ApiTokenService } from './openapi/api-token.service.js';
import { ApiTokenCipher } from './openapi/api-token-cipher.js';
import { FixedWindowRateLimiter } from './openapi/rate-limiter.js';
import { OutboundSubscriptionService } from './openapi/outbound-subscription.service.js';
import { GenericHttpWebhookSender } from './openapi/generic-webhook-sender.js';
import { OpenApiCallLogService } from './openapi/open-api-call-log.service.js';
import { MysqlHttpToolRepository } from './http-tool/http-tool.repository.js';
import { HttpToolService } from './http-tool/http-tool.service.js';
import { HttpToolValidatorImpl, MysqlHttpToolLookup } from './http-tool/http-tool-validator.js';
import { HttpToolHeaderCipher } from './http-tool/http-tool-cipher.js';
import { buildDepsEnv } from './harness/container/session-envelope-builder.js';
import { ContainerScriptProbe } from './harness/container/container-script-probe.js';
import { expandHome, resolveSendDir, resolveShareDir, runtimeSessionCleanup } from './app-utils.js';
import { registerAllRoutes } from './app-routes.js';
import { DeviceRepository } from './device/device.repository.js';
import { DeviceService } from './device/device.service.js';
import { SharedWorkspaceRepository } from './shared-workspace/shared-workspace.repository.js';
import { SharedWorkspaceService } from './shared-workspace/shared-workspace.service.js';
import { SessionUserStateRepository } from './session/session-user-state.repository.js';
import { registryDevicePresence } from './device/device.presence.js';
import { registerAppHooks } from './app-hooks.js';
import { assembleContainerRuntime } from './app-container-runtime.js';
import { BrowserDepsService } from './browser-deps/browser-deps.service.js';
import { SkillDepsService } from './skill-deps/skill-deps.service.js';
import { createBrowserDepsProvider } from './skill-deps/providers/browser-deps.provider.js';
import { createLarkDepsProvider } from './skill-deps/providers/lark-deps.provider.js';
import { RoleSkillGrantRepository } from './permission/role-skill-grant.repository.js';
import { RoleSkillGrantService } from './permission/role-skill-grant.service.js';
import { assembleLlmEngine } from './app-llm-engine.js';
import { assembleNotificationServices } from './app-notification-services.js';
import { PENDING_ESCALATION_DELAY_MS } from './notification/task/delivery.service.js';
import type { WatcherService } from './signal/watcher.service.js';
import { assembleOpenApiServices } from './app-openapi-services.js';
import { assembleWeixinServices } from './app-weixin-services.js';
import { assembleFeishuHandler } from './app-feishu-handler.js';
import { createHostIo, HostStatusService, hostDiskProbes } from './statistics/host-status.service.js';
import { assembleFeishuMessaging } from './app-feishu-messaging.js';
import { assembleLifecycle } from './app-lifecycle.js';
import { assembleWeixinMcpServices } from './app-weixin-mcp-services.js';
import { assembleHarnessEngine } from './app-harness-engine.js';
import { assembleWsHandler } from './app-ws-handler.js';
import { assembleSessionServices } from './app-session-services.js';
import { BrowserReplayArchiveRepository } from './browser-replay/browser-replay-archive.repository.js';
import { BrowserReplayLifecycleService } from './browser-replay/browser-replay-lifecycle.service.js';
import { ObjectStorageClient } from './upload/object-storage.client.js';
import { isRuntimeMaintenanceActiveBackend } from './harness/core/deploy-lock.js';
import type { ObjectStorageProvider } from './upload/object-storage.client.js';
import { errorText } from './common/errors.js';

export interface MaoApp {
  app: FastifyInstance;
  close(): Promise<void>;
}

/**
 * 装配期共享上下文：集中管理 createMaoApp 内部的延迟解引用变量。
 * 这些变量在构造顺序上晚于某些 service 的构造，通过 ctx 属性访问
 * 使依赖关系显式化，避免散落的 let + 闭包捕获。
 */
export interface AppContext {
  db: Db;
  /** 飞书入站处理器：构造于 feishu AuthService 之后，pendingBinding 回调延迟解引用。 */
  pendingBindingProcessor: FeishuInboundProcessor | undefined;
  /** 飞书待绑定消息不匹配通知：同上，延迟解引用。 */
  notifyFeishuPendingMismatch: ((pending: { appId: number; event: FeishuNormalizedMessage }) => Promise<void>) | undefined;
  /** 终端管理器：会话删除回调延迟解引用。 */
  terminalManagerRef: TerminalManager | null;
  /** 本地任务中继终端注册表：构造晚于 SessionService，会话删除回调延迟解引用（2026-11-18 §4.3）。 */
  terminalRelayRef: LocalTerminalRelay | null;
  /** 终端主机连接管理：构造晚于 wsHandler，device_status 广播回调延迟解引用。 */
  terminalHostHandlerRef: TerminalHostHandler | null;
  /** 定时任务清理回调：会话删除路径延迟解引用。 */
  deleteScheduledTasksForSession: ((sessionId: number) => Promise<void>) | null;
  /** MCP 同步服务：会话删除路径延迟解引用。 */
  mcpSyncRef: McpSyncService | null;
  /** 容器运行时激活标志：幂等激活用。 */
  containerRuntimeActive: boolean;
  /** 浏览器回放归档生命周期：构造晚于会话服务，删除钩子延迟调用。 */
  browserReplayLifecycleServiceRef: BrowserReplayLifecycleService | null;
  /** 流式 WS 处理器：会话删除停浏览器回调延迟解引用（租约方案 §3.2/D7）。 */
  streamingWsHandlerRef: { stopBrowserLiveForSession(sessionId: number): void } | null;
  /** 幂等关闭 Promise：drain 监听器与 SIGTERM 可能同时触发。 */
  closing: Promise<void> | null;
}

export async function createMaoApp(cfg: AppConfig = loadConfig(), existing?: FastifyInstance): Promise<MaoApp> {
  assertGitCredentialSecret(cfg.app.gitCredential.secretKey);
  await runFlywayIfEnabled(cfg);
  const pool = createPool(cfg);
  const db = new Db(pool, dbTimeoutsFromConfig(cfg));
  const browserReplayArchiveRepository = new BrowserReplayArchiveRepository(db);
  const browserReplayObjectStorage = new ObjectStorageClient();
  const browserReplayInvalidators: {
    invalidateSession?: (sessionId: number) => void;
    invalidateSessionTimelines?: (sessionId: number) => void;
  } = {};
  const ctx: AppContext = {
    db,
    pendingBindingProcessor: undefined,
    notifyFeishuPendingMismatch: undefined,
    terminalManagerRef: null,
    terminalRelayRef: null,
    terminalHostHandlerRef: null,
    deleteScheduledTasksForSession: null,
    mcpSyncRef: null,
    containerRuntimeActive: false,
    browserReplayLifecycleServiceRef: null,
    streamingWsHandlerRef: null,
    closing: null,
  };
  const settingsSecret = process.env.SETTINGS_SECRET ?? '';
  const settingRepo = new MysqlSystemSettingRepository(db);
  await runSettingsBootstrap(settingRepo, settingsSecret);
  // 上传上限后台可配：multipart 截断阈值取配置值与默认 1GB 的较大者，避免后台调大后被 multipart 层先截断
  const bootstrapSettings = new SystemSettingService(settingRepo, { findById: async () => null }, { findById: async () => null }, { workspaceRoot: '', skillsDir: '' }, settingsSecret);
  const bootstrapUploadCfg = await bootstrapSettings.getUploadConfig();
  const multipartLimitMb = Math.max(1024, bootstrapUploadCfg.maxSizeMb);
  // Agent 线程池/WS 超时/harness 调参启动时从 DB 构建，后台改动需重启生效；调度参数走 getter 即时生效
  const agentRuntimeCfg = await bootstrapSettings.getAgentRuntimeConfig();
  const harnessTuning = await bootstrapSettings.getHarnessTuningConfig();
  const terminalCfg = await bootstrapSettings.getTerminalConfig();
  const app = existing ?? Fastify({ logger: fastifyLoggerOptions, trustProxy: loadTrustedProxyAddresses(), bodyLimit: Math.max(52, multipartLimitMb + 2) * 1024 * 1024 });
  const hasher = { hash: hashPassword, matches: matchesPassword };
  const jwt = new JwtService(cfg.jwt.secret, cfg.jwt.expiration, cfg.jwt.refreshExpiration, cfg.jwt.shellExpiration);

  const apiPrefix = cfg.server.servlet.contextPath || '/api';
  const ssoExchangePath = `${apiPrefix}/v1/auth/sso/exchange`;
  await app.register(cors, {
    delegator: async (request: FastifyRequest) => corsForRequest(request, ssoExchangePath, bootstrapSettings),
  });
  await app.register(multipart, { limits: { fileSize: multipartLimitMb * 1024 * 1024, files: 500 } });
  const uploadDir = resolve(expandHome(cfg.app.file.uploadDir));
  mkdirSync(uploadDir, { recursive: true });
  // 新建用户没有头像时的默认头像（姓名首字 + 哈希底色 SVG，写 uploads/avatars/）。
  const defaultUserAvatar = createDefaultUserAvatarFactory(uploadDir);
  // 客户端发布暂存区（管理后台 / mao-cli 两阶段上传）：与 uploadDir 平级，
  // 绝不挂进 /uploads/ 静态树（jwt-hook 对整树免鉴权），半成品不可被公开下载。
  const releaseStagingDir = resolve(join(dirname(uploadDir), 'releases-staging'));
  const releaseService = new ReleaseService(join(uploadDir, 'releases'), releaseStagingDir);
  // 发送附件快照根（技术方案 2026-11-24-send-file-snapshot D2）：与 uploadDir 平级，
  // 不挂进 Nginx、不进容器挂载清单。resolveSendDir 对「落在 uploadDir 之内」启动即拒——
  // 那种配置会让本该鉴权下载的快照变成 /uploads/ 免鉴权公开 + 容器可改写。
  const sendDir = resolveSendDir(cfg.app.file.sendDir, uploadDir);
  mkdirSync(sendDir, { recursive: true });
  // 公共共享目录（共享目录方案 §3.1）：与 uploadDir 同口径启动兜底创建，
  // 容器模式 ro 挂载前保证宿主机源目录存在（docker -v 对缺失源虽会自动建空目录，
  // 但属主会是 root，这里以后端运行用户创建，管理员投放时属主一致）。
  // resolveShareDir 对空值/相对路径启动即拒：静默按 cwd 解析会把后端工作树
  // （含 .env 密钥）ro 挂进所有用户容器（round-02 review Bug 1）。
  const shareDir = resolveShareDir(cfg.app.harness.shareDir);
  mkdirSync(shareDir, { recursive: true });
  // share 按 Agent 隔离（2026-11-09 形态 C）：容器内改为挂两条子路径
  // （agent-experience/{agentId} 与 agents/{agentId}），启动兜底创建 agents/ 父目录；
  // 具体 Agent 子目录由挂载校验（assertSafe）与运行时按需创建。
  mkdirSync(join(shareDir, 'agents'), { recursive: true });
  await registerUploadStatic(app, uploadDir, apiPrefix);
  await app.register(swagger, {
    openapi: { info: { title: 'Mao API', version: '0.1.0' } },
  });
  await app.register(swaggerUi, { routePrefix: '/swagger-ui' });

  const userRepo = new MysqlUserRepository(db);
  const roleRepo = new MysqlRoleRepository(db);
  const permRepo = new MysqlPermissionRepository(db);
  const rolePermRepo = new MysqlRolePermissionRepository(db);
  const userRoleRepo = new MysqlUserRoleRepository(db);
  const permissionService = new PermissionService(roleRepo, permRepo, rolePermRepo, userRoleRepo, userRepo);
  // 邮箱变更监听（决策 2）：闭包延迟绑定 notifPref（装配顺序上它构造于后），
  // 仅在资料更新的请求处理期被调用，不存在时序风险。
  const userService = new UserService(
    userRepo, permissionService, hasher,
    (userId, email) => notifPref.refreshEmailAddress(userId, email),
    defaultUserAvatar,
  );
  const ldap = new LdapAuthService(
    userRepo, userRoleRepo, jwt,
    async () => (await settingService.getLdapConfig()),
    defaultUserAvatar,
  );
  const authService = new AuthService(
    userRepo, jwt, hasher, ldap, permissionService,
    () => settingService.passwordLoginEnabled(),
    new LoginLockout(),
  );
  const earlyFeishuBinding = new MysqlFeishuBindingRepository(db);
  const pendingBindingMessages = new MysqlFeishuPendingBindingRepository(db);
  // pendingBindingProcessor / notifyFeishuPendingMismatch 已迁移到 ctx（延迟解引用）
  const feishu = new FeishuAuthService(
    userRepo, userRoleRepo, new MysqlFeishuOauthStateRepository(db), jwt, async () => (await settingService.getFeishuOAuthConfig()),
    undefined,
    async (user, targetUserId, state) => {
      if (user.id != null && user.feishuUserId != null && user.feishuUserId !== '') {
        await earlyFeishuBinding.bind(targetUserId ?? user.id, user.feishuUserId);
      }
      if (state != null && ctx.pendingBindingProcessor != null) {
        const pending = await pendingBindingMessages.claim(state);
        if (pending != null) {
          try {
            await replayFeishuPendingMessage(ctx.pendingBindingProcessor, pending);
            await pendingBindingMessages.complete(state!);
          } catch (error) {
            await pendingBindingMessages.release(state!);
            console.error(`恢复飞书待绑定消息失败, state=${state}`, error);
          }
        }
      }
    },
    defaultUserAvatar,
  );
  const ecpOAuthRepo = new MysqlEcpOauthStateRepository(db);
  const ecpIdentityRepo = new EcpIdentityRepository(db, defaultUserAvatar);
  const ecpSessionRepo = new MysqlEcpSessionRepository(db, settingsSecret);
  const companySsoTokenRepo = new MysqlCompanySsoTokenRepository(db, settingsSecret);
  // ECP 换票（登录 / 续期）必须让 LLM 凭证缓存同步失效，而 EcpTokenProvider 装配在 ecpAuth 之后：
  // 用转发器晚绑定，避免把两处构造顺序绑死。
  const ecpSessionRotated: { target: ((userId: number) => void) | null } = { target: null };
  const ecpAuth = new EcpAuthService(
    userRepo,
    ecpOAuthRepo,
    ecpIdentityRepo,
    ecpSessionRepo,
    jwt,
    authService,
    () => settingService.getEcpConfig(),
    undefined,
    async (user, state) => {
      if (user.id == null) return;
      // 返回值透出重放结局：通道绑定回调据此分档渲染（不得把「重放失败」报成绑定成功）
      return completePendingAfterBind<FeishuPendingBindingMessage>({
        state,
        bindUserId: user.id,
        claim: (s) => pendingBindingMessages.claim(s),
        unionIdOf: feishuUnionIdOf,
        findUserIdByUnionId: (unionId) => earlyFeishuBinding.findUserIdByUnionId(unionId),
        bind: (userId, unionId) => earlyFeishuBinding.bind(userId, unionId),
        replay: async (pending) => {
          if (ctx.pendingBindingProcessor == null) throw new Error('飞书入站处理器未就绪');
          await replayFeishuPendingMessage(ctx.pendingBindingProcessor, pending);
        },
        complete: (s) => pendingBindingMessages.complete(s),
        release: (s) => pendingBindingMessages.release(s),
        failClaimed: (s) => pendingBindingMessages.failClaimed(s),
        notifyMismatch: async (pending) => {
          await ctx.notifyFeishuPendingMismatch?.(pending);
        },
      });
    },
    (userId) => ecpSessionRotated.target?.(userId),
  );
  // 飞书密码绑定（技术方案 2026-11-19-channel-password-bind §4.3）：预览 / complete 路由。
  // replay 经 ctx 延迟解引用——pendingBindingProcessor 在 app-feishu-handler 装配完成后才存在。
  registerFeishuPendingBindingRoutes(app, {
    jwt,
    binding: earlyFeishuBinding,
    pendingBindingMessages,
    currentUser: async (userId) => {
      const user = await userRepo.findById(userId).catch(() => null);
      return user == null ? null : { id: userId, username: user.username, disabled: user.status != null && user.status === 0 };
    },
    replay: async (pending) => {
      if (ctx.pendingBindingProcessor == null) throw new Error('飞书入站处理器未就绪');
      await replayFeishuPendingMessage(ctx.pendingBindingProcessor, pending);
    },
    notifyMismatch: async (pending) => {
      await ctx.notifyFeishuPendingMismatch?.(pending);
    },
  });

  const gitCredentials = new GitCredentialService(db, cfg.app.gitCredential.secretKey);
  // 系统默认 Git 凭据（技术方案 2026-11-12）：管理员按域名托管默认 Token，用户缺域时兜底；
  // 与用户凭据共用 APP_GIT_CREDENTIAL_SECRET，表空 = 功能未启用。
  const systemGitCredentials = new SystemGitCredentialService(db, cfg.app.gitCredential.secretKey);
  // 说明：凭据注入统一走 GitTokenResolver（技术方案 2026-11-06），其构造依赖 agentRepo(:384) /
  // settingService(:435) / sessionRepo(:467)，因此延后到 sessionRepo 之后创建（见下方 gitTokenResolver）。
  // gitCredentials 实例保留：仍供 user/admin 凭据路由（app-routes 侧）直接使用。

  const auditRepo = new MysqlAuditLogRepository(db);
  const auditService = new AuditLogService(auditRepo);

  // 开放接口：API Token 身份层（preHandler 的 mao_ 前缀查库降级）+ 共享限流器
  const apiTokenRepo = new MysqlApiTokenRepository(db);
  const apiTokenCipher = new ApiTokenCipher(cfg.app.openapi.tokenSecretKey);
  const apiTokenService = new ApiTokenService(apiTokenRepo, apiTokenCipher);
  const openApiRateLimiter = new FixedWindowRateLimiter();
  const openCallLogHolder: { current: OpenApiCallLogService | null } = { current: null };

  registerAppHooks({
    app, jwt, apiTokenService, openCallLogHolder, auditService, userRepo, ssoExchangePath,
  });


  const agentRepo = new MysqlAgentRepository(db);
  const experienceService = new AgentExperienceService(new MysqlAgentExperienceRepository(db));
  const suggestedQuestionService = new AgentSuggestedQuestionService(new MysqlAgentSuggestedQuestionRepository(db));
  // 模型「当前用户 ECP Token」凭证解析链（技术方案 2026-11-19）：
  // provider 对 user_ecp_session 解密取票（60s 正缓存、失败不缓存；登录/续期换票时经 ecpSessionRotated 立即失效），
  // resolver 被所有 LLM 出口共享。
  const ecpTokenProvider = createEcpTokenProvider(ecpSessionRepo, {
    isEnabled: () => ecpAuth.isEnabled(),
  });
  // 登录 / 续期换票后立刻清掉该用户的明文缓存，杜绝「旧票在 60s TTL 内继续发请求」的 401 窗口。
  ecpSessionRotated.target = (userId) => ecpTokenProvider.invalidate(userId);
  const llmAuthResolver = createLlmAuthResolver(ecpTokenProvider);
  const modelRepo = new MysqlLlmModelRepository(db);
  // 技能依赖服务在容器运行时装配（runtimeModeResolver）之后才能构造；Agent / 角色授权保存钩子经
  // 此转发器晚绑定——保存路径不等待装配，装配前保存只丢一次 ensure（下次保存或手动安装兜底）。
  const skillDepsForward: { target: SkillDepsService | null } = { target: null };
  const roleSkillGrantCleaner: { deleteByAgentId?: (agentId: number) => Promise<void> } = {};
  const agentRoleVisibility = new AgentRoleVisibilityService(
    new AgentRoleVisibilityRepository(db),
    permissionService,
  );
  const agentService = new AgentService(agentRepo, experienceService, suggestedQuestionService, modelRepo, {
    ensureForSkills: (names) => skillDepsForward.target?.ensureForSkills(names),
  }, {
    deleteByAgentId: (id) => roleSkillGrantCleaner.deleteByAgentId?.(id) ?? Promise.resolve(),
  }, agentRoleVisibility);
  const llmCallService = new LlmCallService(
    new LlmCallRepository(db),
    {
      findUsername: async (id) => {
        const user = await userRepo.findById(id);
        return user ? { username: user.username, displayName: user.displayName } : null;
      },
    },
    {
      findName: async (id) => {
        const agent = await agentRepo.findById(id);
        return agent?.name ?? null;
      },
    },
    // 兜底价格缓存（60s TTL）：价格未随 LlmModelConfig 下发的调用路径按 modelId 回查模型行
    (id) => modelRepo.findById(id),
  );
  const modelChatClient = new RecordingLlmChatClient(
    new OpenAiChatClient({ timeoutMs: harnessTuning.llm.callTimeoutSeconds * 1000, authResolver: llmAuthResolver }),
    llmCallService,
  );
  const anthropicChatClient = new RecordingLlmChatClient(
    new AnthropicChatClient({ timeoutMs: harnessTuning.llm.callTimeoutSeconds * 1000, authResolver: llmAuthResolver }),
    llmCallService,
  );
  const responsesChatClient = new RecordingLlmChatClient(
    new ResponsesChatClient({ timeoutMs: harnessTuning.llm.callTimeoutSeconds * 1000, authResolver: llmAuthResolver }),
    llmCallService,
  );
  const speechChatClient = new RecordingLlmChatClient(
    new OpenAiSpeechChatClient({
      rateLimitMaxRetries: harnessTuning.llm.rateLimitMaxRetries,
      rateLimitRetryDelaySeconds: harnessTuning.llm.rateLimitRetryDelaySeconds,
      rateLimitMaxRetryDelaySeconds: harnessTuning.llm.rateLimitMaxRetryDelaySeconds,
      callTimeoutSeconds: harnessTuning.llm.callTimeoutSeconds,
      httpCallTimeoutSeconds: harnessTuning.llm.httpCallTimeoutSeconds,
      streamIdleTimeoutSeconds: harnessTuning.llm.streamIdleTimeoutSeconds,
    }, llmAuthResolver),
    llmCallService,
  );
  const llmChatClients = new Map<string, LlmChatClient>([
    ['anthropic', anthropicChatClient],
    ['openai-responses', responsesChatClient],
    ['openai-speech', speechChatClient],
  ]);
  /** 连通性测试、飞书溢出摘要等非流式链路共用的按 apiProtocol 协议路由（与 LlmAdapterFacade 同策略）。 */
  const routeChatClient = (config: LlmModelConfig): LlmChatClient => {
    const code = config.apiProtocol?.trim().toLowerCase();
    if (code != null && llmChatClients.has(code)) return llmChatClients.get(code)!;
    return modelChatClient;
  };
  const modelService = new ModelService(
    modelRepo,
    new MysqlSessionModelRepository(db),
    modelChatClient,
    llmChatClients,
    // 写侧校验：authType=ecp 要求 ECP 飞书登录已启用（与读侧 provider 同源判定）。
    () => ecpAuth.isEnabled(),
    {
      authResolver: llmAuthResolver,
      recorder: createImageCallRecorder(llmCallService),
    },
    // 特色工具模型绑定（2026-11-27）：删除模型清理 Agent 绑定、类型变更守卫。
    agentRepo,
    // 前置决策引用保护：被 approval.decisionModelId 选中的模型拒绝删除/停用/改类型。
    async () => (await settingRepo.findByKey(APPROVAL_DECISION_MODEL_ID_KEY))?.value ?? null,
    // 云端审批引用保护（2026-12-16）：cloudApproval.policy.decisionModelId 同款守卫；
    // enabled=false 时无运行期引用，但保存的模型 id 仍是显式配置，保留保护（先改设置再动模型）。
    async () => {
      const raw = (await settingRepo.findByKey(CLOUD_APPROVAL_POLICY_KEY))?.value ?? null;
      if (raw == null || raw.trim() === '') return null;
      try {
        const parsed = JSON.parse(raw) as { decisionModelId?: unknown };
        const id = parsed.decisionModelId;
        return (typeof id === 'number' && Number.isInteger(id) && id > 0) ? String(id) : null;
      } catch {
        return null;
      }
    },
    // 拉取模型列表（管理后台模型表单）：ECP 凭证方式解析当前管理员本人的 ECP Token。
    { authResolver: llmAuthResolver },
  );

  const settingService = new SystemSettingService(
    settingRepo,
    { findById: (id) => agentRepo.findById(id) },
    { findById: (id) => modelRepo.findById(id) },
    {
      workspaceRoot: cfg.app.harness.workspaceRoot,
      skillsDir: cfg.app.harness.skillsDir,
    },
    settingsSecret,
    // 云端审批守卫（P1-2）：FORCE_ON 用户存在时禁止清空决策模型；update/updateBatch/专用 PUT 同闸
    () => userRepo.countCloudApprovalForceOn(),
  );
  const userAgentModelService = new UserAgentModelService(
    new MysqlUserAgentModelRepository(db),
    settingService,
    agentRepo,
    modelRepo,
    agentRoleVisibility,
  );
  const commandRepo = new MysqlUserCommandRepository(db);
  const commandService = new UserCommandService(commandRepo);
  // 三级环境变量（技术方案 §5.6）：系统层 + 用户层 + 工作区层共用一套仓储/校验/缓存
  const envVariableService = new EnvVariableService(
    new MysqlEnvVariableRepository(db),
    cfg.app.gitCredential.secretKey,
    cfg.app.harness.workspaceRoot,
    { shellEnvVarsEnabled: () => settingService.shellEnvVarsEnabled() },
    async (userId) => (await gitCredentials.listByUserId(userId))
      .map((credential) => GitCredentialService.envVarNameForDomain(credential.domain)),
  );
  const weixinPref = new UserWeixinPreferenceService(new MysqlUserWeixinPreferenceRepository(db));
  const taskPanelPref = new UserTaskPanelPreferenceService(new MysqlUserTaskPanelPreferenceRepository(db));
  const onboardingPrefRepo = new MysqlUserOnboardingPreferenceRepository(db);

  const pathSandbox = new PathSandbox(cfg.app.harness.workspaceRoot);
  const runtimeRoot = cfg.app.harness.runtimeDir;
  // 放行 runtime 目录，使 Agent 工具（读文件/Shell/Grep/Glob 等）可访问会话 runtime 下的上传文件。
  pathSandbox.addAllowedRoot(runtimeRoot);
  // 团队经验库（技术方案 2026-10-24 §3.7）：工作区符号链接 团队经验 -> <shareDir>/agent-experience/<agentId>，
  // 链接目标命中允许根才不会被沙箱当作路径逃逸拦截（容器严格模式同款放行见 container-tool-executor）。
  pathSandbox.addAllowedRoot(shareDir);
  const sessionRepo = new SessionRepository(db);
  const sharedWorkspaceRepo = new SharedWorkspaceRepository(db);
  // Git 凭据统一解析器（技术方案 2026-11-06）：六条注入通道的唯一凭据数据源 =
  // 用户 token ∩ Agent 允许域；依赖 gitCredentials / agentRepo / settingService，均已在本行之前构造。
  const gitTokenResolver = new DefaultGitTokenResolver({
    gitCredentialService: gitCredentials,
    systemGitCredentialService: systemGitCredentials,
    agentLookup: agentRepo,
    sessionLookup: sessionRepo,
    sharedWorkspaceLookup: sharedWorkspaceRepo,
    scopePolicy: settingService,
  });
  const messageRepo = new MessageRepository(db);
  // run 轨迹读模型：零新表，读时聚合消息 / llm_call / session_activity / 压缩事件。
  const llmCallRepo = new LlmCallRepository(db);
  const runTraceService = new RunTraceService(
    messageRepo,
    llmCallRepo,
    new SessionActivityRepository(db),
    new SessionCompactionEventRepository(db),
  );
  // run 轨迹记录详情读模型（技术方案 2026-10-22-run-trace-deep-dive §5.3）：只读，
  // 按需拉取参数 / 结果 / 计时与元信息，与 buildTrace 共用 messageRepo / llmCallRepo。
  const runTraceRecordService = new RunTraceRecordService(messageRepo, llmCallRepo);
  const feedbackRepository = new FeedbackRepository(db);
  const feedbackMessageLookup = new FeedbackDbLookup(db);
  const feedbackService = new FeedbackService(
    feedbackRepository,
    feedbackMessageLookup,
    async (sessionId) => {
      const session = await sessionRepo.findById(sessionId);
      return session?.userId ?? null;
    },
    async (sessionId) => {
      const session = await sessionRepo.findById(sessionId);
      return session?.agentId ?? null;
    },
    // 事务内回写反馈状态必须同事务（db.transaction 把连接包成新 Db 传回调）
    db,
    async (userId, sessionId) => {
      const session = await sessionRepo.findById(sessionId);
      if (session == null) return false;
      if (session.sharedWorkspaceId == null) return session.userId === userId;
      return (await sharedWorkspaceRepo.findMembership(session.sharedWorkspaceId, userId)) != null;
    },
  );
  // Agent 静默问题上报（技术方案 2026-11-27）：report_issue 工具落库 + admin 处置。
  const agentReportRepository = new AgentReportRepository(db);
  const agentReportService = new AgentReportService(agentReportRepository);
  const fileChangeRepo = new FileChangeRepository(db);
  const compactionRepo = new SessionCompactionRepository(db);
  const sessionCompactionService = new SessionCompactionService(compactionRepo, messageRepo, sessionRepo);
  const sessionCompactionEventService = new SessionCompactionEventService(new SessionCompactionEventRepository(db));
  const envInfo = new EnvironmentInfoProvider();
  const runtimeResolver = new RuntimeDataResolver(cfg.app.harness.runtimeDir, cfg.app.harness.userHomeDir, cfg.app.harness.skillViewsDir);
  const gitOps = new GitOperationService(gitTokenResolver, runtimeResolver);
  const todoMapper = new SessionTodoMapper(db);
  const todoRepo = new SessionTodoRepository(db);
  // TerminalManager / 定时任务存储 / MCP 同步服务已迁移到 ctx（延迟解引用）
  // 审批放行规则（V135）：repo/service 早于 sessionService 与 toolDispatcher 构造（双向依赖）
  const approvalRuleRepo = new ApprovalRuleRepository(db);
  const approvalRuleService = new ApprovalRuleService(
    approvalRuleRepo,
    { getValue: (key) => settingService.getValue(key) },
    {
      getUserId: async (sessionId) => (await sessionRepo.findById(sessionId))?.userId ?? null,
      getSharedWorkspaceId: async (sessionId) => (await sessionRepo.findById(sessionId))?.sharedWorkspaceId ?? null,
      isSharedMember: async (workspaceId, userId) => (await sharedWorkspaceRepo.findMembership(workspaceId, userId)) != null,
    },
  );
  // 云端审批用户归属（2026-12-16）：harness 装配时注入 ToolDispatcher 的 CloudApprovalGate。
  const cloudApprovalUserRepo = new CloudApprovalUserRepository(db);
  // 会话级工作区规则快照（V153）：只依赖 db，必须早于 sessionService 构造——
  // onSessionDeleted 钩子在下面就要直接引用它（技术方案 §4.6 评审补充）。
  const workspaceRulesSnapshotRepo = new WorkspaceRulesSnapshotRepository(db);
  const workspaceRulesSnapshotService = new WorkspaceRulesSnapshotService(workspaceRulesSnapshotRepo);
  // 会话级长期记忆快照（V260）：同理会话级资源，需早于 sessionService 构造（删除钩子引用），
  // 并注入 llmEngine（压缩解冻）与 harnessEngine（buildContext 装载）。
  const memorySnapshotService = new MemorySnapshotService(new MemorySnapshotRepository(db));
  // 团队经验库（技术方案 2026-10-24）：索引/挂载服务，纯文件系统无 DB 依赖。
  const experienceIndexService = new ExperienceIndexService(join(shareDir, EXPERIENCE_ROOT_SUBDIR));
  const experienceMountService = new ExperienceMountService(experienceIndexService);
  const sharedWorkspaceService = new SharedWorkspaceService(
    sharedWorkspaceRepo,
    { findById: (id) => userRepo.findById(id) },
    () => cfg.app.harness.workspaceRoot,
  );
  const sessionUserStateRepo = new SessionUserStateRepository(db);
  // 主会话创建后的跨端推送（多端实时同步，2026-12-25）：wsRegistry 晚于本 service 构造，
  // 经此延迟解引用在 wsRegistry 创建后接入（见下方赋值）。
  let broadcastSessionCreated: ((session: Session) => Promise<void>) | null = null;
  const sessionService = new SessionService(
    sessionRepo, messageRepo, fileChangeRepo,
    {
      findById: (id) => agentRepo.findById(id) as never,
      findByIds: (ids) => agentRepo.findByIds(ids) as never,
      requireDefaultAgent: () => agentService.requireDefaultAgent() as never,
      listOptions: async () => (await agentRepo.selectList(null, true)).map((a) => ({ id: a.id!, name: a.name })),
    },
    {
      findById: (id) => modelRepo.findById(id) as never,
      findByIds: (ids) => modelRepo.findByIds(ids) as never,
      findDefault: () => modelRepo.findDefault() as never,
    },
    pathSandbox, envInfo, commandService, gitOps, sessionCompactionService, sessionCompactionEventService, todoRepo,
    runtimeSessionCleanup(runtimeRoot),
    // 浏览器租约（§3.2/D7）：删除会话先停浏览器、再清运行时目录。wsHandler 晚于本
    // service 构造，经 ctx 延迟解引用；stopBrowserLiveForSession 自带幂等与无 runner 分支。
    (sessionId) => {
      try {
        ctx.streamingWsHandlerRef?.stopBrowserLiveForSession(sessionId);
      } catch (e) {
        console.error(`会话删除停浏览器直播失败 sessionId=${sessionId}`, e);
      }
    },
    (sessionId) => {
      // 云端与中继一起关（技术方案 2026-11-18 §4.3）：某一边抛错不影响另一边
      try {
        ctx.terminalManagerRef?.closeBySession(sessionId);
      } catch (e) {
        console.error(`云端终端随会话删除关闭失败 sessionId=${sessionId}`, e);
      }
      try {
        ctx.terminalRelayRef?.closeBySession(sessionId);
      } catch (e) {
        console.error(`中继终端随会话删除关闭失败 sessionId=${sessionId}`, e);
      }
    },
    // 会话删除后清理绑定资源：定时任务 + CLOUD MCP 快照（技术方案 §4.5 第 3 点，
    // 快照存活期是会话级，只在会话删除路径回收）。mcpSync 晚于本 service 构造，故延迟解引用。
    async (sessionId) => {
      await backgroundSubagentManager.cancelAllForParent(sessionId).catch((error: unknown) => {
        console.error('Failed to cancel children after session deletion', sessionId, error);
      });
      await ctx.browserReplayLifecycleServiceRef?.deleteBySession(sessionId);
      await ctx.deleteScheduledTasksForSession?.(sessionId);
      ctx.mcpSyncRef?.clearCloudSnapshot(sessionId);
      // 工作区规则快照同理会话级资源，物理删行（技术方案 §4.6）
      await workspaceRulesSnapshotService.deleteBySessionId(sessionId);
      // 长期记忆快照同理会话级资源，物理删行（V260）
      await memorySnapshotService.deleteBySessionId(sessionId);
    },
    (sessionId) => approvalRuleRepo.deleteBySessionId(sessionId),
    experienceMountService,
    async (sessionId, tx) => {
      await new BrowserReplayArchiveRepository(tx).fenceAndMarkDeleting(sessionId);
      // 事务提交后立即失效读取缓存；后续压缩/消息清理抛错也不能留下已删会话的回放可见窗口。
      browserReplayInvalidators.invalidateSession?.(sessionId);
      browserReplayInvalidators.invalidateSessionTimelines?.(sessionId);
    },
    // 并发闸门用默认构造；会话搜索阈值每次搜索现读 system_setting（V245「会话搜索」卡片）
    undefined,
    () => settingService.getSessionSearchLimits(),
    agentRoleVisibility,
    sharedWorkspaceService,
    sessionUserStateRepo,
    // 所有建会话入口（HTTP / 飞书 / 钉钉 / 微信 / openapi / signal）统一经 createSession 通知。
    (session) => broadcastSessionCreated?.(session),
  );
  const sessionSvc = sessionService as never;
  const sessionMap = sessionRepo as never;
  const compactionSvc = sessionCompactionService as never;

  const activityService = new ActivityService(new SessionActivityRepository(db));
  const messageQueueService = new MessageQueueService(new MessageQueueRepository(db));
  const subagentExecutionRepo = new SubagentExecutionRepository(db);
  const activityHeartbeat = new SessionActivityHeartbeat(sessionService);

  const fileRepo = new FileEntityRepository(db);
  const fileService = new FileService(fileRepo, uploadDir, async () => (await settingService.getUploadConfig()).maxSizeMb);
  const workspaceBrowse = new WorkspaceBrowseService(pathSandbox);
  const workspaceGit = new WorkspaceGitService(pathSandbox);

  const uploadTicketService = new UploadTicketService(
    () => settingService.getUploadConfig(),
    async () => ({
      oss: await settingService.getOssConfig(),
      cos: await settingService.getCosConfig(),
      obs: await settingService.getObsConfig(),
    }),
  );

  // 发送附件快照（技术方案 2026-11-24-send-file-snapshot D3/D5）：本地写 sendDir，
  // 云模式按 upload.storageMode PUT 到私有前缀 send-files/，下载由服务端代读。
  const sendFileService = new SendFileService(
    new SendFileEntityRepository(db),
    sendDir,
    () => settingService.getUploadConfig(),
    async () => ({
      oss: await settingService.getOssConfig(),
      cos: await settingService.getCosConfig(),
      obs: await settingService.getObsConfig(),
    }),
  );
  // 快照下载票据（2026-11-25 R6）：与 JWT 同源密钥派生的 HMAC，无状态、不入库。
  const sendDownloadTickets = new SendDownloadTicketService(cfg.jwt.secret);

  const userSkillsDir = cfg.app.harness.userSkillsDir || resolve(process.env.HOME ?? '/tmp', '.mao/data/userskills');
  // 内置技能（技术方案 2026-11-20）：随仓库发版的只读系统技能。名单/bundled 不合法或找不到
  // 仓库技能根时 load 抛错 → createMaoApp 失败 → 进程起不来（D7/D8），蓝绿窗口内旧进程继续接流量。
  const builtinRoot = locateBuiltinRoot();
  assertMutableRootSeparate(cfg.app.harness.skillsDir, builtinRoot);
  const builtinSkills = new BuiltinSkillCatalog().load(builtinRoot);
  const skillLoader = new SkillLoader(pathSandbox, cfg.app.harness.skillsDir, cfg.app.harness.skillsCacheSeconds, builtinSkills);
  const ecpInjector = createEcpCredentialsInjector(
    ecpSessionRepo,
    (userId) => runtimeResolver.resolveUserHomeDir(userId),
  );
  const companySsoInjector = createCompanySsoTokenInjector(companySsoTokenRepo);
  const larkUatInjector = createLarkUatInjector({
    ecpInjector,
    ecpClient: new EcpClient(),
    getConfig: () => settingService.getEcpConfig(),
  });
  const skillViewService = new SkillViewService(cfg.app.harness.skillViewsDir);
  const roleSkillGrantRepo = new RoleSkillGrantRepository(db);
  roleSkillGrantCleaner.deleteByAgentId = (id) => roleSkillGrantRepo.deleteByAgentId(id);
  const roleSkillGrantService = new RoleSkillGrantService(
    roleSkillGrantRepo,
    userRoleRepo,
    roleRepo,
    agentRepo,
    skillLoader,
    { ensureForSkills: (names) => skillDepsForward.target?.ensureForSkills(names) },
  );
  const skillSync = new SkillSyncService(
    skillLoader, pathSandbox, runtimeResolver, userSkillsDir, skillViewService, roleSkillGrantService,
  );
  const userSkillService = new UserSkillService(userSkillsDir, skillLoader);
  const skillDocService = new SkillDocService(skillLoader);
  // 资产分发闭环 P3：mao-skill-bundle v1 导出/导入
  const skillBundleService = new SkillBundleService(skillLoader, userSkillService);

  const weixinMcpServices = assembleWeixinMcpServices({
    db, cfg, ctx, pathSandbox, userRepo, agentRepo, settingService, earlyFeishuBinding,
  });
  const { weixinConfig, weixinAccounts, feishuBots, feishuBinding, weixinTokens, weixinSend, weixinUpload, weixinMedia, weixinToolSupport, wechatBridges, mcpCipher, mcpMapper, mcpPref, mcpServerService, mcpClient, mcpToolsRegistry, userMcpLoadModeService, mcpLoadModeResolver, mcpSync } = weixinMcpServices;

  // 会话删除路径要回收 CLOUD MCP 快照，而 mcpSync 晚于 sessionService 构造：先用引用占位。
  ctx.mcpSyncRef = mcpSync;

  // 飞书消息层先于 harness 装配：tool registry 的飞书工具在执行期通过闭包取用这里的
  // message service / client，晚绑定语义与原 create-app 单体版本一致；同时保证后续
  // wsHandler / 微信 / 钉钉 / GitCommitMessageService 拿到真实 harness 实例。
  const feishuMessaging = assembleFeishuMessaging({
    db, cfg, feishuBots, feishuBinding, userRepo, agentService, modelService, sessionService, routeChatClient,
  });
  const { feishuMessageRepository, feishuMessageService, feishuChatTitleService, getFeishuClient, getFeishuChatTitle, sendFeishuText } = feishuMessaging;

  const mcpServerLookup = new MysqlMcpServerLookup(db);
  const llmEngine = assembleLlmEngine({
    harnessTuning, llmCallService, skillLoader, pathSandbox, runtimeResolver,
    commandService, skillSync, workspaceRulesSnapshotService, memorySnapshotService, sessionSvc,
    compactionSvc, sessionCompactionEventService, settingService, modelRepo,
    todoMapper,
    authResolver: llmAuthResolver,
  });
  const { openAiLlmAdapter, anthropicLlmAdapter, responsesLlmAdapter, llmAdapter, promptEngine, tokenEstimator, compactionService, contextManager, compactionArchiveService, compactionConfig, historyLoader, activeContext, compactionModelResolver, orchestrator } = llmEngine;

  const backgroundTasks = new BackgroundTaskManager();
  const shellManager = new ShellSessionManager(
    pathSandbox, runtimeResolver,
    harnessTuning.shell.maxSessionsPerConversation,
    harnessTuning.shell.sessionIdleTimeoutMinutes,
    harnessTuning.shell.sessionMaxLifetimeHours,
    undefined,
    undefined,
    // 三级环境变量：host 侧查库 + 解密，每条命令前随 refreshUserEnvironment 刷新
    (userId, workspace) => envVariableService.resolveForSession(userId, workspace),
  );
  // 云端终端：与 shellManager 并列（后者是 Agent 的管道 shell，本类是用户的交互式 PTY）
  const terminalAudit = createTerminalAudit(auditService);
  // ── 用户运行时容器隔离（技术方案 §5）：host 模式下整组组件闲置、派发分支短路 ──
  const containerRuntime = await assembleContainerRuntime({
    cfg, ctx, jwt, sessionRepo, userRepo, settingService, runtimeResolver, gitTokenResolver,
    envVariableService, uploadDir, userSkillsDir, shareDir, mcpClient, activityHeartbeat,
    ecpInjector, companySsoInjector, larkUatInjector,
  });
  const { cloudRuntimeCfg, containerChannelHolder, channelServer, containerRegistry, containerHostsResolver, runtimeModeResolver, containerAutoUpgradeResolver, activateContainerRuntime, envelopeBuilder, dockerRouter, sendBytesBridge, mcpRuntimeProbe, routingMcpClient, ptyChannelHubs, ptyHubGeneration, containerPtyFactory, bootRuntimeMode, notifyAgentSwitched } = containerRuntime;
  const browserDepsService = new BrowserDepsService({
    settingRepo,
    getRuntimeMode: () => runtimeModeResolver.resolve(),
    repoRoot: dirname(builtinRoot),
    image: cloudRuntimeCfg.container.image,
  });
  const skillDepsService = new SkillDepsService(
    [createBrowserDepsProvider(browserDepsService), createLarkDepsProvider()],
    { knownSkillNames: builtinSkills.map((s) => s.name) },
  );
  skillDepsForward.target = skillDepsService;
  // 会话内切换 Agent → 预热新 (userId, agentId) 容器（2026-11-07 复合容器方案 §5.8）
  sessionService.onAgentSwitched = notifyAgentSwitched;

  const terminalManager = new TerminalManager({
    pathSandbox,
    runtimeResolver,
    gitTokenResolver,
    shellToken: jwt,
    userLookup: { findById: (id: number) => userRepo.findById(id) as Promise<{ username: string } | null> },
    ecpInjector,
    companySsoInjector,
    larkUatInjector,
    baseUrlProvider: settingService,
    // §5.13：仅容器用户注入 deps env（npm/pip 安装落到每用户 /deps 挂载），host 用户零变化
    depsEnvProvider: async (userId) =>
      (await dockerRouter.enabledFor(userId)) ? buildDepsEnv(cloudRuntimeCfg.container.depsDir, userId) : null,
    envVariableService,
    config: terminalCfg,
    audit: terminalAudit,
    ptyFactory: containerPtyFactory,
  });
  ctx.terminalManagerRef = terminalManager;
  // 中继注册表构造晚于 wsHandler，观看通道经目录门面延迟解引用（技术方案 2026-11-18 §4.4）：
  // get = cloud ?? relay，onClosed 两边都订阅——接管 / 背压 / 回放 / 回收通知对中继同样生效
  const terminalRelayRef: { current: LocalTerminalRelay | null } = { current: null };
  // onClosed 观察者登记早于中继构造（P0-2 评审修复）：先缓存，中继就位后补挂——
  // 否则中继的 HOST_LOST / RECLAIM / SESSION_DELETED 通知永远到不了观看端
  const pendingClosedListeners: Array<(info: RemoteTerminalInfo, reason: TerminalCloseReason) => void> = [];
  const terminalWsHandler = new TerminalWsHandler({
    terminalManager: {
      get: (terminalId) => terminalManager.get(terminalId) ?? terminalRelayRef.current?.get(terminalId) ?? null,
      onClosed: (listener) => {
        pendingClosedListeners.push(listener);
        terminalManager.onClosed(listener);
        terminalRelayRef.current?.onClosed(listener);
      },
    },
    jwtService: jwt,
    permissionService,
    audit: terminalAudit,
  });
  const outputManager = new OutputManager(
    cfg.app.harness.shell.output.maxPreviewLines,
    cfg.app.harness.shell.output.maxPreviewChars,
  );
  const localSkills = new LocalSkillRegistry();
  const localAgentsMd = new LocalAgentsMdRegistry();
  const wsRegistry = new StreamingWsRegistry(cfg.app.ws.outboundQueueCapacity);
  // 主会话创建成功后向该用户全部在线连接广播（含发起端；发起端按会话 id 幂等去重）。
  // 载荷与列表接口同口径的 SessionVO（补 agentName / 模型名等），与其他端首屏拉取一致。
  broadcastSessionCreated = async (session) => {
    const userId = session.userId;
    const sessionId = session.id;
    if (userId == null || sessionId == null) return;
    const [agent] = session.agentId != null ? await agentRepo.findByIds([session.agentId]) : [];
    const agentMap = new Map<number, { name: string; defaultModelId?: number | null }>();
    if (agent?.id != null && agent.name != null) {
      agentMap.set(agent.id, { name: agent.name, defaultModelId: agent.defaultModelId ?? null });
    }
    const modelIds = new Set<number>();
    if (session.modelId != null) modelIds.add(session.modelId);
    for (const item of agentMap.values()) {
      if (item.defaultModelId != null) modelIds.add(item.defaultModelId);
    }
    const models = modelIds.size > 0 ? await modelRepo.findByIds([...modelIds]) : [];
    const modelMap = new Map<number, LlmModelRef>();
    for (const model of models) {
      if (model.id != null) modelMap.set(model.id, model as LlmModelRef);
    }
    const defaultModel = await modelRepo.findDefault();
    if (defaultModel?.id != null) modelMap.set(0, defaultModel as LlmModelRef);
    const vo = toSessionVO(session, agentMap, modelMap);
    if (vo.targetDeviceId != null && vo.targetDeviceId !== '') {
      vo.targetDeviceOnline = wsRegistry.hasDeviceConnection(userId, vo.targetDeviceId);
      const socket = wsRegistry.getDeviceExecutorSocket(userId, vo.targetDeviceId);
      const type = socket ? wsRegistry.getClientType(socket) : null;
      vo.executorClientType = type === 'electron' || type === 'cli' ? type : null;
      vo.executorAutoApprove = socket ? wsRegistry.isConnectionAutoApprove(socket) : null;
    } else {
      vo.executorAutoApprove = null;
    }
    wsRegistry.send(userId, wsEvent('session_created', sessionId, { session: vo }));
  };
  const embedPageToolRegistry = new EmbedPageToolRegistry(
    wsRegistry, resolveEmbedPageToolTimeoutMs(cfg.app.harness.embedPageToolTimeoutSeconds),
  );
  const localToolSessions = new LocalToolSessionRegistry(wsRegistry, sessionMap);
  // 会话 shell 环境包（技术方案 2026-12-04）：CLOUD 三条注入链的取数逻辑抽成非容器版，
  // 随 tool_execute / 中继 open / shell_env_request 下发到 LOCAL 执行端。
  // ECP 必须用**只读**注入器（resolveUserHome 返回 null）：LOCAL 链路不得写/清 AccessOne 布局。
  const sessionShellEnvBuilder = new SessionShellEnvBuilder({
    tokenIssuer: jwt,
    userLookup: { findById: (id: number) => userRepo.findById(id) as Promise<{ username?: string | null } | null> },
    gitTokenResolver,
    ecpInjector: createEcpCredentialsInjector(ecpSessionRepo, () => null),
    companySsoInjector,
    larkUatInjector,
    envVariableService,
    baseUrlProvider: settingService,
    browserLiveRecordEnabled: () => settingService.getBrowserLiveRecordEnabled(),
  });
  const sessionShellEnvOf = (input: {
    userId: number; sessionId: number; workspace: string | null | undefined; taskName?: string | null;
  }) => sessionShellEnvBuilder.build(input);
  localToolSessions.shellEnvBuilder = sessionShellEnvBuilder;
  // LOCAL 正文图片按需委托读取（方案 2026-11-18）：file routes 的 workspace-download 分流与 WS file_fetch_result 拼装共用
  const localFileFetch = new LocalFileFetchService(localToolSessions);
  // LOCAL 发送字节委托读取（2026-11-18-unified-send-media §6）：send_image/send_file 在 LOCAL 会话
  // 读不到本机文件时向执行端拉取；分片拼装复用工具委托簿记。
  const localDeliveryFetch = new LocalDeliveryFetchService(localToolSessions);
  // LOCAL 会话文件树远程代理（技术方案 2026-11-17）：目标解析复用工具委托注册表，投递走注册表的
  // client-type 感知 helper（D11）。同一实例同时供文件路由（HTTP 入口）与 WS handler（回包入口）使用。
  const remoteFileProxy = new RemoteFileProxyService(wsRegistry, localToolSessions);
  // 通知渠道与开放接口（触发器/订阅 secret）共用的 AES-GCM 密文工具（APP_NOTIFICATION_WEBHOOK_SECRET）
  const notifCipher = new WebhookSecretCipher(cfg.app.taskNotification.secretKey);
  // 开放接口出站订阅：question.pending 由 ask_user 派发点直调 dispatchQuestionPending
  const outboundSubscriptionRepo = new MysqlOutboundSubscriptionRepository(db);
  const outboundDeliveryRepo = new MysqlOutboundDeliveryRepository(db);
  // 通用出站发送器共享单实例：订阅服务（测试投递）与投递调度器（真实投递）同用
  const genericWebhookSender = new GenericHttpWebhookSender();
  const outboundSubscriptionService = new OutboundSubscriptionService({
    subscriptionRepo: outboundSubscriptionRepo,
    deliveryRepo: outboundDeliveryRepo,
    cipher: notifCipher,
    sender: genericWebhookSender,
  });
  const notifServices = assembleNotificationServices({
    db, settingService, userRepo, sessionRepo, sessionService, messageRepo, messageQueueService,
    modelRepo, llmAdapter, notifCipher,
  });
  const { senderRegistry, notifPref, weixinWebhookFallback, deliveryService, eventPreference, opsNotify, memoryRepo, memoryService, memoryExtraction, messageCitationService } = notifServices;
  const definitionRegistry = new AgentDefinitionRegistry();
  const subagentMapper = new SubagentExecutionMapper(db);
  const subagentInvocation = new SubagentInvocationService(db);
  const subagentResultDelivery = new SubagentResultDeliveryService(db, fileChangeRepo as never);
  const askUserQuestionsRegistry = new AskUserQuestionsRegistry();
  const inFlightToolRegistry = new InFlightToolRegistry();
  const feishuAskFormStore = new FeishuAskFormStore();
  const feishuActiveProgress = new FeishuActiveProgressRegistry();
  const feishuAskMount = createFeishuAskMount(feishuAskFormStore, feishuActiveProgress);
  const approvalRegistry = new ApprovalRegistry(sessionSvc, sessionMap, wsRegistry);
  const treeSignalPublisher = new SessionTreeSignalPublisher(
    sessionRepo, approvalRegistry, askUserQuestionsRegistry, wsRegistry, sessionUserStateRepo,
  );
  const localToolExecutor = new LocalToolExecutor(
    localToolSessions, approvalRegistry, treeSignalPublisher, cfg.app.harness.localToolTimeoutSeconds,
  );
  const dangerAssessor = new DangerAssessor(llmAdapter);
  const proxyApprover = new ProxyApprover(llmAdapter);
  const jevRiskAssessor = new JevRiskAssessor(
    new DecisionModelResolver(
      (key) => settingService.getValue(key),
      (id) => modelRepo.findById(id),
    ),
    createJevCallRecorder(llmCallService),
  );
  const approvalModelResolver = new ApprovalModelResolver(
    (key) => settingService.getValue(key),
    (id) => modelRepo.findById(id),
  );
  // 用量预算服务（技术方案 §5.5-5.9）：消耗查询 + admission BLOCK + WARN 结算 + CRUD。
  // usage_budget 无外键：USER/AGENT 目标删除后预算行仍在（检查跳过、列表展示"已删除"）。
  const budgetService = new BudgetService(
    new BudgetRepository(db),
    new BudgetSpendStore(db),
    {
      findUser: async (id) => {
        const user = await userRepo.findById(id);
        return user ? { id: user.id!, name: user.username } : null;
      },
      findAgent: async (id) => {
        const agent = await agentRepo.findById(id);
        return agent ? { id: agent.id!, name: agent.name } : null;
      },
    },
    opsNotify,
  );
  const agentExecutor = createAgentExecutor(
    agentRuntimeCfg.threadPoolSize,
    agentRuntimeCfg.threadPoolMax,
    agentRuntimeCfg.threadPoolQueue,
  );

  const holder: { harness?: HarnessService; loop?: AgentLoop; compactionSignalBus?: CompactionSignalBus } = {};
  const scheduledStore = new ScheduledTaskDbStore(db);
  ctx.deleteScheduledTasksForSession = (sessionId) => scheduledStore.deleteBySessionId(sessionId);

  localToolExecutor.setEscalationNotifier({
    prepare: async (sessionId, requestId) => {
      const session = await sessionRepo.findById(sessionId) as never;
      return deliveryService.prepareEscalation({
        session,
        phase: 'APPROVAL',
        requestId,
        delayMs: PENDING_ESCALATION_DELAY_MS,
      });
    },
    suppress: (delivery) => deliveryService.suppressPending(delivery),
  });

  const weixinInboundMessagesRef: { current: any } = { current: null };
  const sessionServices = assembleSessionServices({
    db, sessionService, sessionSvc, sessionMap, messageRepo, messageQueueService,
    activityService, activityHeartbeat, todoMapper, modelRepo, llmCallRepo, userAgentModelService,
    fileChangeRepo, wsRegistry, treeSignalPublisher, opsNotify, budgetService,
    deliveryService, memoryExtraction, messageCitationService, outboundSubscriptionService,
    weixinWebhookFallback, weixinSend, weixinAccounts, weixinTokens, weixinInboundMessagesRef,
    definitionRegistry, subagentMapper, subagentInvocation, localToolSessions,
    scheduledStore, agentExecutor, holder,
    // 等待子代理期间父侧无 AgentLoop 事件，飞书进度卡靠它每 10s 续更一次子代理轮次。
    waitProgressNotifier: (sessionId: number) => {
      void feishuActiveProgress.refresh(sessionId).catch((error) => {
        console.warn(`飞书进度卡等待子代理期间刷新失败, sessionId=${sessionId}: ${errorText(error)}`);
      });
    },
  });
  const { taskTerminal, visibility, backgroundSubagentManager, scheduledService } = sessionServices;

  const dingtalkMediaHolder: { current: DingtalkMediaSendSupport | null } = { current: null };

  // 自定义 HTTP 工具（V166）：定义域 + 执行内核 + Agent 关联校验器。保留字校验要读内置工具名，
  // 而 registry 在下方创建，用惰性闭包打破循环（调用只发生在管理请求期）。
  const httpToolRepo = new MysqlHttpToolRepository(db);
  const httpToolCipher = new HttpToolHeaderCipher(cfg.app.httpTool.secretKey);
  const httpToolService = new HttpToolService({
    repo: httpToolRepo,
    cipher: httpToolCipher,
    builtinToolNames: () => (toolRegistry as any).getAllTools().map((tool: any) => tool.getName()),
  });
  // 放行名单走系统设置（5s TTL 缓存由内核持有）；试运行与 http_call 共用同一实例。
  const httpApiExecutor = new HttpApiExecutor({
    allowlistProvider: () => settingService.getPrivateAllowlistCidrs(),
  });
  // Agent 关联校验（镜像 mcpValidator 接线）：id 存在性 + 启用态。
  const httpToolValidator = new HttpToolValidatorImpl(new MysqlHttpToolLookup(db));

  // harness 必须在 wsHandler / 微信 / 钉钉 / GitCommitMessageService 之前装配：
  // 这些消费者在构造时就读取真实的 harness 与 agentLoop（holder 只是给运行期晚绑定用）。
  // 信号哨兵服务同理（V189）：watcherService 在 openapi 装配段才构造，工具执行期经 thunk 取。
  let signalWatcherServiceRef: WatcherService | null = null;
  const harnessEngine = assembleHarnessEngine({
    cfg, apiPrefix, uploadDir, harnessTuning, pathSandbox, todoMapper, scheduledService,
    getSignalWatcherService: () => {
      if (signalWatcherServiceRef == null) throw new Error('signal watcher service not assembled yet');
      return signalWatcherServiceRef;
    },
    // 图片调用流水（2026-11-24）：llmCallService 早于 harness 装配构造（见 :440），可直接传
    llmCallService,
    sessionSvc, sessionMap, shellManager, outputManager, backgroundTasks, gitTokenResolver, jwt,
    userRepo, ecpInjector, companySsoInjector, larkUatInjector, settingService, runtimeResolver, modelService,
    authResolver: llmAuthResolver,
    wechatBridges, feishuMessageService, feishuMessageRepository, feishuChatTitleService, getFeishuClient,
    sendBytesBridge, dingtalkMediaHolder, definitionRegistry, holder, subagentMapper,
    localToolSessions, localDeliveryFetch, visibility, backgroundSubagentManager,
    sendFileStore: sendFileService,
    // 通道失败时的兜底下载链接（2026-11-25）：票据签发与 HTTP 下载端点共用同一实例
    sendDownloadTickets,
    messageRepo, compactionSvc, embedPageToolRegistry, mcpToolsRegistry, routingMcpClient,
    httpToolService, httpApiExecutor, llmAdapter, promptEngine, contextManager,
    compactionService, compactionArchiveService, compactionConfig, historyLoader,
    activeContext, orchestrator, tokenEstimator, compactionModelResolver,
    localToolExecutor, dangerAssessor, proxyApprover, jevRiskAssessor, approvalModelResolver,
    approvalRuleService, dockerRouter, approvalRegistry, askUserQuestionsRegistry, inFlightToolRegistry,
    cloudApprovalUserRepo,
    treeSignalPublisher, deliveryService, feishuAskMount,
    outboundSubscriptionService,
    skillLoader, skillSync, localSkills, localAgentsMd, agentRepo,
    experienceService, modelRepo, fileChangeRepo, envInfo, db, mcpSync, mcpLoadModeResolver,
    userAgentModelService,
    activityHeartbeat, memoryService, wsRegistry,
    memorySnapshotService,
    experienceIndexService,
    experienceMountService,
    // Agent 静默问题上报（2026-11-27）：工具落库端口 + 全局开关读取（HarnessService 门控）
    agentReportService,
    // 执行进展播报（2026-11-30 §3.3）：旁路服务落库端口（session_activity）
    activityService,
  });
  const { toolRegistry, toolDispatcher, compactionSignalBus, agentLoop, harness } = harnessEngine;

  const sessionTitleService = new SessionTitleService(
    sessionRepo,
    messageRepo,
    commandService,
    llmAdapter,
    {
      selectById: (id: number) => modelRepo.findById(id),
      selectDefault: () => modelRepo.findDefault(),
    },
    { getValue: (key: string) => settingService.getValue(key) },
    { findById: (id: number) => agentRepo.findById(id) },
    wsRegistry,
    (fn) => agentExecutor.submit(fn),
  );

  const usageService = new LlmUsageService(new LlmUsageRepository(db));
  const gitCommitMsg = new GitCommitMessageService(llmAdapter as never, harness as never, usageService, { getValue: (key: string) => settingService.getValue(key) });
  const gitWrite = new GitWriteOperationService(
    workspaceGit, gitCommitMsg, gitTokenResolver, runtimeResolver, activityService,
  );

  const weixinServices = assembleWeixinServices({
    db, sessionService, sessionRepo, agentService, modelService, settingService, userAgentModelService,
    weixinConfig, weixinAccounts, weixinTokens, weixinSend, weixinUpload, weixinMedia,
    weixinPref, harness, agentLoop, shellManager, wsRegistry, taskTerminal,
    activityService, activityHeartbeat, todoMapper, weixinWebhookFallback, llmAdapter, agentExecutor,
  });
  const { weixinSession, voiceSynthesis, voiceCodec, voiceReply, weixinFiles, weixinInboundHandler, weixinInboundMessages, inboundProcessor, weixinMonitor, qrLogin } = weixinServices;
  weixinInboundMessagesRef.current = weixinInboundMessages;


  const restToolService = new ToolService({
    getAllTools: () => (toolRegistry as any).getAllTools().map((t: any) => ({ name: t.getName(), description: t.getDescription() })),
    getTool: (name) => {
      const t = (toolRegistry as any).getTool(name);
      return t ? { name: t.getName(), description: t.getDescription() } : null;
    },
  });

  const openTriggerSettle: { current: ((triggerId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => Promise<void>) | null } = { current: null };
  const openCallSettle: { current: ((callLogId: number, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', queueWaitMs: number | null, messageId: number | null) => Promise<void>) | null } = { current: null };
  // 触发进度卡服务 ref（方案 2026-12-19）：ChannelRunProgressService 在飞书 handler 装配中
  // 创建（晚于 wsHandler），经本 ref 晚绑定注入 runExecution / BackgroundReviewRunner / 结果推送。
  const triggeredRunProgressRef: { current: import('./session/channel-run-progress.js').ChannelRunProgressService | null } = { current: null };
  const dispatch = new SessionDispatchCoordinator(db, backgroundSubagentManager);
  const deviceRenamedNotifier: { current: ((userId: number, deviceId: string, deviceName: string) => void) | null } = { current: null };
  const deviceService = new DeviceService(
    new DeviceRepository(db),
    registryDevicePresence(wsRegistry),
    { listByDevice: (userId, deviceId) => sessionService.listLocalWorkspaceSummariesByDevice(userId, deviceId) },
    {
      updateSessionSnapshots: async (userId, deviceId, deviceName) => {
        await sessionRepo.updateTargetDeviceNameByDevice(userId, deviceId, deviceName);
      },
      notifyRenamed: (userId, deviceId, deviceName) => {
        approvalRegistry.renameDevice(userId, deviceId, deviceName);
        deviceRenamedNotifier.current?.(userId, deviceId, deviceName);
      },
    },
  );
  const wsHandler = assembleWsHandler({
    dispatch,
    cfg, jwt, wsRegistry, sessionTitleService, harnessService: harness, agentLoop, compactionSignalBus, sessionService, taskTerminal,
    userAgentModelService,
    triggeredRunProgress: triggeredRunProgressRef,
    messageQueueService, embedPageToolRegistry, localToolSessions, localFileFetch, localDeliveryFetch, remoteFileProxy, askUserQuestionsRegistry,
    treeSignalPublisher, approvalRegistry, approvalRuleService, activityService,
    approvalEscalationSuppressor: {
      suppressByRequest: (sessionId, requestId) =>
        deliveryService.suppressByEventKey(`approval:${sessionId}:${requestId}`),
    },
    activityHeartbeat, todoMapper, backgroundSubagentManager, shellManager,
    skillSync, localSkills, localAgentsMd, mcpSync, routingMcpClient,
    agentRepo, modelRepo, userRepo, agentExecutor, budgetService, scheduledService,
    openTriggerSettle, openCallSettle,
    sessionShellEnvOf,
    deviceRegistry: deviceService,
  });
  // 设备重命名 → WS 层更新在线注册表设备名并广播（wsHandler 晚于 deviceService 构造，经 ref 晚绑定）。
  deviceRenamedNotifier.current = (userId, deviceId, deviceName) => {
    wsHandler.notifyDeviceRenamed(userId, deviceId, deviceName);
  };

  ctx.browserReplayLifecycleServiceRef = new BrowserReplayLifecycleService({
    db,
    repo: browserReplayArchiveRepository,
    runtimeRoot: cfg.app.harness.runtimeDir,
    objectStorage: browserReplayObjectStorage,
    sessionRepository: sessionRepo,
    getArchiveConfig: () => settingService.getBrowserReplayArchiveConfig(),
    getTtlDays: () => settingService.getBrowserReplayTtlDays(),
    resolveStorageConfig: (storage, bucket) => settingService.getArchiveStorageConfig(storage, bucket),
    hasCrossChannelBusy: (_userId, sessionId) => wsHandler.hasCrossChannelBusy(sessionId),
    isActiveBackend: () => isRuntimeMaintenanceActiveBackend(cfg.app.harness.runtimeDir, cfg.server.port),
    invalidateSession: (sessionId) => browserReplayInvalidators.invalidateSession?.(sessionId),
    invalidateSessionTimelines: (sessionId) => browserReplayInvalidators.invalidateSessionTimelines?.(sessionId),
  });

  // 会话需主动关浏览器（删除会话）时的出口：taskTerminal 构造早于 wsHandler，晚绑定。
  // 终态不再停浏览器（租约方案 2026-12-14 §3.2）——任务 COMPLETED/FAILED/CANCELLED 后
  // 浏览器与登录态留给下一轮，绿点跟着真实直播（browser_live_stopped 才灭）；
  // 钩子仅供 deleteSession 清理链（先停浏览器、再删运行时目录）使用。
  taskTerminal.setBrowserLiveStopHandler((sessionId) => wsHandler.stopBrowserLiveForSession(sessionId));
  ctx.streamingWsHandlerRef = wsHandler;

  // 本地任务中继终端 + 主机连接（技术方案 2026-11-18 §4.5）：两者互相引用
  // （relay 经 host 发帧、host 经 relay 对账/回包），主机侧用 adapter 延迟解引用打破装配环。
  // 配额、空闲回收与删除级联读同一个 terminalCfg / terminalManager。
  const terminalHostHandler = new TerminalHostHandler({
    jwtService: jwt,
    relay: {
      handleOpened: (host, frame) => ctx.terminalRelayRef?.handleOpened(host, frame),
      handleOpenFailed: (host, frame) => ctx.terminalRelayRef?.handleOpenFailed(host, frame),
      handleHostOutput: (host, terminalId, data) => ctx.terminalRelayRef?.handleHostOutput(host, terminalId, data),
      handleHostExit: (host, terminalId, exitCode) => ctx.terminalRelayRef?.handleHostExit(host, terminalId, exitCode),
      reconcileForDevice: (userId, deviceId, terminalIds) =>
        ctx.terminalRelayRef?.reconcileForDevice(userId, deviceId, terminalIds),
      handleHostLost: (userId, deviceId) => ctx.terminalRelayRef?.handleHostLost(userId, deviceId),
      failPendingForDevice: (userId, deviceId) => ctx.terminalRelayRef?.failPendingForDevice(userId, deviceId),
    },
    streamTypes: wsRegistry,
    onStatusChanged: (userId, deviceId) => {
      wsHandler.notifyTerminalHostChanged(userId, deviceId, (u, d) => terminalHostHandler.getStatus(u, d));
    },
  });
  const localTerminalRelay = new LocalTerminalRelay({
    terminalManager,
    config: terminalCfg,
    host: terminalHostHandler,
    hostStatus: { resolve: (userId, deviceId) => terminalHostHandler.getStatus(userId, deviceId) },
    audit: terminalAudit,
    // 中继 PTY 与 CLOUD 终端同注入面（技术方案 2026-12-04）
    shellEnvOf: ({ userId, sessionId, workspace }) =>
      sessionShellEnvBuilder.build({ userId, sessionId, workspace }).catch(() => null),
  });
  terminalRelayRef.current = localTerminalRelay;
  // 补挂构造期登记的观察者（TerminalWsHandler 的 handleClosed 依赖它收敛前端状态）
  for (const listener of pendingClosedListeners) {
    localTerminalRelay.onClosed(listener);
  }
  ctx.terminalRelayRef = localTerminalRelay;
  ctx.terminalHostHandlerRef = terminalHostHandler;

  const containerScriptProbe = new ContainerScriptProbe({
    enabledFor: (userId) => dockerRouter.enabledFor(userId),
    ensureRunning: (userId, agentId) => containerRegistry.ensureRunning(userId, agentId),
    scriptProbeRuntimeReady: (entry) => containerRegistry.scriptProbeRuntimeReady(entry),
    getConnection: (userId, agentId) => channelServer.getConnection(userId, agentId),
    depsEnvOf: (userId) => buildDepsEnv(cloudRuntimeCfg.container.depsDir, userId),
  });
  const openApiServices = assembleOpenApiServices({
    db, cfg, sessionService, messageQueueService, taskTerminal, agentRepo, wsHandler,
    budgetService, apiTokenService, opsNotify, settingService, userAgentModelService, openApiRateLimiter,
    notifCipher, outboundSubscriptionService, holder, agentExecutor,
    openCallLogHolder, openTriggerSettle, openCallSettle,
    // 哨兵凭据占位符签发依赖（均构造于本调用点之前，时序无碍）
    jwt, userRepo, ecpSessionRepo,
    // 脚本探针凭据注入依赖（2026-11-20，均构造于本调用点之前）
    gitTokenResolver, envVariableService, larkUatInjector,
    // 脚本探针 HOME 解析（V189）：runtimeResolver 即 RuntimeDataResolver
    runtimeDataResolver: runtimeResolver,
    containerScriptProbe,
  });
  const { openRunService, callLogService, callLogCleanup, webhookTriggerService, watcherService, watcherScheduler, signalCheckCleanup, signalWatcherRepo } = openApiServices;
  // 晚绑定回填：openapi 装配完成后信号哨兵工具即可用（工具仅在会话运行期调用，时序无碍）
  signalWatcherServiceRef = watcherService;


  const feishuHandler = assembleFeishuHandler({
    db, cfg, ctx,
    feishuBots, feishuBinding, userRepo, agentService, modelService, settingService, userAgentModelService,
    sessionService, sessionRepo, wsRegistry, wsHandler, harness, agentLoop, shellManager,
    feishuMessageRepository, feishuMessageService, feishuChatTitleService, getFeishuClient, getFeishuChatTitle, sendFeishuText,
    taskTerminal, scheduledService, feedbackService, feedbackMessageLookup,
    backgroundSubagentManager, localToolSessions, treeSignalPublisher, askUserQuestionsRegistry,
    ecpAuth, ecpSessionRepo, feishu, pendingBindingMessages, sessionTitleService,
    permissionService, routeChatClient, feishuActiveProgress, feishuAskFormStore,
    dingtalkMediaHolder, mcpServerLookup, activityService, activityHeartbeat, todoMapper,
    jwt,
    // 队列卡片「另有 M 条本地排队」计数（feishu-cards helper 注入）
    messageQueueService,
  });
  const { feishuInboundHandler, feishuInboundProcessor, feishuCardActionService, feishuMonitor, dingtalk, feishuTaskQueue, feishuInboundQueueView, feishuProgressCardRepo, createFeishuRecoveryProgress, channelRunProgress, analyticsService, statisticsService, adminAnalytics, httpToolStatsStore, mcpValidator } = feishuHandler;

  // 触发进度卡（方案 2026-12-19）：服务在此就绪，晚绑定接线。
  triggeredRunProgressRef.current = channelRunProgress;
  // 结果推送去重（方案 §5.2）：定时任务/哨兵的旧推送出口按账本状态 CAS。pusher 只有
  // sessionId（无 executionId），用「会话最新账本行」判定——同会话执行串行，最新行即本次执行。
  scheduledService.setProgressResultDeduper((sessionId, channel) =>
    channelRunProgress.claimFinalFallbackBySession(sessionId, channel));
  // 兜底发送回调（§9.1 FALLBACK_REQUIRED 到期）：必须走 bypass 出口——claim 已把账本置
  // FALLBACK_SENDING，若走带闸门的 pushFinalReplyIfApplicable 会被 defer 自我拦截（评审 P0-1）。
  channelRunProgress.setFallbackSender({
    send: async (sessionId, _channel) => scheduledService.pushFinalReplyIfApplicableBypassingProgressDedup(sessionId),
    targetHash: async (sessionId, channel, ownerUserId) => {
      const adapter = channelRunProgress.adapterOf(channel);
      if (adapter == null) return null;
      // 指纹仅依赖（channel, sessionId, botId），但解析目标要按账本行属主查通道绑定：
      // 写死 userId=0 时钉钉私聊查不到绑定 → 误判漂移、兜底文本被静默拦截（评审 P0）。
      const userId = ownerUserId ?? 0;
      return adapter.resolveTargetHash({
        sessionId, executionId: '', userId, runtimeUserId: userId, source: channel,
        trigger: { kind: 'SCHEDULED', refId: null },
      });
    },
  });
  // 触发来源名称解析（§4.1）：按 refId 回查 DB，不解析提示词文本头。缺失/失败用通用文案。
  wsHandler.setTriggerNameResolver(async (kind, refId) => {
    if (refId == null) return [];
    if (kind === 'SCHEDULED') {
      const task = await scheduledStore.selectById(refId);
      return task?.name != null && String(task.name).trim() !== '' ? [String(task.name).trim()] : [];
    }
    const watcher = await signalWatcherRepo.findById(refId);
    return watcher?.name != null && String(watcher.name).trim() !== '' ? [String(watcher.name).trim()] : [];
  });

  // 跨通道队列接力（0.0.434）：IM（飞书/钉钉/微信）执行收尾且队列排空后消费平台排队消息
  // （message_queue：定时任务/Webhook/插队）；WS 侧执行收尾且平台队列排空后消费 IM 入站队列。
  // 两侧忙检查互可见（isSessionExecuting / registerExternalBusyCheck），避免两套执行簿记双跑。
  const platformQueueRelay = createPlatformQueueRelay({ sessionService, wsHandler });
  weixinInboundHandler.setOnQueuesDrained(platformQueueRelay);
  weixinInboundHandler.setIsSessionExecuting((sessionId) => wsHandler.hasExecutionClaim(sessionId));
  wsHandler.registerExternalBusyCheck((sessionId) => feishuInboundHandler.hasRunningSession(sessionId));
  wsHandler.registerExternalBusyCheck((sessionId) => dingtalk.hasRunningSession(sessionId) === true);
  wsHandler.registerExternalBusyCheck((sessionId) => weixinInboundHandler.hasRunningSession(sessionId));
  wsHandler.registerImQueueDrainHandler((sessionId) => { void feishuInboundHandler.drainNextIfPending(sessionId); });
  wsHandler.registerImQueueDrainHandler((sessionId) => { void dingtalk.drainNextIfPending(sessionId); });
  // 平台队列推送（queue_updated）带上「当前执行来源」，否则飞书→本地接力后前端会一直保留上一帧的
  // runningChannel，「下一组」徽标长期错标。wsHandler 构造早于飞书 handler，故晚绑定注入。
  wsHandler.setRunningChannelResolver(createRunningChannelResolver({
    hasFeishuRunning: (sessionId) => feishuInboundHandler.hasRunningSession(sessionId),
    hasLocalClaim: (sessionId) => wsHandler.hasExecutionClaim(sessionId),
  }));

  // 失败会话批量恢复：
  // 候选查询编排 + 排除判定 + 预览/执行入口；续跑内核在 app-lifecycle 构造 CrashRecoveryRunner
  // 后经 attachKernel 注入（路由注册先于 lifecycle 装配，故服务在此提前构造）。
  const failedSessionRecovery = new FailedSessionRecoveryService({
    store: sessionRepo,
    userLookup: { findByIds: (ids: number[]) => userRepo.findByIds(ids) },
    agentLookup: { findByIds: (ids: number[]) => agentRepo.findByIds(ids) },
    messageLookup: { getLastUserMessage: (sessionId: number) => sessionService.getLastUserMessage(sessionId) },
    progressCardLookup: feishuProgressCardRepo,
    isSessionClaimed: (sessionId: number) => wsHandler.hasExecutionClaim(sessionId),
    pushFinalReply: (sessionId: number) => scheduledService.pushFinalReplyIfApplicable(sessionId),
  });

  const hostStatus = new HostStatusService(createHostIo(() => containerRegistry.listEntries()), hostDiskProbes({
    workspaceRoot: cfg.app.harness.workspaceRoot,
    uploadDir: cfg.app.file.uploadDir,
    runtimeDir: cfg.app.harness.runtimeDir,
    userHomeDir: cfg.app.harness.userHomeDir,
  }));

  const feishuBotAvatarService = new FeishuBotAvatarService({
    getFeishuClient,
    findBot: (botId) => feishuBots.findById(botId),
  });
  const channelWorkspaceLabels = new ChannelWorkspaceLabelService({
    pathSandbox,
    sessionRepo,
    feishuBotName: async (botId) => (await feishuBots.findById(Number(botId)))?.name ?? null,
    feishuBotAvatar: (botId) => feishuBotAvatarService.avatarOf(botId),
    feishuChatMeta: (botId, chatId) => feishuChatTitleService.metaOf(botId, chatId),
  });

  await registerAllRoutes({
    app, db, cfg, apiPrefix, jwt, agentRuntimeCfg,
    authService, feishu, ecpAuth, companySsoTokens: companySsoTokenRepo, userService, userRepo, permissionService,
    gitCredentials, systemGitCredentials, envVariableService, sessionRepo,
    httpToolService, httpApiExecutor, httpToolStatsStore,
    fileService, agentService, experienceService, experienceIndexService, suggestedQuestionService,
    roleVisibility: agentRoleVisibility,
    mcpValidator, httpToolValidator,
    modelService, userAgentModelService,
    settingService, activateContainerRuntime, runtimeModeResolver, containerHostsResolver, containerAutoUpgradeResolver, containerOps: containerRegistry,
    skillDeps: skillDepsService,
    commandService, commandRepo, skillLoader, skillSync, roleSkillGrantService,
    weixinPref, taskPanelPref, onboardingPrefRepo,
    preferenceEventRegistry: wsRegistry,
    restToolService,
    auditService,
    llmCallService,
    sessionService, browserReplayArchiveRepository, browserReplayObjectStorage,
    resolveBrowserReplayStorageConfig: (storage: ObjectStorageProvider, bucket: string) => settingService.getArchiveStorageConfig(storage, bucket),
    browserReplayInvalidators,
    activityService, messageQueueService,
    feishuInboundQueueView,
    channelWorkspaceLabels,
    agentRepo, modelRepo, todoRepo, pathSandbox, subagentExecutionRepo,
    sessionCompactionEventService, sessionCompactionService, runTraceService, runTraceRecordService,
    approvalRegistry, askUserQuestionsRegistry, inFlightToolRegistry, treeSignalPublisher,
    failedSessionRecovery,
    workspaceBrowse, terminalManager, workspaceGit, gitCommitMsg, gitWrite, runtimeResolver,
    localFileFetch,
    remoteFileProxy,
    uploadTicketService,
    sendFileService,
    sendDownloadTickets,
    releaseService,
    skillBundleService, userSkillService, skillDocService,
    scheduledService,
    openRunService, apiTokenService, webhookTriggerService, outboundSubscriptionService,
    openApiRateLimiter, callLogService,
    watcherService, signalWatcherRepo,
    analyticsService, statisticsService, hostStatus, adminAnalytics,
    feedbackService,
    agentReportService,
    memoryService,
    approvalRuleService,
    eventPreference,
    budgetService,
    mcpServerService, mcpClient, mcpPref, userMcpLoadModeService, mcpLoadModeResolver,
    qrLogin, weixinAccounts, weixinMonitor,
    feishuBots, feishuBinding, feishuMonitor,
    dingtalk,
    notifPref,
    wsHandler, terminalWsHandler,
    dispatch,
    terminalRelay: localTerminalRelay,
    terminalHostHandler,
    hasDeviceConnection: (userId: number, deviceId: string) => wsRegistry.hasDeviceConnection(userId, deviceId),
    getExecutorClientType: (userId: number, deviceId: string) => {
      const socket = wsRegistry.getDeviceExecutorSocket(userId, deviceId);
      if (!socket) return null;
      const type = wsRegistry.getClientType(socket);
      return type === 'electron' || type === 'cli' ? type : null;
    },
    getExecutorAutoApprove: (userId: number, deviceId: string) => {
      const socket = wsRegistry.getDeviceExecutorSocket(userId, deviceId);
      return socket ? wsRegistry.isConnectionAutoApprove(socket) : null;
    },
    getTerminalHost: (userId: number, deviceId: string) => terminalHostHandler.getStatus(userId, deviceId),
    deviceService,
    sharedWorkspaceService,
  });

  // 待绑定消息恢复：两侧共用同一套 policy（有效期 + 救援窗口 + 只救补投中断）。
  // 处理器在 app-feishu-handler 装配后才就绪，因此用延迟解引用。
  const feishuPendingRecovery = createFeishuPendingBindingRecovery({
    pendingBindingMessages,
    binding: earlyFeishuBinding,
    getProcessor: () => (ctx.pendingBindingProcessor as never) ?? null,
  });

  const reviewIm = createReviewIm({ db, cfg, getFeishuClient, feishuMessageService, ecpAuth, ecpSessionRepo, weixinSend });
  const backgroundReview = new BackgroundReviewRunner({
    db, harness, agentLoop, runtimeIdentityMode: cfg.app.harness.runtimeIdentityMode,
    budgetService, localToolSessions, routingMcpClient,
    onSaved: ({ owner, sessionId, messageId, content, thinkingContent, metadata, hasToolRounds, fanout }) => {
      // 共享工作区唤醒回复按订阅受众 fanout（非仅属主），非属主在线成员也能收到并走同一
      // 「实时气泡→REST 接管」路径；个人/IM 会话 fanout=false，仅属主，等同旧 wsRegistry.send(owner)。
      sendToSessionAudienceCompat(wsRegistry, sessionId, owner, {
        type: 'assistant_message_saved',
        sessionId,
        data: {
          messageId,
          content,
          ...(thinkingContent ? { thinkingContent } : {}),
          metadata,
          ...(hasToolRounds ? { hasToolRounds: true } : {}),
        },
      }, fanout === true);
    },
    onFailed: ({ owner, sessionId, message, sessionType }) => {
      // 仅 !streamEnabled（IM/weixin/未注入 WS）路径由 runner 调用；站内唤醒失败由
      // ws.broadcastStatus 发 fanout error+相位帧，不走这里，避免属主双收。
      wsRegistry.send(owner, { type: 'error', sessionId, data: { message } });
      wsRegistry.send(owner, { type: 'session_status', sessionId, data: { phase: 'FAILED', sessionType } });
      wsRegistry.send(owner, { type: 'session_list_update', sessionId, data: { phase: 'FAILED', sessionType } });
    },
    // 站内唤醒实时进度与终态收口（方案 2026-12-26 §3.1）：runner 仅在 target===null 且 ws 存在时启用。
    ws: {
      createListener: (sessionId, ownerId, executionId) =>
        wsHandler.createBackgroundReviewListener(sessionId, ownerId, executionId),
      broadcastStatus: (params) => wsHandler.broadcastBackgroundReviewStatus(params),
      releaseExecution: (sessionId, runId) =>
        wsHandler.releaseBackgroundReviewExecution(sessionId, runId),
    },
    // 触发进度卡（方案 2026-12-19 §5.3）：后台唤醒建卡 + 终态收口。begin 返回 null 时
    // runner 内部走旧 deliverIm 路径；卡片终态成功时跳过文本兜底（不双发）。
    progressBegin: (ctx) => channelRunProgress.begin(ctx),
    progressTerminal: (phase, ctx, text, messageId) => {
      if (phase === 'COMPLETED') return channelRunProgress.complete(ctx, text ?? '', messageId);
      if (phase === 'FAILED') return channelRunProgress.fail(ctx, text ?? '后台子代理结果处理失败');
      return channelRunProgress.cancel(ctx);
    },
    // 文本兜底送达后推进账本终态（评审 P1-4）：防止恢复扫描对 FALLBACK_REQUIRED 行重推。
    progressSettleFallback: (ctx) => channelRunProgress.settleFallbackSent(ctx.sessionId, ctx.executionId, ctx.source),
    ...reviewIm,
  });
  backgroundSubagentManager.setWakeHandler((sid: number) => dispatch.signal(sid));
  dispatch.attach({
    isLeader: () => ctx.closing == null && isRuntimeMaintenanceActiveBackend(cfg.app.harness.runtimeDir, cfg.server.port),
    isPromotionPending: sid => wsHandler.isPromotionPending(sid),
    retryDeliveries: () => reviewIm.retryDeliveries(),
    cancel: sid => agentLoop.requestCancel(sid),
    notify: sid => wsHandler.broadcastDispatch(sid),
    drain: (sid, uid) => wsHandler.autoConsumeQueue(sid, uid),
    wake: (sid, runId) => backgroundReview.run(sid, runId),
  });
  app.addHook('onClose', async () => dispatch.close());
  const { closeApp } = assembleLifecycle({
    dispatch,
    app, db, cfg, ctx,
    channelRunProgress,
    scheduledStore, scheduledService, settingService, notifCipher, senderRegistry,
    sessionService, outboundDeliveryRepo, outboundSubscriptionRepo, auditService,
    genericWebhookSender,
    agentExecutor, callLogService, callLogCleanup,
    ecpSessionRepo, ecpTokenProvider, weixinMonitor, feishuMonitor, dingtalk, pendingBindingMessages,
    feishuPendingRecovery,
    shellManager, terminalManager, localTerminalRelay, wsHandler, subagentMapper, sessionMap, sessionSvc,
    compactionSvc, definitionRegistry, backgroundSubagentManager, agentLoop: holder.loop!, visibility,
    localToolSessions, subagentResultDelivery, taskTerminal, harness: holder.harness!, wsRegistry,
    activityService, activityHeartbeat, todoMapper, modelRepo, feishuProgressCardRepo,
    feishuInboundHandler, feishuTaskQueue, createFeishuRecoveryProgress,
    failedSessionRecovery,
    weixinInboundHandler, feishuInboundProcessor, watcherScheduler, signalCheckCleanup,
    ptyChannelHubs, ptyHubGeneration, containerRegistry, channelServer,
    browserReplayLifecycleService: ctx.browserReplayLifecycleServiceRef,
  });

  return {
    app,
    close: closeApp,
  };
}
