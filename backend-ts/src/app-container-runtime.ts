import type { AppConfig } from './config/app-config.js';
import type { JwtService } from './crypto/jwt.service.js';
import type { SessionRepository } from './session/session.repository.js';
import type { GitTokenResolver } from './session/types.js';
import type { MysqlUserRepository } from './user/user.repository.js';
import type { SystemSettingService } from './settings/settings.service.js';
import type { RuntimeDataResolver } from './harness/runtime/runtime-data-resolver.js';
import type { EnvVariableService } from './env/env-variable.service.js';
import type { SessionActivityHeartbeat } from './session/session-activity-heartbeat.js';
import type { McpClientManager } from './harness/mcp/mcp-client-manager.js';
import type { AppContext } from './create-app.js';
import type { SpawnPtyOptions, PtyLike } from './harness/terminal/remote-terminal.js';
import type { CompanySsoTokenInjector } from './auth/company-sso-token-injector.js';
import type { ShellEcpInjector, ShellLarkUatInjector } from './harness/tool/impl/shell-session-tool.js';

import { RuntimeChannelServer } from './harness/container/runtime-channel-server.js';
import { ContainerRegistry } from './harness/container/container-registry.js';
import { ContainerHostsResolver } from './harness/container/container-hosts-resolver.js';
import { RuntimeModeResolver } from './harness/container/runtime-mode.js';
import { ContainerAutoUpgradeResolver } from './harness/container/container-auto-upgrade.js';
import { isDrainingInstance } from './harness/core/deploy-lock.js';
import { SessionEnvelopeBuilder, buildDepsEnv } from './harness/container/session-envelope-builder.js';
import { DockerToolRouter } from './harness/container/docker-tool-router.js';
import { DockerSendBytesBridge } from './harness/container/read-bytes-bridge.js';
import { RoutingMcpClientManager } from './harness/container/routing-mcp-client-manager.js';
import { PtyChannelHub } from './harness/container/pty-bridge.js';
import { isChannelWorkspace } from './harness/container/channel-workspace.js';
import { isSharedWorkspacePath } from './shared-workspace/shared-workspace-path.js';
import { toStaticUploadBase } from './harness/tool/impl/generate-image-tool.js';
import { nodePtyFactory } from './harness/terminal/remote-terminal.js';
import { createContainerPtyFactory } from './app-utils.js';

export interface ContainerRuntimeDeps {
  cfg: AppConfig;
  ctx: AppContext;
  jwt: JwtService;
  sessionRepo: SessionRepository;
  userRepo: MysqlUserRepository;
  settingService: SystemSettingService;
  runtimeResolver: RuntimeDataResolver;
  gitTokenResolver: GitTokenResolver;
  envVariableService: EnvVariableService;
  uploadDir: string;
  userSkillsDir: string;
  /** 公共共享目录（共享目录方案 §4.3）：ro 挂载进每用户容器并注入容器 env。 */
  shareDir: string;
  mcpClient: McpClientManager;
  activityHeartbeat: SessionActivityHeartbeat;
  ecpInjector: ShellEcpInjector;
  companySsoInjector?: CompanySsoTokenInjector | null;
  larkUatInjector: ShellLarkUatInjector;
}

export interface ContainerRuntimeResult {
  cloudRuntimeCfg: AppConfig['app']['cloudRuntime'];
  containerChannelHolder: { registry: ContainerRegistry | null };
  channelServer: RuntimeChannelServer;
  containerRegistry: ContainerRegistry;
  /** 容器 /etc/hosts 注入配置解析器（后台预览与保存后缓存失效共用）。 */
  containerHostsResolver: ContainerHostsResolver;
  runtimeModeResolver: RuntimeModeResolver;
  /** 容器自动升级总开关解析器（V178）：保存设置后由 app-routes 失效缓存。 */
  containerAutoUpgradeResolver: ContainerAutoUpgradeResolver;
  activateContainerRuntime: () => Promise<void>;
  envelopeBuilder: SessionEnvelopeBuilder;
  dockerRouter: DockerToolRouter;
  sendBytesBridge: DockerSendBytesBridge;
  mcpRuntimeProbe: unknown;
  routingMcpClient: McpClientManager;
  ptyChannelHubs: Map<string, PtyChannelHub>;
  ptyHubGeneration: Map<string, number>;
  containerPtyFactory: (options: SpawnPtyOptions) => Promise<PtyLike>;
  bootRuntimeMode: string;
  /**
   * 会话内切换 Agent 后的容器预热（2026-11-07 复合容器方案 §5.8，已拍板决策 1）：
   * fire-and-forget ensureRunning(userId, agentId, workspace)，消除切换后下一轮的冷启动。
   * 由 sessionService 的 onAgentSwitched 监听器调用；host 模式（enabledFor=false）静默跳过。
   */
  notifyAgentSwitched: (sessionId: number, userId: number, agentId: number) => void;
}

export async function assembleContainerRuntime(deps: ContainerRuntimeDeps): Promise<ContainerRuntimeResult> {
  const { cfg, ctx, jwt, sessionRepo, userRepo, settingService, runtimeResolver, gitTokenResolver, envVariableService, uploadDir, userSkillsDir, shareDir, mcpClient, activityHeartbeat, ecpInjector, companySsoInjector, larkUatInjector } = deps;

  const cloudRuntimeCfg = cfg.app.cloudRuntime;
  const containerChannelHolder: { registry: ContainerRegistry | null } = { registry: null };
  // 容器 /etc/hosts 注入配置解析器（Docker 模式）：宿主机 hosts 继承 + 后台自定义规则。
  // 供 ContainerRegistry 创建参数、后台预览接口、保存设置后缓存失效共用同一实例。
  const containerHostsResolver = new ContainerHostsResolver({
    systemSettingService: { getValue: (key) => settingService.getValue(key) },
  });
  // 容器自动升级总开关（V178）：后台保存后由 app-routes 的 afterSave 失效缓存（即时生效）
  const containerAutoUpgradeResolver = new ContainerAutoUpgradeResolver({
    systemSettingService: { getValue: (key) => settingService.getValue(key) },
  });
  const channelServer = new RuntimeChannelServer({
    channelDir: cloudRuntimeCfg.container.channelDir,
    tokenOf: (userId, agentId): string => channelServer.issueToken(userId, agentId),
    onConnectionDead: (userId, agentId) => containerChannelHolder.registry?.markConnectionDead(userId, agentId),
    onRuntimeStatus: (userId, agentId, status) => containerChannelHolder.registry?.reportRuntimeStatus(userId, agentId, status),
    onAgentHello: (userId, agentId, info) => containerChannelHolder.registry?.reportAgentHello(userId, agentId, info.build),
  });
  const containerRegistry = new ContainerRegistry({
    config: cloudRuntimeCfg,
    workspaceRoot: cfg.app.harness.workspaceRoot,
    userHomeDir: cfg.app.harness.userHomeDir,
    runtimeDir: cfg.app.harness.runtimeDir,
    userSkillsDir,
    skillsDir: cfg.app.harness.skillsDir,
    skillViewsDir: cfg.app.harness.skillViewsDir,
    uploadDir,
    shareDir,
    // 容器域名解析注入：宿主机 /etc/hosts 继承 + 后台自定义规则（Docker 模式）
    resolveHostsInjection: () => containerHostsResolver.resolveWithMeta(),
    ensureChannelListening: async (userId, agentId) => channelServer.ensureListening(userId, agentId),
    issueChannelToken: (userId, agentId) => channelServer.issueToken(userId, agentId),
    waitSocketReady: async (userId, agentId, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (channelServer.getConnection(userId, agentId)) return;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`容器运行时通道连接超时: userId=${userId}, agentId=${agentId} (${timeoutMs}ms)`);
    },
    requestShutdown: async (userId, agentId) => {
      const conn = channelServer.getConnection(userId, agentId);
      return conn ? conn.requestShutdown(5000) : false;
    },
    // 容器内代码漂移自动收敛（技术方案 §3.4/§3.5）：总开关 + 蓝绿 draining 守卫
    autoUpgradeEnabled: () => containerAutoUpgradeResolver.resolve(),
    isDraining: () => isDrainingInstance(cfg.app.harness.runtimeDir, cfg.server.port),
    sessionWorkspacesOf: async (userId, agentId) => {
      const all = await sessionRepo.listWorkspacesByUserAndAgent(userId, agentId).catch((e) => {
        console.debug(`Session workspace lookup skipped for user ${userId} agent ${agentId}: ${(e as Error).message}`);
        return [] as string[];
      });
      return all.filter((w) => isChannelWorkspace(w, cfg.app.harness.workspaceRoot) || isSharedWorkspacePath(w, cfg.app.harness.workspaceRoot));
    },
  });
  containerChannelHolder.registry = containerRegistry;
  const runtimeModeResolver = new RuntimeModeResolver({
    systemSettingService: settingService,
    fallbackMode: cloudRuntimeCfg.mode,
  });
  const activateContainerRuntime = async (): Promise<void> => {
    if (ctx.containerRuntimeActive) return;
    await containerRegistry.precheck();
    containerRegistry.startIdleLoop();
    ctx.containerRuntimeActive = true;
  };
  const envelopeBuilder = new SessionEnvelopeBuilder({
    runtimeResolver,
    gitTokenResolver,
    jwtService: jwt,
    userLookup: { findById: (id: number) => userRepo.findById(id) as Promise<{ username?: string | null } | null> },
    ecpInjector,
    companySsoInjector,
    larkUatInjector,
    envVariableService,
    siteBaseUrlProvider: settingService,
    // 浏览器直播录制开关（V202）：envelope envVars 注入 MAO_BROWSER_LIVE_RECORD（CLOUD 侧下发链）
    browserLiveRecordEnabled: () => settingService.getBrowserLiveRecordEnabled(),
  }, cloudRuntimeCfg.container.depsDir);
  const dockerRouter = new DockerToolRouter({
    containerRegistry,
    channelServer,
    envelopeBuilder,
    runtimeModeLookup: {
      runtimeModeOf: async (userId) => {
        const user = await userRepo.findById(userId).catch(() => null);
        const mode = user?.runtimeMode ?? null;
        return mode === 'docker' || mode === 'host' ? mode : null;
      },
    },
    globalMode: () => runtimeModeResolver.resolve(),
  });
  const sendBytesBridge = new DockerSendBytesBridge({
    router: dockerRouter,
    runtimeResolver,
    runtimeDir: cfg.app.harness.runtimeDir,
    uploadDir,
    shareDir,
    // 容器键第二维（2026-11-07 复合容器方案 §5.8）：send 工具上下文无 agentId，按会话解析
    sessionAgentIdOf: async (sessionId) => {
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      return session?.agentId ?? null;
    },
    // uploads 公开 URL origin（技术方案 2026-11-04 §5.9 第 3 条）：与 generate_image 同口径
    // 派生静态 origin（upload.baseUrl 去 contextPath 后缀）；失败时文案降级为不带 URL。
    uploadOriginProvider: async () => {
      try {
        const upload = await settingService.getUploadConfig();
        const origin = toStaticUploadBase(upload.baseUrl ?? '', cfg.server.servlet.contextPath || '/api');
        return origin.trim() !== '' ? origin : null;
      } catch {
        return null;
      }
    },
  });
  const mcpRuntimeProbe = {
    shouldHandle: async (sessionId: number): Promise<boolean> => {
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      if (session?.userId == null) return false;
      return dockerRouter.enabledFor(session.userId);
    },
    userIdOf: async (sessionId: number): Promise<number | null> => {
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      return session?.userId ?? null;
    },
    // 容器键第二维（2026-11-07 复合容器方案 §5.6）：MCP 路由按 (userId, agentId) 寻址
    agentIdOf: async (sessionId: number): Promise<number | null> => {
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      return session?.agentId ?? null;
    },
  };
  const routingMcpClient = new RoutingMcpClientManager({
    host: mcpClient,
    router: dockerRouter,
    probe: mcpRuntimeProbe,
  }) as unknown as McpClientManager;
  const ptyChannelHubs = new Map<string, PtyChannelHub>();
  const ptyHubGeneration = new Map<string, number>();
  const containerPtyFactory = createContainerPtyFactory({
    dockerRouter, containerRegistry, channelServer, ptyChannelHubs, ptyHubGeneration, nodePtyFactory,
  });
  activityHeartbeat.onActivity((sessionId) => {
    void (async () => {
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      const runtimeUserId = session?.lastRuntimeUserId ?? session?.userId;
      if (session == null || runtimeUserId == null) return;
      if (!(await dockerRouter.enabledFor(runtimeUserId))) return;
      // 容器键第二维（2026-11-07 复合容器方案 §5.8）：按会话的 (userId, agentId) 预热
      await containerRegistry.ensureRunning(runtimeUserId, session.agentId!, session.workspace ?? null);
    })().catch((e) => {
      console.debug(`Container prewarm skipped for session ${sessionId}: ${(e as Error).message}`);
    });
  });
  // 会话内切换 Agent 后预热新容器（§5.8 已拍板决策 1）：host 模式静默跳过
  const notifyAgentSwitched = (sessionId: number, userId: number, agentId: number): void => {
    void (async () => {
      if (!(await dockerRouter.enabledFor(userId))) return;
      const session = await sessionRepo.findById(sessionId).catch(() => null);
      await containerRegistry.ensureRunning(userId, agentId, session?.workspace ?? null);
    })().catch((e) => {
      console.debug(`Container prewarm after agent switch skipped for session ${sessionId}: ${(e as Error).message}`);
    });
  };
  const bootRuntimeMode = await runtimeModeResolver.resolve();
  if (bootRuntimeMode === 'docker') {
    try {
      await activateContainerRuntime();
    } catch (e) {
      const message = (e as Error).message;
      if (cloudRuntimeCfg.mode === 'docker') {
        console.error(`[container] 启动预检失败，请先安装 Docker 并构建运行时镜像: ${message}`);
        process.exit(1);
      }
      console.error(`[container] 全局运行时模式为 docker，但预检失败（可在管理后台「系统设置 → 运行环境」切回 host）: ${message}`);
    }
  }

  return {
    cloudRuntimeCfg,
    containerChannelHolder,
    channelServer,
    containerRegistry,
    containerHostsResolver,
    runtimeModeResolver,
    containerAutoUpgradeResolver,
    activateContainerRuntime,
    envelopeBuilder,
    dockerRouter,
    sendBytesBridge,
    mcpRuntimeProbe,
    routingMcpClient,
    ptyChannelHubs,
    ptyHubGeneration,
    containerPtyFactory,
    bootRuntimeMode,
    notifyAgentSwitched,
  };
}
