import type { SessionDispatchSnapshot, TerminalHostAvailability, WorkspaceChannel, WorkspaceChatType, WsTaskPhase } from '@mao/contracts'

export type SessionStatus = 'ACTIVE' | 'ARCHIVED'

/** 任务阶段枚举收口至 @mao/contracts（desktop / sdk/embed 单一来源） */
export type TaskPhase = WsTaskPhase

export const ACTIVE_PHASES = new Set<TaskPhase>(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])

export interface TaskStep {
  id: string
  label: string
  done: boolean
}

export interface SessionEnvironmentInfo {
  isGit?: boolean
  platform?: string
  shell?: string
  osVersion?: string
}

export interface CloudProject {
  /** 项目 slug（projects/ 下的目录名），或通道工作区的 projectKey（feishu-chat-2-oc_xxx）。 */
  name: string
  path: string
  isGit: boolean
  /** 来源：projects 下的共享项目 / 受管机器人通道工作区（新建会话下拉共用）。 */
  kind?: 'project' | 'channel' | 'shared'
  sharedWorkspaceId?: number
  role?: 'ADMIN' | 'MEMBER'
  /** 共享工作区自定义头像（归工作区所有，成员共用一份）；null 表示未设置。 */
  avatarUrl?: string | null
  /** 通道标识（kind === 'channel' 时存在）。 */
  channel?: WorkspaceChannel
  /** 通道会话类型（kind === 'channel' 时存在）。 */
  chatType?: WorkspaceChatType
  /** 机器人账号 id（kind === 'channel' 时存在）。 */
  accountId?: string
  /** 富化展示字段（工作区总览端点合并而来，失败时缺省=渲染纯目录名，技术方案 2026-10-29 §2.1-4） */
  sizeBytes?: number | null
  /** 全部会话数（含空闲/运行/归档）：新建面板「N 会话」口径 */
  totalSessions?: number | null
  /** 运行相位会话数（总览「进行中 N」口径，选择器不用它计数） */
  activeSessions?: number | null
  archivedSessions?: number | null
  /** 最近使用时间（总览 / 共享工作区列表提供）：会话最近 updated_at，选择器按它倒序 */
  lastUsedAt?: string | null
}

/** 已有本地工作区条目（GET /v1/sessions/local-workspaces，技术方案 2026-11-17）：
 *  该用户 LOCAL 主会话按 workspace 聚合，代表会话（优先已绑定、再最近活跃）提供
 *  设备绑定与环境快照的沿用来源；浏览器新建本地任务据此回显创建参数。 */
export interface LocalWorkspaceSummary {
  /** 存储原样路径（创建时原样回传 workspace）。 */
  workspace: string
  /** 路径尾段（后端算好）。 */
  name: string
  sessionCount: number
  activeSessions: number
  archivedSessions: number
  lastActiveAt?: string | null
  /** 代表会话的设备绑定；工作区无任何绑定为 null（新会话未绑定，首发走惰性认领）。 */
  targetDeviceId: string | null
  targetDeviceName: string | null
  /** 请求时在线快照；未绑定为 null。 */
  targetDeviceOnline: boolean | null
  executorClientType: string | null
  /** 代表会话的环境快照（platform 是惰性认领平台校验的输入）。 */
  platform: string | null
  shell: string | null
  osVersion: string | null
  isGit: boolean | null
}

export interface Session {
  dispatch?: SessionDispatchSnapshot
  id: string
  agentId: string
  agentName: string
  title: string
  /** 标题关键词，2 个字或 4 个字（4 个字按两行显示）。空则头像取标题前两字。 */
  titleMark?: string | null
  /** 会话自定义头像 URL（右键「更换头像」上传）。空 = 默认磁贴（标题关键词）。 */
  avatarUrl?: string | null
  executionMode: 'CLOUD' | 'LOCAL'
  status: SessionStatus
  /** 是否已收藏（服务端标记，跟随账号）。 */
  isFavorite?: boolean
  createdAt: string
  updatedAt: string
  startedAt?: string
  messageCount: number
  // Task fields
  phase: TaskPhase
  summary?: string
  /** 最近一条用户消息的一行预览，会话列表副标题。 */
  lastUserText?: string | null
  /** 主会话与全部未归档边路任务里最晚的活跃时间。列表右侧时间用这个。 */
  treeLastActivityAt?: string | null
  elapsedMs: number
  steps?: TaskStep[]
  projectKey?: string
  userId?: number
  workspace?: string
  /** 会话来源：web / embed，embed 会话在任务列表归入独立分组 */
  source?: string
  isGit?: boolean
  platform?: string
  shell?: string
  osVersion?: string
  /** LOCAL 会话绑定的执行端设备（技术方案 2026-11-05）：创建后不可改绑 */
  targetDeviceId?: string | null
  targetDeviceName?: string | null
  /** 请求时快照：绑定的执行端是否在线（未绑定 / 未注入判定时为 null） */
  targetDeviceOnline?: boolean | null
  /** 当前执行连接类型：electron=桌面客户端，cli=mao-agent；缺省时横幅用旧文案 */
  executorClientType?: string | null
  /** 当前执行连接是否整体自动放行（--yolo，2026-12-30）；未绑定 / 离线为 null */
  executorAutoApprove?: boolean | null
  /** 绑定设备的终端主机可用性（技术方案 2026-11-18 §4.5）；未绑定 / 离线 / 宽限中为 null */
  terminalHost?: TerminalHostAvailability | null
  contextTokens?: number
  /** 最近一次请求的构成快照，刷新后随会话详情带回 */
  contextManifest?: import('../../types/chat').ContextManifest | null
  running: boolean
  permissionLevel?: string
  /** 单会话长期记忆注入关闭标志（后端 VO 布尔；true=已关闭注入） */
  memoryInjectionDisabled?: boolean
  unread?: boolean
  // Model fields
  modelId?: number
  modelName?: string
  modelSupportsVision?: boolean
  // Sub-agent fields
  parentSessionId?: string
  sessionType?: 'NORMAL' | 'SUBAGENT' | 'SIDE_TASK'
  // Pending signals (this session only, from server VO)
  pendingApprovalCount?: number
  pendingQuestionCount?: number
  // Task-tree aggregated signals (this session + its side tasks, from server VO)
  treePendingApprovalCount?: number
  treePendingQuestionCount?: number
  treeUnread?: boolean
  treeRunning?: boolean
  treeFailed?: boolean
  runtimeStatus?: SessionRuntimeStatus
  sharedWorkspaceId?: number | null
  sharedWorkspaceRole?: 'ADMIN' | 'MEMBER' | null
  creator?: { id: number; displayName: string | null; avatarUrl: string | null } | null
}

export interface SessionRuntimeStatus {
  compacting?: {
    type?: string
    messageCount?: number
    estimatedTokens?: number
  }
  llmWaiting?: LlmRetryInfo
  llmRetry?: LlmRetryInfo
  /** FAILED 时持久化的错误信息，刷新后恢复 */
  executionError?: string
}

export interface SideTaskItem {
  id: number
  title: string
  /** 这条边路任务自己的智能体；与主会话独立，切换只改这一条 */
  agentId?: string
  agentName?: string
  modelId?: number
  /** 直接父会话 id（recursive 平铺列表里区分直接子级与深层后代：父 id = 主会话 id 即直接子级） */
  parentSessionId?: number
  /** 权限级别（占位态从来源边路会话取缺省用） */
  permissionLevel?: string
  phase: TaskPhase
  createdAt?: string
  updatedAt?: string
  startedAt?: string
  /** 边路任务后台完成且父会话未被查看时的未读标记（左侧任务栏青色圆点） */
  unread?: boolean
  /** 边路任务自身待审批 / 待回答计数（服务端 VO，聚焦排序用） */
  pendingApprovalCount?: number
  pendingQuestionCount?: number
}

export interface SubagentItem {
  id: number
  title: string
  phase: TaskPhase
  createdAt?: string
  agentType?: string
  taskDescription?: string
  modelId?: number
}

export interface SessionGroupMeta {
  label: string
  total: number
  hasMore: boolean
  /** 服务端该分组已返回的条数，作为 load-more 的 offset。不等于本地投影长度（深链注入不计入）。 */
  loadedCount?: number
}

/** LLM 等待或可恢复错误重试进度 */
export interface LlmRetryInfo {
  phase?: 'response_headers' | 'stream_data'
  elapsedSeconds?: number
  reason?: string
  statusCode?: number
  attempt?: number
  maxRetries?: number
  delaySeconds?: number
}

export const DEFAULT_GROUP_PREVIEW = 5
export const DEFAULT_GROUP_PAGE_SIZE = 20

/**
 * 最后查看的会话 ID 持久化 key。
 * activeSessionId 仅存内存，刷新 / 冷启动（安卓 WebView 被回收后重开）后丢失，
 * 而侧栏排序（活跃任务优先 → updated_at）并不等于“最后查看”，
 * 因此用 localStorage 记录最后活跃会话，恢复时优先还原，失效再回退列表首项。
 */
export const LAST_SESSION_KEY = 'mao_last_session_id'

export function persistLastSession(id: string | null) {
  try {
    if (id) localStorage.setItem(LAST_SESSION_KEY, id)
    else localStorage.removeItem(LAST_SESSION_KEY)
  } catch {
    // storage 不可用（如 Electron file:// 下不持久化）——内存态仍可用，忽略
  }
}

export function normalizeId(id: any): string {
  return id != null ? String(id) : ''
}

export function normalizeSession(s: any): Session {
  return { ...s, id: normalizeId(s.id), agentId: normalizeId(s.agentId) }
}
