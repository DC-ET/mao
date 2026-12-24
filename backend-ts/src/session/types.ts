import type { MessageSearchGroup, MessageSearchHit, MessageSearchResult } from '@mao/contracts';
export type { MessageSearchGroup, MessageSearchHit, MessageSearchResult };

export interface Session {
  taskEpoch?: number;
  stoppedRunId?: string | null;
  dispatchRevision?: number;
  subagentHoldReason?: string | null;
  id?: number;
  userId: number;
  /** 非空表示共享工作区会话。个人会话和通道会话保持 null。 */
  sharedWorkspaceId?: number | null;
  agentId?: number | null;
  title?: string | null;
  /** 标题关键词，2 个字或 4 个字（4 个字按两行显示）。空则客户端取标题前两字。 */
  titleMark?: string | null;
  /** 会话自定义头像 URL（任务栏右键「更换头像」上传）。NULL = 默认磁贴（标题关键词）。 */
  avatarUrl?: string | null;
  status?: string | null;
  /** 会话收藏标记（1=收藏），技术方案 2026-12-23 会话收藏。 */
  isFavorite?: number | boolean | null;
  executionMode?: string | null;
  workspace?: string | null;
  permissionLevel?: string | null;
  memoryInjectionDisabled?: number | null;
  /** 最近一次执行的运行身份（executionUserId ?? userId）：恢复/子代理/重试事实源。 */
  lastRuntimeUserId?: number | null;
  modelId?: number | null;
  isGit?: boolean | number | null;
  platform?: string | null;
  shellPath?: string | null;
  osVersion?: string | null;
  /**
   * LOCAL 会话执行端技能目录（客户端 skill_sync_done 自报的 `~` 展示路径）。
   * 执行端布局不同（桌面带 hostKey / mao-agent 走 agent-cli），提示词只能按它拼 SKILL.md。
   */
  localSkillsDir?: string | null;
  phase?: string | null;
  summary?: string | null;
  startedAt?: string | null;
  elapsedMs?: number | null;
  stepsJson?: string | null;
  projectKey?: string | null;
  lastActivityAt?: string | null;
  contextTokens?: number | null;
  /** 最近一次请求的上下文构成快照 JSON，与 context_window 推送同源。 */
  contextManifestJson?: string | null;
  lastPromptTokens?: number | null;
  contextAnchorMsgId?: number | null;
  unread?: number | null;
  parentSessionId?: number | null;
  sessionType?: string | null;
  source?: string | null;
  /** LOCAL 会话绑定的执行端设备 id（客户端自报，空=未绑定走广播回退）；创建即定不可改。 */
  targetDeviceId?: string | null;
  /** 执行端设备名快照（hostname，创建或认领时写入）。 */
  targetDeviceName?: string | null;
  runtimeStatusJson?: string | null;
  deleted?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface Message {
  id?: number;
  sessionId: number;
  /** 用户消息发送人；助手、工具、系统消息为空。历史消息为空。 */
  senderUserId?: number | null;
  role: string;
  content?: string | null;
  thinkingContent?: string | null;
  toolCallId?: string | null;
  toolCalls?: string | null;
  tokenCount?: number | null;
  modelId?: number | null;
  metadata?: string | null;
  sourceSessionId?: number | null;
  deleted?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface FileChange {
  id?: number;
  messageId: number;
  sessionId: number;
  filePath?: string | null;
  changeType?: string | null;
  linesAdded?: number | null;
  linesDeleted?: number | null;
  diffMode?: string | null;
  beforeContent?: string | null;
  afterContent?: string | null;
  patchContent?: string | null;
  patchTruncated?: boolean | number | null;
  diffUnavailableReason?: string | null;
  createdAt?: string | null;
}

/**
 * message_queue.source_type 取值：SCHEDULED=定时任务 busy 入队、WEBHOOK=入站
 * Webhook 触发器、API=开放 API Token、SIGNAL=信号哨兵变化触发（signal 域）；
 * NULL=普通手工入队。
 */
export type MessageQueueSource = 'SCHEDULED' | 'WEBHOOK' | 'API' | 'SIGNAL';

export interface MessageQueue {
  id?: number;
  sessionId: number;
  userId?: number | null;
  content?: string | null;
  images?: string | null;
  sortOrder?: number | null;
  status?: string | null;
  /** busy 入队的定时任务来源；队列消费完成后回写任务 lastExecutionStatus */
  scheduledTaskId?: number | null;
  /** 入队来源（收件箱徽标透传；NULL=普通手工入队） */
  sourceType?: MessageQueueSource | null;
  /** WEBHOOK 来源时的触发器绑定（类比 scheduledTaskId，消费终态后回写失败计数） */
  openTriggerId?: number | null;
  /** API/WEBHOOK 入队时的调用流水绑定，消费终态后回写 open_api_call_log */
  openCallLogId?: number | null;
  /** 信号哨兵主键（技术方案 2026-12-15 §3.1）：相邻排队消息追加合并的身份依据，NULL=非哨兵入队 */
  signalWatcherId?: number | null;
  /** 尚未合并的单条哨兵消息的触发时间（首次合并写入正文头部后清空，仅供后端使用） */
  signalSingleTriggeredAt?: string | null;
  /** 插队哨兵消息标记（V244）：1=队首插队、不参与同源合并；内部字段，不暴露 REST/WS/CLI */
  signalInterrupt?: number | null;
  deleted?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SessionCompaction {
  id?: number;
  sessionId: number;
  summaryText?: string | null;
  lastCompactedMsgId?: number | null;
  compactCount?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  compactModel?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SessionCompactionEvent {
  id?: number;
  sessionId: number;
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
  createdAt?: string | null;
}

export interface SessionActivity {
  id?: number;
  sessionId: number;
  type?: string | null;
  target?: string | null;
  summary?: string | null;
  detailJson?: string | null;
  status?: string | null;
  durationMs?: number | null;
  createdAt?: string | null;
}

export interface SessionTodo {
  id?: number;
  sessionId: number;
  content?: string | null;
  description?: string | null;
  activeForm?: string | null;
  status?: string | null;
  sortOrder?: number | null;
  owner?: string | null;
  claimedAt?: string | null;
  blockedBy?: string | null;
  deleted?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SubagentExecution {
  parentEpoch?: number;
  attemptNo?: number;
  runtimeUserId?: number | null;
  recoveryToken?: string | null;
  executionOwner?: string | null;
  executionLeaseUntil?: string | null;
  leaseLive?: number;
  cancelRequested?: number;
  id?: number;
  parentSessionId?: number | null;
  childSessionId?: number | null;
  agentType?: string | null;
  invocationType?: 'DELEGATE' | 'FOLLOWUP' | 'BACKGROUND' | null;
  parentToolCallId?: string | null;
  deliveryStatus?: 'PENDING' | 'DELIVERED' | 'SUPPRESSED' | 'LEGACY' | null;
  parentResultDeliveredAt?: string | null;
  parentAssistantMessageId?: number | null;
  parentToolMessageId?: number | null;
  executionStartMessageId?: number | null;
  finalMessageId?: number | null;
  taskDescription?: string | null;
  result?: string | null;
  status?: string | null;
  totalRounds?: number | null;
  totalPromptTokens?: number | null;
  totalCompletionTokens?: number | null;
  totalToolCalls?: number | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** 运行中子代理的轻量查询行：仅卡片展示所需字段，不读取结果正文。 */
export interface RunningSubagentExecutionRow {
  id: number;
  recoveryToken?: string | null;
  childSessionId: number | null;
  agentType: string | null;
  taskDescription: string | null;
  status: string;
  totalRounds: number | null;
  /** 子代理会话标题（session.title），可能为空或仍是自动生成前缀。 */
  childTitle: string | null;
}

export interface AgentRef {
  id: number;
  name: string;
  /** 头像相对路径；管理端会话列表的主会话图标用它，缺省回落名称首字 */
  avatarUrl?: string | null;
  skillNames?: string | null;
  /** Agent 默认模型 ID：会话未显式选模型时的优先回退 */
  defaultModelId?: number | null;
  /** 0-停用；缺省或 1 为启用 */
  enabled?: number | null;
  /** 0-仅管理端可见（客户端新建会话列表与切换不可选）；缺省或 1 为开放 */
  clientVisible?: number | null;
  /** 团队经验库开关（V169）：0-不挂载不注入；缺省或 1 为启用 */
  experienceLibraryEnabled?: number | null;
}

export interface LlmModelRef {
  id: number;
  name: string;
  provider?: string | null;
  apiProtocol?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelId?: string | null;
  clientImpersonation?: string | null;
  /** 凭证方式：api_key=固定 Key（缺省/未知按此处理）；ecp=调用时使用当前用户的 ECP Token。 */
  authType?: string | null;
  contextWindowTokens?: number | null;
  supportsVision?: number | null;
  isDefault?: number | null;
  status?: number | null;
  /** 客户端可选：0-仅管理端可配置；缺省或 1 为客户端可选（技术方案 2026-11-24）。 */
  clientVisible?: number | null;
}

export interface UserRef {
  id: number;
  username: string;
  displayName?: string | null;
}

export interface UserCommandRef {
  name: string;
  content: string;
}

export interface AgentLookup {
  findById(id: number): Promise<AgentRef | null>;
  findByIds(ids: number[]): Promise<AgentRef[]>;
  requireDefaultAgent(): Promise<AgentRef>;
  listOptions(): Promise<Array<{ id: number; name: string }>>;
}

export interface LlmModelLookup {
  findById(id: number): Promise<LlmModelRef | null>;
  findByIds(ids: number[]): Promise<LlmModelRef[]>;
  findDefault(): Promise<LlmModelRef | null>;
}

export interface UserLookup {
  findByIds(ids: number[]): Promise<UserRef[]>;
  listOptions(): Promise<UserRef[]>;
}

export interface UserCommandLookup {
  listAvailableForUser(userId: number): Promise<UserCommandRef[]>;
}

/**
 * Git 凭据统一解析器（技术方案 2026-11-06 §3.3）：
 * 把「注入给会话/Agent 的 token 集合」从「用户全部 token」收敛为「用户 token ∩ Agent 允许域」。
 * - resolveForSession：按会话上下文（查 session.agent_id）解析，故障（查不到/归属不符）fail-closed；
 * - resolveForAgent：按 Agent 上下文解析，未配置（NULL）时按全局策略（gitToken.scopePolicy）兜底。
 */
export interface GitTokenResolver {
  /** 按会话上下文解析：查 session.agent_id 后委托 resolveForAgent。 */
  resolveForSession(userId: number, sessionId: number | null): Promise<Record<string, string>>;
  /** 按 Agent 上下文解析：用户 token ∩ Agent 允许域，再按全局策略兜底。 */
  resolveForAgent(userId: number, agentId: number | null): Promise<Record<string, string>>;
}

export interface ApprovalRegistry {
  countForSessionIds(ids: number[]): Map<number, number>;
}

/** 内存里等待用户作答的 ask_user_questions（尚未随整轮消息落库）。 */
export interface PendingAskQuestion {
  requestId: string;
  questions: Array<Record<string, unknown>>;
  metadata: Record<string, unknown> | null;
}

export interface AskUserQuestionsRegistry {
  countPendingBySessionIds(ids: number[]): Map<number, number>;
  getPendingForSession(sessionId: number | null): PendingAskQuestion[];
}

export interface SessionTreeSignalPublisher {
  publish(sessionId: number): void;
  /** 从任一节点沿父链上溯到根主会话并发布聚合信号（链断不发） */
  publishAtRoot(fromSessionId: number): void;
}

export interface SessionGroupBucket {
  key: string;
  label: string;
  total: number;
  hasMore: boolean;
  sessions: Session[];
}

/** LOCAL 工作区聚合行（技术方案 2026-11-17）：listLocalWorkspaceSummaries 的原始查询行。 */
export interface LocalWorkspaceSummaryRow {
  workspace: string;
  sessionCount: number;
  activeSessions: number;
  archivedSessions: number;
  /** MAX(updated_at)，dateStrings 连接下为字符串。 */
  lastActiveAt: string | null;
  /** 代表会话（优先已绑定、再最近活跃）的沿用来源；无任何绑定为 null。 */
  targetDeviceId: string | null;
  targetDeviceName: string | null;
  platform: string | null;
  shellPath: string | null;
  osVersion: string | null;
  /** TINYINT 0/1，dateStrings 下仍为数值。 */
  isGit: number | null;
}

export interface SessionGroupPage {
  items: Session[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface MessagePage {
  messages: Message[];
  hasMore: boolean;
  nextBeforeMessageId: number | null;
  /** around / after 窗口：当前位置之后是否还有更新的轮次 */
  hasNewer?: boolean;
  /**
   * 向后翻页游标：下一页用 afterMessageId=该值（严格晚于本页最后一条用户消息）。
   * 没有更新的轮次时为 null。
   */
  nextAfterMessageId?: number | null;
}

export interface ContextAnchor {
  lastPromptTokens: number;
  contextAnchorMsgId: number;
}

export function emptyApprovalRegistry(): ApprovalRegistry {
  return { countForSessionIds: () => new Map() };
}

export function emptyQuestionRegistry(): AskUserQuestionsRegistry {
  return {
    countPendingBySessionIds: () => new Map(),
    getPendingForSession: () => [],
  };
}

export function noopTreePublisher(): SessionTreeSignalPublisher {
  return { publish: () => undefined, publishAtRoot: () => undefined };
}
