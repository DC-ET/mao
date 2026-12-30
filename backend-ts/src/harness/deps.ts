import type { ChatRequest, ChatUsage, LlmModelConfig } from './llm/chat-request.js';
import type { Db } from '../db/db.js';
import type { ClientImpersonation, ModelAuthType } from '@mao/contracts';
import { parsePriceColumn } from '../usage/cost-micros.js';

export interface Session {
  id?: number;
  userId?: number | null;
  /** 非空表示共享工作区会话。个人会话和通道会话保持 null。 */
  sharedWorkspaceId?: number | null;
  agentId?: number | null;
  modelId?: number | null;
  parentSessionId?: number | null;
  sessionType?: string | null;
  projectKey?: string | null;
  executionMode?: string | null;
  permissionLevel?: string | null;
  memoryInjectionDisabled?: number | null;
  /** 最近一次执行的运行身份（executionUserId ?? userId）：恢复/子代理/重试事实源。 */
  lastRuntimeUserId?: number | null;
  workspace?: string | null;
  isGit?: boolean | number | null;
  platform?: string | null;
  shellPath?: string | null;
  osVersion?: string | null;
  /** LOCAL 会话执行端技能目录（客户端上报的 `~` 展示路径，提示词据此拼 SKILL.md）。 */
  localSkillsDir?: string | null;
  phase?: string | null;
  title?: string | null;
  lastActivityAt?: string | null;
  lastPromptTokens?: number | null;
  contextAnchorMsgId?: number | null;
  /** 会话来源（web / embed / desktop / cli / android / 系统来源），子代理继承父会话。 */
  source?: string | null;
  /** LOCAL 会话绑定的执行端设备 id（客户端自报，空=未绑定走广播回退）；创建即定不可改。 */
  targetDeviceId?: string | null;
  /** 执行端设备名快照（hostname，创建或认领时写入）。 */
  targetDeviceName?: string | null;
}

export interface Message {
  id?: number;
  sessionId?: number;
  role?: string;
  content?: string | null;
  thinkingContent?: string | null;
  toolCallId?: string | null;
  toolCalls?: string | null;
  metadata?: string | null;
  tokenCount?: number | null;
  modelId?: number | null;
  sourceSessionId?: number | null;
  createdAt?: string | null;
}

export interface Agent {
  id?: number;
  name?: string | null;
  systemPrompt?: string | null;
  tools?: string | null;
  skills?: string | null;
  skillNames?: string | null;
  configJson?: string | null;
  mcpServerIds?: string | null;
  httpToolIds?: string | null;
  /** 特色工具（JSON 数组字符串）：image_generation / text_to_speech；null / '[]' = 未启用 */
  featuredTools?: string | null;
  /** 问题上报（report_issue）按 Agent 开关（2026-11-27）：1 开 0 关；缺省视为开启（与全局开关 AND） */
  reportIssueEnabled?: number | null;
  /** 指定文生图模型 id（2026-11-27 特色工具模型绑定）；NULL=跟随图片默认模型 */
  imageModelId?: number | null;
  /** 指定语音模型 id（2026-11-27 特色工具模型绑定）；NULL=跟随语音默认模型 */
  audioModelId?: number | null;
  defaultModelId?: number | null;
  /** 软删标记（与 agent/types.ts 的 Agent.deleted 同义）：角色技能授权按它判断是否还要带上限定到该 Agent 的授权。 */
  deleted?: number | null;
  /** 团队经验库开关（V169）：0-不注入路标；缺省或 1 为启用 */
  experienceLibraryEnabled?: number | null;
  compactionEnabled?: number | boolean | null;
  compactionContextWindowTokens?: number | null;
  compactionTriggerRatio?: number | null;
  compactionMaxSummaryTokens?: number | null;
}

export interface LlmModel {
  id?: number;
  name?: string | null;
  provider?: string | null;
  apiProtocol?: string | null;
  effort?: string | null;
  ttsVoice?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelId?: string | null;
  clientImpersonation?: string | null;
  /** 凭证方式：api_key=固定 Key（缺省/未知按此处理）；ecp=调用时使用当前用户的 ECP Token。 */
  authType?: string | null;
  contextWindowTokens?: number | null;
  /** 供应商请求体上限（字节）；null=未声明。用于推导压缩体积阈值。 */
  maxRequestBodyBytes?: number | null;
  /** 每百万「非缓存」输入 token 价格（成本单位）。DECIMAL 列经 mysql2 读出为 string，计价前 parsePriceColumn 归一。 */
  priceInput?: string | number | null;
  priceCacheRead?: string | number | null;
  priceCacheWrite?: string | number | null;
  priceOutput?: string | number | null;
  supportsVision?: number | boolean | null;
  isDefault?: number | boolean | null;
  status?: number | null;
}

export interface FileChange {
  id?: number;
  messageId?: number;
  sessionId?: number;
  path?: string | null;
  type?: string | null;
  linesAdded?: number | null;
  linesDeleted?: number | null;
  totalLines?: number | null;
  diffMode?: string | null;
  beforeContent?: string | null;
  afterContent?: string | null;
  patchContent?: string | null;
  patchTruncated?: number | boolean | null;
  diffUnavailableReason?: string | null;
}

export interface SessionCompaction {
  id?: number;
  sessionId?: number;
  summaryText?: string | null;
  lastCompactedMsgId?: number | null;
  compactCount?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  compactModel?: string | null;
}

export interface SessionCompactionEvent {
  id?: number;
  sessionId?: number;
  triggerMode?: string | null;
  prevBoundaryMsgId?: number | null;
  boundaryMsgId?: number | null;
  compactedMessageCount?: number | null;
  promptTokens?: number | null;
  cachedTokens?: number | null;
  completionTokens?: number | null;
  summaryTokens?: number | null;
  savedTokens?: number | null;
  durationMs?: number | null;
  compactModel?: string | null;
}

export interface UserCommand {
  id?: number;
  userId?: number;
  name?: string;
  content?: string;
}

export interface ContextAnchor {
  lastPromptTokens: number;
  contextAnchorMsgId: number;
}

export interface SessionMapper {
  selectById(id: number): Promise<Session | null>;
  lockActiveSessionById?(sessionId: number): Promise<Session | null>;
  selectByPhase?(phase: string): Promise<Session[]>;
  updateById?(session: Session): Promise<void>;
  /** CAS: SET phase=RUNNING WHERE id=? AND (phase <> 'RUNNING' OR phase IS NULL). Returns affected rows. */
  claimRunningIfIdle?(sessionId: number): Promise<number>;
  updatePhase?(sessionId: number, phase: string): Promise<void>;
}

export interface SessionService {
  /** 生产契约对已删会话抛 SESSION_NOT_FOUND（OD-1 契约收口后收窄为非空）。 */
  getSession(sessionId: number): Promise<Session>;
  getMaxMessageId(sessionId: number): Promise<number>;
  /** 最后一条 assistant 消息 id（2026-11-30 播报锚点）：没有则 null。 */
  getLastAssistantMessageId?(sessionId: number): Promise<number | null>;
  /** 记录最近一次执行的运行身份（技术方案 2026-11-04 §5.2）：恢复/子代理/重试事实源。 */
  touchRuntimeUser?(sessionId: number, userId: number | null): Promise<void>;
  loadContextAnchor(sessionId: number): Promise<ContextAnchor>;
  updateContextAnchor(sessionId: number, promptTokens: number, anchorMsgId: number): Promise<void>;
  clearContextAnchor(sessionId: number): Promise<void>;
  updateContextTokens(sessionId: number, tokens: number, manifestJson?: string | null): Promise<void>;
  updatePhase(sessionId: number, phase: string): Promise<void>;
  saveMessage(
    sessionId: number,
    role: string,
    content: string | null,
    thinkingContent?: string | null,
    toolCallId?: string | null,
    toolCallsJson?: string | null,
    tokenCount?: number,
    modelId?: number | null,
    metadataJson?: string | null,
  ): Promise<Message>;
  getMessagesAfterId(sessionId: number, boundary: number): Promise<Message[]>;
  /** 按 id 单调序取最后一条用户消息；压缩后回注最新真实用户原话时使用。 */
  getLastUserMessage?(sessionId: number): Promise<Message | null>;
  /**
   * 最近 N 条「真实用户消息」（id 倒序取、正序返回）：dump_user_messages 工具的数据源。
   * 「真实」口径与压缩 / 无进展判定共用 isRealUserMessage（排除 handoff 摘要与系统注入）。
   */
  getRecentUserMessages?(sessionId: number, limit: number): Promise<Message[]>;
  /** 会话首条现存用户消息（id 最小）：系统提示 current-date 的日期锚点（技术方案 2026-10-12 §5.1）。 */
  getFirstUserStamp?(sessionId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null>;
  /** beforeId 之前最近的一条现存用户消息：跨天 `<date-change>` 提示的比较参照。 */
  getPreviousUserStamp?(sessionId: number, beforeId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null>;
  getMessages?(sessionId: number): Promise<Message[]>;
  /** 最近若干条 ASSISTANT 消息（新→旧，仅 id + 正文）：崩溃恢复取最后一条有可见正文的回复，避免全量加载。 */
  getLatestAssistantMessages?(sessionId: number, limit: number): Promise<Array<Pick<Message, 'id' | 'content'>>>;
  /** 从（可能是多模态 JSON 的）消息 content 中提取可见文本，供摘要等场景使用。 */
  extractVisibleText?(content: string | null): string | null;
  cleanupIncompleteTail(sessionId: number): Promise<number>;
  cleanupIncompleteTailAfterId?(sessionId: number, afterMessageId: number): Promise<number>;
  /** 两段式落库·事务①（技术方案 2026-12-19 §3.2.2-1）：仅 insert ASSISTANT(toolCalls) 行，返回消息 id。 */
  saveAssistantRound?(
    sessionId: number,
    content: string | null,
    thinkingContent: string | null,
    toolCallsJson: string | null,
    tokenCount: number,
    modelId: number | null,
  ): Promise<number>;
  /** 两段式落库·事务②回写：UPDATE 事务① ASSISTANT 行的 toolCalls JSON（带 summary 副本）。 */
  updateAssistantToolCalls?(sessionId: number, messageId: number, toolCallsJson: string): Promise<void>;
  /** 事务② TOOL 行幂等 upsert：同 toolCallId 已有行则 UPDATE 覆盖，否则 INSERT。返回消息 id。 */
  upsertToolResult?(
    sessionId: number,
    toolCallId: string,
    content: string,
    metadataJson: string | null,
  ): Promise<number>;
  /**
   * 取消占位补写（技术方案 2026-12-19 §3.2.1-4）：为无结果的 toolCallId 补 TOOL 占位行；
   * textOf 提供按 id 的占位文案（两档由调用方决定）。DB 口径防双写。
   */
  saveCancelPlaceholders?(
    sessionId: number,
    toolCallIds: string[],
    stoppedByUser: boolean,
    textOf: (toolCallId: string) => string,
  ): Promise<void>;
  enterWaitingApproval(sessionId: number): Promise<boolean>;
  restoreRunningAfterApproval(sessionId: number): Promise<boolean>;
  createSession?(
    userId: number | null | undefined,
    agentId: number | null | undefined,
    title: string,
    executionMode?: string | null,
    workspace?: string | null,
    permissionLevel?: string | null,
    isGit?: boolean | number | null,
    platform?: string | null,
    shellPath?: string | null,
    osVersion?: string | null,
    modelId?: number | null,
  ): Promise<Session>;
}

export interface SessionCompactionService {
  loadValidated(sessionId: number): Promise<SessionCompaction | null>;
  persist(
    sessionId: number,
    expectedRecord: SessionCompaction | null,
    expectedOldBoundary: number,
    newBoundary: number,
    boundaryContentSnapshot: string,
    summaryText: string,
    inputTokens: number,
    outputTokens: number,
    compactModel: string | null,
  ): Promise<boolean>;
  boundaryOf(record: SessionCompaction | null): number;
  findBySessionId?(sessionId: number): Promise<SessionCompaction | null>;
  deleteBySessionId?(sessionId: number): Promise<number>;
}

export interface SessionCompactionEventService {
  record(
    sessionId: number,
    triggerMode: string,
    prevBoundaryMsgId: number,
    boundaryMsgId: number,
    compactedCount: number,
    promptTokens: number,
    cachedTokens: number | null | undefined,
    completionTokens: number,
    summaryTokens: number,
    savedTokens: number,
    durationMs: number,
    compactModel: string | null,
  ): Promise<SessionCompactionEvent>;
}

export interface AgentMapper {
  selectById(id: number): Promise<Agent | null>;
}

export interface AgentExperienceService {
  listEnabledContents(agentId: number): Promise<string[]>;
}

export interface LlmModelMapper {
  selectById(id: number): Promise<LlmModel | null>;
  selectDefault?(): Promise<LlmModel | null>;
}

export interface FileChangeMapper {
  insert(change: FileChange): Promise<number>;
  selectByMessageAndPath?(messageId: number, path: string): Promise<FileChange | null>;
  updateById?(id: number, data: Partial<FileChange>): Promise<void>;
}

export interface UserCommandService {
  getByUserIdAndName(userId: number, name: string): Promise<UserCommand | null>;
}

export interface WsEvent {
  type: string;
  sessionId: number | null;
  data: unknown;
}

export function wsEvent(type: string, sessionId: number | null, data: unknown): WsEvent {
  return { type, sessionId, data };
}

export interface StreamingWsRegistry {
  hasConnection(userId: number): boolean;
  hasLocalClientConnection(userId: number): boolean;
  send(userId: number, event: WsEvent): void;
  /** 共享会话扇出给成员订阅者；个人会话回落 `send(fallbackUserId)`。 */
  sendToSessionAudience?(sessionId: number, fallbackUserId: number, event: WsEvent, fanout: boolean): void;
  listSessionSubscribers?(sessionId: number): number[];
  sendToLocalClients(userId: number, event: WsEvent): void;
  /** 定向投递到指定设备（技术方案 2026-11-05）：连接不存在 / 非 OPEN 时返回全零结果。 */
  sendToDevice(userId: number, deviceId: string, event: WsEvent): { targetCount: number; successCount: number; failureCount: number };
  /**
   * 指定设备当前可用的执行连接（工具请求下发时记录归属，断线清理按「请求 → 下发连接」精确失败）；
   * 缺省 / 无可用连接返回 null。
   */
  getDeviceExecutorSocket?(userId: number, deviceId: string): { id: string } | null;
  /** 指定设备当前是否有可用执行连接。 */
  hasDeviceConnection(userId: number, deviceId: string): boolean;
  /**
   * 定向投递到指定连接（按连接 id 精确匹配）：未绑定设备的会话在用户级广播下
   * 由首个成功响应的执行端认领，后续帧必须只发给这一条连接（2026-11-25 R2）。
   * 连接不存在 / 非 OPEN / 未授权时返回 false。
   */
  sendToLocalSocket?(userId: number, socketId: string, event: WsEvent): boolean;
  subscribe?(userId: number, sessionId: number): void;
  /** 连接是否整体自动放行（approvalPolicy === 'yolo'）：只按连接判定，不跨重连粘滞。 */
  isConnectionAutoApprove?(session: { id: string } | null | undefined): boolean;
}

export interface SessionActivityHeartbeat {
  touch(sessionId: number | null | undefined): void;
  /** 执行开始：挂独立定时心跳（长工具调用期间也要保持 last_activity_at 新鲜）。 */
  start(sessionId: number | null | undefined): void;
  /** 执行结束：停掉定时心跳。 */
  stop(sessionId: number | null | undefined): void;
  clear(sessionId: number): void;
}

export interface ActivityService {
  record?(sessionId: number, type: string, payload?: unknown): void;
}

export interface TaskTerminalService {
  finishExecution(sessionId: number, userId: number | null | undefined, phase: string, executionId: string, error?: string): Promise<void>;
}

export interface MessageMapper {
  selectValidBoundaryMessage(sessionId: number, boundary: number): Promise<Message | null>;
  selectLast?(sessionId: number): Promise<Message | null>;
  deleteById?(id: number): Promise<void>;
  deleteFromId?(sessionId: number, fromId: number): Promise<void>;
}

export function llmModelToConfig(model: LlmModel): LlmModelConfig {
  return {
    id: model.id,
    name: model.name ?? undefined,
    provider: model.provider ?? undefined,
    apiProtocol: model.apiProtocol ?? undefined,
    effort: model.effort ?? undefined,
    ttsVoice: model.ttsVoice ?? undefined,
    baseUrl: model.baseUrl ?? undefined,
    apiKey: model.apiKey ?? undefined,
    modelId: model.modelId ?? undefined,
    contextWindowTokens: model.contextWindowTokens ?? undefined,
    maxRequestBodyBytes: model.maxRequestBodyBytes ?? undefined,
    supportsVision: model.supportsVision === 1 || model.supportsVision === true,
    clientImpersonation: toClientImpersonation(model.clientImpersonation),
    authType: toModelAuthType(model.authType),
    // 价格随模型解析链下发（成本快照主路径，决策 8）；NULL 价归一为 undefined，
    // 落库侧对 undefined 走兜底缓存再解析同一行，结果一致（NULL → 成本 NULL）。
    priceInput: parsePriceColumn(model.priceInput) ?? undefined,
    priceCacheRead: parsePriceColumn(model.priceCacheRead) ?? undefined,
    priceCacheWrite: parsePriceColumn(model.priceCacheWrite) ?? undefined,
    priceOutput: parsePriceColumn(model.priceOutput) ?? undefined,
  };
}

function toClientImpersonation(value: string | null | undefined): ClientImpersonation {
  if (value === 'codex' || value === 'claude_code') return value;
  return 'none';
}

/** 凭证方式归一：未知/缺失一律按 'api_key'（存量行为）。 */
function toModelAuthType(value: string | null | undefined): ModelAuthType {
  return value === 'ecp' ? 'ecp' : 'api_key';
}

export function boolish(value: boolean | number | null | undefined): boolean | undefined {
  if (value == null) return undefined;
  return value === true || value === 1;
}

export type { ChatRequest, ChatUsage, LlmModelConfig, ClientImpersonation, Db };
