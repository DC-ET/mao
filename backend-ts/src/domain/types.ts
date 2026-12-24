export interface Session {
  id?: number;
  userId?: number | null;
  /** 非空表示共享工作区会话。个人会话和通道会话保持 null。 */
  sharedWorkspaceId?: number | null;
  agentId?: number | null;
  modelId?: number | null;
  title?: string | null;
  executionMode?: string | null;
  workspace?: string | null;
  permissionLevel?: string | null;
  memoryInjectionDisabled?: number | null;
  /** 最近一次执行的运行身份（executionUserId ?? userId）：恢复/子代理/重试事实源。 */
  lastRuntimeUserId?: number | null;
  phase?: string | null;
  status?: string | null;
  sessionType?: string | null;
  parentSessionId?: number | null;
  projectKey?: string | null;
  isGit?: number | null;
  platform?: string | null;
  shellPath?: string | null;
  osVersion?: string | null;
  /** LOCAL 会话执行端技能目录（客户端上报的 `~` 展示路径，提示词据此拼 SKILL.md）。 */
  localSkillsDir?: string | null;
  /** 会话来源（web / embed / desktop / cli / android / 系统来源），派生会话继承父会话。 */
  source?: string | null;
  /** LOCAL 会话绑定的执行端设备 id（空=未绑定）。 */
  targetDeviceId?: string | null;
  /** 执行端设备名快照（hostname）。 */
  targetDeviceName?: string | null;
  /** 运行期状态快照 JSON（executionError / failedKind / compacting / llmRetry 等）。 */
  runtimeStatusJson?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface Message {
  id?: number;
  sessionId?: number;
  /** 用户消息发送人；助手、工具、系统消息为空。历史消息为空。 */
  senderUserId?: number | null;
  role?: string | null;
  content?: string | null;
  toolCalls?: string | null;
  tokenCount?: number | null;
  modelId?: number | null;
  metadata?: string | null;
  createdAt?: string | null;
}

export interface MessageQueueItem {
  id?: number;
  sessionId?: number;
  userId?: number;
  content?: string | null;
  images?: string | null;
  sortOrder?: number | null;
  status?: string | null;
  scheduledTaskId?: number | null;
  /** 入队来源（SCHEDULED/WEBHOOK/API，NULL=普通手工入队），消费侧据此透传收件箱徽标 */
  sourceType?: string | null;
  /** WEBHOOK 来源时的触发器绑定，消费终态后回写连续失败计数 */
  openTriggerId?: number | null;
  /** API/WEBHOOK 入队时的调用流水绑定 */
  openCallLogId?: number | null;
  /** 信号哨兵主键（技术方案 2026-12-15 §3.1）：相邻排队消息追加合并的身份依据 */
  signalWatcherId?: number | null;
  /** 尚未合并的单条哨兵消息的触发时间（首次合并写入正文头部后清空） */
  signalSingleTriggeredAt?: string | null;
  /** 插队哨兵消息标记（V244）：1=队首插队、不参与同源合并；回补必须原样保留 */
  signalInterrupt?: number | null;
  createdAt?: string | Date | null;
}

export interface Agent {
  id?: number;
  name?: string | null;
}

export interface LlmModel {
  id?: number;
  name?: string | null;
  provider?: string | null;
  status?: number | null;
  isDefault?: number | null;
  supportsVision?: number | null;
  contextWindowTokens?: number | null;
  maxRequestBodyBytes?: number | null;
  apiKey?: string | null;
  baseUrl?: string | null;
  modelId?: string | null;
  clientImpersonation?: string | null;
}

export interface UserRow {
  id?: number;
  username?: string;
  displayName?: string | null;
  lastLoginAt?: string | Date | null;
  passwordHash?: string | null;
  status?: number | null;
}

export interface SessionTodo {
  id?: number;
  sessionId?: number;
  content?: string | null;
  status?: string | null;
}

export interface ContentPart {
  type: string;
  text?: string;
  imageUrl?: { url: string };
}

export interface ToolCall {
  id: string;
  function: { name: string; arguments?: string | null };
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LocalSkillRef {
  name: string;
  folderName: string;
  description?: string;
}

export interface McpToolRef {
  serverId?: number | null;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schema?: Record<string, unknown>;
  /** 工具注解（桌面上报透传；工作集只读标记与审批免审消费 readOnlyHint）。 */
  annotations?: { readOnlyHint?: boolean } | null;
}

export interface McpServerRow {
  name: string;
  [key: string]: unknown;
}

export const WEIXIN_PROJECT_KEY = 'weixin-bot';
