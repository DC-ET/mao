import { randomUUID } from 'node:crypto';
import type { SubagentResultTriggerItem, SubagentResultWakeupTrigger } from '@mao/contracts';
import type { Agent, ContentPart, LlmModel, LocalSkillRef, Message, MessageQueueItem, McpToolRef, Session } from '../../domain/types.js';
import { buildSubagentWakeupMetadata } from '../../harness/core/background-review.js';
import type { LocalFileFetchChunkFrame } from '../../harness/local/local-file-fetch.service.js';
import type { TaskNotifySource } from '../task-terminal.service.js';
import type { SessionDispatchCoordinator } from '../session-dispatch-coordinator.js';
import type { MessageQueueSource } from '../types.js';
import { imageUrlFromPart } from '../session-vo.js';
import { stripImageUrlLines } from '../util/image-url-annotation.js';
import { normalizeReportedLocalSkillsDir } from '../../harness/skill/local-skills-dir.js';
import { queueWaitMsOf } from '../../openapi/open-api-call-log.logic.js';
import { isDeployResumingPhase } from '../../harness/core/deploy-interrupt.js';
import type { CancelReason } from '../../harness/core/agent-loop.js';
import { CompositeAgentEventListener } from '../../harness/core/composite-agent-event-listener.js';
import { channelAssistantReply } from '../util/citation-markers.js';

/** 轻量读取入站帧类型：鉴权窗口排队只关心是否为 auth，解析失败按未知类型处理。 */
function peekFrameType(payload: string): string | null {
  try {
    const root = JSON.parse(payload) as { type?: unknown };
    return typeof root?.type === 'string' ? root.type : null;
  } catch {
    return null;
  }
}

/** user_message_saved 广播用的用户消息内容：text 提取自纯文本或 ContentPart，images 提取自图片 URL。 */
export interface UserMessagePayload {
  content: string;
  images: string[];
}

export function userMessagePayloadOf(messageContent: unknown): UserMessagePayload {
  if (typeof messageContent === 'string') {
    return { content: messageContent, images: [] };
  }
  if (Array.isArray(messageContent)) {
    const content: string[] = [];
    const images: string[] = [];
    for (const part of messageContent as ContentPart[]) {
      const map = part as unknown as Record<string, unknown> | null;
      if (map?.type === 'text' && map.text != null) content.push(String(map.text));
      else if (map?.type === 'image_url') {
        const url = imageUrlFromPart(map);
        if (url != null) images.push(url);
      }
    }
    // 带图消息的文本 part 尾部含注入行（image-url-annotation）。广播要回到「用户原始正文」口径：
    // 前端按 content 逐字比对来替换乐观消息，口径不一致会让用户消息重复上屏、乐观 id 永不替换。
    // 无图时是恒等操作：纯文本消息与各渠道自建内容（feishu/dingtalk/weixin/scheduled）不受影响。
    const raw = content.join('\n');
    return { content: images.length > 0 ? stripImageUrlLines(raw) : raw, images };
  }
  return { content: '', images: [] };
}

const SIDE_PERMISSION_LEVELS = new Set(['READ_ONLY', 'READ_WRITE', 'SMART', 'PROXY', 'FULL']);

/** 边路创建时带上输入框里选的权限；缺省或非法值沿用父会话。 */
function sidePermissionLevel(requested: unknown, parentLevel: string | null | undefined): string | null | undefined {
  if (typeof requested === 'string' && SIDE_PERMISSION_LEVELS.has(requested)) return requested;
  return parentLevel;
}

/**
 * 边路任务创建被拒绝时回给父会话的 error。带 code 让客户端区分「这次创建没成」与运行期错误：
 * 否则客户端会把父会话标成 FAILED，并在占位 Tab 里留下发不出去的幽灵消息。
 */
function sideRejection(message: string): { message: string; code: string } {
  return { message, code: 'side_session_rejected' };
}
import type { JwtService } from '../../crypto/jwt.service.js';
import type { BrowserFrameMetaEventData, BrowserFpsLevel, BrowserQualityControl, BrowserQualityLevel } from '@mao/contracts';
import { contentParts, WsStreamingEventListener, type AgentEventListener, type WsListenerDeps } from './ws-streaming-event-listener.js';
import { decodeBrowserFrameBinary } from './browser-frame-binary.js';
import type { StreamingWsRegistry, WsDeliveryResult, WsDeviceInfo, WsSocket } from './streaming-ws-registry.js';
import { sendToSessionAudienceCompat } from './streaming-ws-registry.js';
import { wsEvent, type WsEvent } from './ws-event.js';
import { LOCAL_CAPABLE_CLIENTS } from './streaming-ws-registry.js';
import { requireAccessibleSessionCompat } from '../session-access.js';
import { USER_HIDDEN_TOOL_NAMES } from '../../harness/tool/user-hidden-tools.js';
import { WsRateLimiter } from './ws-rate-limiter.js';
import { isActivePhase } from '../session-vo.js';
import type { AgentExecutionContext } from '../../harness/core/agent-execution-context.js';
import type { EmbedPageToolRegistry } from '../../harness/embed-page-tool-registry.js';
import type { McpConnectionError } from '../../harness/mcp/entity/mcp-server.js';
import type { ApprovalHint } from '../../harness/approval/approval-hint.js';
import type { ApprovalRequestPayload } from '../../harness/approval/approval-registry.js';
import { errorText } from '../../common/errors.js';
import type {
  ProgressTerminalOutcome,
  TriggeredProgressHandle,
  TriggeredRunContext,
} from '../channel-run-progress.js';

/**
 * LOCAL 会话执行端未连接的拒绝文案。经 WS error 帧送达前端并原样展示给用户（弹窗 / 错误横幅），
 * 必须中文：多端（桌面 / Web / 安卓）用户可见，与同文件其它中文拒绝文案保持同一口径。
 */
const LOCAL_CLIENT_OFFLINE_MESSAGE = '本地执行端未连接，请确保桌面客户端正在运行';

/** REST/WS 共用发送结果：WS 适配器按 wsFrame 发原帧，REST 适配器按 code/message 抛业务错误。 */
export interface SessionSendSuccess {
  ok: true;
  sessionId: number;
  eventId: string | null;
  messageId: number | null;
  executionId: string | null;
  queued: boolean;
  queueId?: number;
}

export interface SessionSendFailure {
  ok: false;
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** 仅 WS 适配器使用：保持既有拒绝帧的 type/data；REST 路径绝不广播。 */
  wsFrame?: { type: 'error' | 'session_already_running'; data: Record<string, unknown> };
}

export type SessionSendResult = SessionSendSuccess | SessionSendFailure;
export type SessionAnswerResult = 'answered' | 'not_pending';

export interface WsHandlerDeps {
  dispatch?: SessionDispatchCoordinator;
  registry: StreamingWsRegistry;
  titleService: {
    scheduleForFirstUserMessage(sessionId: number, messageId: number | null | undefined, content: unknown): void;
  };
  harnessService: {
    prepareMessage(sessionId: number, content: unknown): Promise<string> | string;
    executeFromEvent(sessionId: number, eventId: string, listener: AgentEventListener, cancelFlag: { get(): boolean; set(v: boolean): void }, executionUserId?: number | null): Promise<void>;
    /** 以预构建上下文执行（子代理重试走 buildSubContext 裁剪后的上下文）。 */
    executePrepared(context: AgentExecutionContext, listener: AgentEventListener): Promise<void>;
    executeSideFirstMessage(parentId: number, sideId: number, contextMode: 'fork' | 'summary' | 'none', listener: AgentEventListener, cancelFlag: { get(): boolean; set(v: boolean): void }, executionUserId?: number | null): Promise<void>;
    forkParentMessages(parentId: number, sideId: number, forkFromMessageId?: number | null): Promise<void>;
    /** 空闲手动压缩（技术方案 5.4）：调用方已持有 executionClaims，force 越阈值/越 enabled 门，triggerMode='manual'。 */
    requestCompaction(sessionId: number, listener: AgentEventListener | null, executionUserId?: number | null): Promise<boolean>;
  };
  sessionService: {
    /** 生产契约对已删会话抛 SESSION_NOT_FOUND（OD-1 契约收口后收窄为非空）。 */
    getSession(id: number): Promise<Session>;
    requireAccessibleSession?(sessionId: number, userId: number, deniedMessage?: string): Promise<Session>;
    findSession?(id: number): Promise<Session | null>;
    getSharedWorkspaceAccess?(): { findMembership(workspaceId: number, userId: number): Promise<{ role: string } | null> } | null;
    findOwnedMessage(sessionId: number, messageId: number): Promise<Message | null>;
    saveMessage(sessionId: number, role: string, content: unknown, a: null, b: null, c: null, d: number, e: null, metadata?: string | null, senderUserId?: number | null): Promise<Message>;
    updatePhase(sessionId: number, phase: string): Promise<void>;
    /** 条件推进相位（CAS）：仅当当前相位在 expected 内才写，返回是否生效。 */
    markPhaseIfIn?(sessionId: number, phase: string, expected: string[]): Promise<boolean>;
    updateField(sessionId: number, field: string, value: unknown): Promise<void>;
    updateModelId(sessionId: number, modelId: number): Promise<void>;
    /** 客户端选模型的可选性校验（技术方案 2026-11-24 §6.3）：边路会话的 modelId 是客户端参数，不经 createSession。 */
    assertModelSelectableForAgent(modelId: number, agentId: number | null): Promise<void>;
    getMessages(sessionId: number): Promise<Message[]>;
    /** 最近一条 ASSISTANT 回复文本（单条查询；未提供时回落 getMessages）。 */
    getLatestAssistantReply?(sessionId: number, fallback: string): Promise<string>;
    getLastUserMessage(sessionId: number): Promise<Message | null>;
    editMessageAndTruncate(sessionId: number, messageId: number, content: string, images: string[], editorUserId?: number): Promise<Message>;
    deleteMessageById(sessionId: number, messageId: number): Promise<void>;
    save(session: Session): Promise<void>;
    listSubagentSessions(parentId: number): Promise<Session[]>;
    cleanupIncompleteTail(sessionId: number): Promise<number>;
    findLastAssistantMessage?(sessionId: number): Promise<Message | null>;
    updateMessageMetadata?(messageId: number, metadata: string | null): Promise<void>;
    updateContextTokens(sessionId: number, tokens: number): Promise<void>;
    /** 历史 LOCAL 会话惰性认领（技术方案 2026-11-05 D15）：条件更新，返回生效后的绑定。 */
    claimTargetDevice(sessionId: number, deviceId: string, deviceName: string | null): Promise<{ targetDeviceId: string | null; targetDeviceName: string | null } | null>;
    /** 执行端技能目录落库（客户端 skill_sync_done 自报，提示词据此拼技能文档路径）。 */
    updateLocalSkillsDir(sessionId: number, localSkillsDir: string | null): Promise<void>;
  };
  taskTerminalService: {
    finishExecution(sessionId: number, userId: number, phase: string, executionId: string, reason?: string, notifySource?: TaskNotifySource): Promise<void>;
  };
  /**
   * 触发任务通道进度卡服务（方案 2026-12-19，可选注入）：定时任务/信号哨兵/子代理回传
   * 三类触发在真正开跑时建卡。未装配（单测/精简桩）时完全走旧路径。
   */
  triggeredRunProgress?: {
    begin(ctx: TriggeredRunContext): Promise<TriggeredProgressHandle | null>;
    complete(ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, finalText: string, messageId?: number): Promise<ProgressTerminalOutcome>;
    fail(ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, reason: string): Promise<ProgressTerminalOutcome>;
    cancel(ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }, interrupted?: boolean): Promise<ProgressTerminalOutcome>;
    disposeHandle(channel: 'feishu' | 'dingtalk', sessionId: number, executionId: string): void;
  } | null;
  /** 用户级 Agent 模型偏好（2026-12-15）：message_queue 消费定时任务/开放接口来源时按行 userId 应用。 */
  userAgentModelService?: {
    resolveForUser(userId: number | null | undefined, agentId: number | null | undefined): Promise<number | null>;
  } | null;
  /** 队列快照补入队人显示名。缺省（单测桩）时 userName 保持 null。 */
  userLookup?: {
    findByIds(ids: number[]): Promise<Array<{ id: number; username?: string | null; displayName?: string | null; avatarUrl?: string | null }>>;
  } | null;
  messageQueueService: {
    listPending(sessionId: number): Promise<MessageQueueItem[]>;
    enqueue(sessionId: number, userId: number, content: string, images: string | null, scheduledTaskId?: number | null, source?: MessageQueueSource | null, openTriggerId?: number | null, openCallLogId?: number | null): Promise<{ id?: number } | void>;
    enqueueHead(sessionId: number, userId: number, content: string, images: string | null, scheduledTaskId?: number | null, source?: MessageQueueSource | null, openTriggerId?: number | null, openCallLogId?: number | null, signalWatcherId?: number | null, signalSingleTriggeredAt?: string | null, signalInterrupt?: number | null): Promise<void>;
    dequeue(sessionId: number, reservation?: { runId: string; headId: number }): Promise<MessageQueueItem | null>;
    saveClaimedMessage(sessionId: number, queueId: number, runId: string, content: unknown): Promise<{ id: number }>;
    startClaimedMessage(sessionId: number, runId: string): Promise<void>;
    restore(sessionId: number, queueId: number, runId: string): Promise<void>;
    getById(id: number): Promise<MessageQueueItem | null>;
    /** 手动发送的锁内取最新正文并认领（技术方案 2026-12-15 §4.2）。 */
    takeById(sessionId: number, queueId: number, runId?: string): Promise<MessageQueueItem | null>;
    delete(id: number, runId?: string): Promise<boolean>;
    moveToIndex(id: number, targetIndex: number): Promise<void>;
  };
  /** busy 入队的定时任务在队列真正执行完成后回写 lastExecutionStatus */
  onScheduledTaskQueueConsumed?: (taskId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => Promise<void> | void;
  /** busy 入队的 Webhook 触发器消息在队列真正执行完成后回写连续失败计数（开放接口域） */
  onOpenTriggerQueueConsumed?: (triggerId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED') => Promise<void> | void;
  /** API/WEBHOOK 入队流水的终态回写。messageId 拿不到时为 null。 */
  onOpenApiCallQueueSettled?: (callLogId: number, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', queueWaitMs: number | null, messageId: number | null) => Promise<void> | void;
  embedPageToolRegistry: EmbedPageToolRegistry;
  localToolSessionRegistry: {
    setTargetForSession(sessionId: number, userId: number, deviceId?: string | null): void;
    resolveTarget(sessionId: number | null): Promise<{ userId: number; deviceId: string | null } | null>;
    isConnected(sessionId: number): boolean | Promise<boolean>;
    failAllForSession(sessionId: number): void;
    failAllForUser(userId: number): void;
    failAllForDevice(userId: number, deviceId: string): void;
    /** 连接断开清理：只失败实际下发到该连接的 pending 请求（技术方案 2026-11-05：执行连接可交接）。 */
    failAllForSocket(socket: { id: string } | null | undefined): void;
    completeToolRequest(sessionId: number, requestId: string, result: string): void;
    completeToolRequestError(sessionId: number, requestId: string, error: string): void;
    /** 无审批请求的「执行端已接手」空表态（空 tool_approval）：唤醒 ack 窗口，不结束请求。 */
    ackToolRequest?(sessionId: number | null, requestId: string | null): boolean;
  };
  /** LOCAL 正文图片按需委托读取（方案 2026-11-18）：file_fetch_result 分片拼装。 */
  localFileFetchService: {
    handleChunk(sessionId: number, requestId: string, frame: LocalFileFetchChunkFrame, socketId?: string | null): void;
  };

  /** LOCAL 发送字节委托读取（2026-11-25 R2）：执行端按区间回包，状态机在 LocalDeliveryFetchService。 */
  localDeliveryFetchService: {
    handleResult(
      sessionId: number,
      requestId: string,
      frame: { ok?: unknown; data?: unknown; size?: unknown; mtimeMs?: unknown; sha256?: unknown; error?: unknown },
      /** 回包来源连接 id：open 成功后锁定它作为这条流的专属通道。 */
      socketId?: string | null,
    ): void;
  };
  /** LOCAL 会话文件浏览代理（技术方案 2026-11-17）：file_op_result 入站完成 + 断线清理。 */
  remoteFileProxyService?: {
    complete(requestId: string, ok: boolean, data: unknown, code?: number): void;
    failAllForSocket(socket: { id: string } | null | undefined): void;
  };
  askUserQuestionsRegistry: {
    failAllForSession(sessionId: number): void;
    getPendingForSession(sessionId: number): Array<{ requestId: string; questions: unknown[]; metadata?: unknown }>;
    complete(sessionId: number, requestId: string, resultJson: string): boolean;
  };
  treeSignalPublisher: {
    publishIfSideTask(sessionId: number): void;
    publishForSession(sessionId: number): void | Promise<void>;
  };
  approvalRegistry: {
    /**
     * 认领 + 收尾（技术方案 2026-11-06）：同步摘除 pending / 取 hint / 删公告 / 记近期结果，
     * `removed === false` 表示本次帧输掉仲裁——不得建规则、不广播、不产生其它副作用。
     */
    unregister(
      sessionId: number | null,
      requestId: string | null,
      decision?: { approved: boolean | null; alwaysAllow: boolean } | null,
    ): { removed: boolean; hint: ApprovalHint | null } | Promise<{ removed: boolean; hint: ApprovalHint | null }>;
    /** 快路径：是否仍有挂起审批。缺省（旧测试桩）时直接走 unregister。 */
    has?(sessionId: number | null, requestId: string | null): boolean;
    /** 订阅重放：该会话当前所有待审批请求。 */
    getPendingForSession?(sessionId: number): ApprovalRequestPayload[];
    /** 近期结果缓存：重发投票时只对发起连接补发一次回声。 */
    getRecentResolution?(sessionId: number, requestId: string): { approved: boolean | null; alwaysAllow: boolean } | null;
  };
  /** 审批规则域（V135）：未注入时 alwaysAllow 静默忽略（不建规则、不影响执行）。 */
  approvalRuleService?: {
    createSessionRuleFromAlwaysAllow(userId: number, sessionId: number, hint: ApprovalHint): Promise<void>;
  } | null;
  /**
   * 用户点了执行或拒绝后，按 approval:{sessionId}:{requestId} 抑制尚未发出的升级提醒。
   * 未注入时不外推。失败不得影响审批帧本身。
   */
  approvalEscalationSuppressor?: {
    suppressByRequest(sessionId: number, requestId: string): Promise<void>;
  } | null;
  activityService: WsListenerDeps['activityService'];
  activityHeartbeat: { touch(sessionId: number): void; clear(sessionId: number): void };
  sessionTodoMapper: {
    deleteBySessionId(sessionId: number): Promise<void>;
    selectBySessionId(sessionId: number): Promise<Array<{ id?: number; content?: string | null; status?: string | null }>>;
  };
  agentLoop: {
    registerCancelFlag(sessionId: number): { get(): boolean; set(v: boolean): void };
    removeCancelFlag(sessionId: number): void;
    requestCancel(sessionId: number, reason?: CancelReason): void;
    /** 查询本实例在途执行的取消标志（含崩溃恢复/通道入站注册的），用于区分「执行未提交」与「执行在 handler 簿记外运行」。 */
    getCancelFlag?(sessionId: number): { get(): boolean; set(v: boolean): void } | undefined;
  };
  /** 手动压缩信号总线（技术方案 5.4）：运行中路径由 handler 置位、由 AgentLoop 在工具轮边界消费；与 AgentLoop 注入的是同一实例。 */
  compactionSignalBus?: { signal(sessionId: number): void; has(sessionId: number): boolean; consume(sessionId: number): boolean; clear(sessionId: number): void };
  backgroundSubagentManager?: {
    cancelAllForParent(parentSessionId: number): Promise<void>;
    cancelForChild(parentSessionId: number, childSessionId: number): Promise<boolean>;
    beginRetry(parentSessionId: number, childSessionId: number): Promise<{ ok: boolean; taskId?: number; attemptNo?: number; error?: string }>;
    completeRetry(parentSessionId: number, taskId: number, status: 'COMPLETED' | 'FAILED' | 'CANCELLED', attemptNo?: number): Promise<void>;
    /** 子代理重试专用：构建与后台执行一致的裁剪上下文（工具/技能面）。 */
    buildRetryContext(childSessionId: number): Promise<AgentExecutionContext>;
    listSeenTriggers?(parentSessionId: number, runId: string): Promise<SubagentResultTriggerItem[]>;
  };
  shellSessionManager: { closeByConversation(sessionId: number): void };
  skillSyncService: {
    syncToSession(agent: Agent, userId: number, sessionId: number): Promise<{ failed: string[] }>;
    getRemovedSkillNames(agent: Agent, userId: number, sessionId: number): Promise<string[]>;
    recordLocalSyncDispatched(sessionId: number, dispatchedAt: number): void;
    takeLocalSyncDispatchedAt(sessionId: number): number | null;
  };
  localSkillRegistry: {
    report(sessionId: number, skills: LocalSkillRef[]): void;
    clear(sessionId: number): void;
  };
  localAgentsMdRegistry: {
    report(sessionId: number, content: string | null): void;
    clear(sessionId: number): void;
  };
  mcpSyncService: {
    loadAgentServers(agent: Agent, userId: number): Promise<Array<{ name: string }>>;
    buildSyncPayload(servers: Array<{ name: string }>): Record<string, unknown>;
    clearSession(sessionId: number): void;
    clearLocalSession(sessionId: number): void;
    resolveServerIdByName(name: string): number | null;
    recordReport(sessionId: number, tools: McpToolRef[], connectionErrors?: McpConnectionError[]): void;
  };
  mcpClientManager: { closeSession(sessionId: number): void };
  /**
   * 会话 shell 环境包（技术方案 2026-12-04）：桌面内嵌终端在无工具调用时按需拉取一次，
   * 使 LOCAL 终端与 CLOUD 终端同注入面。缺省时 `shell_env_request` 回空包。
   */
  sessionShellEnvOf?: (input: {
    userId: number; sessionId: number; workspace: string | null | undefined; taskName?: string | null;
  }) => Promise<unknown | null>;
  /**
   * 用户本地设备登记（技术方案 2026-12-23）。缺省（既有 handler 单测）时不落库。
   * upsert / touch 失败只打日志，不阻断 WS。
   */
  deviceRegistry?: {
    /** 登记设备并返回生效显示名（用户重命名过则为自定义名，否则为设备自报名）。 */
    upsertFromAuth(input: {
      userId: number;
      deviceId: string;
      deviceName: string;
      platform: string;
      clientVersion: string | null;
      lastClientType: 'electron' | 'cli';
      defaultWorkspace: string | null;
      shellPath: string | null;
      osVersion: string | null;
    }): Promise<string | null>;
    touchLastSeen(userId: number, deviceId: string): Promise<void>;
  };
  agentMapper: { selectById(id: number): Promise<Agent | null> };
  llmModelMapper: {
    selectById(id: number): Promise<LlmModel | null>;
    selectDefault(): Promise<LlmModel | null>;
  };
  jwtService: JwtService;
  /**
   * 账号状态检查（BUG-C3）：与 REST preHandler 同一口径——停用/已删除账号的 token
   * 不得建立或续期 WS 连接。未注入时跳过（旧测试桩不受影响）。
   */
  accountStatusChecker?: ((userId: number) => Promise<boolean> | boolean) | null;
  agentExecutor: (fn: () => void | Promise<void>) => unknown;
  mcpSyncTimeoutSeconds?: number;
  /**
   * 用量预算 BLOCK 闸门（技术方案 §5.7，可选注入：budget 域未装配时为 undefined，不做检查）。
   * WS 外层 dispatch catch 只 console.error，抛 BusinessException 前端无感知——
   * 命中 BLOCK 必须显式 registry.send error 事件并早退，不得依赖异常冒泡。
   */
  budgetGate?: {
    /** 命中返回 BLOCK 行信息（scope/当期消耗/上限）；未命中或目标为子代理/边路返回 null。 */
    checkAdmission(target: { userId: number | null; agentId: number | null }): Promise<BudgetBlockInfo | null>;
    /** 队列消费 BLOCK 后的收件箱提醒（同周期同预算恰好一次，实现侧幂等）。 */
    noticeQueueBlocked(block: BudgetBlockInfo, notifyUserId: number | null): Promise<void>;
  };
}

/** 预算 BLOCK 命中信息（结构化对齐 budget.service 的 BudgetBlock，附 budgetId 供收件箱去重）。 */
export interface BudgetBlockInfo {
  budgetId: number;
  scope: string;
  /** 当期消耗（COST → 成本单位；TOKENS → token 数） */
  spend: number;
  limitValue: number;
  limitType: 'COST' | 'TOKENS';
}

/** BLOCK 错误事件文案：message 携带 scope/当期消耗/上限（技术方案 §5.7）。 */
export function budgetBlockMessage(block: BudgetBlockInfo): string {
  const scopeLabel = block.scope === 'GLOBAL' ? '全局' : block.scope === 'USER' ? '用户' : 'Agent';
  return `本月${scopeLabel}预算已超限：当期消耗 ${block.spend.toLocaleString('zh-CN')} / 上限 ${block.limitValue.toLocaleString('zh-CN')}（${block.limitType === 'COST' ? '成本' : 'Token'} 口径），新任务已被拒绝。请调整预算或联系管理员`;
}

/**
 * 预算 BLOCK 错误事件数据：带 code 让客户端区分「预算被拦」与运行期错误
 * （P3 横幅「查看我的预算」跳转，技术方案 §5.7；与 sideRejection 同型）。
 */
function budgetRejection(block: BudgetBlockInfo): { message: string; code: string } {
  return { message: budgetBlockMessage(block), code: 'budget_exceeded' };
}

function sendFailure(
  code: string,
  message: string,
  wsFrame?: { type: 'error' | 'session_already_running'; data: Record<string, unknown> },
  details?: Record<string, unknown>,
): SessionSendFailure {
  return {
    ok: false,
    code,
    message,
    ...(details ? { details } : {}),
    ...(wsFrame ? { wsFrame } : {}),
  };
}

function cancelFlag(): { get(): boolean; set(v: boolean): void } {
  let v = false;
  return { get: () => v, set: (n) => { v = n; } };
}

/**
 * 浏览器直播事件的接收端：electron（画中画 / Tab）+ browser（Web 端 Tab 观看）+ android
 *（Capacitor WebView 内复用 Web Tab 观看链路，clientKind 上报 'android'）。帧后端限速
 * 6fps token bucket，展示端只画最新帧，安卓带宽可承受。
 */
const BROWSER_LIVE_CLIENT_TYPES = new Set(['electron', 'browser', 'android']);

/**
 * 画质/帧率控制载荷解析（常开协作方案 2026-11-28，与 sidecar resolveQualityParams 同矩阵）：
 * 双形态——新 `{quality, fps}` 双旋钮优先，否则 legacy `{level}`；都不合法返回 null（整包丢弃）。
 * 后端只做形状门禁，data 原样转发（档位语义归 sidecar 单一事实源）。
 */
function parseBrowserQualityControl(data: Record<string, unknown> | null | undefined): BrowserQualityControl | null {
  if (data == null || typeof data !== 'object') return null;
  const preset = data.quality;
  const fps = data.fps;
  if (Number.isInteger(preset) && (preset as number) >= 0 && (preset as number) <= 3
    && Number.isInteger(fps) && (fps === 4 || fps === 8 || fps === 12)) {
    return { quality: preset as BrowserQualityLevel, fps: fps as BrowserFpsLevel };
  }
  const level = data.level;
  if (Number.isInteger(level) && (level as number) >= 0 && (level as number) <= 3) {
    return { level: level as BrowserQualityLevel };
  }
  return null;
}

/**
 * 队列消费侧的回写绑定：autoConsume / 插队消费到带来源的队列行时登记，
 * 执行终态后由 settleQueuedBinding 按绑定分发回写；同时承载收件箱来源透传。
 * 对象身份即归属判定依据：finally 按「值未易主」清理。
 */
interface QueueSettlement {
  /** 队列行来源（收件箱徽标透传） */
  source: QueuedSource;
  /** 定时任务回写绑定（source=SCHEDULED 时非空） */
  taskId: number | null;
  /** Webhook 触发器回写绑定（source=WEBHOOK 时非空） */
  triggerId: number | null;
  /** 入站调用流水绑定（API/WEBHOOK 入队时非空） */
  callLogId: number | null;
  /** 信号哨兵绑定（source=SIGNAL 时非空）：触发进度卡来源名称解析用（V242）。 */
  signalWatcherId: number | null;
  /** 入队到开始消费的毫秒数；时间戳解析失败为 null */
  queueWaitMs: number | null;
  /** 消费时落库的用户消息；补偿删消息后清空 */
  messageId: number | null;
}

/** 队列行来源（收件箱徽标透传）：与 MessageQueueSource / TaskNotifySource 的非 MANUAL 子集同构。 */
type QueuedSource = 'SCHEDULED' | 'WEBHOOK' | 'API' | 'SIGNAL';

/** 队列行 → settlement：V133 前的存量行 source_type 为 NULL，按 scheduledTaskId 回退为 SCHEDULED。 */
function queueSettlementOf(row: { sourceType?: string | null; scheduledTaskId?: number | null; openTriggerId?: number | null; openCallLogId?: number | null; signalWatcherId?: number | null; createdAt?: string | Date | null }): QueueSettlement | null {
  const source: QueuedSource | null = row.sourceType === 'SCHEDULED' || row.sourceType === 'WEBHOOK' || row.sourceType === 'API'
    || row.sourceType === 'SIGNAL'
    ? row.sourceType
    : row.scheduledTaskId != null ? 'SCHEDULED' : null;
  if (source == null && row.openCallLogId == null) return null;
  const resolved: QueuedSource = source ?? 'API';
  return {
    source: resolved,
    taskId: resolved === 'SCHEDULED' ? (row.scheduledTaskId ?? null) : null,
    triggerId: resolved === 'WEBHOOK' ? (row.openTriggerId ?? null) : null,
    callLogId: row.openCallLogId ?? null,
    signalWatcherId: resolved === 'SIGNAL' ? (row.signalWatcherId ?? null) : null,
    queueWaitMs: queueWaitMsOf(row.createdAt),
    messageId: null,
  };
}

/** settlement → 入队参数，回补队首时透传保源。 */
function settlementToEnqueueArgs(settlement: QueueSettlement | null): { scheduledTaskId: number | null; source: QueuedSource | null; openTriggerId: number | null; openCallLogId: number | null } {
  if (settlement == null) return { scheduledTaskId: null, source: null, openTriggerId: null, openCallLogId: null };
  return { scheduledTaskId: settlement.taskId, source: settlement.source, openTriggerId: settlement.triggerId, openCallLogId: settlement.callLogId };
}

/**
 * 定时任务 → liveExecution 的装配线（唯一实现，create-app.ts 与 spec 共用）。
 *
 * 刻意抽成命名导出而不是留在 create-app.ts 的 `setLiveExecution(lambda)` 里：
 * TS 允许「形参更少的函数」赋值给「形参更多的函数类型」，装配层漏接第 6 参
 * scheduledTaskId 时编译零告警、运行期静默丢弃，定时任务收件箱条目会全部
 * 丢失「定时任务」来源。抽出来才能被 spec 直接断言。
 */
export function createScheduledLiveExecution(handler: StreamingWsHandler) {
  return (
    session: Session,
    userId: number,
    executionId: string,
    savedMessage: Message,
    startedAt?: number,
    scheduledTaskId?: number | null,
    source?: 'SCHEDULED' | 'WEBHOOK' | 'API' | 'SIGNAL' | null,
    triggerMeta?: LiveTriggerMeta | null,
  ): Promise<void> =>
    handler.executePersistedUserPrompt(session, userId, executionId, savedMessage, startedAt, scheduledTaskId, source, triggerMeta);
}

/**
 * 触发元数据（方案 2026-12-19 §4.1）：liveExecution 直跑路径的触发标识。
 * kind 取 source 同值（SCHEDULED/SIGNAL）；refId=任务/哨兵主键，用于来源名称解析。
 * WEBHOOK/API 不在本方案范围（不建触发卡），由调用方显式排除。
 */
export interface LiveTriggerMeta {
  kind: 'SCHEDULED' | 'SIGNAL';
  refId: number | null;
}

/** 仅由服务端构造；出队与延迟提交之间保留同一预约，不能相信 WS data 内的占位字段。 */
interface QueuedSend {
  startedAt: number;
  runId?: string;
  rollback(): Promise<void>;
  notifyConsumed(): void | Promise<void>;
}

type DispatchEnd = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'RELEASED';

export class StreamingWsHandler {
  private readonly stopping = new Set<number>();
  private readonly finishingDispatch = new Set<number>();
  private readonly cancelledInserts = new Set<number>();
  private readonly cancelFlags = new Map<number, { get(): boolean; set(v: boolean): void }>();
  private readonly runningTasks = new Map<number, unknown>();
  private readonly runningExecutionIds = new Map<number, string>();
  private readonly executionClaims = new Set<number>();
  private readonly sessionLocks = new Map<number, Promise<void>>();
  /**
   * 浏览器直播 runner（browser-use 技能 sidecar，方案 2026-11-20 v2 D9）：
   * 以 runner_auth 独立握手接入 /api/ws/stream，不注册进用户连接表（不参与 send() 广播、
   * 设备快照与统计）。每会话至多一条，新连踢旧；断开时由 afterConnectionClosed 合成 stopped 兜底。
   */
  private readonly runnerSessions = new Map<number, WsSocket>();
  private readonly runnerBindings = new Map<string, { sessionId: number; userId: number }>();
  private readonly browserFrameRateLimiter = new WsRateLimiter(6, 12);
  /**
   * 用户手动档驱动的 per-session 帧限速（常开协作方案 2026-11-28）：quality 控制帧携带
   * fps 时按 (fps+4, fps×2+4) 建独立桶——严格锁帧后不再有输入活跃 boost 放宽，帧率上限
   * 完全由用户所选档决定。基础桶 (6,12) 只服务 legacy `{level}` 与未声明档位的旧客户端；
   * legacy 到达即删自定义桶回默认。随 runner 断开清理（下方 afterConnectionClosed）。
   */
  private readonly browserFrameRateLimiters = new Map<number, WsRateLimiter>();
  /**
   * 协作输入（技术方案 2026-11-27 §6）：按会话事件数限速（60/s，burst 180）——
   * 客户端自限 ≤50/s（D12「诚实发送者」），本层作为滥用防护必须高于客户端持续速率，
   * 否则合法打字+拖拽持续 4.5s 后开始整批丢弃，丢到含 keyUp 的批时远端卡键（评审 P2-3）；
   * 批原子性（任一令牌不足整批丢弃）与 sidecar 同口径，避免半批注入造成按压卡死。
   */
  private readonly browserInputRateLimiter = new WsRateLimiter(60, 180);
  /** D9 属主缓存：高频输入不能每批查库（60s TTL，正负结果都缓存；未属主静默丢弃不回错）。 */
  private readonly browserInputOwnerCache = new Map<string, { ok: boolean; at: number }>();
  /** 属主缓存未命中查库的按用户滥用防护：distinct sessionId 洪泛不能无限打库（评审 P2-4）。 */
  private readonly browserInputOwnerLookupLimiter = new WsRateLimiter(5, 15);
  /** 协作画质反馈限速（§16.1 低频控制帧，1/s + burst 5 防滥用）。 */
  private readonly browserQualityRateLimiter = new WsRateLimiter(1, 5);
  /**
   * 观看意图声明限速（按需推流方案 §4.1）：低频边沿事件，与 quality 同口径（1/s + burst 5）
   * 防刷。按连接计（Tab 开关 / PiP 边沿 / 重连重放都远低于此）。
   */
  private readonly browserWatchRateLimiter = new WsRateLimiter(1, 5);
  /**
   * 观看意图记账（按需推流方案 §4.3）：userId → sessionId → 声明观看的 socket.id 集合。
   * 只记声明了 watchIntent 能力的连接；断开 / unregister / 属主翻转 watch=false 时清理。
   */
  private readonly liveWatchers = new Map<number, Map<number, Set<string>>>();
  /** 零观看挂起迟滞定时器：sessionId → timer（观看归零后延迟下发 suspend=true）。 */
  private readonly liveSuspendTimers = new Map<number, NodeJS.Timeout>();
  /** 已下发 suspend=true 的会话（挂起态）：恢复时据此判重，避免重复 suspend=false。 */
  private readonly liveSuspendedSessions = new Set<number>();
  /** runner 协商了 watchGate 的会话集合（后端在 connected 回执里声明，调用方按此驱动
   *  槽模式挂起状态机）：挂起状态机只对这类 runner 生效（旧 sidecar 恒采）。 */
  private readonly liveWatchGateSessions = new Set<number>();
  /** A 层门丢帧限频日志状态：sessionId → { count, lastAt }（与 binaryAnomaly 同姿势）。 */
  private readonly liveFrameGateDropState = new Map<number, { count: number; lastAt: number }>();
  /** D9 属主缓存 TTL（ms）：短窗口内会话被转移/删除的风险已列方案 R12。 */
  private static readonly BROWSER_INPUT_OWNER_TTL_MS = 60_000;
  /** 零观看挂起迟滞（按需推流方案 §4.3，2026-11-28 拍板）：观看归零持续 8s 才挂起；恢复无迟滞。 */
  private static readonly LIVE_WATCH_SUSPEND_DELAY_MS = 8_000;
  /** D9 属主缓存容量上限：无 runner 会话的负缓存键没有断开清理事件，超限整清防无界增长（评审 P2-4）。 */
  private static readonly BROWSER_INPUT_OWNER_CACHE_MAX = 1024;
  /** 最近一次转发的 sidecar stopped 时间：断连兜底合成 runner_exit 的去重窗口。 */
  private readonly runnerStopForwarded = new Map<number, number>();
  /**
   * sessionId → 进行中的浏览器直播状态（含帧更新的 pageUrl/cliSession）。
   * browser_live_started 是每场仅一次的边沿事件：客户端刷新 / WS 重连后收不到，
   * 直播中的 chip / 画中画 / Tab 会整场消失。subscribe 时据此重放 started（data.replay=true）。
   * 不缓存帧（内存与带宽成本高），画面等下一帧自然恢复。
   */
  private readonly browserLiveStates = new Map<number, {
    width: number;
    height: number;
    pageUrl: string;
    cliSession: string;
    /** 能力协商（D6）：sidecar 声明支持协作输入注入；随 subscribe 重放的 started 回放 */
    control: boolean;
    /** 能力协商（D6）：sidecar 声明支持「画质+帧率」双旋钮手动档（常开协作方案 2026-11-28） */
    manualQuality: boolean;
  }>();
  /**
   * sessionId → 暂存的下一帧 meta（方案 2026-11-28 §6.2）：`browser_frame_meta` 到达时写入
   * （新到覆盖旧），binary 帧配对成功 / 被限速丢弃 / seq 校验失败时清空——meta 与 binary
   * 同生共死，避免孤儿 meta 让旧帧元数据「复活」。随 started / stopped / runner 断开清理。
   */
  private readonly pendingFrameMeta = new Map<number, BrowserFrameMetaEventData>();
  private readonly pendingSkillSyncs = new Map<number, {
    syncId: string;
    /** 会话归属用户：补发帧必须 userId+deviceId 同时匹配，防他用户伪造 deviceId 收到他人会话帧。 */
    userId: number;
    /** 下发时的目标设备；null = 未绑定设备的用户级广播（重连补发按广播口径处理）。 */
    deviceId: string | null;
    /** 下发时的原始 skill_sync_required 帧：重连补发直接重发，不重新构造。 */
    event: WsEvent;
    /** 服务端下发时刻：done 到达时算「服务端已等待」观测。 */
    dispatchedAt: number;
    resolve: () => void;
    reject: (e: Error) => void;
  }>();
  private readonly pendingMcpSyncs = new Map<number, { syncId: string; resolve: () => void; reject: (e: Error) => void }>();
  /**
   * autoConsume 函数级重入保护：并发触发（WS 收尾 / IM 收尾接力 / 崩溃恢复）只放一个进入。
   * 没有它，两个调用可能都在「listPending → 占位」窗口内判定空闲、都出队造成双执行。
   */
  private readonly autoConsumeDispatching = new Set<number>();
  /**
   * 被重入保护吞掉的并发调用：sessionId → 补跑轮是否包含 IM 接力意图（被吞调用 relayToIm 的并集）。
   * 当前一轮结束后据此再跑一轮，避免「忙快照在等待期间过期 + 跟进调用被丢弃」形成新的排队滞留。
   */
  private readonly autoConsumePendingRerun = new Map<number, boolean>();
  /** 补跑轮数软上限：正常 ≤2 轮（首轮 + 一次被吞补跑）；超限只留日志，让下一次真实事件再触发。 */
  private static readonly AUTO_CONSUME_MAX_RERUN_ROUNDS = 5;
  /** 跨通道忙检查（飞书/钉钉/微信 handler 的 busy 内存集）：消费出队前确认 IM 无执行，避免双跑。 */
  private readonly externalBusyChecks: Array<(sessionId: number) => boolean> = [];
  /** message_queue 排空且会话空闲时的接力出口：消费飞书/钉钉等 IM 入站队列里的 busy 入队消息。 */
  private readonly imQueueDrainHandlers: Array<(sessionId: number) => void> = [];
  /**
   * 当前执行来源解析（create-app 晚绑定，依赖飞书 handler 的 busy 集）：
   * 随 queue_updated 下发给前端，用于标注「下一组」；未注入时按 null 处理。
   */
  private runningChannelResolver: ((sessionId: number, phase?: string | null) => 'feishu' | 'local' | null) | null = null;
  private readonly suppressAutoConsumeSend = new Set<number>();
  /** 用户已点「停止」但 cancel flag 尚未注册（执行提交前的窗口期）的会话 → 登记时间戳；注册标志时按时间判定消费。 */
  private readonly pendingCancels = new Map<number, number>();
  /**
   * 鉴权进行中的连接：首帧 auth 的账号状态校验是异步查库，期间到达的业务帧
   * （客户端 onopen 里 auth 与 subscribe 是同一 tick 连发的）必须排队，等 auth
   * 注册完成后按序处理；否则会被判为未认证连接并 1003 关闭（客户端无限重连）。
   * 只能串行化「鉴权窗口」，鉴权完成后的帧仍并发处理——cancel 这类帧依赖插队
   * 打断在途 handler，不能被前一条消息阻塞。
   */
  private readonly authInFlight = new WeakSet<WsSocket>();
  private readonly pendingInbound = new WeakMap<WsSocket, string[]>();
  /**
   * autoConsume / 插队消费到的带来源队列行：sessionId → 回写绑定，执行终态后
   * `settleQueuedBinding` 按类据分发（定时任务回写 lastExecutionStatus、Webhook
   * 触发器回写连续失败计数）。对象身份即归属判定依据：finally 按「值未易主」清理。
   * 收件箱来源透传也读本绑定（优先级低于 liveExecution 路径的 liveSourceBindings）。
   */
  private readonly queueSettlements = new Map<number, QueueSettlement>();
  /**
   * sessionId → 队列刷新串行链（技术方案 2026-12-15 §5）：并发刷新同一会话时按提交顺序执行，
   * 避免先发起、后完成的旧快照覆盖新内容。存进来的是已吞异常的等待链（下次刷新不被上次失败传染）；
   * 是否向上抛由入口决定：sendQueueUpdated 抛出（补偿路径依赖），refreshQueue 只记日志。
   */
  private readonly queueRefreshChains = new Map<number, Promise<void>>();
  /**
   * liveExecution 路径的来源绑定：sessionId → { source }（对象身份作归属判定）。
   * executePersistedUserPrompt 入口写入、runExecution finally 按归属清理。
   * 三个 finisher 据此给 finishExecution 传 SCHEDULED / WEBHOOK / API。
   */
  private readonly liveSourceBindings = new Map<number, { source: QueuedSource }>();
  private readonly mcpSyncTimeoutSeconds: number;

  constructor(private readonly deps: WsHandlerDeps) {
    this.mcpSyncTimeoutSeconds = deps.mcpSyncTimeoutSeconds ?? 60;
  }

  /** 唤醒、子任务提交和 WS 自身的状态变更共用；推送失败不能影响已提交的调度决定。 */
  public async broadcastDispatch(sid: number): Promise<void> {
    if (!this.deps.dispatch) return;
    try {
      const snapshot = await this.deps.dispatch.snapshot(sid);
      if (!snapshot) return;
      const session = await this.deps.sessionService.getSession(sid);
      if (session.userId != null) {
        await this.sendSessionEvent(sid, session.userId, 'session_dispatch_updated', { ...snapshot });
      }
    } catch (e) {
      console.warn(`Failed to broadcast dispatch snapshot for session ${sid}`, e);
    }
  }

  /**
   * 后台子代理结果唤醒 run（RESULT_WAKE）的状态广播（方案 2026-12-26 §3.1，2026-12-27 三轮修订）。
   * 唤醒 run 由 BackgroundReviewRunner 自建 listener 执行，不经 runExecution/TaskTerminalService，
   * 故 RUNNING/终态帧、错误帧、树信号与 fanout 受众在此与普通执行同口径补发；全程 best-effort，
   * 广播失败只记日志，不得把已提交的 COMPLETED 改判失败或阻断后续 release/清理。
   *
   * 受众：fanout=true（共享工作区）时经 session audience 发给全部订阅成员，否则仅属主 ownerId。
   * 帧序：FAILED 先 error（同 executionId、同受众，使共享成员也拿到错误横幅）再 list/status；
   * RUNNING 可带 wakeupTrigger；终态不带 unread（唤醒不改未读语义）。
   */
  public async broadcastBackgroundReviewStatus(params: {
    sessionId: number;
    ownerId: number;
    executionId: string;
    phase: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    sessionType: string;
    fanout: boolean;
    wakeupTrigger?: SubagentResultWakeupTrigger | null;
    errorMessage?: string | null;
  }): Promise<void> {
    const { sessionId: sid, ownerId, executionId, phase, sessionType, fanout } = params;
    try {
      const emit = (type: string, data: Record<string, unknown>): void => {
        sendToSessionAudienceCompat(this.deps.registry, sid, ownerId, wsEvent(type, sid, data), fanout);
      };
      if (phase === 'FAILED' && params.errorMessage) {
        emit('error', { message: params.errorMessage, executionId });
      }
      emit('session_list_update', { phase, sessionType });
      // backgroundReview 标记：仅唤醒 run 的广播带此零歧义标记，前端据此把唤醒终态补偿与
      // 普通执行终态区分开（普通完成也有 finished 流式气泡，不能靠「有气泡」猜测是唤醒）。
      const statusData: Record<string, unknown> = { phase, executionId, sessionType, backgroundReview: true };
      if (phase === 'RUNNING' && params.wakeupTrigger) {
        statusData.wakeupTrigger = params.wakeupTrigger;
        // 同步写入 registry 归属：订阅快照（刷新/重连/审批恢复）据此带回 trigger，
        // release/终态按 executionId 归属清理。listener 构造（setSessionExecution）先于本方法。
        this.deps.registry.setSessionWakeupTrigger?.(sid, executionId, params.wakeupTrigger);
      }
      emit('session_status', statusData);
      // 树信号：RUNNING 仅主会话（非 SUBAGENT）刷新运行树；终态统一发布一次。唤醒不经
      // TaskTerminalService，终态树信号在此补发，与普通执行 finishExecution 的发布对齐。
      if (phase !== 'RUNNING' || sessionType !== 'SUBAGENT') {
        void Promise.resolve(this.deps.treeSignalPublisher.publishForSession(sid)).catch(() => undefined);
      }
    } catch (e) {
      console.warn(`Failed to broadcast background review status session=${sid} run=${executionId} phase=${phase}`, e);
    }
  }

  /**
   * 唤醒 run 结束后的流关联清理（方案 §3.1 releaseBackgroundReviewExecution）。
   * 归属守卫：registry 当前 execution 已被更新的 run 接管（current 存在且 !== runId）时整体
   * no-op，避免误清新执行；current===runId 或 current===undefined（用户取消已由 TTS 先清
   * execution、或 started=false 从未登记）时清残留工具/思考/心跳/按 runId 归属的 trigger，
   * 仅 current===runId 才 clearSessionExecution。注意 current===undefined 不是整体 no-op：
   * tool/thinking/heartbeat/trigger 的幂等清理仍执行（这些 Map 在早退路径大概率本就为空）。
   */
  public releaseBackgroundReviewExecution(sessionId: number, runId: string): void {
    const registry = this.deps.registry;
    const current = registry.getSessionExecution?.(sessionId);
    if (current && current !== runId) return;
    try {
      registry.clearActiveToolCalls?.(sessionId);
      registry.setSessionThinking?.(sessionId, false);
      registry.clearSessionWakeupTrigger?.(sessionId, runId);
      this.deps.activityHeartbeat.clear(sessionId);
      if (current === runId) {
        registry.clearSessionExecution?.(sessionId);
      }
    } catch (e) {
      console.warn(`Failed to release background review execution session=${sessionId} run=${runId}`, e);
    }
  }

  /**
   * 唤醒 runner 构造站内实时 listener（方案 §3.1 启动顺序①）：与 runExecution 同源
   * deps、同一视觉能力/模型回落口径与共享工作区 fanout；listener 构造即 setSessionExecution。
   * IM/weixin 唤醒不调用本方法（不建 WS listener）。
   */
  public async createBackgroundReviewListener(
    sessionId: number,
    ownerId: number,
    executionId: string,
  ): Promise<WsStreamingEventListener> {
    // 内部自取 session：runner 只传 id/owner/runId，避免跨 Session 类型（session/types vs
    // domain/types）耦合；视觉能力、sharedWorkspaceId fanout 与普通执行 listener 完全同口径。
    const session = await this.deps.sessionService.getSession(sessionId);
    const supportsVision = await this.resolveSupportsVision(session);
    return new WsStreamingEventListener(
      {
        registry: this.deps.registry,
        activityService: this.deps.activityService,
        activityHeartbeat: this.deps.activityHeartbeat,
        sessionTodoMapper: this.deps.sessionTodoMapper,
        sessionService: this.deps.sessionService,
      },
      sessionId,
      ownerId,
      executionId,
      supportsVision,
      session.sharedWorkspaceId != null,
    );
  }

  /** 本地 claim 已同步取得。undefined 表示未装配；null 只表示明确拒绝。 */
  private async reserveDispatch(sid: number, kind: 'FRESH_USER' | 'MANUAL_PROMOTE' | 'AUTO_DRAIN') {
    const dispatch = this.deps.dispatch;
    if (!dispatch) return undefined;
    // tryStart / finish 提交后调度器会经 notify 回调 broadcastDispatch，避免额外读写版本。
    return dispatch.tryStart(sid, kind);
  }

  private async finishDispatch(sid: number, runId: string, status: DispatchEnd): Promise<void> {
    this.finishingDispatch.add(sid);
    try {
      await this.deps.dispatch!.finish(sid, runId, status);
    } finally {
      this.finishingDispatch.delete(sid);
    }
  }

  /** 提升意图先于取消登记，直到指定项完成占位才允许自动调度竞争。 */
  public isPromotionPending(sid: number): boolean {
    return this.suppressAutoConsumeSend.has(sid);
  }

  hasExecutionClaim(sessionId: number): boolean {
    // suppressAutoConsumeSend：web「立即发送」从进入处理到新执行占住 claim 之前的窗口。
    // 飞书/钉钉/微信的 isSessionExecuting 只看本方法；漏掉这段的话，被插队打断的 IM 执行
    // 会在 busy 清掉后立刻 drain 下一条，和正在插队的本地消息一起发出去。
    return this.executionClaims.has(sessionId)
      || this.runningTasks.has(sessionId)
      || this.stopping.has(sessionId) || this.finishingDispatch.has(sessionId)
      || this.suppressAutoConsumeSend.has(sessionId);
  }

  /**
   * 合并忙判定：WS 侧执行（claims/runningTasks）或 IM 通道执行（飞书/钉钉/微信 busy）占用。
   * 供定时任务 busy 判定与开放接口直跑共用（0.0.434）；单侧入口的手动占位另有同步复检。
   */
  hasCrossChannelBusy(sessionId: number): boolean {
    return this.hasExecutionClaim(sessionId) || this.isExternalSessionBusy(sessionId);
  }

  /**
   * 注册跨通道忙检查（IM handler 的 busy 集）：WS 消费出队前需确认 IM 无执行。
   * 装配层在 IM handler 创建后调用；检查须为同步、无副作用。
   */
  registerExternalBusyCheck(check: (sessionId: number) => boolean): void {
    this.externalBusyChecks.push(check);
  }

  /**
   * 注册 IM 入站队列接力（飞书/钉钉 drainNextIfPending）：message_queue 排空且会话空闲时调用。
   * 覆盖「定时任务 busy 入队 → 该会话后续只有 IM 通道执行」的滞留场景。
   */
  registerImQueueDrainHandler(handler: (sessionId: number) => void): void {
    this.imQueueDrainHandlers.push(handler);
  }

  /**
   * 注入「当前执行来源」解析器（飞书 / 本地 / 无）。
   * wsHandler 构造早于飞书 handler，必须在装配层晚绑定；未注入时 queue_updated 只会带 null。
   */
  setRunningChannelResolver(resolver: (sessionId: number, phase?: string | null) => 'feishu' | 'local' | null): void {
    this.runningChannelResolver = resolver;
  }

  private isExternalSessionBusy(sessionId: number): boolean {
    for (const check of this.externalBusyChecks) {
      try {
        if (check(sessionId) === true) return true;
      } catch { /* 单个检查异常不阻塞消费判定 */ }
    }
    return false;
  }

  /**
   * 平台队列看起来空了，能否把消费权交给飞书/钉钉。
   * await 之后必须再看一遍占位：web「立即发送」会在查询期间清掉本地队列并另起执行。
   */
  private async sessionIdleForImRelay(sessionId: number): Promise<boolean> {
    if (!this.imRelayUncontended(sessionId)) return false;
    let phaseBlocked = true;
    try {
      const session = await this.deps.sessionService.getSession(sessionId);
      phaseBlocked = this.isSessionActive(session.phase) || session.phase === 'FAILED';
    } catch {
      return false;
    }
    if (phaseBlocked || (this.deps.dispatch && !await this.deps.dispatch.canAutoDrain(sessionId))) return false;
    return this.imRelayUncontended(sessionId);
  }

  private imRelayUncontended(sessionId: number): boolean {
    if (this.hasExecutionClaim(sessionId)) return false;
    if (this.isExternalSessionBusy(sessionId)) return false;
    return true;
  }

  private relayToImQueues(sessionId: number): void {
    for (const handler of this.imQueueDrainHandlers) {
      try {
        handler(sessionId);
      } catch (e) {
        console.warn(`IM 队列接力调用失败, sessionId=${sessionId}`, e);
      }
    }
  }

  /** 本实例当前在途执行的会话（蓝绿排空前据此等待收尾，并标记被中断的会话）。 */
  listActiveExecutionSessionIds(): number[] {
    return [...new Set([...this.executionClaims, ...this.runningTasks.keys()])];
  }

  afterConnectionClosed(session: WsSocket): void {
    // runner 连接不参与用户侧清理（未注册进 registry；停止/兜底在此收敛）
    const runnerBinding = this.runnerBindings.get(session.id);
    if (runnerBinding != null) {
      this.runnerBindings.delete(session.id);
      if (this.runnerSessions.get(runnerBinding.sessionId) === session) {
        this.runnerSessions.delete(runnerBinding.sessionId);
        this.browserFrameRateLimiter.clear(String(runnerBinding.sessionId));
        // 协作输入（方案 2026-11-27 §6）：限速桶 / 手动档帧限速 / 属主缓存随 runner 断开同处清理
        //（常开协作方案：自定义帧限速桶删除后回默认 (6,12)，客户端 started 重放后重报档位恢复）
        this.browserFrameRateLimiters.delete(runnerBinding.sessionId);
        this.browserInputRateLimiter.clear(String(runnerBinding.sessionId));
        this.browserQualityRateLimiter.clear(String(runnerBinding.sessionId));
        this.browserInputOwnerCache.delete(`${runnerBinding.userId}:${runnerBinding.sessionId}`);
        this.browserLiveStates.delete(runnerBinding.sessionId);
        this.pendingFrameMeta.delete(runnerBinding.sessionId);
        // 观看槽状态机随 runner 断开清零（按需推流方案 §6.1.4）：定时器 / 挂起态 / watchGate
        // 协商都绑定这条 runner 连接；重连后由 connected 回执状态对齐重建（§12.2 R2）
        this.clearLiveSuspendTimer(runnerBinding.sessionId);
        this.liveSuspendedSessions.delete(runnerBinding.sessionId);
        this.liveWatchGateSessions.delete(runnerBinding.sessionId);
        this.liveFrameGateDropState.delete(runnerBinding.sessionId);
        const lastStopped = this.runnerStopForwarded.get(runnerBinding.sessionId);
        this.runnerStopForwarded.delete(runnerBinding.sessionId);
        // sidecar 非正常断开（没来得及发 stopped）：合成 runner_exit，客户端才收得了窗
        if (lastStopped == null || Date.now() - lastStopped > 5_000) {
          this.deps.registry.sendToClientTypes(runnerBinding.userId,
            wsEvent('browser_live_stopped', runnerBinding.sessionId, { reason: 'runner_exit' }), BROWSER_LIVE_CLIENT_TYPES);
        }
      }
      return;
    }
    const userId = this.deps.registry.getUserId(session);
    // 设备身份必须在 unregister 前取：unregister 会清理 connectionDevice / deviceExecutors
    const deviceId = this.deps.registry.getDeviceId(session);
    const deviceInfo = this.deps.registry.getDeviceInfo(session);
    // 只失败实际下发到本连接的 pending 工具请求（按「请求 → 下发连接」精确失败）：
    // 执行连接可能已交接给同设备新连接，那些连接上在途的请求仍会正常返回，不能被误杀；
    // 本连接上的请求（含接管前已下发的）自身断开后不可能被接手，必须立即失败。
    this.deps.localToolSessionRegistry.failAllForSocket(session);
    // 文件代理请求同口径清理（技术方案 2026-11-17 §4.1）：本连接上的在途文件请求断开后
    // 不可能被接手，立即失败，避免悬挂到 15s/30s 超时。
    this.deps.remoteFileProxyService?.failAllForSocket(session);
    // 页面连接断开：先让该连接上所有等待中的页面工具立即失败，再注销连接与绑定。
    for (const boundSessionId of this.deps.registry.getEmbedSessionsForConnection(session)) {
      this.deps.embedPageToolRegistry.failSession(boundSessionId, '页面连接已断开，页面操作已取消', 'embed_client_not_connected');
    }
    const closingSignature = this.executorSignatureOf(session);
    this.deps.registry.unregister(session);
    // 观看意图记账随断开清理（按需推流方案 §4.1）：WS 断开即自动清除该连接的全部记账，
    // 兜底「Tab 已关但 watch=false 边沿丢失」的场景；清出的零观看会话进入 8s 迟滞评估
    this.removeWatcherForSocket(userId, session.id);
    if (userId != null && deviceId != null && !this.deps.registry.hasDeviceConnection(userId, deviceId)) {
      // 设备已无任何可用连接：兜底失败该设备绑定会话的 pending（覆盖广播下发等无法归属连接的请求）；
      // 绑定本身保留，设备闪断重连后可继续使用。
      this.deps.localToolSessionRegistry.failAllForDevice(userId, deviceId);
      // 向该用户的其它连接广播执行端离线（技术方案 2026-11-05 §4.1-7 实时化）：
      // targetDeviceOnline 原本只是会话详情的请求时快照，不推送的话其他端（安卓/浏览器）
      // 的横幅会一直停在绿色在线态，只有刷新才纠正。
      this.broadcastDeviceStatus(userId, deviceId, deviceInfo?.name ?? null, false);
      this.touchLocalDeviceLastSeen(userId, deviceId);
    } else if (userId != null && deviceId != null && this.deps.registry.hasDeviceConnection(userId, deviceId)) {
      // 设备仍在线，但执行连接回坐到了另一条：签名（类型 + 自动放行态）变了才再广播一帧，
      // 让横幅从「桌面客户端在执行」换成「mao-agent 在执行」、徽标跟随 yolo 态。同签名互顶不发。
      const nextSignature = this.currentExecutorSignature(userId, deviceId);
      if (nextSignature != null && !executorSignatureEquals(closingSignature, nextSignature)) {
        this.broadcastDeviceStatus(
          userId, deviceId, deviceInfo?.name ?? null, true,
          nextSignature.clientType, undefined, nextSignature.autoApprove,
        );
      }
    }
    if (userId != null && !this.deps.registry.hasLocalClientConnection(userId)) {
      this.deps.localToolSessionRegistry.failAllForUser(userId);
    }
  }

  handleTransportError(session: WsSocket): void {
    this.afterConnectionClosed(session);
  }

  /**
   * 广播 LOCAL 执行端上下线（sessionId=null 的用户级事件）。客户端据此实时刷新
   * 「该任务在 xxx 上执行」横幅与发送前拦截，无需等刷新时的会话详情快照。
   * 在线态跃迁（无 → 有 / 有 → 无）必发。设备仍在线、只是执行连接换了类型
   * （electron ↔ cli）时也发一帧 online=true，横幅才能从桌面客户端换成 mao-agent。
   * 同类型互顶不发。clientType 只可能是 electron / cli，离线帧不带。
   * terminalHost：终端主机可用性快照（技术方案 2026-11-18 §4.5），离线帧不带。
   */
  private broadcastDeviceStatus(
    userId: number,
    deviceId: string,
    deviceName: string | null,
    online: boolean,
    clientType?: 'electron' | 'cli' | null,
    terminalHost?: string | null,
    autoApprove?: boolean | null,
  ): void {
    const data: Record<string, unknown> = { deviceId, deviceName, online };
    if (clientType === 'electron' || clientType === 'cli') data.clientType = clientType;
    if (terminalHost != null) data.terminalHost = terminalHost;
    // 自动放行态（2026-12-30）：布尔即写（false 也要写，前端靠它撤徽标）；缺省不改；离线帧不带
    if (typeof autoApprove === 'boolean') data.autoApprove = autoApprove;
    this.deps.registry.send(userId, wsEvent('device_status', null, data));
  }

  /**
   * 设备重命名后的在线同步：更新注册表里的设备名，并向该用户全部连接广播 device_status
   * （前端据此就地刷新设备清单、会话横幅、本地工作区条目与边路面板上的设备名）。
   */
  notifyDeviceRenamed(userId: number, deviceId: string, deviceName: string): void {
    this.deps.registry.updateDeviceName(userId, deviceId, deviceName);
    const online = this.deps.registry.hasDeviceConnection(userId, deviceId);
    const signature = online ? this.currentExecutorSignature(userId, deviceId) : null;
    this.broadcastDeviceStatus(
      userId, deviceId, deviceName, online,
      signature?.clientType ?? null, undefined, signature?.autoApprove ?? null,
    );
  }

  /**
   * 终端主机状态跃迁（主机连接 / 断开 / 宽限 / 升位）时的实时同步（技术方案
   * 2026-11-18 §4.5）：向该用户广播 device_status，data 带上 terminalHost。
   * 设备已无流连接时按离线广播（不带 terminalHost），客户端把快照清回 null。
   */
  notifyTerminalHostChanged(
    userId: number,
    deviceId: string,
    resolveTerminalHost: (userId: number, deviceId: string) => string | null,
  ): void {
    const online = this.deps.registry.hasDeviceConnection(userId, deviceId);
    const device = this.deps.registry.getDevice(userId, deviceId);
    const terminalHost = resolveTerminalHost(userId, deviceId);
    if (terminalHost != null) {
      this.broadcastDeviceStatus(userId, deviceId, device?.name ?? null, true, undefined, terminalHost);
      return;
    }
    this.broadcastDeviceStatus(userId, deviceId, device?.name ?? null, online);
  }

  /** 当前执行连接签名（clientType + 自动放行态）；没有执行连接时返回 null。 */
  private currentExecutorSignature(userId: number, deviceId: string): ExecutorSignature | null {
    const socket = this.deps.registry.getDeviceExecutorSocket(userId, deviceId);
    return this.executorSignatureOf(socket);
  }

  /** 连接签名：clientType（electron / cli）与实际自动放行态（该连接 auth approvalPolicy === 'yolo'）。 */
  private executorSignatureOf(socket: { id: string } | null | undefined): ExecutorSignature | null {
    const clientType = this.executorClientTypeOf(socket);
    if (clientType == null) return null;
    const autoApprove = this.deps.registry.isConnectionAutoApprove?.(socket) === true;
    return { clientType, autoApprove };
  }

  private executorClientTypeOf(socket: { id: string } | null | undefined): 'electron' | 'cli' | null {
    if (!socket) return null;
    const raw = this.deps.registry.getClientType?.(socket as never);
    return raw === 'electron' || raw === 'cli' ? raw : null;
  }

  async handleTextMessage(session: WsSocket, payload: string): Promise<void> {
    // 鉴权窗口内到达的帧先排队：auth / runner_auth 的校验是异步查库，并发处理会让
    // 紧随其后的帧被判为未认证连接而 1003 关闭（见 authInFlight 注释；runner 侧为
    // 审计 2026-11-28 问题 36——随仓库发布的 sidecar 等回执规避了窗口，协议本身无保护）。
    if (this.authInFlight.has(session)) {
      const queued = this.pendingInbound.get(session) ?? [];
      queued.push(payload);
      this.pendingInbound.set(session, queued);
      return;
    }
    const type = peekFrameType(payload);
    if (type === 'auth' || type === 'runner_auth') {
      this.authInFlight.add(session);
      try {
        await this.processTextMessage(session, payload);
      } finally {
        this.authInFlight.delete(session);
      }
      // 握手处理结束（注册成功或连接被关闭）后按到达顺序冲刷排队帧；
      // 连接已关闭时后续帧会在 processTextMessage 的鉴权检查处早退。
      const queued = this.pendingInbound.get(session);
      this.pendingInbound.delete(session);
      for (const frame of queued ?? []) {
        await this.processTextMessage(session, frame);
      }
      return;
    }
    await this.processTextMessage(session, payload);
  }

  private async processTextMessage(session: WsSocket, payload: string): Promise<void> {
    if (!this.deps.registry.isConnectionAuthorized(session)) return;
    let root: Record<string, unknown>;
    try {
      root = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!root || typeof root !== 'object') return;
    const type = typeof root.type === 'string' ? root.type : null;
    if (!type) return;
    // 鉴权改为首帧 auth 消息：token 不再出现在握手 URL（避免进日志/代理记录）。
    // 未注册连接仅接受 auth 帧；其余消息 fail fast 关闭，防止无凭据占用连接。
    const userId = this.deps.registry.getUserId(session);
    if (userId == null && type === 'runner_auth') {
      // await 贯穿异步校验（审计问题 36）：handleTextMessage 的 authInFlight 窗口
      // 依赖本调用返回即「握手落定」，期间到达的帧在窗口内排队，不再被误杀
      await this.handleRunnerAuth(session, root);
      return;
    }
    if (userId == null && this.runnerBindings.has(session.id)) {
      // runner 已握手：只接受直播事件帧（未知类型忽略，兼容 sidecar 先于后端升级）
      this.handleRunnerEvent(session, type, root);
      return;
    }
    if (userId == null) {
      if (type !== 'auth') {
        this.deps.registry.closeConnection(session, 'Not authenticated');
        return;
      }
      const token = typeof root.token === 'string' ? root.token : undefined;
      const metadata = token ? this.deps.jwtService.getAccessTokenMetadata(token) : null;
      if (!metadata || (metadata.authSource === 'company_sso' && this.deps.jwtService.getTokenType(token!) !== 'access')) {
        this.deps.registry.closeConnection(session, 'Missing or invalid token');
        return;
      }
      // 只验签不查账号状态 → 停用账号的未过期 token 仍能建 WS 连接（与 REST preHandler 同一缺口，BUG-C3）
      if (this.deps.accountStatusChecker != null && !(await this.deps.accountStatusChecker(metadata.userId))) {
        this.deps.registry.closeConnection(session, 'Account disabled');
        return;
      }
      const clientType = this.normalizeClient(typeof root.client === 'string' ? root.client : undefined);
      // 页面操作能力声明：缺省/非布尔按 true（旧版 SDK 不发送该字段，行为与现状一致）。
      const pageEnabled = typeof root.pageEnabled === 'boolean' ? root.pageEnabled : true;
      // 直播观看意图能力（按需推流方案 §4.1）：显式 true 才声明；缺省 = 旧客户端 = 恒视为观看
      const watchIntent = root.watchIntent === true;
      const device = this.parseDevice(root);
      const capabilities = this.parseCapabilities(root);
      const clientVersion = this.parseClientVersion(root);
      // 执行端审批策略自述（2026-12-30）：只接受 'yolo'；仅本地执行端连接登记（浏览器/钱包等不能成为执行连接）
      const approvalPolicy = LOCAL_CAPABLE_CLIENTS.has(clientType ?? '') ? this.parseApprovalPolicy(root) : null;
      // 已登记设备可能被用户重命名：先 upsert 取生效显示名，再用它注册 / 广播，
      // 避免重连后设备自报的 hostname 把已重命名的显示名顶回去。
      const storedDeviceName = await this.upsertLocalDevice(metadata.userId, clientType, device, clientVersion, root);
      const effectiveDevice = device != null && storedDeviceName != null
        ? { ...device, name: storedDeviceName }
        : device;
      if (effectiveDevice != null && storedDeviceName != null) {
        // 同设备已存在的其它连接（多窗口 / 附带连接）也同步成重命名后的显示名
        this.deps.registry.updateDeviceName(metadata.userId, effectiveDevice.id, storedDeviceName);
      }
      // 注册前记下当前执行连接签名（clientType + 自动放行态）：覆盖后签名变了（桌面 ↔ mao-agent
      // 或同为 cli 但 --yolo 态变化），在线态没变也要再广播一帧，横幅/徽标才能跟随。
      const previousSignature = effectiveDevice != null ? this.currentExecutorSignature(metadata.userId, effectiveDevice.id) : null;
      // 注册前判定设备此前是否已有执行连接：只有「无 → 有」的跃迁才广播上线，
      // 同设备重连/多窗口覆盖（register 内 releaseDevice 回退）不产生状态变化，不广播。
      const deviceWasOnline = effectiveDevice != null && this.deps.registry.hasDeviceConnection(metadata.userId, effectiveDevice.id);
      this.deps.registry.register(session, metadata.userId, clientType, metadata, pageEnabled, effectiveDevice, capabilities, clientVersion, watchIntent, approvalPolicy);
      // legacy 直播端接入重估挂起（按需推流评审 P1-3）：未声明 watchIntent 的旧客户端在场
      // 恒视为观看——若该用户有已挂起（或迟滞在途）的会话，必须立即 resume，否则旧客户端
      // 直播 Tab 黑屏且无法自愈（它永远不会发 watch 帧）
      if (clientType != null && BROWSER_LIVE_CLIENT_TYPES.has(clientType) && !watchIntent) {
        this.evaluateSuspensionForUser(metadata.userId);
      }
      // 能力协商（技术方案 2026-11-06 §4.1）：声明本服务端支持审批广播 + 回声放行。
      // 旧后端不带该字段，新客户端按 false 处理（投票后立即本地放行）；每次连接重新判定，不跨重连粘滞。
      this.deps.registry.sendToConnection(
        session,
        wsEvent('connected', null, { userId: metadata.userId, approvalRelay: true }),
      );
      // 重连补发（技能同步可靠性方案 §4.2）：本地执行端连接在鉴权完成、register 生效后，
      // 若存在 userId + deviceId 同时匹配、仍 pending 的技能同步（下发时旧连接半开丢帧），
      // 用同一 syncId 重发原帧。客户端按 syncId 幂等去重；不重置 60 秒计时（防闪断续命）。
      if (effectiveDevice != null && LOCAL_CAPABLE_CLIENTS.has(clientType ?? '')) {
        for (const [sessionId, pending] of this.pendingSkillSyncs) {
          if (pending.userId !== metadata.userId || pending.deviceId !== effectiveDevice.id) continue;
          console.info(`Resending pending skill_sync_required after reconnect for session=${sessionId}, userId=${metadata.userId}, deviceId=${effectiveDevice.id}, syncId=${pending.syncId}`);
          this.deps.registry.sendToConnection(session, pending.event);
        }
      }
      // 执行端上线广播：桌面端/mao-agent 连上后，其他端（安卓/浏览器）的横幅由
      // 「不在线」实时转回在线态；非本地能力客户端自报设备不构成执行连接，不广播。
      if (effectiveDevice != null && !deviceWasOnline && this.deps.registry.hasDeviceConnection(metadata.userId, effectiveDevice.id)) {
        const nextSignature = this.currentExecutorSignature(metadata.userId, effectiveDevice.id);
        this.broadcastDeviceStatus(
          metadata.userId, effectiveDevice.id, effectiveDevice.name, true,
          nextSignature?.clientType ?? null, undefined, nextSignature?.autoApprove ?? null,
        );
      } else if (effectiveDevice != null && deviceWasOnline && this.deps.registry.hasDeviceConnection(metadata.userId, effectiveDevice.id)) {
        const nextSignature = this.currentExecutorSignature(metadata.userId, effectiveDevice.id);
        if (nextSignature != null && !executorSignatureEquals(previousSignature, nextSignature)) {
          this.broadcastDeviceStatus(
            metadata.userId, effectiveDevice.id, effectiveDevice.name, true,
            nextSignature.clientType, undefined, nextSignature.autoApprove,
          );
        }
      }
      return;
    }
    if (type === 'auth_refresh') {
      await this.handleAuthRefresh(session, root);
      return;
    }
    try {
      await this.dispatch(session, userId, type, root);
    } catch (e) {
      console.error(`WS handler failed for type=${type} userId=${userId}`, e);
    }
  }

  private async dispatch(session: WsSocket, userId: number, type: string, root: Record<string, unknown>): Promise<void> {
    switch (type) {
      case 'subscribe': await this.handleSubscribe(session, userId, root); break;
      case 'refresh_dispatch': {
        // 只校准快照，不重新绑定 LOCAL 设备或重放工具帧。
        const sid = this.getLong(root, 'sessionId');
        if (sid != null && await this.requireOwnedSession(userId, sid)) await this.broadcastDispatch(sid);
        break;
      }
      case 'unsubscribe': this.handleUnsubscribe(session, userId, root); break;
      case 'send_message': await this.handleSendMessage(session, userId, root, true); break;
      case 'edit_and_resend': await this.handleEditAndResend(session, userId, root); break;
      case 'cancel': await this.handleCancel(userId, root); break;
      case 'enqueue_message': await this.handleEnqueueMessage(userId, root); break;
      case 'insert_message': await this.handleInsertMessage(userId, root); break;
      case 'delete_queue_message': await this.handleDeleteQueueMessage(userId, root); break;
      case 'reorder_queue_message': await this.handleReorderQueueMessage(userId, root); break;
      case 'skill_sync_done': await this.handleSkillSyncDone(userId, root); break;
      case 'mcp_tools_report': await this.handleMcpToolsReport(userId, root); break;
      case 'shell_env_request': await this.handleShellEnvRequest(session, userId, root); break;
      case 'tool_result': await this.handleToolResult(userId, root); break;
      case 'tool_error': await this.handleToolError(userId, root); break;
      case 'file_fetch_result': await this.handleFileFetchResult(session, userId, root); break;
      case 'delivery_read_result': await this.handleDeliveryReadResult(session, userId, root); break;
      case 'file_op_result': await this.handleFileOpResult(userId, root); break;
      case 'page_tool_result': await this.handlePageToolResult(session, userId, root); break;
      case 'tool_approval': await this.handleToolApproval(session, userId, root); break;
      case 'ask_user_questions_result': await this.handleAskUserQuestionsResult(userId, root); break;
      case 'create_side_session': await this.handleCreateSideSession(session, userId, root); break;
      case 'cancel_side_task': await this.handleCancelSideTask(userId, root); break;
      case 'retry_execution': await this.handleRetryExecution(session, userId, root); break;
      case 'compact_now': await this.handleCompactNow(userId, root); break;
      case 'browser_live_stop': await this.handleBrowserLiveStop(userId, root); break;
      case 'browser_live_input': this.enqueueBrowserLiveInput(session, userId, root); break;
      case 'browser_live_quality': await this.handleBrowserLiveQuality(userId, root); break;
      case 'browser_live_watch': await this.handleBrowserLiveWatch(session, userId, root); break;
      case 'ping': this.deps.registry.send(userId, wsEvent('pong', null, {})); break;
      default: break;
    }
  }

  // ---------- 浏览器直播 runner（方案 2026-11-20 v2 §4.2） ----------

  /**
   * runner_auth 握手：只接受 shell JWT（MAO_TOKEN，access token 不能伪装 runner），
   * 校验会话属主与 CLOUD 模式。成功绑定后会话至多一条 runner 连接，新连踢旧。
   * async 化（审计 2026-11-28 问题 36）：调用方 await 贯穿异步校验，handleTextMessage
   * 的 authInFlight 窗口才能把握手期间到达的帧排队而非误判未认证关闭。
   */
  private async handleRunnerAuth(session: WsSocket, root: Record<string, unknown>): Promise<void> {
    const token = typeof root.token === 'string' ? root.token : '';
    const rawSessionId = root.sessionId;
    const sessionId = typeof rawSessionId === 'number' ? rawSessionId : Number(rawSessionId);
    const reject = (reason: string) => {
      this.deps.registry.closeConnection(session, reason);
    };
    if (!token || !Number.isInteger(sessionId) || sessionId <= 0) {
      reject('Invalid runner auth');
      return;
    }
    const metadata = this.deps.jwtService.getAccessTokenMetadata(token);
    if (!metadata) {
      reject('Invalid runner token');
      return;
    }
    if (this.deps.jwtService.getTokenType(token) !== 'shell') {
      reject('Runner token must be a shell token');
      return;
    }
    try {
      const owned = await this.deps.sessionService.getSession(sessionId);
      if (owned.userId == null || owned.userId !== metadata.userId) {
        reject('Runner session not owned');
        return;
      }
      if (owned.executionMode !== 'CLOUD') {
        reject('Runner only for CLOUD sessions');
        return;
      }
      const previous = this.runnerSessions.get(sessionId);
      if (previous != null && previous.id !== session.id) {
        this.runnerBindings.delete(previous.id);
        this.deps.registry.closeConnection(previous, 'Replaced by new runner');
      }
      this.runnerSessions.set(sessionId, session);
      this.runnerBindings.set(session.id, { sessionId, userId: metadata.userId });
      // connected 回执（方案 2026-11-28 §6.1.3）：声明 binaryFrames / watchGate 能力，
      // 服务老 sidecar——它们读回执决定发 binary 还是 legacy JSON（新 sidecar 不再读，
      // 恒走二进制 + 槽模式；此回执是老 sidecar 的兼容面，勿删）。
      this.deps.registry.sendToConnection(session, wsEvent('connected', sessionId, { runner: true, binaryFrames: true, watchGate: true }));
      // 观看槽状态对齐（§12.2 R2 重连 + 浏览器重启回归共用）：槽模式下新 sidecar 默认
      // 无槽 ≈ 挂起，而观看记账跨 runner 重连存活——必须按当前有效观看态立即下发一次
      // suspend，不得只靠边沿。否则观看中瞬断重连后永不下发 resume，观看者画面死锁；
      // 同一连接内浏览器关闭后重开（只发 stopped→started、不重新 auth）同理。
      this.alignRunnerSuspendState(metadata.userId, sessionId);
    } catch (e) {
      console.error(`runner_auth failed for session ${sessionId}`, e);
      reject('Runner auth error');
    }
  }

  /** runner 入站直播事件：帧走 per-session 限速后转发属主（electron/browser，安卓不收）。 */
  private handleRunnerEvent(session: WsSocket, type: string, root: Record<string, unknown>): void {
    const binding = this.runnerBindings.get(session.id);
    if (binding == null || this.runnerSessions.get(binding.sessionId) !== session) {
      this.deps.registry.closeConnection(session, 'Runner not registered');
      return;
    }
    const data = (root.data ?? {}) as Record<string, unknown>;
    if (type === 'browser_frame_meta') {
      // 二进制链路的元数据帧（方案 2026-11-28 §6.2）：暂存不转发，binary 过限速才一起出队。
      // pageUrl/cliSession 限速前更新（meta 必达，不受 binary 限速影响），语义与今天
      // 帧到达时的「限速前更新」完全一致（F3）；空串也是真实状态，不用 falsy 跳过。
      const meta = data as unknown as BrowserFrameMetaEventData;
      if (typeof meta.seq !== 'number' || !Number.isSafeInteger(meta.seq) || meta.seq < 0) return;
      const live = this.browserLiveStates.get(binding.sessionId);
      if (live != null) {
        if (typeof meta.pageUrl === 'string') live.pageUrl = meta.pageUrl;
        if (typeof meta.cliSession === 'string') live.cliSession = meta.cliSession;
      }
      this.pendingFrameMeta.set(binding.sessionId, meta);
      return;
    }
    if (type === 'browser_frame') {
      // 刷新页面的客户端靠 subscribe 重放的 started 恢复状态；pageUrl/cliSession 取最新帧
      // （限速前更新，保证重放不是开场时的旧地址）。空串也是帧上报的真实状态（与 started
      // 的落库口径一致），不能用 falsy 跳过，否则重放会一直沿用旧值。帧本身不缓存。
      const live = this.browserLiveStates.get(binding.sessionId);
      if (live != null) {
        if (typeof data.pageUrl === 'string') live.pageUrl = data.pageUrl;
        if (typeof data.cliSession === 'string') live.cliSession = data.cliSession;
      }
      // A 层下发门（按需推流方案 §3/§6.1.3）：零观看（且无 legacy 在场）→ frame 直接不入队。
      // 与挂起互不依赖：sidecar 挂起失败（旧 sidecar 恒采）时这里仍兜底拦住下行流量
      if (this.shouldGateLiveFrame(binding.userId, binding.sessionId)) return;
      if (!this.browserFrameAllow(binding.sessionId)) return;
      this.deps.registry.sendToClientTypes(binding.userId, wsEvent('browser_frame', binding.sessionId, data), BROWSER_LIVE_CLIENT_TYPES);
      return;
    }
    if (type === 'browser_live_started') {
      this.browserLiveStates.set(binding.sessionId, {
        width: typeof data.width === 'number' ? data.width : 0,
        height: typeof data.height === 'number' ? data.height : 0,
        pageUrl: typeof data.pageUrl === 'string' ? data.pageUrl : '',
        cliSession: typeof data.cliSession === 'string' ? data.cliSession : 'default',
        // 能力协商（D6）随重放下发：刷新后的客户端靠 subscribe 重放 started 恢复直播态，
        // 不带 control 会把新 sidecar 当旧版、协作入口消失到下一场（评审 P2-1）；
        // manualQuality 同范式（常开协作方案 2026-11-28）：双旋钮手动档能力声明
        control: data.control === true,
        manualQuality: data.manualQuality === true,
      });
      // 新一场开播：上一场残留的暂存 meta 不允许复活到本场（meta 与 binary 按 seq 配对，
      // 跨场必不匹配；且旧场页面元数据对新品直播语义已失效）
      this.pendingFrameMeta.delete(binding.sessionId);
      // 观看槽状态机重新武装（浏览器重启回归）：同一 runner 连接内浏览器关闭后重开，
      // sidecar 只发 stopped→started，不会重新 runner_auth——不在这里补回能力标记并按
      // 当前观看态显式对齐一次，后续 browser_live_watch 会在 evaluateLiveSuspension
      // 早退/无翻转可发，永远发不出 suspend=false，sidecar 观看槽恒 0、直播永久停在
      // 「等待画面」（2026-11-30 会话 1351 实况）。
      this.alignRunnerSuspendState(binding.userId, binding.sessionId);
    } else if (type === 'browser_live_stopped') {
      this.browserLiveStates.delete(binding.sessionId);
      this.pendingFrameMeta.delete(binding.sessionId);
      // 手动档帧限速随本场终态回默认（runner 断开处亦清理，双保险；新一场由客户端重报档位）
      this.browserFrameRateLimiters.delete(binding.sessionId);
      this.runnerStopForwarded.set(binding.sessionId, Date.now());
      // 观看槽：本场终态清挂起态、迟滞定时器与能力标记（与设计文档 §4.3/§6.1.4 一致）。
      // 能力标记本身可安全清除：同一 runner 连接内浏览器重开时 sidecar 会补发 started，
      // started 分支会重新 add 并按当前观看态对齐 suspend（2026-11-30 修复），因此不会
      // 出现「重开后 watch 永远不 resume」的死态；runner 断开处亦会清理。
      this.clearLiveSuspendTimer(binding.sessionId);
      this.liveSuspendedSessions.delete(binding.sessionId);
      this.liveWatchGateSessions.delete(binding.sessionId);
      this.liveFrameGateDropState.delete(binding.sessionId);
    }
    if (type === 'browser_live_started' || type === 'browser_live_stopped') {
      this.deps.registry.sendToClientTypes(binding.userId, wsEvent(type, binding.sessionId, data), BROWSER_LIVE_CLIENT_TYPES);
    }
  }

  /**
   * 二进制帧异常限频日志（方案 §6.2.1 D7 计数口径）：畸形路径与 seq 校验都发生在帧限速
   * 之前，逐帧 console.warn 会被坏 runner 以任意速率刷满——每连接首条即报 + 之后每 100 条
   * 或间隔 ≥30s 聚合一条（不抛、不断连；detail 只含长度/id，不含 payload 内容）。
   */
  private readonly binaryAnomalyLogState = new WeakMap<WsSocket, { count: number; lastAt: number }>();
  private logBinaryAnomaly(socket: WsSocket, detail: string): void {
    const state = this.binaryAnomalyLogState.get(socket) ?? { count: 0, lastAt: 0 };
    state.count += 1;
    const now = Date.now();
    if (state.count === 1 || state.count % 100 === 0 || now - state.lastAt >= 30_000) {
      console.warn(`browser frame binary anomaly x${state.count}: ${detail}`);
      state.lastAt = now;
    }
    this.binaryAnomalyLogState.set(socket, state);
  }

  /**
   * runner 连接的 WS 二进制帧入口（方案 2026-11-28 §6.2）：`[u32 seq BE][u64 sessionId BE][jpeg]`，
   * 视为该 runner 所绑会话的 `browser_frame` 数据帧。与 meta 文本帧同轮全同步处理（meta→binary
   * 相邻入队，任一路径引入 await 会静默破坏配对）；限速对象仍是一条逻辑帧，binary 被丢时
   * 同弃暂存 meta（同生共死，孤儿 meta 会让旧帧元数据「复活」）。
   */
  processBinaryMessage(socket: WsSocket, raw: Buffer): void {
    const binding = this.runnerBindings.get(socket.id);
    if (binding == null || this.runnerSessions.get(binding.sessionId) !== socket) {
      // 非 runner 连接（含 runner_auth 尚未完成的窗口）收到二进制：忽略不断连。
      // 有意不记日志（对设计 §6.2.1「记计数日志」的实施收敛）：与畸形路径同理，
      // 未鉴权连接的垃圾帧速率不可控，计数日志同样会被刷满
      return;
    }
    // 形态防御前置：<12 字节 / 头内 sid 与绑定不符 → 丢弃限频记数，不得抛（异常在 message
    // 回调里会成为 uncaughtException 拖垮进程；contracts decode 返回 null 不抛）
    const decoded = decodeBrowserFrameBinary(raw);
    if (decoded == null || decoded.sessionId !== binding.sessionId) {
      this.logBinaryAnomaly(socket, `malformed len=${raw.length} sid=${decoded?.sessionId} expected=${binding.sessionId}`);
      return;
    }
    const sessionId = binding.sessionId;
    const meta = this.pendingFrameMeta.get(sessionId) ?? null;
    this.pendingFrameMeta.delete(sessionId);
    if (meta != null && meta.seq !== decoded.seq) {
      this.logBinaryAnomaly(socket, `seq mismatch meta=${meta.seq} binary=${decoded.seq}`);
      return; // 整帧丢弃不做部分应用（正常时序不会发生，防御性）
    }
    // A 层下发门（按需推流方案 §3）：单点判定，meta 事件 / 裸 binary 两个投递点
    // 共用同一布尔——meta 已随上方 delete 消费，gate 命中即 frame+meta 同弃（§12.9）
    if (this.shouldGateLiveFrame(binding.userId, sessionId)) return;
    if (!this.browserFrameAllow(sessionId)) return; // 与 meta 同弃（上方已 delete）
    if (meta != null) {
      // meta 事件与二进制帧同目标集合下发（相邻入队，flush FIFO 保序 → 客户端 meta→binary 相邻）
      this.deps.registry.sendToClientTypes(binding.userId, wsEvent('browser_frame_meta', sessionId, meta as unknown as Record<string, unknown>), BROWSER_LIVE_CLIENT_TYPES);
    }
    this.deps.registry.sendBrowserFrameBinary(binding.userId, raw, BROWSER_LIVE_CLIENT_TYPES);
  }

  /** 用户「停止浏览器」：校验属主后转发给该会话的 runner；无 runner 时直接回 stopped 收窗。 */
  private async handleBrowserLiveStop(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    // 会话删除后客户端补发的 stop（租约方案：deleteSession 后前端 store 调 stopBrowser）：
    // 会话已逻辑删 → getSession 抛错。静默返回，不发 error 帧——error 会让 useStreamWS 把
    // 已删会话置 FAILED 留下 ghost 状态；浏览器停止由 deleteSession 清理链（rmSync 之前）
    // 负责收口，这条帧只是冗余兜底。
    const session = await this.requireOwnedSessionForLiveStop(userId, sessionId);
    if (!session) return;
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null) {
      this.browserLiveStates.delete(sessionId);
      this.deps.registry.sendToClientTypes(userId,
        wsEvent('browser_live_stopped', sessionId, { reason: 'user_stop' }), BROWSER_LIVE_CLIENT_TYPES);
      return;
    }
    this.deps.registry.sendToConnection(runner, { type: 'browser_live_stop', data: { reason: 'user_stop' } });
  }

  /**
   * 帧限速（常开协作方案 2026-11-28）：优先用户手动档 per-session 桶（fps+4, fps×2+4），
   * 否则基础 (6,12)。严格锁帧——输入活跃不再放宽（D5 boost 已随方案删除）。
   */
  private browserFrameAllow(sessionId: number): boolean {
    const limiter = this.browserFrameRateLimiters.get(sessionId) ?? this.browserFrameRateLimiter;
    return limiter.allow(String(sessionId));
  }

  /**
   * 协作输入（技术方案 2026-11-27 §6）：属主缓存校验（D9，60s TTL）→ 按会话限速（事件条数）
   * → 转发 runner（与 handleBrowserLiveStop 同一转发范式）。输入丢了就丢了（交互语义容忍），
   * 全程静默：不回错、不写日志、不审计（R3：按键可能含密码；REST 审计拦截器本就不覆盖 WS）。
   */
  /** 协作输入按连接 FIFO（审计 2026-11-28 问题 3）：批内 keyDown/keyUp 有按压配对语义，
   * 冷属主缓存时 isBrowserLiveOwner 的异步查库会让后到批并发推进——连接池内查询完成
   * 顺序无保证，keyUp 先于 keyDown 转发会让远端按压永不释放（卡键）。只串行化本类型：
   * cancel 等帧依赖插队打断在途 handler，不能全连接串行。WeakMap 随连接 GC，无泄漏面。 */
  private readonly liveInputQueues = new WeakMap<WsSocket, Promise<void>>();
  private enqueueBrowserLiveInput(session: WsSocket, userId: number, root: Record<string, unknown>): void {
    const prev = this.liveInputQueues.get(session) ?? Promise.resolve();
    const task = prev.then(() => this.handleBrowserLiveInput(userId, root)).catch(() => {
      /* 与单帧处理同口径静默；链上出错不得断链 */
    });
    this.liveInputQueues.set(session, task);
  }

  private async handleBrowserLiveInput(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null || !Number.isSafeInteger(sessionId) || sessionId <= 0) return;
    const batch = this.parseBrowserInputBatch(root.data);
    if (batch == null) return;
    if (!(await this.isBrowserLiveOwner(userId, sessionId))) return;
    // 限速（按会话，计数单位=事件条数）：任一令牌不足整批丢弃（与 sidecar 批原子口径一致）
    for (let i = 0; i < batch.events.length; i++) {
      if (!this.browserInputRateLimiter.allow(String(sessionId))) return;
    }
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null) return;
    this.deps.registry.sendToConnection(runner, { type: 'browser_live_input', data: { targetId: batch.targetId, events: batch.events } });
  }

  /**
   * 画质/帧率控制（常开协作方案 2026-11-28）：载荷双形态——新 `{quality, fps}` 双旋钮
   * （manualQuality 能力端）/ legacy `{level}` 单档（旧客户端），data 原样转发 runner
   * （sidecar 同一套解析，后端只做形状门禁）。携带 fps 时按 (fps+4, fps×2+4) 配置
   * per-session 帧限速桶（严格锁帧：帧率上限完全由用户所选档决定）；legacy 删自定义桶
   * 回默认 (6,12)。低频控制帧：宽松限速；全程静默（档位数字不敏感，但保持一致纪律）。
   */
  private async handleBrowserLiveQuality(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null || !Number.isSafeInteger(sessionId) || sessionId <= 0) return;
    const data = root.data as Record<string, unknown> | null | undefined;
    const control = parseBrowserQualityControl(data);
    if (control == null) return;
    if (!(await this.isBrowserLiveOwner(userId, sessionId))) return;
    if (!this.browserQualityRateLimiter.allow(String(sessionId))) return;
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null) return;
    if ('fps' in control) {
      const rate = control.fps + 4;
      this.browserFrameRateLimiters.set(sessionId, new WsRateLimiter(rate, control.fps * 2 + 4));
    } else {
      this.browserFrameRateLimiters.delete(sessionId);
    }
    this.deps.registry.sendToConnection(runner, { type: 'browser_live_quality', data: control });
  }

  // ---------- 浏览器直播按需推流（方案 2026-11-28 §3/§4.1/§4.3） ----------

  /**
   * 观看意图声明：属主校验（与 stop 同口径）→ 记账/清账 → 状态翻转评估挂起定时器。
   * 限速在属主校验之前（按连接 1/s + burst 5）：洪泛先被拦，属主查库量有界；
   * 属主校验失败按 stop 口径回 error 帧（限速已保证不刷屏）。重复声明幂等（set 去重）。
   */
  private async handleBrowserLiveWatch(session: WsSocket, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null || !Number.isSafeInteger(sessionId) || sessionId <= 0) return;
    const watch = (root.data as Record<string, unknown> | null)?.watch;
    if (typeof watch !== 'boolean') return;
    if (!this.browserWatchRateLimiter.allow(session.id)) return;
    const owned = await this.requireOwnedSession(userId, sessionId);
    if (!owned) return;
    let perUser = this.liveWatchers.get(userId);
    if (perUser == null) {
      perUser = new Map();
      this.liveWatchers.set(userId, perUser);
    }
    let sockets = perUser.get(sessionId);
    if (sockets == null) {
      sockets = new Set();
      perUser.set(sessionId, sockets);
    }
    if (watch) {
      sockets.add(session.id);
    } else {
      sockets.delete(session.id);
      if (sockets.size === 0) perUser.delete(sessionId);
      if (perUser.size === 0) this.liveWatchers.delete(userId);
    }
    this.evaluateLiveSuspension(userId, sessionId);
  }

  /**
   * runner 观看槽状态对齐（§12.2 R2）：按当前有效观看态给 runner 下发一次显式 suspend。
   * runner_auth 与「同一连接内新一场 started（浏览器重启回归）」共用——槽模式 sidecar
   * 默认不持槽，只靠边沿翻转驱动的话，浏览器重开后观看态与采集态会永久错位（2026-11-30
   * 会话 1351：stopped 清掉能力标记后 started 未补回，watch 永不 resume，直播永久等待）。
   */
  private alignRunnerSuspendState(userId: number, sessionId: number): void {
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null) return;
    this.liveWatchGateSessions.add(sessionId);
    this.clearLiveSuspendTimer(sessionId);
    if (this.hasEffectiveWatchers(userId, sessionId)) {
      this.liveSuspendedSessions.delete(sessionId);
      this.deps.registry.sendToConnection(runner, { type: 'browser_live_suspend', data: { suspend: false } });
      return;
    }
    // 零观看：显式 suspend=true（与新 sidecar 默认无槽幂等，状态机显式化）；后端 A 层
    // 门此时也无观看者、帧照丢，两条防线互不依赖
    this.liveSuspendedSessions.add(sessionId);
    this.deps.registry.sendToConnection(runner, { type: 'browser_live_suspend', data: { suspend: true } });
  }

  /**
   * 有效观看判定（§4.3 零观看判定的反面）：声明能力的连接中有人观看，**或**该用户存在
   * 任何未声明 watchIntent 的直播端连接（legacy 在场恒视为观看——用户级粒度是唯一正确
   * 口径：旧连接按 userId 全量接收其名下所有会话帧，无法按会话收窄）。
   */
  private hasEffectiveWatchers(userId: number, sessionId: number): boolean {
    const sockets = this.liveWatchers.get(userId)?.get(sessionId);
    if (sockets != null && sockets.size > 0) return true;
    return this.deps.registry.hasLegacyLiveClient(userId, BROWSER_LIVE_CLIENT_TYPES);
  }

  /**
   * 挂起状态机（§4.3）：观看者归零 → 延迟 8s 下发 suspend=true；期间观看者出现即取消
   * 定时器；恢复无迟滞（立即 suspend=false + 恢复下发）。挂起状态下 A 层门持续丢帧，
   * 丢帧与挂起互不依赖。仅对协商了 watchGate 的 runner 生效（旧 sidecar 恒采不挂起）。
   */
  private evaluateLiveSuspension(userId: number, sessionId: number): void {
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null || !this.liveWatchGateSessions.has(sessionId)) {
      this.clearLiveSuspendTimer(sessionId);
      this.liveSuspendedSessions.delete(sessionId);
      return;
    }
    if (!this.hasEffectiveWatchers(userId, sessionId)) {
      if (this.liveSuspendedSessions.has(sessionId) || this.liveSuspendTimers.has(sessionId)) return;
      const timer = setTimeout(() => {
        this.liveSuspendTimers.delete(sessionId);
        // 触发时重验：迟滞窗口内观看者可能已出现（evaluateLiveSuspension 已取消本定时器，
        // 这里是防御性复核）；runner 可能已被顶替（新连踢旧）或已退出
        const current = this.runnerSessions.get(sessionId);
        if (current == null || !this.liveWatchGateSessions.has(sessionId)) return;
        if (this.hasEffectiveWatchers(userId, sessionId)) return;
        this.liveSuspendedSessions.add(sessionId);
        this.deps.registry.sendToConnection(current, { type: 'browser_live_suspend', data: { suspend: true } });
      }, StreamingWsHandler.LIVE_WATCH_SUSPEND_DELAY_MS);
      timer.unref?.();
      this.liveSuspendTimers.set(sessionId, timer);
      return;
    }
    // 观看恢复：取消定时器 + 立即恢复（无迟滞）。恢复在下发判定之外（与今天行为一致：
    // 观看端永远立刻拿到帧），挂起中恢复的 suspend=false 让 sidecar 重新采集
    this.clearLiveSuspendTimer(sessionId);
    if (this.liveSuspendedSessions.delete(sessionId)) {
      const current = this.runnerSessions.get(sessionId);
      if (current != null) {
        this.deps.registry.sendToConnection(current, { type: 'browser_live_suspend', data: { suspend: false } });
      }
    }
  }

  private clearLiveSuspendTimer(sessionId: number): void {
    const timer = this.liveSuspendTimers.get(sessionId);
    if (timer != null) {
      clearTimeout(timer);
      this.liveSuspendTimers.delete(sessionId);
    }
  }

  /** 该用户全部 runner 在线会话的挂起状态机重估（legacy 直播端接入时调用，评审 P1-3）。 */
  private evaluateSuspensionForUser(userId: number): void {
    for (const binding of this.runnerBindings.values()) {
      if (binding.userId !== userId) continue;
      this.evaluateLiveSuspension(userId, binding.sessionId);
    }
  }

  /**
   * 断开连接的观看记账清理：清出零观看的会话重新评估（进入 8s 迟滞）。
   * 只覆盖「断开前声明过观看」的会话，未声明的用户直接跳过（常见路径零开销）。
   */
  private removeWatcherForSocket(userId: number | null, socketId: string): void {
    if (userId == null) return;
    const perUser = this.liveWatchers.get(userId);
    if (perUser == null) return;
    const affected: number[] = [];
    for (const [sessionId, sockets] of perUser) {
      if (!sockets.delete(socketId)) continue;
      affected.push(sessionId);
      if (sockets.size === 0) perUser.delete(sessionId);
    }
    if (perUser.size === 0) this.liveWatchers.delete(userId);
    for (const sessionId of affected) {
      this.evaluateLiveSuspension(userId, sessionId);
    }
  }

  /**
   * A 层下发门（§3/§6.1.3）：零观看（且无 legacy 在场）→ 丢弃帧载荷。frame+meta 必须同门
   * （单点判定，§12.9）：调用点在 browser_frame / binary 两条路径的投递前。命中时限频
   * 记数日志（方案非目标 3 的「节省量只日志」口径也由此承载部分观测）。
   */
  private shouldGateLiveFrame(userId: number, sessionId: number): boolean {
    if (this.hasEffectiveWatchers(userId, sessionId)) return false;
    const state = this.liveFrameGateDropState.get(sessionId) ?? { count: 0, lastAt: 0 };
    state.count += 1;
    const now = Date.now();
    // 与 binaryAnomaly 同限频姿势：首条即报 + 每 600 条（6fps ≈ 100s）或间隔 ≥30s 一条
    if (state.count === 1 || state.count % 600 === 0 || now - state.lastAt >= 30_000) {
      console.warn(`browser live frame gated (zero watchers) x${state.count}, sessionId=${sessionId}`);
      state.lastAt = now;
    }
    this.liveFrameGateDropState.set(sessionId, state);
    return true;
  }

  /**
   * D9 属主缓存（输入与画质共用）：命中免查库；未命中回落查库并回填（正负结果都缓存，
   * 未属主同样静默——不用 requireOwnedSession，它对非属主回发 error 帧会刷屏）。
   */
  private async isBrowserLiveOwner(userId: number, sessionId: number): Promise<boolean> {
    const cacheKey = `${userId}:${sessionId}`;
    const cached = this.browserInputOwnerCache.get(cacheKey);
    if (cached != null && Date.now() - cached.at <= StreamingWsHandler.BROWSER_INPUT_OWNER_TTL_MS) {
      return cached.ok;
    }
    // 未命中查库前的按用户限速：distinct sessionId 洪泛（每个会话独立限速桶拦不住）
    // 不能无限打库（评审 P2-4）；超限静默丢弃，等下一个令牌窗口
    if (!this.browserInputOwnerLookupLimiter.allow(String(userId))) return false;
    let session: Session | null = null;
    try {
      session = await this.deps.sessionService.getSession(sessionId);
    } catch {
      // 瞬态查询失败（审计 2026-11-28 问题 39）：不能与「查到且非属主」归一缓存——
      // 负缓存会把正当用户的输入静默黑洞整整 60s。直接丢本批，下一批重查
      return false;
    }
    let ok = session.userId === userId;
    if (session.sharedWorkspaceId != null) {
      ok = await requireAccessibleSessionCompat(this.deps.sessionService, sessionId, userId).then(() => true).catch(() => false);
    }
    if (this.browserInputOwnerCache.size >= StreamingWsHandler.BROWSER_INPUT_OWNER_CACHE_MAX) {
      this.browserInputOwnerCache.clear();
    }
    this.browserInputOwnerCache.set(cacheKey, { ok, at: Date.now() });
    return ok;
  }

  /**
   * 协作输入批校验（§4 约束；与 sidecar browser-live-input.mjs 同矩阵）：
   * 非法批返回 null（整批静默丢弃——洪泛防护优先于可观测性）。
   * 只回传规整后的 { targetId, events }，不透传客户端多余字段给 runner。
   */
  private parseBrowserInputBatch(data: unknown): { targetId: string | null; events: unknown[] } | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const node = data as Record<string, unknown>;
    let targetId: string | null = null;
    if (node.targetId != null) {
      if (typeof node.targetId !== 'string' || node.targetId.length > 128) return null;
      targetId = node.targetId;
    }
    const events = node.events;
    if (!Array.isArray(events) || events.length === 0 || events.length > 32) return null;
    for (const e of events) {
      if (!e || typeof e !== 'object') return null;
      const ev = e as Record<string, unknown>;
      switch (ev.type) {
        case 'mouseMoved':
          if (!this.isInputCoord(ev.x) || !this.isInputCoord(ev.y)) return null;
          break;
        case 'mousePressed':
        case 'mouseReleased':
          if (!this.isInputCoord(ev.x) || !this.isInputCoord(ev.y)) return null;
          if (ev.button !== 'left' && ev.button !== 'right' && ev.button !== 'middle') return null;
          if (!Number.isInteger(ev.clickCount) || (ev.clickCount as number) < 1 || (ev.clickCount as number) > 3) return null;
          if (!this.isInputMods(ev.modifiers)) return null;
          break;
        case 'mouseWheel':
          if (!this.isInputCoord(ev.x) || !this.isInputCoord(ev.y)) return null;
          if (!this.isInputDelta(ev.deltaX) || !this.isInputDelta(ev.deltaY)) return null;
          if (!this.isInputMods(ev.modifiers)) return null;
          break;
        case 'keyDown':
        case 'keyUp':
          if (typeof ev.key !== 'string' || ev.key.length > 64) return null;
          if (typeof ev.code !== 'string' || ev.code.length > 64) return null;
          if (!Number.isInteger(ev.windowsVirtualKeyCode)
            || (ev.windowsVirtualKeyCode as number) < 0 || (ev.windowsVirtualKeyCode as number) > 0xffff) return null;
          if (!this.isInputMods(ev.modifiers)) return null;
          break;
        case 'char':
        case 'insertText':
          if (typeof ev.text !== 'string' || ev.text.length === 0 || ev.text.length > 1000) return null;
          break;
        case 'touchStart':
        case 'touchMove':
        case 'touchEnd':
        case 'touchCancel':
          if (!this.isValidTouchPoints(ev.points, ev.type as string)) return null;
          if (!this.isInputMods(ev.modifiers)) return null;
          break;
        case 'reload':
          // 无参数导航命令（刷新当前页）：没有坐标/按键/文本载荷，在 default 之外显式
          // 放行，否则会被当成未知类型整批丢弃。后端只做属主/限速/转发，Page.reload 由
          // sidecar 翻译注入；旧 sidecar 不识别时在其校验处静默丢弃，不影响其他输入。
          break;
        default:
          return null;
      }
    }
    return { targetId, events };
  }

  /** 触点数组校验（§16.2，与 sidecar 同矩阵）：≤5 点、id ∈ [1,5] 不重复、坐标有界；touchEnd/touchCancel 允许空数组。 */
  private isValidTouchPoints(points: unknown, type: string): boolean {
    if (!Array.isArray(points) || points.length > 5) return false;
    if ((type === 'touchStart' || type === 'touchMove') && points.length === 0) return false;
    const seen = new Set<number>();
    for (const p of points) {
      if (!p || typeof p !== 'object') return false;
      const pt = p as Record<string, unknown>;
      if (!this.isInputCoord(pt.x) || !this.isInputCoord(pt.y)) return false;
      if (!Number.isInteger(pt.id) || (pt.id as number) < 1 || (pt.id as number) > 5) return false;
      if (seen.has(pt.id as number)) return false;
      seen.add(pt.id as number);
    }
    return true;
  }

  private isInputCoord(v: unknown): boolean {
    return typeof v === 'number' && Number.isFinite(v) && v >= -100 && v <= 100_000;
  }

  private isInputDelta(v: unknown): boolean {
    return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100_000;
  }

  private isInputMods(v: unknown): boolean {
    return v == null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xff);
  }

  /**
   * 会话删除 / 显式停止时通知 runner 停止直播并 Browser.close；映射等 stopped/断连收敛。
   * 终态不再走这里（租约方案 2026-12-14 §3.2）：任务结束不关浏览器，缓存在 = 浏览器在。
   * 不在这里清 browserLiveStates：Browser.close 生效前浏览器仍在跑，收尾期的帧仍会更新
   * 缓存；缓存由 stopped 回执、runner 断连（合成 runner_exit）或无 runner 分支清理。
   */
  private notifyRunnerStop(sessionId: number, reason: string = 'session_end'): void {
    const runner = this.runnerSessions.get(sessionId);
    if (runner == null) {
      // 没有 runner 就不会再收到 stopped 回执：就地清理，避免陈旧缓存
      this.browserLiveStates.delete(sessionId);
      return;
    }
    this.deps.registry.sendToConnection(runner, { type: 'browser_live_stop', data: { reason } });
  }

  /**
   * 会话删除停浏览器直播（SessionService deleteSession 清理链入口，§3.2/D7：先停浏览器、
   * 再删运行时目录）。reason=session_deleted——用户不应在还能操作的页面上看到
   * 「任务已结束」（§3.5）。幂等：runner 不在时就地清缓存；重复调用只是再发一次 stop 帧。
   */
  stopBrowserLiveForSession(sessionId: number, reason: 'session_deleted' | 'session_end' = 'session_deleted'): void {
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) return;
    this.notifyRunnerStop(sessionId, reason);
  }

  private async handleSubscribe(session: WsSocket, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    const s = await this.requireOwnedSession(userId, sessionId);
    if (!s) return;
    this.deps.registry.subscribe(userId, sessionId);
    // 刷新 / 重连校准（直播正向重放 + 无直播态负向同步）
    this.calibrateBrowserLiveStateOnSubscribe(session, sessionId, s.phase);
    // 页面执行端绑定：embed 连接订阅 agent 会话后，该会话的页面工具请求只发往此连接。
    if (this.deps.registry.getClientType(session) === 'embed') {
      const previous = this.deps.registry.getEmbedSessionBinding(sessionId);
      if (previous && previous.id !== session.id) {
        // 同一会话被新标签页/新连接接管：旧连接上在途的页面请求立即失败，
        // 即使旧连接已不 OPEN 也要清掉，否则它会堵住该会话的串行队列直到超时。
        this.deps.embedPageToolRegistry.failSession(sessionId, '页面连接已切换，页面操作已取消', 'embed_client_not_connected');
        // 旧连接可能仍 OPEN 并在本地继续执行在途 DOM 动作；显式通知它中止，避免与新连接重复执行。
        this.deps.registry.sendToConnection(previous, wsEvent('page_tool_cancel', sessionId, { reason: '页面连接已切换' }));
      }
      this.deps.registry.bindEmbedSession(sessionId, session);
    }
    const active = this.isSessionActive(s.phase);
    if (s.executionMode === 'LOCAL') {
      // 订阅是入站点：桌面端 / CLI 打开任意 LOCAL 会话（连接自带设备身份）即条件认领，
      // 不再限执行中——上线前的老会话一打开就静默登记，不必等首次发送；浏览器无设备身份，
      // 保持原口径仅执行中触发。失败静默（发送时会再引导）。
      const inboundDevice = this.deps.registry.getDeviceInfo(session);
      if (inboundDevice != null || active) {
        const target = await this.prepareLocalTarget(session, s, userId);
        if ('error' in target) {
          this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, null);
        }
      }
    }
    // 订阅既是流式事件通道，也是客户端断线后的状态校准点。即使任务已结束，
    // 也必须回传终态，避免完成事件恰好在断线期间丢失后界面永久停在“执行中”。
    const executionId = this.currentExecutionId(sessionId);
    // 唤醒 trigger 仅在「会话活动 + 当前 executionId 与 trigger 归属一致」时随快照带回：
    // 审批/恢复（WAITING_APPROVAL/RESUMING，帧不带 executionId）期间刷新也不丢分隔条；
    // 终态、无 executionId、或已切换到别的执行（id 不匹配）一律不带，避免旧 trigger 复活。
    const wakeupRecord = active && executionId
      ? this.deps.registry.getSessionWakeupTrigger?.(sessionId)
      : undefined;
    const wakeupTrigger = wakeupRecord && wakeupRecord.executionId === executionId
      ? wakeupRecord.trigger
      : undefined;
    this.deps.registry.send(userId, wsEvent('session_snapshot', sessionId, {
      phase: s.phase === 'RESUMING' ? 'RUNNING' : s.phase,
      // 子代理 / 边路会话类型随快照带回：客户端据此只登记相位、不落主会话实体。
      sessionType: s.sessionType ?? 'NORMAL',
      // 会话执行中可能正处于模型思考阶段：随快照带回，前端刷新/重连后才能恢复「思考中」
      ...(active && this.deps.registry.isSessionThinking(sessionId) ? { thinking: true } : {}),
      ...(executionId ? { executionId } : {}),
      ...(wakeupTrigger ? { wakeupTrigger } : {}),
    }));
    await this.broadcastDispatch(sessionId);
    if (active) {
      for (const toolCall of this.deps.registry.getActiveToolCalls(sessionId)) {
        // 用户隐藏工具（report_issue，2026-11-27 §6.3 #4）：重放同样按名过滤
        // （活跃登记照做是为了结果回调恢复工具名与管理端在飞补充一致性，不面向用户）。
        if (typeof toolCall.tool_name === 'string' && USER_HIDDEN_TOOL_NAMES.has(toolCall.tool_name)) continue;
        this.deps.registry.send(userId, wsEvent('tool_call_start', sessionId, {
          ...toolCall,
          // 在途调用重放带回服务端已耗时：前端据此把「执行中」计时的基座挪到真正的开始时刻，
          // 页面刷新 / 网络重连不再从 0 起表。给相对耗时而非绝对 started_at，避开两端时钟偏差。
          ...(typeof toolCall.started_at === 'number'
            ? { elapsed_ms: Date.now() - toolCall.started_at }
            : {}),
        }));
      }
      for (const pq of this.deps.askUserQuestionsRegistry.getPendingForSession(sessionId)) {
        const payload: Record<string, unknown> = { requestId: pq.requestId, questions: pq.questions ?? [] };
        if (pq.metadata != null) payload.metadata = pq.metadata;
        this.deps.registry.send(userId, wsEvent('ask_user_questions', sessionId, payload));
      }
      // 多端审批（技术方案 2026-11-06 D8）：订阅 / 重连时重放待审批请求，客户端按 requestId 去重。
      for (const pending of this.deps.approvalRegistry.getPendingForSession?.(sessionId) ?? []) {
        this.deps.registry.send(userId, wsEvent('tool_approval_request', sessionId, { ...pending }));
      }
    }
  }

  /**
   * 订阅时的直播状态校准：
   * - 有直播态 → 重放 started（replay 标记，恢复 chip / 画中画 / 停止按钮）。终态会话
   *   同样重放：租约方案（2026-12-14 §3.2/D6）之后任务终态不再关浏览器，「缓存还在」
   *   表示浏览器被故意留着、仍可观看可操作——缓存即事实，不再按相位兜底下发 absent。
   *   缓存由 stopped 回执、runner 断连（合成 runner_exit）或无 runner 分支清理。
   * - 无直播态 → 下发 browser_live_absent 负向同步帧：断线期间结束的直播（错过的
   *   stopped 广播）只能靠这帧清除客户端残留的 isLive（Web/安卓后台断连典型场景），
   *   否则浏览器 chip 绿点与直播 Tab 永远停在「直播中」。从未直播的会话客户端按
   *   no-op 处理；旧客户端对未知事件类型自然忽略。
   */
  private calibrateBrowserLiveStateOnSubscribe(
    socket: WsSocket,
    sessionId: number,
    _phase: string | null | undefined,
  ): void {
    const clientType = this.deps.registry.getClientType(socket);
    if (clientType == null || !BROWSER_LIVE_CLIENT_TYPES.has(clientType)) return;
    const live = this.browserLiveStates.get(sessionId);
    if (live != null) {
      this.deps.registry.sendToConnection(socket,
        wsEvent('browser_live_started', sessionId, { ...live, replay: true }));
      return;
    }
    this.deps.registry.sendToConnection(socket, wsEvent('browser_live_absent', sessionId, {}));
  }

  private handleUnsubscribe(session: WsSocket, userId: number, root: Record<string, unknown>): void {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    this.deps.registry.unsubscribe(userId, sessionId);
    if (this.deps.registry.getClientType(session) === 'embed'
      && this.deps.registry.getEmbedSessionsForConnection(session).includes(sessionId)) {
      // 页面端主动退订（切换/新建会话）：在途页面请求立即失败，不等超时。
      this.deps.embedPageToolRegistry.failSession(sessionId, '页面已取消订阅，页面操作已取消', 'embed_client_not_connected');
      this.deps.registry.unbindEmbedSession(sessionId, session);
    }
  }

  /** REST 入口：不依赖 WS 连接，执行发送核心；失败只返回结构化结果，不广播 WS 错误帧。 */
  public async sendSessionMessage(input: {
    userId: number;
    sessionId: number;
    data: Record<string, unknown>;
    clearTodos?: boolean;
  }): Promise<SessionSendResult> {
    const result = await this.executeSendMessage({
      userId: input.userId,
      sessionId: input.sessionId,
      data: input.data,
      clearTodos: input.clearTodos ?? true,
      strictValidation: true,
      requireBoundLocalTarget: true,
      reportMissingLocalExtras: false,
    });
    if (result.ok && result.queued) {
      try {
        await this.sendQueueUpdated(input.sessionId, input.userId);
      } catch (e) {
        console.warn(`Failed to broadcast queue update for session ${input.sessionId}: ${errorText(e)}`);
      }
    }
    return result;
  }

  private async handleSendMessage(
    socket: WsSocket | undefined, userId: number, root: Record<string, unknown>, clearTodos: boolean, queued?: QueuedSend,
  ): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    const data = (root.data ?? {}) as Record<string, unknown>;
    if (typeof data.content !== 'string') return;
    const result = await this.executeSendMessage({
      socket,
      userId,
      sessionId,
      data,
      clearTodos,
      queued,
      strictValidation: false,
      requireBoundLocalTarget: false,
      reportMissingLocalExtras: true,
    });
    if (!result.ok) {
      if (result.wsFrame) {
        this.deps.registry.send(userId, wsEvent(result.wsFrame.type, sessionId, result.wsFrame.data));
      }
      return;
    }
    if (result.queued) {
      this.deps.registry.send(userId, wsEvent('session_already_running', sessionId, {
        code: 'session_already_running', queued: true, tempEventId: result.eventId ?? '', message: '任务正在运行，消息已排队',
      }));
      await this.sendQueueUpdated(sessionId, userId);
    }
  }

  private async executeSendMessage(input: {
    socket?: WsSocket;
    userId: number;
    sessionId: number;
    data: Record<string, unknown>;
    clearTodos: boolean;
    queued?: QueuedSend;
    strictValidation: boolean;
    requireBoundLocalTarget: boolean;
    reportMissingLocalExtras: boolean;
  }): Promise<SessionSendResult> {
    const {
      socket, userId, sessionId, data, clearTodos, queued,
      strictValidation, requireBoundLocalTarget, reportMissingLocalExtras,
    } = input;
    if (typeof data.content !== 'string') {
      return sendFailure('PARAM_INVALID', 'content 必须为字符串');
    }
    const content = data.content;
    const eventId = typeof data.eventId === 'string' ? data.eventId : null;
    const images = Array.isArray(data.images) ? data.images.map(String) : [];
    if (strictValidation && content.trim() === '' && images.length === 0) {
      return sendFailure('PARAM_INVALID', '消息内容不能为空');
    }
    // 取消窗口从占位开始（包括自动出队的 500ms 延迟），不能让客户端伪造或跳过。
    const sendStartedAt = queued?.startedAt ?? Date.now();
    let runId = queued?.runId;
    let ownsClaim = !!queued;
    let submitted = false;
    let cancelled = false;
    try {
      const owned = await this.resolveOwnedSession(userId, sessionId);
      if ('error' in owned) {
        return sendFailure('FORBIDDEN', owned.error, { type: 'error', data: { message: owned.error } });
      }
      const session = owned.session;
      if (this.isBudgetCheckable(session.sessionType) && this.deps.budgetGate) {
        const block = await this.deps.budgetGate.checkAdmission({ userId, agentId: session.agentId ?? null });
        if (block) {
          const payload = budgetRejection(block);
          return sendFailure('BUDGET_EXCEEDED', payload.message, { type: 'error', data: payload }, { ...payload });
        }
      }
      if (!queued) {
        const busy = async (): Promise<SessionSendResult> => {
          if (!this.deps.dispatch) {
            const data: Record<string, unknown> = { code: 'session_already_running', message: '该任务仍在运行，请先停止当前执行后再继续' };
            const executionId = this.currentExecutionId(sessionId);
            if (executionId) data.executionId = executionId;
            return sendFailure(
              'SESSION_ALREADY_RUNNING',
              '该任务仍在运行，请先停止当前执行后再继续',
              { type: 'session_already_running', data },
            );
          }
          const enqueued = await this.deps.messageQueueService.enqueue(
            sessionId, userId, content, images.length ? JSON.stringify(images) : null,
          );
          const queueId = enqueued != null && typeof enqueued === 'object' && typeof enqueued.id === 'number'
            ? enqueued.id
            : undefined;
          return {
            ok: true,
            sessionId,
            eventId,
            messageId: null,
            executionId: null,
            queued: true,
            ...(queueId != null ? { queueId } : {}),
          };
        };
        if (this.hasStaleExecutionClaim(sessionId)) this.releaseExecutionBookkeeping(sessionId);
        if (this.isSessionActive(session.phase) || this.hasCrossChannelBusy(sessionId)) return await busy();
        this.executionClaims.add(sessionId);
        ownsClaim = true;
        const reservation = await this.reserveDispatch(sessionId, 'FRESH_USER');
        if (reservation === null) return await busy();
        runId = reservation;
        if (data.modelId != null && Number(data.modelId) !== session.modelId) {
          const modelId = Number(data.modelId);
          await this.deps.sessionService.updateModelId(sessionId, modelId);
          session.modelId = modelId;
        }
      }
      if (images.length > 0) {
        const model = await this.resolveSessionModel(session);
        if (!model || model.supportsVision !== 1 || images.length > 10) {
          const message = !model || model.supportsVision !== 1
            ? '当前模型不支持图片输入，请切换支持视觉的模型' : '单条消息最多支持 10 张图片';
          return sendFailure('PARAM_INVALID', message, { type: 'error', data: { message } });
        }
      }
      if (session.executionMode === 'LOCAL') {
        if (requireBoundLocalTarget) {
          const resolved = await this.deps.localToolSessionRegistry.resolveTarget(sessionId);
          let boundDeviceId = resolved?.deviceId ?? null;
          if (boundDeviceId == null && session.targetDeviceId != null && session.targetDeviceId.trim() !== '') {
            boundDeviceId = session.targetDeviceId.trim();
          }
          if (boundDeviceId == null) {
            const message = '该历史本地任务未登记执行端，请先在桌面客户端打开一次完成登记';
            return sendFailure('PARAM_INVALID', message, { type: 'error', data: { message } });
          }
          this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, boundDeviceId);
          if (!this.deps.registry.hasDeviceConnection(userId, boundDeviceId)) {
            const message = LOCAL_CLIENT_OFFLINE_MESSAGE;
            return sendFailure('PARAM_INVALID', message, { type: 'error', data: { message } });
          }
        } else {
          const target = await this.prepareLocalTarget(socket, session, userId);
          if ('error' in target || !await this.deps.localToolSessionRegistry.isConnected(sessionId)) {
            const message = 'error' in target ? target.error : LOCAL_CLIENT_OFFLINE_MESSAGE;
            return sendFailure('PARAM_INVALID', message, { type: 'error', data: { message } });
          }
        }
        if (reportMissingLocalExtras || Object.prototype.hasOwnProperty.call(data, 'localSkills')) {
          this.deps.localSkillRegistry.report(sessionId, this.parseLocalSkills(data.localSkills));
        }
        if (reportMissingLocalExtras || Object.prototype.hasOwnProperty.call(data, 'agentsMdContent')) {
          this.deps.localAgentsMdRegistry.report(sessionId, typeof data.agentsMdContent === 'string' ? data.agentsMdContent : null);
        }
      }
      const messageContent = images.length === 0 ? content : contentParts(content, images);
      let savedMessageId: number | null = null;
      if (!queued) {
        const saved = await this.deps.sessionService.saveMessage(sessionId, 'USER', messageContent, null, null, null, 0, null, null, userId);
        savedMessageId = saved.id ?? null;
        this.deps.titleService.scheduleForFirstUserMessage(sessionId, saved.id, messageContent);
        const payload = userMessagePayloadOf(messageContent);
        await this.sendSessionEvent(sessionId, userId, 'user_message_saved', {
          tempEventId: eventId ?? '', messageId: saved.id, source: 'desktop', content: payload.content,
          senderUserId: userId,
          sender: await this.senderOf(userId),
          ...(payload.images.length > 0 ? { images: payload.images } : {}),
        });
      }
      const executionId = eventId?.trim() ? eventId : await this.deps.harnessService.prepareMessage(sessionId, messageContent);
      const flag = this.deps.agentLoop.registerCancelFlag(sessionId);
      if (this.takePendingCancel(sessionId, sendStartedAt, flag)) {
        // 已预约但未启动的队列项仍是旧消息，停止/插队不得把它结算掉。
        cancelled = !queued || runId == null;
        if (cancelled) await this.settleQueuedBinding(sessionId, 'CANCELLED');
        await this.finishCancelledSession(sessionId, userId, executionId);
        return {
          ok: true,
          sessionId,
          eventId,
          messageId: savedMessageId,
          executionId,
          queued: false,
        };
      }
      this.cancelFlags.set(sessionId, flag);
      this.runningExecutionIds.set(sessionId, executionId);
      this.deps.registry.subscribe(userId, sessionId);
      const submittedAt = Date.now();
      submitted = this.submitExecution(sessionId, userId, executionId, (futureRef) =>
        this.runExecution(session, userId, sessionId, executionId, flag, clearTodos, futureRef, { submittedAt, runId, queued }), { suppressError: true });
      if (!submitted) {
        return sendFailure(
          'SESSION_BUSY',
          '服务器繁忙，请稍后重试',
          { type: 'error', data: { message: '服务器繁忙，请稍后重试', executionId } },
        );
      }
      // 持久认领的相位只能和队列交接同事务推进，不能在执行池排队时提前标 RUNNING。
      if (!queued?.runId && session.phase != null) await this.promotePhaseToRunning(sessionId, session.phase);
      return {
        ok: true,
        sessionId,
        eventId,
        messageId: savedMessageId,
        executionId,
        queued: false,
      };
    } finally {
      // 只有提交成功才将预约交给执行体。拒绝/抛错/校验早退先补偿，再归还原 run。
      if (ownsClaim && !submitted) {
        try {
          if (!cancelled) await queued?.rollback();
        } finally {
          this.executionClaims.delete(sessionId);
          if (runId != null) await this.finishDispatch(sessionId, runId, 'RELEASED');
        }
      }
    }
  }

  /**
   * 执行已提交时立即把 DB 相位推进到 RUNNING（CAS，仅承认入口相位）。
   * 观察者（管理后台 /v1/admin/sessions、会话列表）读的是 DB phase，不能等
   * runExecution 拿到同会话串行锁才更新，否则排队窗口里会一直显示上一轮的终态。
   */
  private async promotePhaseToRunning(sessionId: number, entryPhase: string): Promise<void> {
    const markPhaseIfIn = this.deps.sessionService.markPhaseIfIn;
    if (!markPhaseIfIn) return;
    try {
      await markPhaseIfIn.call(this.deps.sessionService, sessionId, 'RUNNING', [entryPhase]);
    } catch (e) {
      // 相位推进失败不能阻断已提交的执行：runExecution 入口仍会补写 RUNNING
      console.warn(`Failed to promote session ${sessionId} to RUNNING after submit`, e);
    }
  }

  /**
   * 提交 Agent 执行。线程池拒绝时必须回滚占位，否则该会话会被永久判定为
   * "already running"，后续所有发送都无法启动。
   * 返回是否提交成功；失败时已自行回滚簿记并发「服务器繁忙」事件，
   * 调用方若在此之前推进过会话相位（如 RESUMING），需据此回滚相位。
   */
  private submitExecution(
    sessionId: number,
    userId: number,
    executionId: string,
    run: (futureRef: { current: unknown }) => Promise<void>,
    options?: { suppressError?: boolean },
  ): boolean {
    const futureRef = { current: null as unknown };
    try {
      const future = this.deps.agentExecutor(() => run(futureRef));
      futureRef.current = future;
      this.runningTasks.set(sessionId, future);
      return true;
    } catch (e) {
      const message = errorText(e);
      console.error(`Failed to submit agent execution for session ${sessionId}: ${message}`);
      this.executionClaims.delete(sessionId);
      this.runningExecutionIds.delete(sessionId);
      this.cancelFlags.delete(sessionId);
      this.deps.agentLoop.removeCancelFlag(sessionId);
      if (!options?.suppressError) {
        this.deps.registry.send(userId, wsEvent('error', sessionId, {
          message: '服务器繁忙，请稍后重试', executionId,
        }));
      }
      return false;
    }
  }

  private async runExecution(
    session: Session, userId: number, sessionId: number, executionId: string,
    cancelFlag: { get(): boolean; set(v: boolean): void }, clearTodos: boolean, futureRef: { current: unknown },
    timing?: { submittedAt: number; runId?: string; queued?: QueuedSend },
    triggerMeta?: LiveTriggerMeta | null,
  ): Promise<void> {
    // 提交 → 执行体真正开跑 → 拿到同会话串行锁，两段等待都可能很长（池排队 / 上一轮
    // 取消收尾未释放锁）。此间 DB 相位靠 promotePhaseToRunning 已推进为 RUNNING，但
    // 真实开跑延迟需要可观测，否则排查「状态已运行但迟迟没有输出」只能靠猜。
    const enteredAt = Date.now();
    if (timing != null) {
      const dispatchWaitMs = enteredAt - timing.submittedAt;
      if (dispatchWaitMs >= 500) {
        console.info(`Agent execution dispatch delay: sessionId=${sessionId}, executionId=${executionId}, dispatchWaitMs=${dispatchWaitMs}`);
      }
    }
    await this.withLock(this.sessionLocks, sessionId, async () => {
      if (timing != null) {
        const lockWaitMs = Date.now() - enteredAt;
        if (lockWaitMs >= 500) {
          console.info(`Agent execution lock wait: sessionId=${sessionId}, executionId=${executionId}, lockWaitMs=${lockWaitMs}`);
        }
      }
      // 本执行绑定的队列回写绑定（定时任务 lastExecutionStatus / Webhook 触发器失败计数）：
      // finally 按「值未易主」判定回收与回写，避免迟到的旧执行体消费下一次执行的绑定
      const boundSettlement = this.queueSettlements.get(sessionId) ?? null;
      // 本次执行的收件箱来源：优先 liveExecution 绑定（定时任务直跑 / 开放接口直跑），
      // 其次队列行来源（busy 入队的定时任务/Webhook 触发器消息被 autoConsume 消费）。
      // 与 queueSettlements 同口径：入口取值，finally 按归属清理，迟到旧执行体不串味。
      const boundLiveSource = this.liveSourceBindings.get(sessionId) ?? null;
      const executionSource: TaskNotifySource | null = boundLiveSource?.source ?? boundSettlement?.source ?? null;
      // 触发进度卡上下文（方案 2026-12-19 §5.1）：直跑 triggerMeta 或队列 settlement
      // （SCHEDULED/SIGNAL）任一命中即建卡；WEBHOOK/API 与普通消息不建卡。
      const progressCtx = await this.resolveTriggerContext(session, userId, executionId, triggerMeta, boundSettlement);
      const claim = timing?.queued;
      let awaitingHandoff = claim?.runId != null;
      // 终态驱动消费门禁：FAILED 时不再自动消费队列下一条。默认 'FAILED' 保守兜底——
      // 任何遗漏赋值的分支都倾向「不消费」，宁可暂停也不错误消耗用户消息。
      let terminalPhase: 'COMPLETED' | 'CANCELLED' | 'FAILED' = 'FAILED';
      const listenerRef: { current: WsStreamingEventListener | null } = { current: null };
      // 触发进度卡句柄：begin 成功才有（通道不可用/建卡失败为 null，执行照常走旧收尾）。
      let progressHandle: TriggeredProgressHandle | null = null;
      try {
        // 触发卡建卡（方案 §4.2）：写入 RUNNING、取得执行权之后、executeFromEvent 之前。
        // 建卡失败不阻塞执行；终态由账本决定走卡片收口还是旧结果推送。
        if (progressCtx != null) {
          progressHandle = await this.beginTriggerCard(progressCtx);
        }
        // 入口取消复查：取消发生在提交后、池真正开跑前的排队窗口时，不得覆盖 CANCELLED
        // 并白做同步/MCP 连接。与 runRetryExecution 一致放在 try 内提前退出：finally 的
        // 收敛职责（簿记按归属回收、定时任务绑定回写、autoConsumeQueue 消费队列下一条）
        // 必须照常执行——裸 return 在 try 外会让排队消息的自动消费停滞、绑定残留被
        // 下一次执行 stale 回写。簿记归属已由 cancelFlags 对象身份判定（可能已被
        // handleCancel 释放并归下一次执行所有），此处进入 finally 不会误删新执行簿记。
        if (cancelFlag.get()) {
          await this.finishCancelledSession(sessionId, userId, executionId, executionSource);
          terminalPhase = 'CANCELLED';
          return;
        }
        if (claim?.runId) {
          await this.deps.messageQueueService.startClaimedMessage(sessionId, claim.runId);
          awaitingHandoff = false;
          try { await claim.notifyConsumed(); } catch (e) {
            console.warn(`Failed to notify queue consumption for session ${sessionId}`, e);
          }
        } else {
          await this.deps.sessionService.updatePhase(sessionId, 'RUNNING');
        }
        await this.sendSessionEvent(sessionId, userId, 'session_status', {
          phase: 'RUNNING',
          executionId,
          sessionType: session.sessionType ?? 'NORMAL',
        });
        await this.sendSessionEvent(sessionId, userId, 'session_list_update', {
          phase: 'RUNNING',
          sessionType: session.sessionType ?? 'NORMAL',
        });
        this.publishTreeSignalsOnRunning(session, sessionId);
        const agent = session.agentId != null ? await this.deps.agentMapper.selectById(session.agentId) : null;
        if (session.executionMode === 'LOCAL' && agent) {
          const syncFailure = await this.syncSkillsToClient(userId, sessionId, session, agent);
          if (syncFailure) {
            const message = `技能同步失败：${syncFailure}`;
            terminalPhase = await this.finishFailedSession(sessionId, userId, executionId, message, executionSource);
            this.deps.registry.send(userId, wsEvent('error', sessionId, { message, executionId }));
            return;
          }
          await this.syncMcpServersToClient(userId, sessionId, session, agent);
        }
        if (session.executionMode === 'CLOUD' && agent) {
          try { await this.deps.skillSyncService.syncToSession(agent, userId, sessionId); } catch { /* ignore */ }
        }
        if (clearTodos) {
          await this.deps.sessionTodoMapper.deleteBySessionId(sessionId);
          await this.sendSessionEvent(sessionId, userId, 'todo_updated', { todos: [] });
        }
        const listener = new WsStreamingEventListener(
          { registry: this.deps.registry, activityService: this.deps.activityService, activityHeartbeat: this.deps.activityHeartbeat, sessionTodoMapper: this.deps.sessionTodoMapper, sessionService: this.deps.sessionService },
          sessionId, userId, executionId, await this.resolveSupportsVision(session),
          session.sharedWorkspaceId != null,
        );
        listenerRef.current = listener;
        // 触发卡挂载（方案 §5.1.2）：Composite 双写 WS 事件与卡片更新；无卡沿用原 listener。
        await this.deps.harnessService.executeFromEvent(
          sessionId, executionId,
          progressHandle != null ? CompositeAgentEventListener.of(listener, progressHandle.listener) : listener,
          cancelFlag,
          userId,
        );
        if (cancelFlag.get()) {
          await this.finishCancelledSession(sessionId, userId, executionId, executionSource);
          terminalPhase = 'CANCELLED';
        } else {
          terminalPhase = await this.finishCompletedSession(sessionId, userId, executionId, executionSource);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Agent 执行异常';
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message, executionId }));
        // 交接事务失败时尚未执行，不能把旧会话改为 FAILED；提交结果不明时保留 RUNNING 供续跑。
        if (!awaitingHandoff) terminalPhase = await this.finishFailedSession(sessionId, userId, executionId, message, executionSource);
      } finally {
        listenerRef.current?.dispose();
        try {
          this.releaseSessionExecutionResources(sessionId);
        } catch (e) {
          console.warn(`Failed to release execution resources for session ${sessionId}`, e);
        }
        this.deps.registry.clearActiveToolCalls(sessionId);
        this.deps.registry.setSessionThinking(sessionId, false);
        if (this.runningTasks.get(sessionId) === futureRef.current) this.runningTasks.delete(sessionId);
        if (this.runningExecutionIds.get(sessionId) === executionId) this.runningExecutionIds.delete(sessionId);
        // 簿记按归属回收：executionClaims 无对象身份，而它与 cancelFlags 始终成对增删，
        // 用 flag 的对象身份判定整套簿记是否仍属于本次执行。取消排队中的执行后立即重发时，
        // 迟到的旧执行体若无条件回收，会删掉新执行的 claim/cancelFlag 并把停止标记一并清掉。
        if (this.cancelFlags.get(sessionId) === cancelFlag) {
          this.executionClaims.delete(sessionId);
          this.cancelFlags.delete(sessionId);
          this.pendingCancels.delete(sessionId);
          this.deps.agentLoop.removeCancelFlag(sessionId);
          this.deps.activityHeartbeat.clear(sessionId);
        }
        // 未跨越原子交接点：由协调器在释放事务内恢复认领，不能结算来源或接力。
        // 部署排空复用了取消标记，但相位已是 RESUMING：只释放调度，不把定时任务记成取消。
        const deployResume = cancelFlag.get() && await this.isDeployResuming(sessionId);
        if (awaitingHandoff && claim?.runId) {
          if (this.queueSettlements.get(sessionId) === boundSettlement) this.queueSettlements.delete(sessionId);
          await this.finishDispatch(sessionId, claim.runId, 'RELEASED');
          await this.sendQueueUpdated(sessionId, userId);
        } else if (deployResume) {
          if (this.queueSettlements.get(sessionId) === boundSettlement) this.queueSettlements.delete(sessionId);
        }
        // liveExecution 来源绑定按归属清理：值未易主才删，迟到的旧执行体
        // 不得清掉下一次执行的来源标记（否则新执行会被误标成手工触发）
        if (boundLiveSource != null && this.liveSourceBindings.get(sessionId) === boundLiveSource) {
          this.liveSourceBindings.delete(sessionId);
        }
        // 先交还执行权，再做进度卡和来源回写。这两步可能打外部接口，不能把输入框停在「等待模型」。
        if (!awaitingHandoff && timing?.runId) {
          await this.finishDispatch(
            sessionId, timing.runId,
            deployResume ? 'RELEASED' : cancelFlag.get() ? 'CANCELLED' : terminalPhase,
          );
        }
        // 触发卡终态收口（方案 §5.1.3）：卡片承担可见结果时，ScheduledTaskService 的旧结果
        // 推送经 claimFinalFallback 去重跳过（SCHEDULED/SIGNAL 的 pusher 出口已接账本）。
        if (progressHandle != null && progressCtx != null && !awaitingHandoff) {
          await this.finishTriggerCard(progressCtx, progressHandle, terminalPhase);
        } else if (progressHandle != null && progressCtx != null) {
          // 交接窗口（startClaimedMessage 失败等）执行未真正开始：不收口终态，但必须回收
          // 进程内句柄（listener ticker 会持续 PATCH 卡片为「执行中」，评审 P2-6）。
          // 账本行由 recover() 兜底收敛（RUNNING 孤儿 → FALLBACK_REQUIRED）。
          this.deps.triggeredRunProgress?.disposeHandle(progressHandle.channel, progressCtx.sessionId, progressCtx.executionId);
        }
        // busy 入队的带来源消息：队列真正执行到终态后按绑定回写（定时任务 lastExecutionStatus /
        // Webhook 触发器连续失败计数），避免永久停在 QUEUED / 失败计数丢失。
        if (!awaitingHandoff && !deployResume
          && boundSettlement != null && this.queueSettlements.get(sessionId) === boundSettlement) {
          await this.settleQueuedBinding(sessionId, terminalPhase);
        }
        // 定时任务/OpenRun 直跑由调用方归还预约，不在归还前发起接力。
        // 排空中的旧实例不再接力消费，避免在拆通道前又开一轮。
        if (!deployResume && (this.deps.dispatch ? timing?.runId && !cancelFlag.get() && terminalPhase === 'COMPLETED' : terminalPhase !== 'FAILED')) {
          await this.autoConsumeQueue(sessionId, userId);
        }
      }
    });
  }

  /**
   * Run an already-persisted USER prompt on the live WS path (scheduled tasks / open triggers).
   * Does not re-submit to the agent executor — caller must already be on that pool.
   *
   * `scheduledTaskId` 由定时任务调度方传入（busy 入队路径的 liveExecution 同源）：
   * 写入调度簿记，runExecution 据此给 finishExecution 传 SCHEDULED，
   * 收件箱条目 payload 因此带上「定时任务」来源（前端据此显示徽标）。
   * `source` 为开放接口域扩展：WEBHOOK / API 直跑时显式传入，未传而 scheduledTaskId
   * 非空时按 SCHEDULED 处理（定时任务装配线保持 6 参调用不破坏）。
   */
  async executePersistedUserPrompt(
    session: Session,
    userId: number,
    executionId: string,
    savedMessage: Message,
    startedAt?: number,
    scheduledTaskId?: number | null,
    source?: 'SCHEDULED' | 'WEBHOOK' | 'API' | 'SIGNAL' | null,
    triggerMeta?: LiveTriggerMeta | null,
  ): Promise<void> {
    const sessionId = session.id!;
    this.deps.titleService.scheduleForFirstUserMessage(sessionId, savedMessage.id, savedMessage.content ?? '');
    if (session.executionMode === 'LOCAL') {
      // 执行态入口不做认领（无 socket）：经 registry / DB 解析绑定值登记（惰性认领已写库的
      // 会话也能定向）；null 不会覆盖已有绑定。认领本身只发生在 WS 入站。
      await this.prepareLocalTarget(undefined, session, userId);
      if (!(await this.deps.localToolSessionRegistry.isConnected(sessionId))) {
        throw new Error(LOCAL_CLIENT_OFFLINE_MESSAGE);
      }
    }
    // 来源绑定必须在任何早退之前登记：takePendingCancel 命中时收件箱来源也要正确；
    // runExecution 的 finally 按归属清理，不会残留到手工执行。对象身份即归属判定。
    const liveSource: QueuedSource | null = source ?? (scheduledTaskId != null ? 'SCHEDULED' : null);
    const sourceBinding = liveSource != null ? { source: liveSource } : null;
    if (sourceBinding != null) {
      this.liveSourceBindings.set(sessionId, sourceBinding);
    }
    await this.sendSessionEvent(sessionId, userId, 'user_message_saved', {
      messageId: savedMessage.id,
      source: 'scheduled',
      tempEventId: '',
      senderUserId: userId,
      sender: await this.senderOf(userId),
      ...(() => {
        const payload = userMessagePayloadOf(savedMessage.content);
        return { content: payload.content, ...(payload.images.length > 0 ? { images: payload.images } : {}) };
      })(),
    });
    this.deps.registry.subscribe(userId, sessionId);
    const flag = this.deps.agentLoop.registerCancelFlag(sessionId);
    // startedAt 由定时任务在 updatePhase(RUNNING) 之前记下。窗口内的停止早于本方法入口，
    // 用入口时间会把标记当成陈旧清掉，随后 runExecution 又把 CANCELLED 盖回 RUNNING。
    if (this.takePendingCancel(sessionId, startedAt ?? Date.now(), flag)) {
      await this.finishCancelledSession(sessionId, userId, executionId);
      if (sourceBinding != null && this.liveSourceBindings.get(sessionId) === sourceBinding) {
        this.liveSourceBindings.delete(sessionId);
      }
      // 触发卡同样要收口：取消发生在建卡前的窗口时，账本行转 CANCELLED（无卡则账本也被清理）。
      if (triggerMeta != null) {
        await this.deps.triggeredRunProgress?.cancel({ sessionId, executionId, source: 'feishu' }).catch(() => undefined);
        await this.deps.triggeredRunProgress?.cancel({ sessionId, executionId, source: 'dingtalk' }).catch(() => undefined);
      }
      // busy 入队的簿记同样要在本早退分支收敛：漏掉会让定时任务 lastExecutionStatus
      // 永久停在 QUEUED，且残留绑定可能被下一次执行 stale 回写。
      await this.settleQueuedBinding(sessionId, 'CANCELLED');
      return;
    }
    this.cancelFlags.set(sessionId, flag);
    this.runningExecutionIds.set(sessionId, executionId);
    if (!this.executionClaims.has(sessionId)) this.executionClaims.add(sessionId);
    const futureRef = { current: null as unknown };
    const run = this.runExecution(session, userId, sessionId, executionId, flag, false, futureRef, undefined, triggerMeta ?? null);
    futureRef.current = run;
    this.runningTasks.set(sessionId, run);
    await run;
  }

  // ── 触发任务通道进度卡（方案 2026-12-19）──────────────────────────────────

  /**
   * 从直跑 triggerMeta 或队列 settlement 解析触发上下文（§5.1.1）。
   * 返回 null：非触发执行 / WEBHOOK、API 来源（不在本方案范围）/ 服务未装配。
   * 不从 savedMessage.content 文本头解析来源（方案 §4.1 明令禁止）。
   */
  private async resolveTriggerContext(
    session: Session, userId: number, executionId: string,
    triggerMeta: LiveTriggerMeta | null | undefined, settlement: QueueSettlement | null,
  ): Promise<TriggeredRunContext | null> {
    const progress = this.deps.triggeredRunProgress;
    if (progress == null) return null;
    const sid = session.id;
    if (sid == null) return null;
    const sessionUserId = session.userId ?? userId;
    if (triggerMeta != null && (triggerMeta.kind === 'SCHEDULED' || triggerMeta.kind === 'SIGNAL')) {
      return {
        sessionId: sid, executionId, userId: sessionUserId, runtimeUserId: userId,
        source: 'feishu', trigger: { kind: triggerMeta.kind, refId: triggerMeta.refId, names: await this.resolveTriggerNames(triggerMeta.kind, triggerMeta.refId) },
      };
    }
    if (settlement != null && (settlement.source === 'SCHEDULED' || settlement.source === 'SIGNAL')) {
      const kind = settlement.source === 'SCHEDULED' ? 'SCHEDULED' : 'SIGNAL';
      const refId = settlement.source === 'SCHEDULED' ? settlement.taskId : settlement.signalWatcherId;
      return {
        sessionId: sid, executionId, userId: sessionUserId, runtimeUserId: userId,
        source: 'feishu', trigger: { kind, refId, names: await this.resolveTriggerNames(kind, refId) },
      };
    }
    return null;
  }

  /** 触发名称解析挂载点：装配层注入（定时任务名/哨兵名按 refId 回查 DB）。 */
  setTriggerNameResolver(resolver: ((kind: 'SCHEDULED' | 'SIGNAL', refId: number | null) => Promise<string[]>) | null): void {
    this.triggerNameResolver = resolver;
  }

  private triggerNameResolver: ((kind: 'SCHEDULED' | 'SIGNAL', refId: number | null) => Promise<string[]>) | null = null;

  /** 名称查询失败/未装配时返回空数组：展示退化为通用文案（「定时任务触发」等），不阻塞执行。 */
  private async resolveTriggerNames(kind: 'SCHEDULED' | 'SIGNAL', refId: number | null): Promise<string[]> {
    if (refId == null || this.triggerNameResolver == null) return [];
    try {
      return await this.triggerNameResolver(kind, refId);
    } catch (e) {
      console.warn(`触发来源名称解析失败, kind=${kind} refId=${refId}: ${errorText(e)}`);
      return [];
    }
  }

  /**
   * 触发卡建卡：对每个通道 adapter 依次尝试，首个成功即用（一会话一卡）。
   * 名称解析按 trigger.refId 由适配层/进度服务读取；缺失时用通用文案，不阻塞执行。
   */
  private async beginTriggerCard(ctx: TriggeredRunContext): Promise<TriggeredProgressHandle | null> {
    const progress = this.deps.triggeredRunProgress;
    if (progress == null) return null;
    // 触发上下文未绑定通道（source 字段对两通道都成立）：依次尝试飞书/钉钉，
    // 由 adapter 的 resolveTarget 判定本会话属于哪个通道（非本通道返回 null）。
    for (const source of ['feishu', 'dingtalk'] as const) {
      try {
        const handle = await progress.begin({ ...ctx, source });
        if (handle != null) return handle;
      } catch (e) {
        console.warn(`触发进度卡 begin 失败, sessionId=${ctx.sessionId} channel=${source}: ${errorText(e)}`);
      }
    }
    return null;
  }

  /** 触发卡终态：complete/fail/cancel + 账本记录；卡片失败自动转 FALLBACK_REQUIRED。 */
  private async finishTriggerCard(
    ctx: TriggeredRunContext, handle: TriggeredProgressHandle, terminalPhase: 'COMPLETED' | 'CANCELLED' | 'FAILED',
  ): Promise<void> {
    const progress = this.deps.triggeredRunProgress;
    if (progress == null) return;
    const endpoint = { sessionId: ctx.sessionId, executionId: ctx.executionId, source: handle.channel };
    try {
      if (terminalPhase === 'COMPLETED') {
        // 终态正文取最后一条 ASSISTANT 回复（与旧结果推送同源口径）；拿不到时卡片只更新状态行。
        // 优先单条查询，长会话不再全量加载；测试桩未提供该能力时回落 getMessages。
        const reply = this.deps.sessionService.getLatestAssistantReply != null
          ? await this.deps.sessionService.getLatestAssistantReply(ctx.sessionId, '')
          : channelAssistantReply(await this.deps.sessionService.getMessages(ctx.sessionId), '');
        await progress.complete(endpoint, reply.trim(), undefined);
      } else if (terminalPhase === 'CANCELLED') {
        await progress.cancel(endpoint);
      } else {
        await progress.fail(endpoint, '任务执行失败');
      }
    } catch (e) {
      console.warn(`触发进度卡终态更新异常, sessionId=${ctx.sessionId} channel=${handle.channel}: ${errorText(e)}`);
    } finally {
      progress.disposeHandle(handle.channel, ctx.sessionId, ctx.executionId);
    }
  }

  private async handleEditAndResend(socket: WsSocket | undefined, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const messageId = this.getLong(root, 'messageId');
    if (sessionId == null || messageId == null) return;
    const content = typeof root.content === 'string' ? root.content : '';
    const images = Array.isArray(root.images) ? root.images.map(String) : [];
    const session = await this.requireOwnedSession(userId, sessionId);
    if (!session) return;
    if (this.isSessionActive(session.phase)) {
      this.sendSessionAlreadyRunning(userId, sessionId);
      return;
    }
    // 按 id 单调序定位最后一条用户消息：created_at 在跨节点时钟偏移下可能乱序，
    // 误判目标会导致 editMessageAndTruncate 逻辑删除大量无辜消息
    const lastUser = await this.deps.sessionService.getLastUserMessage(sessionId);
    if (!lastUser || lastUser.id !== messageId) {
      this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '只能编辑最后一条用户消息' }));
      return;
    }
    if (!this.canEditUserMessage(session, lastUser, userId)) {
      this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '只能编辑自己发送的消息' }));
      return;
    }
    if (images.length > 0) {
      const model = await this.resolveSessionModel(session);
      if (!model || model.supportsVision !== 1) {
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '当前模型不支持图片输入，请切换支持视觉的模型' }));
        return;
      }
      if (images.length > 10) {
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '单条消息最多支持 10 张图片' }));
        return;
      }
    }
    if (this.hasStaleExecutionClaim(sessionId)) {
      console.warn(`Clearing stale execution claim for session ${sessionId} before edit-and-resend`);
      this.releaseExecutionBookkeeping(sessionId);
    }
    if (this.hasExecutionClaim(sessionId)) {
      this.sendSessionAlreadyRunning(userId, sessionId);
      return;
    }
    // 跨通道忙复检（同 handleSendMessage）：IM 通道执行占用时与占位同段拒绝。
    if (this.isExternalSessionBusy(sessionId)) {
      this.sendSessionAlreadyRunning(userId, sessionId);
      return;
    }
    const editStartedAt = Date.now();
    this.executionClaims.add(sessionId);
    let runId: string | undefined;
    let submitted = false;
    try {
      if (this.isBudgetCheckable(session.sessionType) && this.deps.budgetGate) {
        const block = await this.deps.budgetGate.checkAdmission({ userId, agentId: session.agentId ?? null });
        if (block) {
          this.deps.registry.send(userId, wsEvent('error', sessionId, budgetRejection(block)));
          return;
        }
      }
      if (session.executionMode === 'LOCAL') {
        const target = await this.prepareLocalTarget(socket, session, userId);
        if ('error' in target || !await this.deps.localToolSessionRegistry.isConnected(sessionId)) {
          const message = 'error' in target ? target.error : LOCAL_CLIENT_OFFLINE_MESSAGE;
          this.deps.registry.send(userId, wsEvent('error', sessionId, { message }));
          return;
        }
        this.deps.localSkillRegistry.report(sessionId, this.parseLocalSkills(root.localSkills));
        this.deps.localAgentsMdRegistry.report(sessionId, typeof root.agentsMdContent === 'string' ? root.agentsMdContent : null);
      }
      const reserved = await this.reserveDispatch(sessionId, 'FRESH_USER');
      if (reserved === null) return this.sendSessionAlreadyRunning(userId, sessionId);
      runId = reserved;
      await this.deps.sessionService.editMessageAndTruncate(sessionId, messageId, content, images, userId);
      const messageContent = images.length === 0 ? content : contentParts(content, images);
      const resolvedEventId = await this.deps.harnessService.prepareMessage(sessionId, messageContent);
      this.deps.registry.subscribe(userId, sessionId);
      const flag = this.deps.agentLoop.registerCancelFlag(sessionId);
      if (this.takePendingCancel(sessionId, editStartedAt, flag)) {
        await this.finishCancelledSession(sessionId, userId, resolvedEventId);
        return;
      }
      this.cancelFlags.set(sessionId, flag);
      this.runningExecutionIds.set(sessionId, resolvedEventId);
      submitted = this.submitExecution(sessionId, userId, resolvedEventId, (futureRef) =>
        this.runExecution(session, userId, sessionId, resolvedEventId, flag, true, futureRef, { submittedAt: Date.now(), runId }));
    } catch (e) {
      // claim 添加后、执行提交前的异常路径必须释放占位，否则会话永久判定 busy。
      // submitExecution 提交被拒时已自行回滚并发事件，仅当占位仍在时才收敛，避免重复发 error。
      if (!this.executionClaims.has(sessionId)) return;
      this.cancelFlags.delete(sessionId);
      this.runningExecutionIds.delete(sessionId);
      this.deps.agentLoop.removeCancelFlag(sessionId);
      this.executionClaims.delete(sessionId);
      this.deps.registry.send(userId, wsEvent('error', sessionId, {
        message: `编辑重发失败: ${errorText(e)}`,
      }));
    } finally {
      if (!submitted) {
        this.executionClaims.delete(sessionId);
        if (runId) await this.finishDispatch(sessionId, runId, 'RELEASED');
      }
    }
  }

  private async handleToolResult(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    const result = typeof root.result === 'string' ? root.result : '{}';
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    this.deps.localToolSessionRegistry.completeToolRequest(sessionId, requestId, result);
  }

  /** LOCAL 正文图片按需委托读取（方案 2026-11-18）：执行端分片回传，拼装由 LocalFileFetchService 负责。 */
  private async handleFileFetchResult(session: WsSocket, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    this.deps.localFileFetchService.handleChunk(sessionId, requestId, {
      seq: root.seq,
      total: root.total,
      data: root.data,
      error: root.error,
    }, session.id);
  }

  /** LOCAL 发送字节委托读取（2026-11-25 R2）：执行端按区间回包，状态机由 LocalDeliveryFetchService 负责。 */
  private async handleDeliveryReadResult(session: WsSocket, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    this.deps.localDeliveryFetchService.handleResult(sessionId, requestId, {
      ok: root.ok,
      data: root.data,
      size: root.size,
      mtimeMs: root.mtimeMs,
      sha256: root.sha256,
      error: root.error,
    }, session.id);
  }

  /** LOCAL 审批卡片点「执行/拒绝」后立即恢复 RUNNING，不必等命令真正跑完。 */
  /**
   * 多端审批（技术方案 2026-11-06）：任意端投出的一票都走这里。
   * 认领（unregister 的同步摘除）决定谁获胜：只有获胜帧能建规则、刷新树信号、抑制升级；
   * 输掉 / 迟到的帧只做一次「补发回声」尝试（近期结果缓存）。
   */
  private async handleToolApproval(
    socket: WsSocket | undefined,
    userId: number,
    root: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const approved = typeof root.approved === 'boolean' ? root.approved : null;
    const alwaysAllow = root.alwaysAllow === true;

    // 必须带接收者调用：ApprovalRegistry.has 依赖 this.pending，解构后调用会抛错
    // （异常被 processTextMessage 兜底 catch 吞掉，表现为投票全部无声失效）。
    if (this.deps.approvalRegistry.has?.(sessionId, requestId) === false) {
      // 无审批请求（needApproval=false）的「执行端已接手」空表态：唤醒本地 pending 的 ackFuture，
      // 让 LocalToolExecutor 的 60 秒 ack 窗口放行，长命令照常等满总超时（900s）。
      // 带 approved 的迟到投票不走这里，仍按近期结果补发回声。
      if (approved == null && this.deps.localToolSessionRegistry.ackToolRequest?.(sessionId, requestId) === true) {
        return;
      }
      // 已认领 / 已超时：可能是客户端在重发投票，命中近期结果就给这个连接补一次回声
      this.resendRecentResolution(socket, sessionId, requestId);
      return;
    }

    // 认领：removed=false 说明并发的另一帧先摘除了 pending，本帧全部副作用跳过
    const claim = await Promise.resolve(
      this.deps.approvalRegistry.unregister(
        sessionId,
        requestId,
        approved == null ? undefined : { approved, alwaysAllow },
      ),
    );
    if (!claim.removed) {
      this.resendRecentResolution(socket, sessionId, requestId);
      return;
    }
    // 「总是允许」（V135）：客户端只回传布尔位，pattern 由服务端按 requestId 取回自己生成的 hint。
    // deny 永不落规则；hint 只从获胜的认领结果里取（认领前取会被输家消费掉）；缺失则静默忽略。
    if (approved === true && alwaysAllow && claim.hint && this.deps.approvalRuleService) {
      try {
        await this.deps.approvalRuleService.createSessionRuleFromAlwaysAllow(userId, sessionId, claim.hint);
      } catch (e) {
        console.error(`Failed to create approval rule from always-allow (sessionId=${sessionId})`, e);
      }
    }
    await Promise.resolve(this.deps.treeSignalPublisher.publishForSession(sessionId));
    // 批准后命令还要跑。抑制必须发生在这一帧，不能等 tool_result，否则长命令会在人已经点过之后仍被提醒。
    if (this.deps.approvalEscalationSuppressor) {
      try {
        await this.deps.approvalEscalationSuppressor.suppressByRequest(sessionId, requestId);
      } catch (e) {
        console.warn(`Failed to suppress approval escalation: sessionId=${sessionId}, requestId=${requestId}, error=${errorText(e)}`);
      }
    }
  }

  /**
   * 重发投票 / 迟到帧的兜底：该 requestId 已被认领过时，从近期结果缓存取结果，
   * 只发给发起帧的连接（不广播、不改变已生效的决策）。覆盖「投票帧丢 / 回声帧丢」两种单向丢失。
   */
  private resendRecentResolution(
    socket: WsSocket | undefined,
    sessionId: number,
    requestId: string,
  ): void {
    if (!socket) return;
    const recent = this.deps.approvalRegistry.getRecentResolution?.(sessionId, requestId);
    if (!recent) return;
    const payload: Record<string, unknown> = { requestId, approved: recent.approved };
    if (recent.alwaysAllow) payload.alwaysAllow = true;
    this.deps.registry.sendToConnection(socket, wsEvent('tool_approval_resolved', sessionId, payload));
  }

  private async handlePageToolResult(session: WsSocket, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : null;
    if (sessionId == null || !requestId || !data || !(await this.requireOwnedSession(userId, sessionId))) return;
    // 只接受该会话绑定的页面连接回包；同用户其他标签页/其他客户端不能完成请求。
    if (!this.deps.registry.getEmbedSessionsForConnection(session).includes(sessionId)) return;
    const error = data.error != null && typeof data.error === 'object' ? data.error as Record<string, unknown> : null;
    this.deps.embedPageToolRegistry.complete(sessionId, requestId, session, {
      success: data.success === true,
      result: data.result,
      error: error == null ? undefined : {
        code: typeof error.code === 'string' ? error.code : 'page_tool_failed',
        message: typeof error.message === 'string' ? error.message : '页面操作失败',
        ...(typeof error.elementId === 'string' ? { elementId: error.elementId } : {}),
      },
      ...(typeof data.snapshotId === 'string' ? { snapshotId: data.snapshotId } : {}),
      ...(typeof data.pageVersion === 'string' ? { pageVersion: data.pageVersion } : {}),
    });
  }
  private async handleToolError(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    const error = typeof root.error === 'string' ? root.error : 'Unknown error';
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    this.deps.localToolSessionRegistry.completeToolRequestError(sessionId, requestId, error);
  }

  /**
   * 设备端文件代理回包（技术方案 2026-11-17 §4.1）：归属校验同 tool_result；
   * pending 按 requestId 全局匹配，ok=false 时 data 字段承载中文错误串。
   */
  private async handleFileOpResult(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const requestId = typeof root.requestId === 'string' ? root.requestId : null;
    if (sessionId == null || requestId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const code = typeof root.code === 'number' && Number.isInteger(root.code) ? root.code : undefined;
    this.deps.remoteFileProxyService?.complete(
      requestId,
      root.ok === true,
      root.ok === true ? root.data : root.error,
      code,
    );
  }

  /** WS 与 REST 共用的提问完成路径：只做 registry.complete + 广播，不做属主校验/不发错误帧。 */
  public async completeAskUserQuestions(
    sessionId: number,
    requestId: string,
    answers: unknown[],
    fallbackUserId: number,
  ): Promise<SessionAnswerResult> {
    const resultJson = JSON.stringify({ answers });
    const completed = this.deps.askUserQuestionsRegistry.complete(sessionId, requestId, resultJson);
    if (!completed) return 'not_pending';
    const executionId = this.currentExecutionId(sessionId);
    await this.sendSessionEvent(sessionId, fallbackUserId, 'ask_user_questions_cancelled', { requestId });
    await this.sendSessionEvent(sessionId, fallbackUserId, 'session_status', {
      phase: 'RUNNING',
      ...(executionId ? { executionId } : {}),
    });
    await this.sendSessionEvent(sessionId, fallbackUserId, 'session_list_update', { phase: 'RUNNING' });
    this.deps.treeSignalPublisher.publishForSession(sessionId);
    return 'answered';
  }

  private async handleAskUserQuestionsResult(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const data = root.data as Record<string, unknown> | undefined;
    if (sessionId == null || !data) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const requestId = typeof data.requestId === 'string' ? data.requestId : null;
    if (!requestId) return;
    const answers = Array.isArray(data.answers) ? data.answers : [];
    await this.completeAskUserQuestions(sessionId, requestId, answers, userId);
  }

  private async handleCreateSideSession(socket: WsSocket | undefined, userId: number, root: Record<string, unknown>): Promise<void> {
    const parentSessionId = this.getLong(root, 'sessionId');
    if (parentSessionId == null) return;
    const data = (root.data ?? {}) as Record<string, unknown>;
    if (typeof data.content !== 'string') return;
    const content = data.content;
    const contextMode = data.contextMode === 'fork' || data.contextMode === 'summary'
      ? data.contextMode
      : 'none';
    // 按轮分叉的切点（被点击那一轮的助手最终回复 id）。非正整数一律按全量分叉处理。
    const forkFromMessageId = typeof data.forkFromMessageId === 'number'
      && Number.isInteger(data.forkFromMessageId) && data.forkFromMessageId > 0
      ? data.forkFromMessageId
      : null;
    const modelId = data.modelId != null ? Number(data.modelId) : null;
    const images = Array.isArray(data.images) ? data.images.map(String) : [];
    if ((!content || content.trim() === '') && images.length === 0) return;
    const parentSession = await this.requireOwnedSession(userId, parentSessionId);
    if (!parentSession) return;
    // 边路显式换了模型才校验：继承父会话模型（可能是隐藏的 Agent 默认模型）属于合法场景。
    if (modelId != null && modelId !== (parentSession.modelId ?? null)) {
      try {
        await this.deps.sessionService.assertModelSelectableForAgent(modelId, parentSession.agentId ?? null);
      } catch (e) {
        const message = e instanceof Error ? e.message : '该模型不可用';
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection(message)));
        return;
      }
    }
    this.deps.registry.subscribe(userId, parentSessionId);
    let sideTarget: { deviceId: string | null; deviceName: string | null } | null = null;
    if (parentSession.executionMode === 'LOCAL') {
      const localTarget = await this.prepareLocalTarget(socket, parentSession, userId);
      if ('error' in localTarget) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection(localTarget.error)));
        return;
      }
      const reachable = localTarget.deviceId != null
        ? this.deps.registry.hasDeviceConnection(userId, localTarget.deviceId)
        : this.deps.registry.hasLocalClientConnection(userId);
      if (!reachable) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection(LOCAL_CLIENT_OFFLINE_MESSAGE)));
        return;
      }
      sideTarget = localTarget;
    }
    const resolvedModelId = modelId ?? parentSession.modelId ?? null;
    if (images.length > 0) {
      const probe: Session = { modelId: resolvedModelId ?? undefined, agentId: parentSession.agentId };
      const model = await this.resolveSessionModel(probe);
      if (!model || model.supportsVision !== 1) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection('当前模型不支持图片输入，请切换支持视觉的模型')));
        return;
      }
      if (images.length > 10) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection('单条消息最多支持 10 张图片')));
        return;
      }
    }
    // 切点校验必须发生在创建边路会话之前：点击到发送之间可能隔很久，
    // 若先建会话再发现切点失效，会留下一个空的边路任务。
    if (contextMode === 'fork' && forkFromMessageId != null) {
      const forkFrom = await this.deps.sessionService.findOwnedMessage(parentSessionId, forkFromMessageId);
      if (forkFrom == null) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection('分叉来源消息不存在或已被删除，请刷新后重试')));
        return;
      }
    }
    const sideSession: Session = {
      userId, agentId: parentSession.agentId, executionMode: parentSession.executionMode,
      sharedWorkspaceId: parentSession.sharedWorkspaceId ?? null,
      workspace: parentSession.workspace, projectKey: parentSession.projectKey,
      permissionLevel: sidePermissionLevel(data.permissionLevel, parentSession.permissionLevel),
      modelId: resolvedModelId ?? undefined, isGit: parentSession.isGit, platform: parentSession.platform,
      shellPath: parentSession.shellPath, osVersion: parentSession.osVersion, status: 'ACTIVE',
      // 派生会话尚未完成本轮技能同步时沿用父会话的执行端目录（同一台机器、同一 Agent 技能集）。
      localSkillsDir: parentSession.localSkillsDir,
      parentSessionId, sessionType: 'SIDE_TASK', title: '任务',
      // 边路任务继承父会话来源：admin 按来源筛「桌面端任务」时不应漏掉整棵子树（D8）。
      source: parentSession.source,
      // 边路任务继承父会话执行端绑定（技术方案 2026-11-05 §4.1-4）：认领结果优先，其次父会话快照。
      targetDeviceId: sideTarget?.deviceId ?? parentSession.targetDeviceId ?? null,
      targetDeviceName: sideTarget?.deviceName ?? parentSession.targetDeviceName ?? null,
    };
    await this.deps.sessionService.save(sideSession);
    const sideSessionId = sideSession.id!;
    const sideStartedAt = Date.now();
    const clientRequestId = typeof data.clientRequestId === 'string' ? data.clientRequestId : null;
    const sideExecutionId = randomUUID();
    // 在公布 id 前预约：Fork 期间的订阅也应看到忙态，其他入口不能抢在首问前执行。
    this.executionClaims.add(sideSessionId);
    let runId: string | undefined;
    let submitted = false;
    let outcome: DispatchEnd = 'FAILED';
    try {
      const reserved = await this.reserveDispatch(sideSessionId, 'FRESH_USER').catch(e => {
        console.error(`Failed to reserve side session ${sideSessionId}`, e);
        return null;
      });
      if (reserved === null) {
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, sideRejection('边路任务暂时无法启动，请重试')));
        return;
      }
      runId = reserved;
      this.deps.registry.send(userId, wsEvent('side_session_created', parentSessionId, {
        sideSessionId, title: sideSession.title, ...(clientRequestId ? { clientRequestId } : {}),
      }));
      // 先复制历史再落首问，否则首问可能被压缩边界排除。复制期间的停止由 pendingCancels 接住。
      if (contextMode === 'fork') {
        await this.deps.harnessService.forkParentMessages(parentSessionId, sideSessionId, forkFromMessageId);
      }
      const sideRunMode = contextMode === 'fork' ? 'none' : contextMode;
      if (sideSession.executionMode === 'LOCAL') {
        this.deps.localToolSessionRegistry.setTargetForSession(sideSessionId, userId, sideSession.targetDeviceId);
        this.deps.localSkillRegistry.report(sideSessionId, this.parseLocalSkills(data.localSkills));
        this.deps.localAgentsMdRegistry.report(sideSessionId, typeof data.agentsMdContent === 'string' ? data.agentsMdContent : null);
      }
      const messageContent = images.length === 0 ? content : contentParts(content, images);
      const savedMessage = await this.deps.sessionService.saveMessage(sideSessionId, 'USER', messageContent, null, null, null, 0, null, null, userId);
      this.deps.titleService.scheduleForFirstUserMessage(sideSessionId, savedMessage.id, messageContent);
      const sidePayload = userMessagePayloadOf(messageContent);
      await this.sendSessionEvent(sideSessionId, userId, 'user_message_saved', {
        messageId: savedMessage.id,
        source: 'desktop',
        content: sidePayload.content,
        senderUserId: userId,
        sender: await this.senderOf(userId),
        ...(sidePayload.images.length > 0 ? { images: sidePayload.images } : {}),
      });
      const flag = this.deps.agentLoop.registerCancelFlag(sideSessionId);
      if (this.takePendingCancel(sideSessionId, sideStartedAt, flag)) {
        outcome = 'CANCELLED';
        await this.finishCancelledSession(sideSessionId, userId, sideExecutionId);
        return;
      }
      this.cancelFlags.set(sideSessionId, flag);
      this.runningExecutionIds.set(sideSessionId, sideExecutionId);
      submitted = this.submitExecution(sideSessionId, userId, sideExecutionId, futureRef =>
        this.runSideFirstMessage(sideSession, userId, sideRunMode, sideExecutionId, flag, futureRef, runId));
      if (!submitted) {
        const message = '服务器繁忙，请稍后重试';
        outcome = await this.finishFailedSession(sideSessionId, userId, sideExecutionId, message);
        this.deps.registry.send(userId, wsEvent('error', parentSessionId, { message }));
      }
    } catch (e) {
      const message = errorText(e);
      outcome = await this.finishFailedSession(sideSessionId, userId, sideExecutionId, message);
      this.deps.registry.send(userId, wsEvent('error', sideSessionId, { message }));
    } finally {
      // 提交成功后只有执行体可以归还预约，取消请求不能提前释放。
      if (!submitted) {
        this.executionClaims.delete(sideSessionId);
        if (runId) await this.finishDispatch(sideSessionId, runId, outcome);
      }
    }
  }

  private async runSideFirstMessage(
    sideSession: Session, userId: number, sideRunMode: 'summary' | 'none', sideExecutionId: string,
    flag: { get(): boolean; set(v: boolean): void }, futureRef: { current: unknown }, runId?: string,
  ): Promise<void> {
    const sideSessionId = sideSession.id!;
    const parentSessionId = sideSession.parentSessionId!;
    let sideListener: WsStreamingEventListener | null = null;
    await this.withLock(this.sessionLocks, sideSessionId, async () => {
      let terminalPhase: 'COMPLETED' | 'CANCELLED' | 'FAILED' = 'FAILED';
      try {
        try {
          if (flag.get()) {
            await this.deps.taskTerminalService.finishExecution(sideSessionId, userId, 'CANCELLED', sideExecutionId);
            terminalPhase = 'CANCELLED';
            return;
          }
          await this.deps.sessionService.updatePhase(sideSessionId, 'RUNNING');
          await this.sendSessionEvent(sideSessionId, userId, 'session_status', { phase: 'RUNNING', executionId: sideExecutionId });
          this.deps.treeSignalPublisher.publishIfSideTask(sideSessionId);
          if (sideSession.executionMode === 'LOCAL' && sideSession.agentId != null) {
            const sideAgent = await this.deps.agentMapper.selectById(sideSession.agentId);
            if (sideAgent) {
              const syncFailure = await this.syncSkillsToClient(userId, sideSessionId, sideSession, sideAgent);
              if (syncFailure) {
                const message = `技能同步失败：${syncFailure}`;
                terminalPhase = await this.finishFailedSession(sideSessionId, userId, sideExecutionId, message);
                this.deps.registry.send(userId, wsEvent('error', sideSessionId, { message, executionId: sideExecutionId }));
                return;
              }
              await this.syncMcpServersToClient(userId, sideSessionId, sideSession, sideAgent);
            }
          }
          const listener = new WsStreamingEventListener(
            { registry: this.deps.registry, activityService: this.deps.activityService, activityHeartbeat: this.deps.activityHeartbeat, sessionTodoMapper: this.deps.sessionTodoMapper, sessionService: this.deps.sessionService },
            sideSessionId, userId, sideExecutionId, await this.resolveSupportsVision(sideSession),
            sideSession.sharedWorkspaceId != null,
          );
          sideListener = listener;
          await this.deps.harnessService.executeSideFirstMessage(parentSessionId, sideSessionId, sideRunMode, listener, flag, userId);
          if (flag.get()) {
            await this.deps.taskTerminalService.finishExecution(sideSessionId, userId, 'CANCELLED', sideExecutionId);
            terminalPhase = 'CANCELLED';
          } else {
            terminalPhase = await this.finishCompletedSession(sideSessionId, userId, sideExecutionId);
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : '未知错误';
          terminalPhase = await this.finishFailedSession(sideSessionId, userId, sideExecutionId, message);
          this.deps.registry.send(userId, wsEvent('error', sideSessionId, { message }));
        } finally {
          sideListener?.dispose();
          try {
            this.releaseSessionExecutionResources(sideSessionId);
          } catch (e) {
            console.warn(`Failed to release execution resources for session ${sideSessionId}`, e);
          }
          this.deps.registry.clearActiveToolCalls(sideSessionId);
          this.deps.registry.setSessionThinking(sideSessionId, false);
          if (this.runningTasks.get(sideSessionId) === futureRef.current) this.runningTasks.delete(sideSessionId);
          if (this.runningExecutionIds.get(sideSessionId) === sideExecutionId) this.runningExecutionIds.delete(sideSessionId);
          // 簿记按归属回收（同 runExecution finally）：flag 身份不匹配说明簿记已易主
          if (this.cancelFlags.get(sideSessionId) === flag) {
            this.executionClaims.delete(sideSessionId);
            this.cancelFlags.delete(sideSessionId);
            this.deps.agentLoop.removeCancelFlag(sideSessionId);
            this.deps.activityHeartbeat.clear(sideSessionId);
          }
        }
      } finally {
        const deployResume = flag.get() && await this.isDeployResuming(sideSessionId);
        if (runId) {
          await this.finishDispatch(
            sideSessionId, runId,
            deployResume ? 'RELEASED' : flag.get() ? 'CANCELLED' : terminalPhase,
          );
        }
        // 与 runExecution 一致：调度模式下停止后保留队列，不能自动启动下一轮。
        // 排空中不再接力。变量留在本 finally 内，避免外层读到未赋值。
        if (!deployResume && (runId ? !flag.get() && terminalPhase === 'COMPLETED' : terminalPhase !== 'FAILED')) {
          await this.autoConsumeQueue(sideSessionId, userId);
        }
      }
    });
  }

  private async handleCancelSideTask(userId: number, root: Record<string, unknown>): Promise<void> {
    const sideSessionId = this.getLong(root, 'sideSessionId');
    if (sideSessionId == null) return;
    // 与 Tab 的 cancel 共用停止逻辑：保留 Fork 期间的取消标记，等执行体真正退出再交还预约。
    await this.handleCancel(userId, { sessionId: sideSessionId, stopTask: true });
  }

  /**
   * 处理用户点击「重试」按钮的请求。
   * 以宕机恢复语义重新执行：清理未完成尾巴消息 → 基于已有会话历史续跑，不插入新 user message。
   */
  private async handleRetryExecution(socket: WsSocket | undefined, userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    // 本次重试的起始时间：pendingCancels 只消费「登记时间不早于本次入口」的取消标记——
    // 重试在占 claim 到注册 cancelFlag 之间隔着多个 await（beginRetry 落库、LOCAL 检查、
    // cleanupIncompleteTail、updatePhase），窗口内用户点「停止」只能先记 pendingCancels；
    // 用入口时间消费才能接住它，同时避免此前残留的旧标记误杀本次重试。
    const retryStartedAt = Date.now();
    const session = await this.requireOwnedSession(userId, sessionId);
    if (!session) return;
    // 只有终态（FAILED）且没有正在运行的其他执行时才能重试
    if (!this.isTerminalPhase(session.phase)) {
      this.deps.registry.send(userId, wsEvent('error', sessionId, {
        message: '任务尚未结束，无法重试',
      }));
      return;
    }
    // 入口保证为终态（COMPLETED/FAILED/CANCELLED），供异常路径收敛回该状态。
    const entryPhase: string = session.phase!;
    // 陈旧占位自愈：claim 在但没有任何在途执行 future，说明上一次执行的 finally 未跑到
    // （取消时 LLM 流卡死即此类）。此时不能拒绝用户——那会让会话除重启服务外永远无法恢复，
    // 必须先回收簿记再放行重试。
    if (this.hasStaleExecutionClaim(sessionId)) {
      console.warn(`Clearing stale execution claim for session ${sessionId} before retry`);
      this.releaseExecutionBookkeeping(sessionId);
    }
    if (this.hasExecutionClaim(sessionId)) {
      this.sendSessionAlreadyRunning(userId, sessionId);
      return;
    }
    // 跨通道忙复检（同 handleSendMessage）：IM 通道执行占用时拒绝重试。
    if (this.isExternalSessionBusy(sessionId)) {
      this.sendSessionAlreadyRunning(userId, sessionId);
      return;
    }
    this.executionClaims.add(sessionId);
    let phaseAdvanced = false;
    // beginRetry 成功后 execution 已置 RUNNING 并纳入跟踪；此后任何失败出口
    // （LOCAL 检查/提交前异常）都必须收敛回 FAILED，否则记录永久卡 RUNNING。
    let retryTaskId: number | null = null;
    let attemptNo: number | undefined;
    let runId: string | undefined;
    let submitted = false;
    try {
      if (this.isBudgetCheckable(session.sessionType)) {
        const block = await this.deps.budgetGate?.checkAdmission({ userId, agentId: session.agentId ?? null });
        if (block) {
          this.deps.registry.send(userId, wsEvent('error', sessionId, budgetRejection(block)));
          return;
        }
      }
      // 边路任务沿用父会话预算，但有独立的调度槽、挂起结果和队列。
      // 仅 SUBAGENT 由下面的 beginRetry / completeRetry 管理。
      if (session.sessionType !== 'SUBAGENT') {
        const reserved = await this.reserveDispatch(sessionId, 'FRESH_USER');
        if (reserved === null) return this.sendSessionAlreadyRunning(userId, sessionId);
        runId = reserved;
      }
      // 后台子代理会话的重试：先在子代理管理器做开始簿记（execution 置回 RUNNING 并纳入
      // 运行跟踪），否则主代理 check_subagent/wait_subagents 感知不到这次重试执行。
      if (session.sessionType === 'SUBAGENT' && session.parentSessionId != null) {
        const manager = this.deps.backgroundSubagentManager;
        if (!manager?.beginRetry || !manager.completeRetry) {
          this.executionClaims.delete(sessionId);
          this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '子代理重试功能不可用' }));
          return;
        }
        const began = await manager.beginRetry(session.parentSessionId, sessionId);
        if (!began.ok) {
          this.executionClaims.delete(sessionId);
          this.deps.registry.send(userId, wsEvent('error', sessionId, { message: began.error ?? '无法重试该子代理' }));
          return;
        }
        retryTaskId = began.taskId ?? null;
        attemptNo = began.attemptNo;
      }
      // 防御性订阅，确保客户端能收到流式事件
      this.deps.registry.subscribe(userId, sessionId);
      // LOCAL 模式：注册会话到用户映射并检查桌面端连接
      if (session.executionMode === 'LOCAL') {
        const localTarget = await this.prepareLocalTarget(socket, session, userId);
        if ('error' in localTarget) {
          this.executionClaims.delete(sessionId);
          await this.rollbackSubagentRetry(session, retryTaskId, attemptNo);
          this.deps.registry.send(userId, wsEvent('error', sessionId, { message: localTarget.error }));
          return;
        }
        if (!(await this.deps.localToolSessionRegistry.isConnected(sessionId))) {
          this.executionClaims.delete(sessionId);
          await this.rollbackSubagentRetry(session, retryTaskId, attemptNo);
          this.deps.registry.send(userId, wsEvent('error', sessionId, {
            message: LOCAL_CLIENT_OFFLINE_MESSAGE,
          }));
          return;
        }
        // 注意：不重新同步 skills — 复用已有会话上下文（有意为之）
      }
      // 补齐缺失的 tool output（与 CrashRecoveryRunner 一致），避免重试再次 400
      const deleted = await this.deps.sessionService.cleanupIncompleteTail(sessionId);
      if (deleted > 0) {
        console.info(`Session ${sessionId}: filled ${deleted} missing tool output(s) before retry`);
      }
      // 置为 RESUMING 状态
      await this.deps.sessionService.updatePhase(sessionId, 'RESUMING');
      phaseAdvanced = true;
      await this.sendSessionEvent(sessionId, userId, 'session_status', {
        phase: 'RESUMING',
        sessionType: session.sessionType ?? 'NORMAL',
      });
      // 分配新的 executionId
      const executionId = randomUUID();
      const cancelFlag = this.deps.agentLoop.registerCancelFlag(sessionId);
      // 与其余四个执行入口同口径：注册 cancelFlag 前消费提交前窗口的「停止」（M-2 竞态修复）。
      // 重试入口此前漏接该分支，窗口内的取消会被 runRetryExecution 的 finally 抹掉、任务照跑。
      if (this.takePendingCancel(sessionId, retryStartedAt, cancelFlag)) {
        // 子代理重试已 beginRetry（execution 置 RUNNING 并纳入跟踪）：按取消收敛，避免记录卡 RUNNING。
        await this.rollbackSubagentRetry(session, retryTaskId, attemptNo, 'CANCELLED');
        await this.finishCancelledSession(sessionId, userId, executionId);
        return;
      }
      this.cancelFlags.set(sessionId, cancelFlag);
      this.runningExecutionIds.set(sessionId, executionId);
      // 清除残留的 tool calls 和 ask questions 状态
      this.deps.registry.clearActiveToolCalls(sessionId);
      this.deps.registry.setSessionThinking(sessionId, false);
      this.deps.askUserQuestionsRegistry.failAllForSession(sessionId);
      const isBackgroundReviewRetry = isBackgroundReviewFailure(session.runtimeStatusJson);
      submitted = this.submitExecution(sessionId, userId, executionId, (futureRef) =>
        this.runRetryExecution(session, userId, sessionId, executionId, cancelFlag, futureRef, retryTaskId, runId, attemptNo, isBackgroundReviewRetry));
      if (!submitted) {
        // 线程池拒绝：submitExecution 已回滚簿记并发「服务器繁忙」事件，
        // 这里把相位收敛回进入时的终态（入口已校验 isTerminalPhase），
        // 避免 phase 滞留 RESUMING 后被孤儿巡检以崩溃恢复语义自动执行。
        try {
          await this.deps.sessionService.updatePhase(sessionId, entryPhase);
        } catch { /* ignore */ }
        await this.rollbackSubagentRetry(session, retryTaskId, attemptNo);
      }
    } catch (e) {
      // claim 添加后、执行提交前的异常路径必须释放占位（同 M-4），否则会话永久判定 busy。
      // submitExecution 提交被拒时已自行回滚并发事件，这里仅在实际删除到 claim 时才补发 error，避免重复。
      if (phaseAdvanced) {
        // 置为 RESUMING 后、提交执行前异常：收敛回进入时的终态（入口已校验 isTerminalPhase），
        // 避免会话永久卡在 RESUMING。先恢复再释放 claim，缩小并发窗口。
        try {
          await this.deps.sessionService.updatePhase(sessionId, entryPhase);
        } catch { /* ignore */ }
      }
      this.cancelFlags.delete(sessionId);
      this.runningExecutionIds.delete(sessionId);
      this.deps.agentLoop.removeCancelFlag(sessionId);
      await this.rollbackSubagentRetry(session, retryTaskId, attemptNo);
      if (this.executionClaims.delete(sessionId)) {
        console.error(`Retry execution setup failed for session ${sessionId}`, e);
        this.deps.registry.send(userId, wsEvent('error', sessionId, {
          message: e instanceof Error ? e.message : '重试执行失败',
        }));
      }
    } finally {
      if (!submitted) {
        this.executionClaims.delete(sessionId);
        if (runId) await this.finishDispatch(sessionId, runId, 'RELEASED');
      }
    }
  }

  /**
   * 执行进入 RUNNING 时重发任务树聚合信号。
   * 主会话必须发：上一轮失败时终态发布的 treeFailed=true 会一直残留到下一次终态，
   * 重试 / 新一轮开跑后左侧任务卡片仍显示「已失败」。边路任务经根主会话聚合发布；
   * 子代理不单独发（树信号以根会话为键，子代理 id 发出去无人消费）。
   */
  private publishTreeSignalsOnRunning(session: Session, sessionId: number): void {
    if (session.sessionType === 'SUBAGENT') return;
    void Promise.resolve(this.deps.treeSignalPublisher.publishForSession(sessionId));
  }

  private async runRetryExecution(
    session: Session, userId: number, sessionId: number, executionId: string,
    cancelFlag: { get(): boolean; set(v: boolean): void }, futureRef: { current: unknown },
    retryTaskId: number | null, runId?: string, attemptNo?: number,
    isBackgroundReviewRetry = false,
  ): Promise<void> {
    await this.withLock(this.sessionLocks, sessionId, async () => {
      let terminalPhase: 'COMPLETED' | 'CANCELLED' | 'FAILED' = 'FAILED';
      const listenerRef: { current: WsStreamingEventListener | null } = { current: null };
      try {
        // 入口取消复查：取消发生在提交后、池真正开跑前的排队窗口时，不得覆盖 CANCELLED
        // 并白做执行。finishExecution 对已终态会话是 no-op；finally 仍收敛子代理重试簿记。
        if (cancelFlag.get()) {
          await this.finishCancelledSession(sessionId, userId, executionId);
          terminalPhase = 'CANCELLED';
          return;
        }
        await this.deps.sessionService.updatePhase(sessionId, 'RUNNING');
        await this.sendSessionEvent(sessionId, userId, 'session_status', {
          phase: 'RUNNING',
          executionId,
          sessionType: session.sessionType ?? 'NORMAL',
        });
        await this.sendSessionEvent(sessionId, userId, 'session_list_update', {
          phase: 'RUNNING',
          sessionType: session.sessionType ?? 'NORMAL',
        });
        this.publishTreeSignalsOnRunning(session, sessionId);
        // 不重新同步 skills/todos — 复用已有会话上下文
        const listener = new WsStreamingEventListener(
          { registry: this.deps.registry, activityService: this.deps.activityService, activityHeartbeat: this.deps.activityHeartbeat, sessionTodoMapper: this.deps.sessionTodoMapper, sessionService: this.deps.sessionService },
          sessionId, userId, executionId, await this.resolveSupportsVision(session),
          session.sharedWorkspaceId != null,
        );
        listenerRef.current = listener;
        if (session.sessionType === 'SUBAGENT') {
          // 子代理重试与后台执行/崩溃恢复同构：经 buildSubContext 裁剪工具/技能面。
          // 直连标准 buildContext 会把 spawn_subagent / ask_user_questions 等重新交回子代理，
          // 可派生无人消费的嵌套任务或把重试挂起在提问上。
          const manager = this.deps.backgroundSubagentManager;
          if (!manager?.buildRetryContext) throw new Error('子代理重试上下文构建能力不可用');
          const context = await manager.buildRetryContext(sessionId);
          await this.deps.harnessService.executePrepared(context, listener);
        } else {
          await this.deps.harnessService.executeFromEvent(sessionId, executionId, listener, cancelFlag, userId);
        }
        if (cancelFlag.get()) {
          await this.finishCancelledSession(sessionId, userId, executionId);
          terminalPhase = 'CANCELLED';
        } else {
          if (isBackgroundReviewRetry && runId) {
            await this.attachBackgroundReviewTriggerMetadata(sessionId, runId);
          }
          terminalPhase = await this.finishCompletedSession(sessionId, userId, executionId);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Agent 重试执行异常';
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message, executionId }));
        terminalPhase = await this.finishFailedSession(sessionId, userId, executionId, message);
      } finally {
        listenerRef.current?.dispose();
        try {
          this.releaseSessionExecutionResources(sessionId);
        } catch (e) {
          console.warn(`Failed to release execution resources for session ${sessionId}`, e);
        }
        this.deps.registry.clearActiveToolCalls(sessionId);
        this.deps.registry.setSessionThinking(sessionId, false);
        if (this.runningTasks.get(sessionId) === futureRef.current) this.runningTasks.delete(sessionId);
        if (this.runningExecutionIds.get(sessionId) === executionId) this.runningExecutionIds.delete(sessionId);
        // 簿记按归属回收（同 runExecution finally 的说明）：取消排队中的重试后立即重发时，
        // 迟到的旧执行体不得删掉新执行的 claim/cancelFlag。
        if (this.cancelFlags.get(sessionId) === cancelFlag) {
          this.executionClaims.delete(sessionId);
          this.cancelFlags.delete(sessionId);
          this.pendingCancels.delete(sessionId);
          this.deps.agentLoop.removeCancelFlag(sessionId);
          this.deps.activityHeartbeat.clear(sessionId);
        }
        const deployResume = cancelFlag.get() && await this.isDeployResuming(sessionId);
        if (runId) {
          await this.finishDispatch(
            sessionId, runId,
            deployResume ? 'RELEASED' : cancelFlag.get() ? 'CANCELLED' : terminalPhase,
          );
        }
        if (!deployResume && retryTaskId != null && session.parentSessionId != null) {
          // 重试结束后收敛子代理 execution 记录并按需向主代理投递结果；
          // 簿记失败不影响会话终态（session.phase 已由 finishXxxSession 落库）。
          // 排空中断不把重试记成取消，留给新实例按 RESUMING 续跑。
          // 执行权已经交还，投递结果不再挡住这一轮的输入框。
          try {
            await this.deps.backgroundSubagentManager?.completeRetry?.(session.parentSessionId, retryTaskId, terminalPhase, attemptNo);
          } catch (e) {
            console.error(`Failed to finalize subagent retry for task ${retryTaskId}`, e);
          }
        }
        if (!deployResume && (this.deps.dispatch ? !cancelFlag.get() && terminalPhase === 'COMPLETED' : terminalPhase !== 'FAILED')) {
          await this.autoConsumeQueue(sessionId, userId);
        }
      }
    });
  }

  /** beginRetry 成功但重试未能启动（或提交前被取消）时的收敛：execution 置回终态，释放运行跟踪。 */
  private async rollbackSubagentRetry(
    session: Session,
    retryTaskId: number | null,
    attemptNo: number | undefined,
    status: 'FAILED' | 'CANCELLED' = 'FAILED',
  ): Promise<void> {
    if (retryTaskId == null || session.parentSessionId == null) return;
    try {
      await this.deps.backgroundSubagentManager?.completeRetry?.(session.parentSessionId, retryTaskId, status, attemptNo);
    } catch (e) {
      console.error(`Failed to roll back subagent retry for task ${retryTaskId}`, e);
    }
  }

  /**
   * 消费「登记时间不早于本次提交开始」的停止标记。
   * 命中时置位 flag 并摘掉占位，调用方负责落 CANCELLED、不再提交执行。
   * 更早的残留标记在此清掉，避免误杀下一次发送。
   */
  private takePendingCancel(
    sessionId: number,
    startedAt: number,
    flag: { get(): boolean; set(v: boolean): void },
  ): boolean {
    const pendingCancelAt = this.pendingCancels.get(sessionId);
    this.pendingCancels.delete(sessionId);
    if (pendingCancelAt == null || pendingCancelAt < startedAt) return false;
    flag.set(true);
    this.executionClaims.delete(sessionId);
    this.runningExecutionIds.delete(sessionId);
    this.cancelFlags.delete(sessionId);
    // 执行从未提交，取消标志必须一并摘除：AgentLoop 的取消标志集合是"本实例在途执行"的
    // 唯一判据（停机收尾据此等待/标记、孤儿巡检据此排除本地活跃会话），泄漏会让该会话
    // 永久被当成"仍在执行"。
    this.deps.agentLoop.removeCancelFlag(sessionId);
    return true;
  }

  /**
   * busy 入队的带来源消息簿记收敛（`queueSettlements`）：
   * 删除绑定并按绑定分发回写（定时任务 → lastExecutionStatus；Webhook 触发器 →
   * 连续失败计数），避免任务永久停在 `QUEUED` / 触发器计数丢失，
   * 也避免陈旧绑定被下一次无关执行 stale 回写。
   *
   * 三个早退路径共用同一实现（历史上各写一份、漏改一处即为缺陷）：
   * 1. `handleSendMessage` 的 takePendingCancel 分支（busy 入队消息在提交前窗口被取消）；
   * 2. `executePersistedUserPrompt` 的 takePendingCancel 分支（liveExecution 到点被取消）；
   * 3. `runExecution` 的 finally（队列真正执行到终态后回收，调用方先做「值未易主」归属判定）。
   *
   * 无绑定可收敛时静默返回；回写失败仅告警，不影响调用方的终态收敛。
   * 回写目标行可能已被删除（定时任务/触发器在排队期间被用户删掉）：照
   * `onScheduledTaskQueueConsumed` 对已删任务的容错写法，由回调实现侧静默跳过。
   */
  private async settleQueuedBinding(
    sessionId: number,
    phase: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  ): Promise<void> {
    const settlement = this.queueSettlements.get(sessionId) ?? null;
    if (settlement == null) return;
    this.queueSettlements.delete(sessionId);
    try {
      if (settlement.taskId != null) {
        await this.deps.onScheduledTaskQueueConsumed?.(settlement.taskId, phase);
      }
      if (settlement.triggerId != null) {
        await this.deps.onOpenTriggerQueueConsumed?.(settlement.triggerId, phase);
      }
      if (settlement.callLogId != null) {
        await this.deps.onOpenApiCallQueueSettled?.(settlement.callLogId, phase, settlement.queueWaitMs, settlement.messageId);
      }
    } catch (e) {
      console.warn(`Failed to settle queued source binding after ${phase}`, e);
    }
  }

  /**
   * 替换会话上的队列回写绑定。插队会覆盖正在执行的那一份；覆盖前先把旧流水标成 cancelled，
   * 否则旧执行体因对象身份对不上而永远不会 settle。
   */
  private async adoptQueueSettlement(sessionId: number, next: QueueSettlement): Promise<void> {
    const previous = this.queueSettlements.get(sessionId);
    if (previous != null && previous !== next && previous.callLogId != null) {
      try {
        await this.deps.onOpenApiCallQueueSettled?.(previous.callLogId, 'CANCELLED', previous.queueWaitMs, previous.messageId);
      } catch (e) {
        console.warn(`Failed to cancel replaced open call log ${previous.callLogId}`, e);
      }
    }
    this.queueSettlements.set(sessionId, next);
  }

  private async handleCancel(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    const session = await this.requireOwnedSession(userId, sessionId);
    if (!session || this.stopping.has(sessionId)) return;
    const stopTask = root.stopTask === true || (root.data as { stopTask?: unknown } | undefined)?.stopTask === true;
    const flag = this.cancelFlags.get(sessionId) ?? this.deps.agentLoop.getCancelFlag?.(sessionId);
    const running = flag != null;
    const inFlight = running || this.executionClaims.has(sessionId) || this.runningTasks.has(sessionId)
      || this.isSessionActive(session.phase) || this.suppressAutoConsumeSend.has(sessionId);
    this.stopping.add(sessionId);
    if (this.suppressAutoConsumeSend.has(sessionId)) this.cancelledInserts.add(sessionId);
    try {
      this.deps.embedPageToolRegistry.failSession(sessionId, '用户已停止任务，页面操作已取消');
      const executionId = this.currentExecutionId(sessionId) ?? '';
      if (session.sessionType === 'SUBAGENT' && session.parentSessionId != null) {
        // 后台尝试可能仍在执行池中，尚无 flag。先持久化取消，不能用子会话 phase 代替。
        const manager = this.deps.backgroundSubagentManager;
        if (!manager) throw new Error('子任务取消服务不可用');
        const accepted = await manager.cancelForChild(session.parentSessionId, sessionId);
        if (accepted) {
          if (flag && flag === (this.cancelFlags.get(sessionId) ?? this.deps.agentLoop.getCancelFlag?.(sessionId))) {
            this.abortRunningExecution(sessionId);
          }
          await this.sendSessionEvent(sessionId, userId, 'cancelled', { pending: true, executionId });
        }
        await this.broadcastDispatch(session.parentSessionId);
        return;
      }
      if (running) this.abortRunningExecution(sessionId);
      else {
        if (inFlight || !stopTask) this.pendingCancels.set(sessionId, Date.now());
        await this.sendSessionEvent(sessionId, userId, 'cancelled', { pending: inFlight || !stopTask, executionId });
      }
      // 空闲时只认显式整体停止。运行中保留旧客户端 cancel 的整体取消语义。
      if (stopTask || inFlight) await this.abortSubagentChildren(sessionId);
      if (inFlight) await this.finishCancelledSession(sessionId, userId, executionId || randomUUID());
      // 调度模式必须等旧执行体真正交还执行权，不能替它提前释放。
      if (running && !this.deps.dispatch) this.releaseExecutionBookkeeping(sessionId);
    } finally {
      this.stopping.delete(sessionId);
      await this.broadcastDispatch(sessionId);
    }
  }

  /**
   * 手动整理上下文（技术方案 5.4 / 决策 11）。运行中：置位信号交 loop 在下一工具轮边界消费，
   * ws 回执「已排队」；空闲：先占 claim 再动作（与占坑之间无 await，Node 单线程同拍完成），全程
   * 持有直至 finally 释放——压缩期间 send_message 被 session_already_running 拒绝，消除竞态。
   * 空闲路径须合成一个执行级 listener，否则压缩全程 UI 失明（无 compaction_start/end、水位不刷新）。
   * 已知限制：压缩为单次 LLM 短任务，无取消通道。
   */
  private async handleCompactNow(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;

    // 运行中路径：已有 claim/在途执行 / IM 通道执行 → 排队信号，交由 AgentLoop 工具轮边界消费。
    if (this.hasCrossChannelBusy(sessionId)) {
      if (!this.deps.compactionSignalBus) {
        // 手动整理的失败必须走压缩通道（compaction_result），不能用通用 error——
        // error 语义是"执行失败"，前端据此把整条会话标 FAILED。整理上下文失败只是维护动作失败。
        await this.sendSessionEvent(sessionId, userId, 'compaction_result', {
          compacted: false, failed: true, message: '手动整理上下文当前不可用，请稍后重试',
        });
        return;
      }
      // signal 幂等（Set 语义）：重复点击不会叠加多次压缩。
      this.deps.compactionSignalBus.signal(sessionId);
      await this.sendSessionEvent(sessionId, userId, 'compaction_queued', {
        queued: true, message: '已排队，将在本轮工具结束后整理上下文',
      });
      return;
    }

    // 空闲路径：与占坑之间不留 await，claim 全程持有。
    this.executionClaims.add(sessionId);
    const executionId = `manual_compact_${Date.now()}`;
    let listener: WsStreamingEventListener | null = null;
    try {
      listener = new WsStreamingEventListener(
        {
          registry: this.deps.registry, activityService: this.deps.activityService,
          activityHeartbeat: this.deps.activityHeartbeat, sessionTodoMapper: this.deps.sessionTodoMapper,
          sessionService: this.deps.sessionService,
        },
        sessionId, userId, executionId, false,
        (typeof this.deps.sessionService.findSession === 'function'
          ? await this.deps.sessionService.findSession(sessionId)
          : await this.deps.sessionService.getSession(sessionId).catch(() => null))?.sharedWorkspaceId != null,
      );
      const compacted = await this.deps.harnessService.requestCompaction(sessionId, listener, userId);
      await this.sendSessionEvent(sessionId, userId, 'compaction_result', { compacted, executionId });
    } catch (e) {
      const message = e instanceof Error ? e.message : '手动整理上下文失败';
      // 同 signalBus 缺失分支：失败经压缩通道回传，不用通用 error，避免把维护动作失败误标整条会话 FAILED。
      await this.sendSessionEvent(sessionId, userId, 'compaction_result', {
        compacted: false, failed: true, message, executionId,
      });
    } finally {
      listener?.dispose();
      // 仅回收本次自行占的 claim；runningTasks/cancelFlags/registry 在途簿记未触碰，勿用 releaseExecutionBookkeeping。
      this.executionClaims.delete(sessionId);
      // 压缩期间会让 IM 通道让行：释放占位后接力消费平台排队消息（含 IM 队列），
      // 否则压缩窗口内入队的消息要等下一次执行收尾才被消费。
      void this.autoConsumeQueue(sessionId, userId);
    }
  }

  private async handleEnqueueMessage(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const data = root.data as Record<string, unknown> | undefined;
    if (!data || typeof data.content !== 'string') return;
    const images = Array.isArray(data.images) && data.images.length > 0 ? JSON.stringify(data.images) : null;
    await this.deps.messageQueueService.enqueue(sessionId, userId, data.content, images);
    await this.sendQueueUpdated(sessionId, userId);
  }

  private async handleInsertMessage(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const data = root.data as Record<string, unknown> | undefined;
    if (!data || data.queueId == null) return;
    const queueId = Number(data.queueId);
    this.submitQueuedImmediately(sessionId, userId, queueId, {
      reportTimeoutError: true,
      cancelReason: 'USER',
      rethrowSync: true,
    });
  }

  /**
   * 内部入口（V244）：哨兵插队纠偏。对队首的插队队列项执行「打断当前主执行并立即消费」，
   * 复用立即发送的边界与 30 秒等待窗口。同步完成抑制标记与异步提交；前置校验在任务内复核
   * signalInterrupt=1，失败/超时只记日志，消息保留在队首由队列后续消费。
   * 不做 requireOwnedSession：OpenRun 已校验会话归属，内部入口没有用户连接可发错误帧。
   */
  interruptQueued(sessionId: number, userId: number, queueId: number): void {
    this.submitQueuedImmediately(sessionId, userId, queueId, {
      requireSignalInterrupt: true,
      reportTimeoutError: false,
      cancelReason: 'SIGNAL',
      rethrowSync: false,
    });
  }

  /**
   * 提交「立即消费指定队列项」任务（V244 抽取）：必须同步完成 suppressAutoConsumeSend /
   * stopping 判断与标记（标记放到异步任务里，旧执行收尾可能先自动消费掉队首插队项），
   * 再异步提交 agentExecutor。同步抛错（线程池满）释放标记后按调用方口径上抛或只记日志。
   */
  private submitQueuedImmediately(
    sessionId: number,
    userId: number,
    queueId: number,
    opts: { requireSignalInterrupt?: boolean; reportTimeoutError: boolean; cancelReason: CancelReason; rethrowSync: boolean },
  ): void {
    if (this.suppressAutoConsumeSend.has(sessionId) || this.stopping.has(sessionId)) return;
    this.suppressAutoConsumeSend.add(sessionId);
    const release = () => {
      this.suppressAutoConsumeSend.delete(sessionId);
      this.cancelledInserts.delete(sessionId);
    };
    try {
      this.deps.agentExecutor(async () => {
        try {
          await this.runQueuedImmediately(sessionId, userId, queueId, opts);
        } catch (e) {
          console.error(`Queue insert failed for session ${sessionId}`, e);
        } finally {
          release();
        }
      });
    } catch (e) {
      release();
      if (opts.rethrowSync) throw e;
      console.warn(`队列插队提交失败, sessionId=${sessionId}, queueId=${queueId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 立即消费指定队列项（V244 抽取，WS insert_message 与哨兵 interruptQueued 共用）：
   * 预读校验 → 等待主执行交还（取消原因按调用方透传）→ 手动认领并消费。
   * requireSignalInterrupt 仅内部插队入口开启；用户立即发送消费的是普通队列行，不要求该标记。
   */
  private async runQueuedImmediately(
    sessionId: number,
    userId: number,
    queueId: number,
    opts: { requireSignalInterrupt?: boolean; reportTimeoutError: boolean; cancelReason: CancelReason },
  ): Promise<void> {
    let item = await this.deps.messageQueueService.getById(queueId);
    const requireInterrupt = opts.requireSignalInterrupt === true;
    if (!item || item.sessionId !== sessionId || item.status !== 'PENDING'
      || (requireInterrupt && (item.signalInterrupt ?? 0) !== 1)) {
      await this.sendQueueUpdated(sessionId, userId);
      return;
    }
    if (requireInterrupt) {
      // 后到的插队触发不能越过仍在队首的先前插队项（§5.3 到达顺序）：本次唤醒改为消费
      // 最早的插队行，本次触发的行留在插队带，等下一轮唤醒/自动消费按序取走。
      const pending = await this.deps.messageQueueService.listPending(sessionId);
      const earliest = pending.find((row) => (row.signalInterrupt ?? 0) === 1);
      if (earliest?.id != null && earliest.id !== queueId) item = earliest;
    }
    // 只有有效的指定项才打断主执行。不得取消子任务、推进 epoch 或清掉原队列。
    if (this.cancelledInserts.has(sessionId)) return;
    const released = await this.awaitExecutionRelease(sessionId, 30_000, opts.cancelReason);
    if (this.cancelledInserts.has(sessionId)) return;
    if (!released) {
      if (opts.reportTimeoutError) {
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '旧任务取消超时，消息仍保留在队列中' }));
      } else {
        console.warn(`队列插队打断等待超时，消息保留在队首, sessionId=${sessionId}, queueId=${queueId}`);
      }
      return;
    }
    await this.consumeQueued(sessionId, userId, item, true);
  }

  private async handleDeleteQueueMessage(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const data = root.data as Record<string, unknown> | undefined;
    if (!data || data.queueId == null) return;
    const queueId = Number(data.queueId);
    const item = await this.deps.messageQueueService.getById(queueId);
    if (!item || item.sessionId !== sessionId) return;
    const session = await this.deps.sessionService.getSession(sessionId);
    if (session.sharedWorkspaceId != null && item.userId !== userId) {
      const membership = await this.deps.sessionService.getSharedWorkspaceAccess?.()?.findMembership(session.sharedWorkspaceId, userId);
      if (membership?.role !== 'ADMIN') {
        this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '只能删除自己入队的消息' }));
        return;
      }
    } else if (session.sharedWorkspaceId == null && item.userId != null && item.userId !== userId) {
      return;
    }
    const pending = item.status == null || item.status === 'PENDING';
    const deleted = await this.deps.messageQueueService.delete(queueId);
    if (deleted !== false && pending && item.openCallLogId != null) {
      try {
        await this.deps.onOpenApiCallQueueSettled?.(item.openCallLogId, 'CANCELLED', null, null);
      } catch (e) {
        console.warn(`Failed to cancel open call log ${item.openCallLogId} after queue delete`, e);
      }
    }
    await this.sendQueueUpdated(sessionId, userId);
  }

  private async handleReorderQueueMessage(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const data = root.data as Record<string, unknown> | undefined;
    if (!data || data.queueId == null || data.targetIndex == null) return;
    const targetIndex = Number(data.targetIndex);
    if (!Number.isInteger(targetIndex) || targetIndex < 0) return;
    const item = await this.deps.messageQueueService.getById(Number(data.queueId));
    if (!item || item.sessionId !== sessionId) return;
    if (item.userId != null && item.userId !== userId) {
      this.deps.registry.send(userId, wsEvent('error', sessionId, { message: '只能调整自己入队的消息顺序' }));
      return;
    }
    try {
      await this.deps.messageQueueService.moveToIndex(Number(data.queueId), targetIndex);
    } finally {
      // 失败（如死锁重试耗尽）也推送一次队列刷新，保证前端状态与库内收敛；
      // 推送自身失败仅记日志，避免替换 reorder 的原始异常导致归因失真
      try {
        await this.sendQueueUpdated(sessionId, userId);
      } catch (e) {
        console.error(`Failed to push queue update after reorder for session ${sessionId}`, e);
      }
    }
  }

  /** 队列快照推送的唯一实现：完整列表 + 调度状态（经 `sendQueueUpdated` / `refreshQueue` 串行化）。 */
  private async pushQueueSnapshot(sessionId: number, userId: number): Promise<void> {
    const queue = await this.deps.messageQueueService.listPending(sessionId);
    const queueData: Array<Record<string, unknown>> = [];
    for (const item of queue) {
      const map: Record<string, unknown> = {
        id: String(item.id), sessionId: String(item.sessionId), content: item.content,
        sortOrder: item.sortOrder, createdAt: item.createdAt != null ? String(item.createdAt) : null,
        userId: item.userId ?? null,
        userName: null as string | null,
      };
      if (item.images) {
        try { map.images = JSON.parse(item.images); } catch { /* skip */ }
      }
      queueData.push(map);
    }
    const ids = [...new Set(queueData.map((row) => row.userId).filter((id): id is number => typeof id === 'number'))];
    if (ids.length > 0 && this.deps.userLookup != null) {
      try {
        const users = await this.deps.userLookup.findByIds(ids);
        const userMap = new Map(users.map((u) => [u.id, u]));
        for (const row of queueData) {
          if (typeof row.userId !== 'number') continue;
          const user = userMap.get(row.userId);
          row.userName = user?.displayName ?? user?.username ?? null;
        }
      } catch {
        // 显示名查询失败不阻断队列快照。
      }
    }
    await this.sendSessionEvent(sessionId, userId, 'queue_updated', {
      queue: queueData,
      // 与 inbound_queue_updated 同源：前端据此决定两组队列的「下一组」徽标。
      runningChannel: this.runningChannelResolver?.(sessionId) ?? null,
    });
    await this.broadcastDispatch(sessionId);
  }

  /**
   * 队列刷新串行链（技术方案 2026-12-15 §5）：同一会话的快照推送按发起顺序执行，
   * 保证「先发起、后完成」的旧快照不会覆盖新内容。链自身不吞异常，由调用方决定语义。
   */
  private queueRefreshChain(sessionId: number, push: () => Promise<void>): Promise<void> {
    const previous = this.queueRefreshChains.get(sessionId) ?? Promise.resolve();
    const chain = previous.then(push);
    const settled = chain.catch(() => undefined);
    this.queueRefreshChains.set(sessionId, settled);
    return chain.finally(() => {
      if (this.queueRefreshChains.get(sessionId) === settled) this.queueRefreshChains.delete(sessionId);
    });
  }

  /**
   * 本地队列刷新的统一入口：所有快照推送都经同一串行链（推送失败向上抛，由调用点决定是否补偿）。
   * 即使 ID 与排队条数没变也推送——哨兵合并只改正文，前端靠同 ID 覆盖更新。
   */
  private sendQueueUpdated(sessionId: number, userId: number): Promise<void> {
    return this.queueRefreshChain(sessionId, () => this.pushQueueSnapshot(sessionId, userId));
  }

  /**
   * 事务提交后的外部刷新入口（哨兵新增/合并）：串行 + 执行时重读最新队列；
   * 失败只记录会话与错误（不打印正文），不回滚已提交的触发。
   */
  async refreshQueue(sessionId: number, userId: number): Promise<void> {
    await this.queueRefreshChain(sessionId, () => this.pushQueueSnapshot(sessionId, userId)).catch((e) => {
      console.warn(`队列快照推送失败, sessionId=${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /**
   * 消费 message_queue 的排队消息（定时任务/Webhook/开放接口 busy 入队 / 插队）。
   *
   * `options.relayToIm`（默认 true）控制「message_queue 排空且会话空闲」时是否接力
   * 消费 IM 入站队列（飞书/钉钉）。IM 侧收尾接力进来的调用传 false，避免两条链
   * 互相无限传递；WS 收尾 / 崩溃恢复调用保持默认，让 IM 队列里的排队消息也被推进。
   */
  async autoConsumeQueue(sessionId: number, userId: number, options: { relayToIm?: boolean } = {}): Promise<void> {
    // 函数级重入保护：并发触发（WS 收尾 / IM 收尾接力 / 崩溃恢复）只放一个进入，
    // 避免两个调用在「listPending → 占位」窗口内都判定空闲、都出队造成双执行。
    // 被吞的调用不丢弃：打补跑标记，当前轮结束后按标记里的 relay 意图再跑一轮——
    // 否则「忙快照在等待推送/查询期间过期 + 跟进调用被吞」会让排队消息滞留到下一次执行收尾。
    if (this.autoConsumeDispatching.has(sessionId)) {
      const relayWanted = options.relayToIm !== false;
      this.autoConsumePendingRerun.set(
        sessionId,
        (this.autoConsumePendingRerun.get(sessionId) ?? false) || relayWanted,
      );
      return;
    }
    this.autoConsumeDispatching.add(sessionId);
    try {
      let relayToIm = options.relayToIm;
      for (let round = 0; ; round += 1) {
        this.autoConsumePendingRerun.delete(sessionId);
        await this.autoConsumeQueueInner(sessionId, userId, { relayToIm });
        const pendingRelay = this.autoConsumePendingRerun.get(sessionId);
        if (pendingRelay == null) break;
        if (round + 1 >= StreamingWsHandler.AUTO_CONSUME_MAX_RERUN_ROUNDS) {
          console.warn(`autoConsume 补跑达到轮数上限，放弃剩余补跑, sessionId=${sessionId}`);
          this.autoConsumePendingRerun.delete(sessionId);
          break;
        }
        relayToIm = pendingRelay;
      }
    } finally {
      this.autoConsumeDispatching.delete(sessionId);
      this.autoConsumePendingRerun.delete(sessionId);
    }
  }

  private async autoConsumeQueueInner(sessionId: number, userId: number, options: { relayToIm?: boolean }): Promise<void> {
    try {
      // 插队进行中（handleInsertMessage 已抑制自动消费）：整链静默——既不消费队列，
      // 也不接力 IM 队列，避免与插队流程抢跑（插队自身收尾会继续消费）。
      if (this.suppressAutoConsumeSend.has(sessionId)) return;
      const queue = await this.deps.messageQueueService.listPending(sessionId);
      // listPending 期间用户可能点了「立即发送」：抑制标记是在这次检查之后才加上的，
      // 必须重判，否则会把刚被插队清掉的本地队列看成「已排空」去拉飞书/钉钉下一条。
      if (this.suppressAutoConsumeSend.has(sessionId)) return;
      if (queue.length === 0) {
        // 平台队列排空且会话空闲：接力消费 IM 入站队列（飞书/钉钉 busy 入队的消息）。
        // 空队列分支不能跳过占位/相位复查——插队会先放掉旧执行的 claim，再另起一条。
        if (options.relayToIm !== false && await this.sessionIdleForImRelay(sessionId)) {
          this.relayToImQueues(sessionId);
        }
        return;
      }
      // 先查占用再出队：若会话仍被占用则原位保留队头，
      // 避免先 dequeue 再 enqueue 把队头消息搬到队尾破坏 FIFO
      if (this.executionClaims.has(sessionId) || this.runningTasks.has(sessionId)) {
        await this.sendQueueUpdated(sessionId, userId);
        return;
      }
      // 跨通道忙检查：IM（飞书/钉钉/微信）有执行在跑，等该执行收尾时接力，避免双跑。
      if (this.isExternalSessionBusy(sessionId)) {
        await this.sendQueueUpdated(sessionId, userId);
        return;
      }
      // DB phase 复查：phase 活跃说明已有执行（含 IM 通道）在跑——排队消息等执行收尾接力；
      // phase=FAILED 时遵守「失败不自动消费下一条」门禁（与 runExecution finally 同口径，
      // 压缩收尾等新入口一并通过这里兜底）。查询失败 / 会话已删按「等」保守处理；
      // 查询后的同步复检与占位在同一同步段，堵住并发窗口。
      let phaseBlocked = true;
      try {
        const session = await this.deps.sessionService.getSession(sessionId);
        phaseBlocked = this.isSessionActive(session.phase) || session.phase === 'FAILED';
      } catch { /* 查询失败 / 会话已删保守跳过，等下一次执行收尾接力 */ }
      if (phaseBlocked || this.hasCrossChannelBusy(sessionId)) {
        await this.sendQueueUpdated(sessionId, userId);
        return;
      }
      const missed = await this.consumeQueued(sessionId, userId, queue[0], false);
      // 队头竞争失败不取下一条。只有平台确已空、预约已归还时才允许 IM 接力。
      if (missed && options.relayToIm !== false
        && (!this.deps.dispatch || !(await this.deps.messageQueueService.listPending(sessionId)).length)
        && await this.sessionIdleForImRelay(sessionId)) this.relayToImQueues(sessionId);
    } catch (e) {
      // 查询失败不放行，也不能清掉并发发送刚取得的 claim。
      console.error(`Failed to auto-consume queue for session ${sessionId}`, e);
    }
  }

  /** 同一条队列消息从预约到提交只占一次执行权；返回 true 表示队头已变动。 */
  private async consumeQueued(sessionId: number, userId: number, selected: MessageQueueItem, manual: boolean): Promise<boolean> {
    const startedAt = Date.now();
    const queue = this.deps.messageQueueService;
    this.executionClaims.add(sessionId);
    let runId: string | undefined;
    let handedOff = false;
    let removed: MessageQueueItem | null = null;
    let savedMessageId: number | null = null;
    const rollback = async () => {
      if (!removed) return;
      this.queueSettlements.delete(sessionId);
      if (runId == null && savedMessageId != null) {
        try {
          await this.deps.sessionService.deleteMessageById(sessionId, savedMessageId);
        } catch (e) {
          console.error(`Failed to delete orphan auto-saved message ${savedMessageId} for session ${sessionId}`, e);
        }
      }
      if (runId != null && removed.id != null) {
        await queue.restore(sessionId, removed.id, runId);
      } else {
        const args = settlementToEnqueueArgs(queueSettlementOf(removed));
        // 回补直接带回取出的正文、哨兵 ID、单条时间与插队标记：不重新合并、不重算触发（技术方案 §4.2 / V244）。
        await queue.enqueueHead(sessionId, removed.userId ?? userId, removed.content ?? '', removed.images ?? null,
          args.scheduledTaskId, args.source, args.openTriggerId, args.openCallLogId,
          removed.signalWatcherId ?? null, removed.signalSingleTriggeredAt ?? null, removed.signalInterrupt ?? 0);
      }
      await this.sendQueueUpdated(sessionId, userId);
    };
    try {
      const reserved = await this.reserveDispatch(sessionId, manual ? 'MANUAL_PROMOTE' : 'AUTO_DRAIN');
      if (reserved === null) {
        await this.sendQueueUpdated(sessionId, userId);
        return false;
      }
      runId = reserved;
      if (this.stopping.has(sessionId) || this.cancelledInserts.has(sessionId)
        || (!manual && this.suppressAutoConsumeSend.has(sessionId)) || this.isExternalSessionBusy(sessionId)) return false;
      if (manual) {
        // 预读只用于判断能否发起操作；真正消费的正文必须来自锁内最新行（技术方案 2026-12-15 §4.2）：
        // 预读与认领之间可能有哨兵追加提交，用旧快照会漏掉新段。
        const latest = await queue.getById(selected.id!);
        if (!latest || latest.sessionId !== sessionId || latest.status !== 'PENDING'
          || this.cancelledInserts.has(sessionId)) {
          await this.sendQueueUpdated(sessionId, userId);
          return false;
        }
        const taken = await queue.takeById(sessionId, selected.id!, runId);
        if (taken == null) {
          await this.sendQueueUpdated(sessionId, userId);
          return false;
        }
        removed = taken;
      } else {
        removed = runId != null ? await queue.dequeue(sessionId, { runId, headId: selected.id! }) : await queue.dequeue(sessionId);
        if (!removed) return true;
      }
      const head = removed;
      const content = head.content ?? '';
      let imageList: string[] = [];
      if (head.images) {
        try { imageList = JSON.parse(head.images) as string[]; } catch { /* ignore */ }
      }
      const headSettlement = queueSettlementOf(head);
      {
        // 预算阻断也通过统一回滚路径归还原项。
        if (this.deps.budgetGate != null) {
          const session = await this.deps.sessionService.getSession(sessionId);
          if (this.isBudgetCheckable(session.sessionType)) {
            const actorId = head.userId ?? userId;
            const budgetBlock = await this.deps.budgetGate.checkAdmission({ userId: actorId, agentId: session.agentId ?? null });
            if (budgetBlock) {
              await this.deps.budgetGate.noticeQueueBlocked(budgetBlock, actorId).catch((e) => {
                console.warn(`Failed to record budget queue-blocked notice for session ${sessionId}: ${(e as Error).message}`);
              });
              await this.sendSessionEvent(sessionId, actorId, 'error', budgetRejection(budgetBlock));
              return false;
            }
          }
        }
        // 定时任务/触发器 busy 入队来源：执行终态后按绑定回写（lastExecutionStatus / 失败计数）
        if (headSettlement != null) {
          await this.adoptQueueSettlement(sessionId, headSettlement);
        }
        // 无人值守排队消息（定时任务/OpenAPI/Webhook/Signal）在真正执行前按入队用户应用偏好。
        // 不能在 executeTask/OpenRun 入队时写：等待期间其它消息可能覆盖 session.model_id。
        if (this.deps.userAgentModelService != null && (head.scheduledTaskId != null || head.sourceType != null)) {
          try {
            const queuedSession = await this.deps.sessionService.getSession(sessionId);
            const preferenceModelId = await this.deps.userAgentModelService.resolveForUser(
              head.userId ?? queuedSession.userId ?? null,
              queuedSession.agentId,
            );
            if (preferenceModelId != null && queuedSession.modelId !== preferenceModelId) {
              await this.deps.sessionService.updateModelId(sessionId, preferenceModelId);
            }
          } catch (error) {
            // 偏好只是辅助信息，读取/写回失败都不应阻断队列消费。
            console.warn(`WS 队列应用用户模型偏好失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!manual) await this.sendQueueUpdated(sessionId, userId);
        const messageContent: unknown = imageList.length === 0 ? content : contentParts(content, imageList);
        const savedMessage = runId != null
          ? await queue.saveClaimedMessage(sessionId, head.id!, runId, messageContent)
          : await this.deps.sessionService.saveMessage(sessionId, 'USER', messageContent, null, null, null, 0, null, null, head.userId ?? userId);
        savedMessageId = savedMessage.id ?? null;
        if (manual) await this.sendQueueUpdated(sessionId, userId);
        if (headSettlement != null) headSettlement.messageId = savedMessage.id ?? null;
        // 归还前不能向前端宣布已消费，否则同一队列项重试后会多显示一条 USER。
        const notifyConsumed = async () => {
          this.deps.titleService.scheduleForFirstUserMessage(sessionId, savedMessage.id, messageContent);
          const consumedSenderId = head.userId ?? userId;
          const consumed: Record<string, unknown> = {
            messageId: String(savedMessage.id),
            content,
            senderUserId: consumedSenderId,
            sender: await this.senderOf(consumedSenderId),
          };
          if (imageList.length > 0) consumed.images = imageList;
          await this.sendSessionEvent(sessionId, userId, 'queue_message_consumed', consumed);
        };
        if (runId == null) await notifyConsumed();
        const actorId = head.userId ?? userId;
        const send = () => this.handleSendMessage(undefined, actorId, {
          sessionId, data: { content, eventId: randomUUID(), images: imageList },
        }, !manual, { startedAt, runId, rollback, notifyConsumed });
        if (manual) {
          handedOff = true;
          await send();
        } else {
          this.deps.agentExecutor(async () => {
            await new Promise((r) => setTimeout(r, 500));
            await send();
          });
          handedOff = true;
        }
        return false;
      }
    } finally {
      if (!handedOff) {
        try {
          await rollback();
        } finally {
          this.executionClaims.delete(sessionId);
          if (runId != null) await this.finishDispatch(sessionId, runId, 'RELEASED');
        }
      }
    }
  }

  /** 预算准入只查主会话：子代理/边路跟随父会话准入结论，不单独检查（技术方案 §5.7）。 */
  private isBudgetCheckable(sessionType: string | null | undefined): boolean {
    return sessionType !== 'SUBAGENT' && sessionType !== 'SIDE_TASK';
  }

  private async handleSkillSyncDone(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    const success = root.success !== false;
    const error = typeof root.error === 'string' ? root.error : null;
    const reportSyncId = typeof root.syncId === 'string' ? root.syncId : null;
    const localSkillsDir = normalizeReportedLocalSkillsDir(root.localSkillsDir);
    const durationMs = typeof root.durationMs === 'number' && Number.isFinite(root.durationMs) ? root.durationMs : null;
    const stage = typeof root.stage === 'string' && root.stage.trim() !== '' ? root.stage.trim() : null;
    console.info(`Received skill_sync_done from userId=${userId}, sessionId=${sessionId}, success=${success}, syncId=${reportSyncId ?? ''}, localSkillsDir=${localSkillsDir ?? ''}, durationMs=${durationMs ?? ''}, stage=${stage ?? ''}`);
    if (sessionId == null) return;
    const owned = await this.requireOwnedSession(userId, sessionId);
    if (!owned) return;
    // 执行端实际技能目录（桌面带 hostKey、mao-agent 走 agent-cli）：提示词据此拼 SKILL.md。
    // 同步成功且值变化才落库；旧客户端不报时保留上次值，不清空。落库失败不阻断同步放行（只是提示词少一条路径）。
    if (success && localSkillsDir != null && owned.localSkillsDir !== localSkillsDir) {
      try {
        await this.deps.sessionService.updateLocalSkillsDir(sessionId, localSkillsDir);
      } catch (e) {
        console.warn(`Failed to persist local skills dir for session=${sessionId}: ${(e as Error).message}`);
      }
    }
    const pending = this.pendingSkillSyncs.get(sessionId);
    // L-8：按 syncId 匹配轮次——迟到的旧轮次信号不得放行新一轮技能同步（MCP 侧已用 syncId，技能侧对齐）
    if (pending && reportSyncId != null && reportSyncId === pending.syncId) {
      if (success) pending.resolve();
      else pending.reject(new Error(error && error.trim() !== '' ? error : 'Skill sync failed on client'));
    } else if (pending && reportSyncId == null) {
      // 无法判定属于哪一轮同步，但客户端确实回过信号：立即以真实原因结束本轮，
      // 否则会空等到 60s 超时并报出误导性的「超时」（真实原因是客户端版本过旧）。
      pending.reject(new Error('客户端未回带技能同步标识 syncId，请升级桌面端或 mao-agent 后重试'));
    } else if (success && reportSyncId != null && reportSyncId !== pending?.syncId) {
      // 迟到的成功回执（超时后才到 / 旧轮次）：可检索记录，作为 60 秒阈值调整依据；不放行已失败会话。
      console.warn(`Late skill_sync_done success for session=${sessionId}, syncId=${reportSyncId}, durationMs=${durationMs ?? ''} (no matching pending sync)`);
    } else {
      console.warn(`No pending skill sync for session=${sessionId}, syncId=${reportSyncId ?? ''}, success=${success}`);
    }
  }

  /**
   * 会话 shell 环境包按需拉取（技术方案 2026-12-04）：桌面内嵌终端没有工具调用可搭载，
   * 开终端前主动要一次。应答 `shell_env_result` 回给**发起连接**（requestId 配对）。
   * 与 tool_execute 同源同口径，失败回空包让客户端退回本机环境，不阻断开终端。
   */
  private async handleShellEnvRequest(
    session: WsSocket,
    userId: number,
    root: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof root.requestId === 'string' ? root.requestId : '';
    if (!requestId) return;
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
      this.deps.registry.send(userId, wsEvent('shell_env_result', null, { requestId, error: '会话 id 无效' }));
      return;
    }
    const owned = await this.requireOwnedSession(userId, sessionId);
    if (!owned) return;
    let env: unknown | null = null;
    if (this.deps.sessionShellEnvOf) {
      try {
        env = await this.deps.sessionShellEnvOf({
          userId,
          sessionId,
          workspace: owned.workspace ?? null,
          taskName: owned.title ?? null,
        });
      } catch (e) {
        void e;
      }
    }
    this.deps.registry.sendToConnection(session,
      wsEvent('shell_env_result', sessionId, env != null ? { requestId, env } : { requestId, error: '环境包构建失败' }));
  }

  private async handleMcpToolsReport(userId: number, root: Record<string, unknown>): Promise<void> {
    const sessionId = this.getLong(root, 'sessionId');
    if (sessionId == null) return;
    if (!(await this.requireOwnedSession(userId, sessionId))) return;
    const pending = this.pendingMcpSyncs.get(sessionId);
    const reportSyncId = typeof root.syncId === 'string' ? root.syncId : null;
    if (!pending) return;
    if (reportSyncId == null || reportSyncId !== pending.syncId) return;
    const tools: McpToolRef[] = [];
    const connectionErrors: McpConnectionError[] = [];
    const servers = root.servers;
    if (Array.isArray(servers)) {
      for (const serverNode of servers as Array<Record<string, unknown>>) {
        const connected = serverNode.connected !== false;
        const name = typeof serverNode.name === 'string' ? serverNode.name : null;
        if (!name) continue;
        const serverId = this.deps.mcpSyncService.resolveServerIdByName(name);
        if (!connected) {
          // 失败名单必须显式收集：工作集要把它标注为「当前不可用」，
          // 静默丢弃会让服务端对着一份「少了一台 server」的清单猜原因。
          const reason = typeof serverNode.error === 'string' && serverNode.error.trim() !== ''
            ? serverNode.error
            : '连接失败';
          connectionErrors.push({ serverId, serverName: name, reason });
          continue;
        }
        const toolArray = serverNode.tools;
        if (!Array.isArray(toolArray)) continue;
        for (const toolNode of toolArray as Array<Record<string, unknown>>) {
          const toolName = typeof toolNode.name === 'string' ? toolNode.name : null;
          if (!toolName) continue;
          tools.push({
            serverId: serverId ?? 0,
            serverName: name,
            toolName,
            description: typeof toolNode.description === 'string' ? toolNode.description : '',
            inputSchema: (toolNode.schema as Record<string, unknown> | undefined)
              ?? (toolNode.inputSchema as Record<string, unknown> | undefined)
              ?? {},
            annotations: (toolNode.annotations as { readOnlyHint?: boolean } | null | undefined) ?? null,
          });
        }
      }
    }
    this.deps.mcpSyncService.recordReport(sessionId, tools, connectionErrors);
    const current = this.pendingMcpSyncs.get(sessionId);
    if (current && current.syncId === reportSyncId) current.resolve();
  }

  /** 成功返回 null；失败返回具体原因（同时用于终态失败原因与前端 error 文案）。 */
  private async syncSkillsToClient(userId: number, sessionId: number, session: Session, agent: Agent): Promise<string | null> {
    if (!this.deps.registry.hasLocalClientConnection(userId)) {
      console.warn(`Skip skill sync for session ${sessionId}: no local client connected`);
      return '没有可执行本机工具的客户端连接（桌面端 / mao-agent 未连接）';
    }
    const syncUrl = `/v1/skills/sync-package?sessionId=${sessionId}`;
    const removed = await this.deps.skillSyncService.getRemovedSkillNames(agent, userId, sessionId);
    console.info(`Syncing skills to client for session=${sessionId}, userId=${userId}, syncUrl=${syncUrl}, workspace=${session.workspace ?? ''}, removed=${JSON.stringify(removed)}`);
    const syncId = randomUUID();
    const skillSyncEvent = wsEvent('skill_sync_required', sessionId, {
      syncUrl, removed, workspace: session.workspace ?? '', syncId,
    });
    // 绑定值以 registry（认领/登记的最新值）为准，session 快照兜底：惰性认领过的会话
    // 入参 session 可能还是旧 NULL，直接按快照判断会误走广播。
    const targetDeviceId = (await this.deps.localToolSessionRegistry.resolveTarget(sessionId))?.deviceId
      ?? session.targetDeviceId ?? null;
    const dispatchedAt = Date.now();
    this.deps.skillSyncService.recordLocalSyncDispatched(sessionId, dispatchedAt);
    const done = new Promise<void>((resolve, reject) => {
      this.pendingSkillSyncs.set(sessionId, { syncId, userId, deviceId: targetDeviceId, event: skillSyncEvent, dispatchedAt, resolve, reject });
    });
    // 本地执行端广播：只按 deviceId 定向会把「同机另一个本地客户端」排除在外，
    // 而桌面端与 mao-agent 虽然共用 ~/.mao/agent-cli/device.json 拿到同一个 deviceId，
    // 但它们是两条独立 WS 连接——mao-agent 退出后它的连接可能仍在（半死状态：活着但
    // LocalExecutor 没有该会话上下文，收到请求也不回报）。只按 deviceExecutors 里那一条
    // 投递就会空等到超时，因此同 deviceId 的存活连接全部纳入，桌面端可直接接手。
    let delivery: WsDeliveryResult = { targetCount: 0, successCount: 0, failureCount: 0 };
    if (targetDeviceId != null && targetDeviceId !== '') {
      delivery = this.deps.registry.sendToDeviceFamily(userId, targetDeviceId, skillSyncEvent);
    } else {
      // 未绑定设备的旧会话：退回用户级广播（改造前行为）。同步直发不走增量队列，
      // 才能像定向路径一样拿到投递结果判空（异步队列的 send 异常会被吞成假成功空等 60s）。
      delivery = this.deps.registry.sendToLocalClients(userId, skillSyncEvent);
    }
    if (delivery.targetCount === 0 || delivery.successCount === 0) {
      // 没有可投递的 local 连接、或所有目标 send 都抛错（半开/失效连接）：
      // 不等 60s，直接把真实原因返回给会话失败路径。
      this.pendingSkillSyncs.delete(sessionId);
      return '没有可用的本地执行端连接（桌面端 / mao-agent 未连接或已掉线）';
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        done,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('客户端 60 秒内未回报技能同步结果')), 60_000);
        }),
      ]);
      return null;
    } catch (e) {
      const message = errorText(e);
      console.warn(`Skill sync failed for session ${sessionId}: ${message}`);
      return message;
    } finally {
      if (timer) clearTimeout(timer);
      this.pendingSkillSyncs.delete(sessionId);
    }
  }

  private async syncMcpServersToClient(userId: number, sessionId: number, _session: Session, agent: Agent): Promise<void> {
    try {
      const servers = await this.deps.mcpSyncService.loadAgentServers(agent, userId);
      if (servers.length === 0) {
        this.deps.mcpSyncService.clearLocalSession(sessionId);
        return;
      }
      if (!this.deps.registry.hasLocalClientConnection(userId)) {
        this.deps.mcpSyncService.clearLocalSession(sessionId);
        return;
      }
      const payload = this.deps.mcpSyncService.buildSyncPayload(servers);
      const syncId = randomUUID();
      payload.syncId = syncId;
      const done = new Promise<void>((resolve, reject) => {
        this.pendingMcpSyncs.set(sessionId, { syncId, resolve, reject });
      });
      const mcpSyncEvent = wsEvent('mcp_sync_required', sessionId, {
        ...payload,
        // 与技能同步同口径：带上会话工作区。信任根外的 daemon 只在看见这个字段时保持静默，
        // 缺省会被当成信任根内并回包，失败回包会按 syncId 抢先判负整轮。
        workspace: _session.workspace ?? '',
      });
      const targetDeviceId = (await this.deps.localToolSessionRegistry.resolveTarget(sessionId))?.deviceId
        ?? _session.targetDeviceId ?? null;
      // 与技能同步同口径：同 deviceId 的存活连接全部纳入（桌面端 / mao-agent 虽共用
      // device.json 拿到同一 deviceId，但是两条独立连接，其中一条可能是半死空壳）。
      let delivery: WsDeliveryResult = { targetCount: 0, successCount: 0, failureCount: 0 };
      if (targetDeviceId != null && targetDeviceId !== '') {
        delivery = this.deps.registry.sendToDeviceFamily(userId, targetDeviceId, mcpSyncEvent);
      } else {
        this.deps.registry.sendToLocalClients(userId, mcpSyncEvent);
        delivery = { targetCount: 1, successCount: 1, failureCount: 0 };
      }
      if (delivery.targetCount === 0) {
        // 没有可投递的 local 连接：不等超时，直接走降级（清空本会话本地 MCP 快照）。
        this.deps.mcpSyncService.clearLocalSession(sessionId);
        return;
      }
      await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), this.mcpSyncTimeoutSeconds * 1000)),
      ]);
    } catch {
      this.deps.mcpSyncService.clearLocalSession(sessionId);
    } finally {
      this.pendingMcpSyncs.delete(sessionId);
    }
  }

  private releaseSessionExecutionResources(sessionId: number): void {
    this.deps.shellSessionManager.closeByConversation(sessionId);
    this.deps.localToolSessionRegistry.failAllForSession(sessionId);
    this.deps.askUserQuestionsRegistry.failAllForSession(sessionId);
    this.deps.localSkillRegistry.clear(sessionId);
    this.deps.localAgentsMdRegistry.clear(sessionId);
    // CLOUD MCP 快照是会话级记忆：连接每次执行结束都会断（mcpClientManager），
    // 但快照必须跨执行存活，否则同一会话下一轮某 server 连接失败时无法沿用上次
    // 成功的工具集（技术方案 §4.5）。快照只在会话删除路径回收。
    this.deps.mcpSyncService.clearLocalSession(sessionId);
    this.deps.mcpClientManager.closeSession(sessionId);
  }

  private abortRunningExecution(sessionId: number, reason: CancelReason = 'USER'): void {
    this.cancelFlags.get(sessionId)?.set(true);
    // USER 原因（技术方案 2026-12-19 §3.2.1-4）：取消占位文案写「已被用户主动停止」；
    // 信号哨兵插队传 SIGNAL（V244），走通用中断文案，不谎称用户主动停止。
    this.deps.agentLoop.requestCancel(sessionId, reason);
    this.deps.shellSessionManager.closeByConversation(sessionId);
    this.deps.localToolSessionRegistry.failAllForSession(sessionId);
    const skillSync = this.pendingSkillSyncs.get(sessionId);
    if (skillSync) skillSync.reject(new Error('会话已被取消'));
    const mcpSync = this.pendingMcpSyncs.get(sessionId);
    if (mcpSync) mcpSync.reject(new Error('会话已被取消'));
    this.deps.askUserQuestionsRegistry.failAllForSession(sessionId);
  }

  /**
   * 回收会话在 WS handler 内存中的执行簿记。
   *
   * 正常路径由执行体自己的 finally 负责；但取消路径只改 DB phase，若执行体因 LLM 流卡死
   * 等原因走不到 finally，这些字段就永久残留，此后该会话的所有发送/重试都会被
   * `session_already_running` 拒绝（只能重启服务恢复）。取消与陈旧占位自愈都必须走这里。
   *
   * `runningTasks` 只在 future 确实是当前记录到的那一个时才摘除：并发执行被后来的
   * 提交替换时，旧执行体的 finally 不能把新执行的 future 一起删掉。
   */
  private releaseExecutionBookkeeping(
    sessionId: number,
    options: { future?: unknown } = {},
  ): void {
    if (options.future === undefined || this.runningTasks.get(sessionId) === options.future) {
      this.runningTasks.delete(sessionId);
    }
    this.runningExecutionIds.delete(sessionId);
    this.executionClaims.delete(sessionId);
    this.cancelFlags.delete(sessionId);
    this.pendingCancels.delete(sessionId);
    this.deps.agentLoop.removeCancelFlag(sessionId);
  }

  /**
   * 判定 executionClaims 是否为陈旧占位：取消标志已置位。
   *
   * 用户点「停止」后 abortRunningExecution 会置位 cancel flag。正常执行体随后会靠自己的
   * finally 回收簿记；若它因 LLM 流卡死等原因走不到 finally，claim/future 就永久残留，
   * 此后该会话的发送与重试全被 `session_already_running` 拒绝（只能重启服务恢复）。
   *
   * 此时 claim 已不再对应任何合法执行，应自愈回收而非拒绝用户。反过来，执行中的会话
   * 没有取消标志，判定为 false，重试照常被拒绝——DB phase 不作为判据：它由执行体自己写，
   * 在途执行的 RUNNING 与已取消的 CANCELLED 都可能出现在这个位置。
   */
  private hasStaleExecutionClaim(sessionId: number): boolean {
    if (this.deps.dispatch || !this.executionClaims.has(sessionId)) return false;
    return this.cancelFlags.get(sessionId)?.get() === true;
  }

  private async abortSubagentChildren(parentSessionId: number): Promise<void> {
    try {
      await this.deps.backgroundSubagentManager?.cancelAllForParent(parentSessionId);
      const children = await this.deps.sessionService.listSubagentSessions(parentSessionId);
      for (const child of children) {
        if (child.id == null) continue;
        this.cancelFlags.get(child.id)?.set(true);
        this.deps.agentLoop.requestCancel(child.id);
        this.deps.shellSessionManager.closeByConversation(child.id);
        this.deps.localToolSessionRegistry.failAllForSession(child.id);
        this.deps.askUserQuestionsRegistry.failAllForSession(child.id);
      }
    } catch { /* ignore */ }
  }

  private isSessionActive(phase: string | null | undefined): boolean {
    return isActivePhase(phase);
  }

  /**
   * 会话当前在途执行的 executionId。
   * runningExecutionIds 只登记本 handler 提交的执行；崩溃恢复 / 通道入站的执行登记在
   * registry（WsStreamingEventListener 构造时写入）。所有对外帧都必须取到恢复执行的新
   * executionId，否则重连客户端无法把陈旧的 activeExecutionId 换掉，恢复执行的流式帧
   * 会被前端 isStaleExecution 当陈旧帧全部丢弃（表现为进度永久卡住）。
   */
  private currentExecutionId(sessionId: number): string | undefined {
    return this.runningExecutionIds.get(sessionId) ?? this.deps.registry.getSessionExecution?.(sessionId);
  }

  private isTerminalPhase(phase: string | null | undefined): boolean {
    return phase === 'COMPLETED' || phase === 'FAILED' || phase === 'CANCELLED';
  }

  private sendSessionAlreadyRunning(userId: number, sessionId: number): void {
    const data: Record<string, unknown> = { code: 'session_already_running', message: '该任务仍在运行，请先停止当前执行后再继续' };
    const executionId = this.currentExecutionId(sessionId);
    if (executionId) data.executionId = executionId;
    this.deps.registry.send(userId, wsEvent('session_already_running', sessionId, data));
  }

  private async awaitExecutionRelease(
    sessionId: number, timeoutMillis: number, reason: CancelReason = 'USER',
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMillis;
    // 唤醒先占 DB 槽，稍后才注册 flag；flag 注销也早于释放事务提交。
    // 取消一次，之后只等实际交还；不能把自己的插队抑制标志算作在途执行。
    let interrupted = false;
    while (Date.now() < deadline && !this.cancelledInserts.has(sessionId)) {
      if (!interrupted) {
        if (this.cancelFlags.has(sessionId) || this.deps.agentLoop.getCancelFlag?.(sessionId) || this.isExternalSessionBusy(sessionId)) {
          this.abortRunningExecution(sessionId, reason);
          interrupted = true;
        } else if (this.executionClaims.has(sessionId)) {
          this.pendingCancels.set(sessionId, Date.now());
          interrupted = true;
        }
      }
      const reserved = await this.deps.dispatch?.isReserved(sessionId);
      if (!reserved && !this.executionClaims.has(sessionId) && !this.runningTasks.has(sessionId)
        && !this.finishingDispatch.has(sessionId) && !this.isExternalSessionBusy(sessionId)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  /**
   * 收尾任务为 COMPLETED；返回实际生效的终态：
   * 会话已被并发取消（phase=CANCELLED）时返回 'CANCELLED'，供调用方（finally 消费门禁）准确判定。
   */
  private async finishCompletedSession(
    sessionId: number, userId: number, executionId: string, source: TaskNotifySource | null = null,
  ): Promise<'COMPLETED' | 'CANCELLED'> {
    const session = await this.deps.sessionService.getSession(sessionId);
    if (session?.phase === 'CANCELLED') return 'CANCELLED';
    if (source != null) {
      await this.deps.taskTerminalService.finishExecution(sessionId, userId, 'COMPLETED', executionId, undefined, source);
    } else {
      await this.deps.taskTerminalService.finishExecution(sessionId, userId, 'COMPLETED', executionId);
    }
    return 'COMPLETED';
  }

  /**
   * 收尾任务为 FAILED；返回实际生效的终态：
   * 会话已被并发取消（phase=CANCELLED）时返回 'CANCELLED'（此时队列消费不受阻）。
   */
  private async finishFailedSession(
    sessionId: number, userId: number, executionId: string, reason: string, source: TaskNotifySource | null = null,
  ): Promise<'FAILED' | 'CANCELLED'> {
    const session = await this.deps.sessionService.getSession(sessionId);
    if (session.phase === 'CANCELLED') return 'CANCELLED';
    if (source != null) {
      await this.deps.taskTerminalService.finishExecution(sessionId, userId, 'FAILED', executionId, reason, source);
    } else {
      await this.deps.taskTerminalService.finishExecution(sessionId, userId, 'FAILED', executionId, reason);
    }
    return 'FAILED';
  }

  /** 排空已把会话标成 RESUMING。取消标记只停循环，调度按释放处理。 */
  private isDeployResuming(sessionId: number): Promise<boolean> {
    return isDeployResumingPhase(
      async (id) => (await this.deps.sessionService.getSession(id))?.phase,
      sessionId,
    );
  }

  private async finishCancelledSession(
    sessionId: number, userId: number, executionId: string, _source: TaskNotifySource | null = null,
  ): Promise<'CANCELLED'> {
    const session = await this.deps.sessionService.getSession(sessionId);
    if (this.isTerminalPhase(session.phase)) return 'CANCELLED';
    await this.deps.sessionService.cleanupIncompleteTail(sessionId);
    // CANCELLED 不写收件箱，notifySource 对本终态无意义：保持 5 参调用，
    // 不因签名扩展给这一路塞无意义的 SCHEDULED
    await this.deps.taskTerminalService.finishExecution(sessionId, userId, 'CANCELLED', executionId);
    return 'CANCELLED';
  }

  private async resolveSessionModel(session: Session): Promise<LlmModel | null> {
    if (session.modelId != null) return this.deps.llmModelMapper.selectById(session.modelId);
    return this.deps.llmModelMapper.selectDefault();
  }

  private async resolveSupportsVision(session: Session): Promise<boolean> {
    const model = await this.resolveSessionModel(session);
    return model != null && model.supportsVision === 1;
  }

  private getLong(root: Record<string, unknown>, field: string): number | null {
    const v = root[field];
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  private parseLocalSkills(node: unknown): LocalSkillRef[] {
    if (!Array.isArray(node)) return [];
    const result: LocalSkillRef[] = [];
    for (const item of node as Array<Record<string, unknown>>) {
      if (!item || typeof item.name !== 'string' || typeof item.folderName !== 'string') continue;
      result.push({ name: item.name, folderName: item.folderName, description: typeof item.description === 'string' ? item.description : '' });
    }
    return result;
  }

  private canEditUserMessage(session: Session, message: Message, userId: number): boolean {
    if (message.senderUserId != null) return message.senderUserId === userId;
    return session.userId === userId;
  }

  private async senderOf(userId: number): Promise<{ id: number; displayName: string | null; avatarUrl: string | null }> {
    let displayName: string | null = null;
    let avatarUrl: string | null = null;
    if (this.deps.userLookup != null) {
      try {
        const users = await this.deps.userLookup.findByIds([userId]);
        const user = users.find((item) => item.id === userId) ?? users[0];
        displayName = user?.displayName ?? user?.username ?? null;
        avatarUrl = user?.avatarUrl ?? null;
      } catch {
        // 显示名查询失败不阻断消息广播。
      }
    }
    return { id: userId, displayName, avatarUrl };
  }

  private async sendSessionEvent(sessionId: number, fallbackUserId: number, type: string, data: Record<string, unknown>): Promise<void> {
    let session: Session | null = null;
    try {
      session = typeof this.deps.sessionService.findSession === 'function'
        ? await this.deps.sessionService.findSession(sessionId)
        : await this.deps.sessionService.getSession(sessionId);
    } catch {
      session = null;
    }
    sendToSessionAudienceCompat(
      this.deps.registry,
      sessionId,
      fallbackUserId,
      wsEvent(type, sessionId, data),
      session?.sharedWorkspaceId != null,
    );
  }

  private async resolveOwnedSession(userId: number, sessionId: number): Promise<{ session: Session } | { error: string }> {
    let session: Session;
    try {
      session = await this.deps.sessionService.getSession(sessionId);
    } catch {
      return { error: '会话不存在' };
    }
    try {
      if (typeof this.deps.sessionService.requireAccessibleSession === 'function') {
        await this.deps.sessionService.requireAccessibleSession(sessionId, userId);
      } else if (session.userId !== userId) {
        throw new Error('无权操作该会话');
      }
    } catch {
      return { error: '无权操作该会话' };
    }
    return { session };
  }

  private async requireOwnedSession(userId: number, sessionId: number): Promise<Session | null> {
    const result = await this.resolveOwnedSession(userId, sessionId);
    if ('error' in result) {
      this.deps.registry.send(userId, wsEvent('error', sessionId, { message: result.error }));
      return null;
    }
    return result.session;
  }

  /** 与 requireOwnedSession 同口径，但会话不存在时静默（browser_live_stop 删除后兜底帧专用）。 */
  private async requireOwnedSessionForLiveStop(userId: number, sessionId: number): Promise<Session | null> {
    try {
      return await this.requireOwnedSession(userId, sessionId);
    } catch {
      return null;
    }
  }

  private async handleAuthRefresh(session: WsSocket, root: Record<string, unknown>): Promise<void> {
    const { requestId, token } = root;
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256
      || typeof token !== 'string' || !token) {
      this.deps.registry.closeConnection(session, 'Invalid auth refresh');
      return;
    }
    const previous = this.deps.registry.getRefreshResult(session, requestId);
    if (previous !== undefined) {
      this.deps.registry.sendToConnection(session, { type: 'auth_refreshed', requestId, expiresAt: previous });
      return;
    }
    const metadata = this.deps.jwtService.getAccessTokenMetadata(token);
    if (!metadata || this.deps.jwtService.getTokenType(token) !== 'access') {
      this.deps.registry.closeConnection(session, 'Invalid auth refresh');
      return;
    }
    // 连接内换发的新 token 同样要过账号状态（BUG-C3）：停用后不得借续期留在流上
    if (this.deps.accountStatusChecker != null && !(await this.deps.accountStatusChecker(metadata.userId))) {
      this.deps.registry.closeConnection(session, 'Account disabled');
      return;
    }
    if (!this.deps.registry.refreshAuthentication(session, requestId, metadata)) {
      this.deps.registry.closeConnection(session, 'Invalid auth refresh');
      return;
    }
    this.deps.registry.sendToConnection(session, { type: 'auth_refreshed', requestId, expiresAt: metadata.expiresAt });
  }

  private normalizeClient(client: string | undefined): string {
    if (client?.toLowerCase() === 'electron') return 'electron';
    if (client?.toLowerCase() === 'android') return 'android';
    if (client?.toLowerCase() === 'cli') return 'cli';
    if (client?.toLowerCase() === 'embed') return 'embed';
    return 'browser';
  }

  /**
   * LOCAL 发送 / 触发前置（技术方案 2026-11-05 §4.1-8）：
   * 1) 已绑定 → 刷新登记并返回绑定值（设备是否可达由投递方按 hasDeviceConnection 判定）；
   * 2) 未绑定 + 入站连接带设备身份（桌面 / CLI）→ 条件认领给它；
   * 3) 未绑定 + 唯一在线设备且平台一致 → 条件认领；
   * 4) 未绑定 + 多台在线 / 平台不符 → 返回引导文案（调用方决定如何报错）；
   * 5) 未绑定 + 无任何带设备身份的连接（纯旧端环境）→ 返回 null，保持广播回退。
   * 队列消费 / 内部执行入口（socket 为 undefined）不认领、不拒绝，只沿用已绑定值。
   *
   * 绑定建立后不可改绑：会话创建时绑定执行端，之后没有任何路径改写它（DB 的
   * `claimTargetDevice` 只在 `target_device_id IS NULL` 时生效，内存注册表同样保留旧值）。
   * 原设备离线时由「同机另一端接手响应」解决——桌面端与 mao-agent 共用同一份
   * `~/.mao/agent-cli/device.json`，同步 / 工具帧按 deviceId 投给该设备下所有存活连接，
   * 因此不需要把会话改绑到另一台机器。
   */
  private async prepareLocalTarget(
    socket: WsSocket | undefined,
    session: Session,
    userId: number,
  ): Promise<{ deviceId: string | null; deviceName: string | null } | { error: string }> {
    const sessionId = session.id;
    if (sessionId == null) return { deviceId: null, deviceName: null };
    const current = await this.deps.localToolSessionRegistry.resolveTarget(sessionId);
    const boundDeviceId = current?.deviceId ?? null;
    if (boundDeviceId != null) {
      const deviceName = this.deps.registry.getDevice(userId, boundDeviceId)?.name ?? session.targetDeviceName ?? null;
      this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, boundDeviceId);
      return { deviceId: boundDeviceId, deviceName };
    }
    if (socket == null) {
      // 内部执行入口不参与认领（认领主路径是 WS 入站：消息入队前已完成）
      this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, null);
      return { deviceId: null, deviceName: null };
    }
    // ① 发起连接自带设备身份（Electron / CLI）：认领给它
    const inboundDevice = this.deps.registry.getDeviceInfo(socket);
    if (inboundDevice != null) {
      const claimed = await this.deps.sessionService.claimTargetDevice(sessionId, inboundDevice.id, inboundDevice.name);
      const deviceId = claimed?.targetDeviceId ?? inboundDevice.id;
      const deviceName = claimed?.targetDeviceName ?? inboundDevice.name;
      this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, deviceId);
      return { deviceId, deviceName };
    }
    // ② 浏览器等无设备身份的连接：唯一在线设备 + 平台一致才认领
    const onlineDeviceIds = this.deps.registry.getOnlineDeviceIds(userId);
    if (onlineDeviceIds.length === 1) {
      const device = this.deps.registry.getDevice(userId, onlineDeviceIds[0]);
      if (device != null && this.isDevicePlatformCompatible(session, device)) {
        const claimed = await this.deps.sessionService.claimTargetDevice(sessionId, device.id, device.name);
        const deviceId = claimed?.targetDeviceId ?? device.id;
        const deviceName = claimed?.targetDeviceName ?? device.name;
        this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, deviceId);
        return { deviceId, deviceName };
      }
      return { error: this.localTargetUnboundMessage(session) };
    }
    if (onlineDeviceIds.length > 1) {
      return { error: this.localTargetUnboundMessage(session) };
    }
    // ③ 纯旧客户端环境：保持广播回退（现状兼容）
    this.deps.localToolSessionRegistry.setTargetForSession(sessionId, userId, null);
    return { deviceId: null, deviceName: null };
  }

  /** 历史会话平台一致性：session.platform 缺省时跳过校验（旧数据 / 未上报平台的客户端）。 */
  private isDevicePlatformCompatible(session: Session, device: WsDeviceInfo): boolean {
    const expected = session.platform;
    if (expected == null || expected === '') return true;
    return expected === device.platform;
  }

  /** 未登记执行端的引导文案：按历史会话的平台点名，避免用户去平台不符的机器上反复失败。 */
  private localTargetUnboundMessage(session: Session): string {
    const platformLabel = session.platform === 'darwin'
      ? 'macOS'
      : session.platform === 'win32'
        ? 'Windows'
        : session.platform === 'linux'
          ? 'Linux'
          : '';
    if (platformLabel === '') return '该历史本地任务未登记执行端，请在桌面客户端打开一次完成登记';
    return `该历史任务创建于 ${platformLabel} 设备，请在 ${platformLabel} 桌面客户端打开一次完成登记`;
  }

  /**
   * 解析 WS auth 帧自报的执行端设备身份。三字段必须均为非空字符串且长度在列宽内；
   * 缺省 / 非法一律按旧客户端处理（不进入设备索引，LOCAL 走用户级广播回退）。
   */
  private async upsertLocalDevice(
    userId: number,
    clientType: string | null,
    device: WsDeviceInfo | null,
    clientVersion: string | null,
    root: Record<string, unknown>,
  ): Promise<string | null> {
    if (this.deps.deviceRegistry == null || device == null) return null;
    if (clientType !== 'electron' && clientType !== 'cli') return null;
    const extras = this.parseDeviceExtras(root);
    try {
      const stored = await this.deps.deviceRegistry.upsertFromAuth({
        userId,
        deviceId: device.id,
        deviceName: device.name,
        platform: device.platform,
        clientVersion,
        lastClientType: clientType,
        defaultWorkspace: extras.defaultWorkspace,
        shellPath: extras.shell,
        osVersion: extras.osVersion,
      });
      const displayName = typeof stored === 'string' ? stored.trim() : '';
      return displayName === '' ? null : displayName;
    } catch (err) {
      console.warn(`Failed to upsert user local device userId=${userId} deviceId=${device.id}: ${(err as Error).message}`);
      return null;
    }
  }

  private touchLocalDeviceLastSeen(userId: number, deviceId: string): void {
    if (this.deps.deviceRegistry == null) return;
    void this.deps.deviceRegistry.touchLastSeen(userId, deviceId).catch((err) => {
      console.warn(`Failed to touch user local device lastSeen userId=${userId} deviceId=${deviceId}: ${(err as Error).message}`);
    });
  }

  /**
   * 设备扩展字段单独解析：缺省 / 非法只让对应字段落空，不丢弃整段设备身份。
   */
  private parseDeviceExtras(root: Record<string, unknown>): {
    defaultWorkspace: string | null;
    shell: string | null;
    osVersion: string | null;
  } {
    const node = root.device;
    if (!node || typeof node !== 'object') {
      return { defaultWorkspace: null, shell: null, osVersion: null };
    }
    const device = node as Record<string, unknown>;
    const defaultWorkspace = typeof device.defaultWorkspace === 'string' ? device.defaultWorkspace.trim() : '';
    const absolute = defaultWorkspace.startsWith('/') || /^[A-Za-z]:[\\/]/.test(defaultWorkspace);
    return {
      defaultWorkspace: defaultWorkspace !== '' && defaultWorkspace.length <= 512 && absolute ? defaultWorkspace : null,
      shell: this.parseOptionalDeviceText(device.shell, 255),
      osVersion: this.parseOptionalDeviceText(device.osVersion, 255),
    };
  }

  private parseOptionalDeviceText(raw: unknown, maxLen: number): string | null {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (value === '' || value.length > maxLen) return null;
    return value;
  }

  private parseDevice(root: Record<string, unknown>): WsDeviceInfo | null {
    const node = root.device;
    if (!node || typeof node !== 'object') return null;
    const device = node as Record<string, unknown>;
    const id = typeof device.id === 'string' ? device.id.trim() : '';
    const name = typeof device.name === 'string' ? device.name.trim() : '';
    const platform = typeof device.platform === 'string' ? device.platform.trim() : '';
    if (!id || !name || !platform) return null;
    if (id.length > 64 || name.length > 128 || platform.length > 32) return null;
    return { id, name, platform };
  }

  /**
   * auth 帧自报版本（在线设备页展示）。只接受短版本串：首字符为字母或数字，
   * 其余为字母、数字、点、加号、下划线、连字符，最长 32。缺省 / 非法 → null，
   * 不拒绝连接（旧客户端不带该字段，照常上线，页面显示「-」）。
   */
  private parseClientVersion(root: Record<string, unknown>): string | null {
    const raw = root.clientVersion;
    if (typeof raw !== 'string') return null;
    const version = raw.trim();
    if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/.test(version)) return null;
    return version;
  }

  /**
   * auth 帧执行端审批策略自述（2026-12-30）：只接受字符串 'yolo'；缺省、未知值、非法形状
   * 一律 null（等同旧客户端），不报错、不拒绝连接。
   */
  private parseApprovalPolicy(root: Record<string, unknown>): 'yolo' | null {
    return root.approvalPolicy === 'yolo' ? 'yolo' : null;
  }

  /**
   * auth 帧客户端能力声明（技术方案 2026-11-18 D2）：仅接受字符串数组，逐项 trim、去重、
   * 上限 16 项；任一项非字符串 / trim 后为空 / 数组超 16 项 → 整体判非法 → 空集
   * （与 parseDevice 的整体拒绝口径一致，不做逐项丢弃）。缺省 / 非法 → 空集（按旧客户端处理）。
   * 能力名区分大小写、不做归一化：声明未知名只是无效果，无害存储。
   */
  private parseCapabilities(root: Record<string, unknown>): Set<string> {
    const raw = root.capabilities;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return new Set();
    if (raw.some((item) => typeof item !== 'string' || item.trim().length === 0)) return new Set();
    return new Set((raw as string[]).map((item) => item.trim()));
  }

  /** 后台唤醒失败后经重试完成时，把本 run 实际送模的子代理来源补挂到最终 ASSISTANT 消息 metadata。 */
  private async attachBackgroundReviewTriggerMetadata(sessionId: number, runId: string): Promise<void> {
    const listTriggers = this.deps.backgroundSubagentManager?.listSeenTriggers;
    const findLast = this.deps.sessionService.findLastAssistantMessage;
    const updateMeta = this.deps.sessionService.updateMessageMetadata;
    if (!listTriggers || !findLast || !updateMeta) return;
    try {
      const subagents = await listTriggers.call(this.deps.backgroundSubagentManager, sessionId, runId);
      if (subagents.length === 0) return;
      const last = await findLast.call(this.deps.sessionService, sessionId);
      if (last?.id == null) return;
      let existing: Record<string, unknown> = {};
      if (last.metadata) {
        try {
          const parsed = JSON.parse(last.metadata);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existing = parsed as Record<string, unknown>;
          }
        } catch { /* ignore malformed metadata */ }
      }
      const next = { ...existing, ...buildSubagentWakeupMetadata(runId, subagents) };
      await updateMeta.call(this.deps.sessionService, last.id, JSON.stringify(next));
    } catch (e) {
      console.warn(`Failed to attach background review trigger metadata for session ${sessionId}`, e);
    }
  }

  private async withLock(map: Map<number, Promise<void>>, id: number, fn: () => Promise<void>): Promise<void> {
    const prev = map.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((r) => { release = r; });
    map.set(id, prev.then(() => current));
    await prev;
    try {
      await fn();
    } finally {
      release();
    }
  }
}

/** 执行连接签名：clientType + 是否整体自动放行（--yolo）。device_status 据此判断是否要再广播。 */
interface ExecutorSignature {
  clientType: 'electron' | 'cli';
  autoApprove: boolean;
}

function executorSignatureEquals(a: ExecutorSignature | null, b: ExecutorSignature | null): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  return a.clientType === b.clientType && a.autoApprove === b.autoApprove;
}

function isBackgroundReviewFailure(runtimeStatusJson: string | null | undefined): boolean {
  if (!runtimeStatusJson) return false;
  try {
    return (JSON.parse(runtimeStatusJson) as { failedKind?: unknown } | null)?.failedKind === 'background_review';
  } catch {
    return false;
  }
}

void cancelFlag;
