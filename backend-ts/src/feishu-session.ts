import * as Lark from '@larksuiteoapi/node-sdk';
import type { MysqlFeishuBotRepository } from './feishu/feishu_bot.repository.js';
import type { SessionService } from './session/session.service.js';
import type { SessionRepository } from './session/session.repository.js';
import type { AgentService } from './agent/agent.service.js';
import type { ModelService } from './model/model.service.js';
import type { FeishuInboundContext, FeishuNormalizedMessage } from './feishu/types.js';
import type { FeishuMessageService } from './feishu/message.service.js';
import type { MysqlFeishuBindingRepository } from './feishu/binding.repository.js';
import type { MysqlFeishuMessageRepository } from './feishu/message.repository.js';
import type { EcpAuthService } from './auth/ecp-auth.service.js';
import type { MysqlEcpSessionRepository } from './auth/ecp-session.repository.js';
import type { SystemSettingService } from './settings/settings.service.js';
import type { UserAgentModelService } from './model/user-agent-model.service.js';
import { createSessionDetailUrlResolver } from './feishu/progress-card.js';
import { senderName } from './feishu/message.service.js';
import { hasUsableEcpSession } from './auth/ecp-session.repository.js';
import { senderUnionIdOf } from './feishu/ecp-inbound-gate.js';
import { buildQuotedInjection } from './feishu/quoted-injection.js';
import { resolveFeishuQuotedText } from './feishu/merge-forward.js';
import { fetchFeishuMessageDetail } from './feishu/message-detail.js';
import { formatGroupTime } from './feishu/message.service.js';
import { resolveRuntimeUserId } from './harness/core/runtime-identity.js';

// ========== 会话配置 ==========

export interface FeishuSessionDeps {
  feishuBots: MysqlFeishuBotRepository;
  sessionService: SessionService;
  sessionRepo: SessionRepository;
  agentService: AgentService;
  modelService: ModelService;
  /** 用户级 Agent 模型偏好（技术方案 2026-12-15）：未注入时等同无偏好。 */
  userAgentModelService?: UserAgentModelService | null;
  /** 运行身份模式：execution=本轮发言者（默认），owner=会话归属（MAO_RUNTIME_IDENTITY）。 */
  runtimeIdentityMode?: 'execution' | 'owner';
  /** 刷新飞书群名称（展示用，落库 feishu_chat.title）：不写会话标题，失败只告警。 */
  refreshChatTitle: (accountId: string, chatId: string) => void;
}

export interface FeishuSessionHelper {
  applyFeishuBotConfig(sessionId: number, botId: number, executionUserId?: number | null): Promise<void>;
  /** 只应用用户模型偏好（重试等无机器人上下文场景）。 */
  applyFeishuUserModelPreference(sessionId: number, executionUserId?: number | null): Promise<void>;
  refreshFeishuChatTitle(accountId: string, context: FeishuInboundContext): void;
}

export interface FeishuPinnedSessionDeps {
  resolveFeishuUserId: (accountId: string, context: FeishuInboundContext) => Promise<number | null | undefined>;
  applyFeishuBotConfig: (sessionId: number, botId: number, executionUserId?: number | null) => Promise<void>;
  refreshFeishuChatTitle: (accountId: string, context: FeishuInboundContext) => void;
}

/**
 * 钉会话适配器（群 `/new` 指针竞态防护）：会话已由 buildGroupContext 当时的指针确定，
 * 不读新指针、不创建，但适配器的既有副作用必须照跑——executionUserId 解析、机器人 Agent/模型
 * 热切换、群名称刷新。漏掉任何一步会让所有非话题群消息静默回归（R9）。
 */
export function createPinnedSessionAdapter(deps: FeishuPinnedSessionDeps) {
  return async (
    accountId: string, context: FeishuInboundContext, sessionId: number, workspace: string | null,
  ): Promise<{ id: number; workspace: string | null; executionUserId: number | null }> => {
    const executionUserId = await deps.resolveFeishuUserId(accountId, context);
    await deps.applyFeishuBotConfig(sessionId, Number(accountId), executionUserId ?? null);
    deps.refreshFeishuChatTitle(accountId, context);
    return { id: sessionId, workspace: workspace ?? null, executionUserId: executionUserId ?? null };
  };
}

export function createFeishuSessionHelper(deps: FeishuSessionDeps): FeishuSessionHelper {
  const { feishuBots, sessionService, sessionRepo, agentService, modelService } = deps;

  const applyFeishuBotConfig = async (sessionId: number, botId: number, executionUserId?: number | null): Promise<void> => {
    const bot = await feishuBots.findById(botId);
    if (bot == null) return;
    const session = await sessionService.getSession(sessionId);
    if (session == null || session.id == null) return;
    const agent = bot.agentId != null ? await agentService.getAgent(bot.agentId) : await agentService.requireDefaultAgent();
    const agentId = agent?.id ?? null;
    const runtimeUserId = resolveRuntimeUserId(session, executionUserId, deps.runtimeIdentityMode ?? 'execution');
    const preferenceModelId = agentId != null && deps.userAgentModelService != null
      ? await deps.userAgentModelService.resolveForUser(runtimeUserId, agentId)
      : null;
    // 偏好命中时不再解析机器人模型：机器人绑定的模型被删/停用时不应阻断用户偏好。
    const model = preferenceModelId != null
      ? null
      : bot.modelId != null ? await modelService.getModel(bot.modelId) : await modelService.getDefaultModel();
    const modelId = preferenceModelId ?? model?.id ?? null;
    const fields: Record<string, unknown> = {};
    if (agentId != null && session.agentId !== agentId) fields.agentId = agentId;
    if (session.modelId !== modelId) fields.modelId = modelId;
    if (Object.keys(fields).length > 0) {
      console.info(`飞书会话热切换 Agent/模型, sessionId=${sessionId}, botId=${botId}`, fields);
      await sessionRepo.updateFields(session.id, fields);
    }
  };

  const refreshFeishuChatTitle = (accountId: string, context: FeishuInboundContext): void => {
    if (context.chatType !== 'group' || context.chatId == null) return;
    deps.refreshChatTitle(accountId, context.chatId);
  };

  /** 只应用用户模型偏好：供失败卡重试等没有机器人上下文的执行路径重放。 */
  const applyFeishuUserModelPreference = async (sessionId: number, executionUserId?: number | null): Promise<void> => {
    if (deps.userAgentModelService == null) return;
    const session = await sessionService.getSession(sessionId);
    if (session == null || session.id == null || session.agentId == null) return;
    const runtimeUserId = resolveRuntimeUserId(session, executionUserId, deps.runtimeIdentityMode ?? 'execution');
    const modelId = await deps.userAgentModelService.resolveForUser(runtimeUserId, session.agentId);
    if (modelId == null || session.modelId === modelId) return;
    await sessionRepo.updateFields(sessionId, { modelId });
  };

  return { applyFeishuBotConfig, applyFeishuUserModelPreference, refreshFeishuChatTitle };
}

// ========== 会话详情 URL ==========

export interface FeishuSessionUrlDeps {
  settingService: SystemSettingService;
}

export function createFeishuSessionUrlHelper(deps: FeishuSessionUrlDeps) {
  const { settingService } = deps;

  return createSessionDetailUrlResolver({
    getSiteBaseUrl: () => settingService.getSiteBaseUrl(),
  });
}

// ========== 话题会话 ==========

export interface ThreadSessionDeps {
  feishuMessageService: FeishuMessageService;
}

export function createThreadSessionHelper(deps: ThreadSessionDeps) {
  const { feishuMessageService } = deps;

  return {
    resolveThreadSession: async (accountId: string, event: FeishuNormalizedMessage): Promise<{ sessionId: number } | null> => {
      const result = await feishuMessageService.findThreadSession(String(accountId), event.threadId);
      return result == null ? null : { sessionId: result.sessionId };
    },
    ensureThreadSession: async (accountId: string, context: FeishuInboundContext): Promise<{ sessionId: number } | null> => {
      const result = await feishuMessageService.getOrCreateThreadSession(String(accountId), context);
      return result == null ? null : { sessionId: result.sessionId };
    },
  };
}

// ========== 用户 ID 解析 ==========

export interface FeishuUserIdDeps {
  feishuBinding: MysqlFeishuBindingRepository;
}

export function createFeishuUserIdHelper(deps: FeishuUserIdDeps) {
  const { feishuBinding } = deps;

  return async (accountId: string, context: FeishuInboundContext): Promise<number | undefined> => {
    const unionId = context.senderUnionId ?? context.senderId;
    if (unionId == null) return undefined;
    return (await feishuBinding.findUserIdByUnionId(unionId)) ?? undefined;
  };
}

export function createResolveUserIdHelper(deps: FeishuUserIdDeps) {
  const { feishuBinding } = deps;

  return async (_accountId: string, event: FeishuNormalizedMessage): Promise<number | null> => {
    const unionId = senderUnionIdOf(event);
    if (unionId == null) return null;
    return (await feishuBinding.findUserIdByUnionId(unionId)) ?? null;
  };
}

// ========== 发送者授权 ==========

export interface AuthorizeSenderDeps {
  feishuBinding: MysqlFeishuBindingRepository;
  feishuMessageRepository: MysqlFeishuMessageRepository;
  ecpAuth: EcpAuthService;
  ecpSessionRepo: MysqlEcpSessionRepository;
}

export function createAuthorizeSenderHelper(deps: AuthorizeSenderDeps) {
  const { feishuBinding, feishuMessageRepository, ecpAuth, ecpSessionRepo } = deps;

  return async (accountId: string, event: FeishuNormalizedMessage): Promise<boolean> => {
    const unionId = senderUnionIdOf(event);
    if (unionId == null) return false;
    const userId = await feishuBinding.findUserIdByUnionId(unionId);
    if (userId == null) return false;
    if (await ecpAuth.isEnabled() && !(await hasUsableEcpSession(ecpSessionRepo, userId))) return false;
    if (event.chatType === 'group') {
      if (event.chatId == null) return false;
      await feishuMessageRepository.addGroupMember(String(accountId), event.chatId, userId, event.senderId!, senderName(event));
      return true;
    }
    return true;
  };
}

// ========== 引用消息解析 ==========

export interface ResolveQuotedMessageDeps {
  getFeishuClient: (botId: number) => Promise<Lark.Client | null>;
  feishuMessageRepository: MysqlFeishuMessageRepository;
  resolveQuotedWorkspace: (accountId: string, event: FeishuNormalizedMessage) => Promise<string | null>;
  expandMergeForward: (accountId: string, messageId: string, workspace: string | null) => Promise<string | null>;
}

export function createResolveQuotedMessageHelper(deps: ResolveQuotedMessageDeps) {
  const { getFeishuClient, feishuMessageRepository, resolveQuotedWorkspace, expandMergeForward } = deps;

  return async (accountId: string, event: FeishuNormalizedMessage): Promise<string | null> => {
    if (event.parentId == null) return null;
    const persist = async (raw: string): Promise<string> => {
      return buildQuotedInjection(raw, { parentMessageId: event.parentId!, workspace: await resolveQuotedWorkspace(accountId, event) });
    };
    const fromLog = event.chatId != null
      ? await feishuMessageRepository.findGroupMessageByMessageId(String(accountId), event.chatId, event.parentId)
      : null;
    return resolveFeishuQuotedText({
      log: fromLog == null ? null : {
        msgType: fromLog.msgType,
        content: fromLog.content,
        line: `[${formatGroupTime(fromLog.createdAt)}] ${fromLog.senderName}：${fromLog.content ?? ''}`,
      },
      fetchDetail: async () => {
        const client = await getFeishuClient(Number(accountId));
        if (client == null) return null;
        const detail = await fetchFeishuMessageDetail(client, event.parentId!);
        return detail == null ? null : { msgType: detail.msgType, text: detail.text };
      },
      expand: (workspace) => expandMergeForward(accountId, event.parentId!, workspace),
      resolveWorkspace: () => resolveQuotedWorkspace(accountId, event),
      persist,
    });
  };
}
