/**
 * CLI 内自建类型。
 * SessionVO / MessagePage 对齐 backend-ts/src/session/session-vo.ts（@mao/contracts 没有）。
 * LoginVO / UserInfoVO / AgentVO / Result 对齐 shared/contracts/src（tsc rootDir 限制下不直接 path 引用，避免把 contracts 编进 dist）。
 */

export interface Result<T> {
  code: number;
  message: string;
  data?: T;
  timestamp: number;
}

export interface UserInfoVO {
  id?: number;
  username?: string;
  displayName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  authSource?: string;
  permissions?: string[];
  isAdmin?: boolean;
}

export interface LoginVO {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: UserInfoVO;
}

export interface AgentVO {
  id?: number;
  name?: string;
  description?: string | null;
  systemPrompt?: string;
  isDefault?: boolean;
}

export interface SessionVO {
  id?: number;
  agentId?: number | null;
  agentName?: string;
  title?: string | null;
  status?: string | null;
  executionMode?: string | null;
  workspace?: string | null;
  isGit?: boolean | null;
  platform?: string | null;
  shell?: string | null;
  osVersion?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  startedAt?: string | null;
  phase?: string;
  summary?: string | null;
  elapsedMs?: number;
  projectKey?: string | null;
  contextTokens?: number | null;
  contextWindowTokens?: number | null;
  running?: boolean;
  unread?: boolean;
  permissionLevel?: string | null;
  modelId?: number;
  modelName?: string;
  modelSupportsVision?: boolean;
  pendingApprovalCount?: number;
  pendingQuestionCount?: number;
}

export interface MessageVO {
  /** 消息主键；待答问题缺失工具行时会补 `pending-ask-*` 合成消息，故允许字符串。 */
  id?: number | string;
  role?: string;
  content?: string | null;
  thinkingContent?: string | null;
  images?: string[];
  toolCallId?: string | null;
  toolCalls?: unknown;
  metadata?: string | null;
  tokenCount?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface MessagePage {
  messages: MessageVO[];
  hasMore: boolean;
  nextBeforeMessageId: number | null;
  compactionEvents?: unknown[];
}

export interface CreateSessionRequest {
  agentId?: number | null;
  title?: string | null;
  executionMode?: string | null;
  workspace?: string | null;
  cloudProjectKey?: string | null;
  workspaceMode?: string | null;
  gitCloneUrl?: string | null;
  gitBranch?: string | null;
  permissionLevel?: string | null;
  modelId?: number | null;
  isGit?: boolean | null;
  platform?: string | null;
  shell?: string | null;
  osVersion?: string | null;
  /** 客户端形态来源：终端 CLI 固定自报 'cli'（管理后台按来源筛选）。 */
  source?: 'cli';
  /** LOCAL 会话绑定的执行端设备（技术方案 2026-11-05）：创建时绑定，不可改绑。 */
  targetDeviceId?: string | null;
  /** 执行端设备名快照（hostname），服务端仅用于离线展示。 */
  targetDeviceName?: string | null;
  /** 发起端本机设备（技术方案 2026-12-23 D15）。CLI 本机新建与 targetDeviceId 相同。 */
  currentDeviceId?: string | null;
}

export interface CloudProject {
  name: string;
  path: string;
  isGit: boolean;
}

/** 文件 VO：对齐 backend-ts/src/file/file.routes.ts toVO（upload-incoming 额外带 absolutePath）。 */
export interface FileVO {
  id?: number;
  originalName?: string;
  fileSize?: number;
  mimeType?: string | null;
  sessionId?: number | null;
  createdAt?: string | null;
  url?: string;
  /** 服务端 runtime 临时目录内的绝对路径，作为文件引用（@{absolutePath}@）写入消息。 */
  absolutePath?: string;
}

/** 上传配置（GET /v1/upload/config）：大小预检用，storageMode 本期不消费。 */
export interface UploadConfigVO {
  storageMode?: string;
  baseUrl?: string | null;
  maxSizeMb?: number;
}

/** 子代理列表项（GET /v1/sessions/:id/subagents）。phase 在会话相位为空或 IDLE 时回退为执行台账状态。 */
export interface SubagentVO {
  id: number;
  title: string | null;
  phase: string;
  /** 子会话创建时间（javaLocalDateTimeString）；追问复用同一子会话，不会变。 */
  createdAt: string | null;
  agentType?: string | null;
  taskDescription?: string | null;
}

export interface SafeModelVO {
  id?: number;
  name?: string;
  provider?: string | null;
  baseUrl?: string;
  modelId?: string;
  modelType?: string | null;
  contextWindowTokens?: number | null;
  supportsVision?: boolean;
  isDefault?: boolean;
  status?: number | null;
  /** 客户端可选（技术方案 2026-11-24）：false = 仅管理端可配置。 */
  clientVisible?: boolean;
}
