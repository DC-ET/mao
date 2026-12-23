import axios, { type InternalAxiosRequestConfig } from 'axios'
import { ElMessage } from 'element-plus'
import type { InboxItem, InboxKind, InboxListResult, InboxPreference, InboxSource, NotificationChannel, BrowserReplayListItem, BrowserReplayListResult, ReplaySummary, ReplayTimeline, TaskNotificationPreference, SessionFilterMatch, SessionSearchLimits } from '@mao/contracts'

// axios 自定义 config 字段（OD-12）：skipErrorToast / skipBusinessCodes 是本文件
// 拦截器的内部约定，模块增强一次声明后全站无需再 cast。
declare module 'axios' {
  export interface AxiosRequestConfig {
    skipErrorToast?: boolean;
    skipBusinessCodes?: number[];
  }
}

import { toApiError } from '../utils/apiError'
import { apiBaseUrl } from '../utils/api-base'
import { redirectToLogin } from '../utils/login-redirect'
import { useAuthStore } from '../stores/auth'
import { getToken } from '../utils/auth-storage'
import { refreshAccessToken } from '../utils/token-refresh'
import type { MessageSearchResult } from '../types/chat'
import type { WorkspaceOverviewResult, WorkspaceReference } from '../types/workspace-overview'
import type { Session } from '../stores/session/types'

/** 强制下线：动态引入 router（避免模块加载期创建路由，破坏 Node 环境单测）。 */
async function forceRelogin(): Promise<void> {
  await useAuthStore().clearLocalSession()
  const { default: router } = await import('../router')
  redirectToLogin(router)
}

export const api = axios.create({
  baseURL: apiBaseUrl(),
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json'
  }
})

/** 登录页自身的请求（/auth/*），失败只展示表单错误，不得触发强制下线跳转。 */
function isAuthPath(url?: string): boolean {
  return !!url && /\/auth\/(login|refresh|feishu)/.test(url)
}

let isRefreshing = false
let pendingRequests: Array<{ resolve: (token: string) => void; reject: (err: unknown) => void }> = []

/**
 * 与 axios 拦截器共用的刷新入口（单飞，见 utils/token-refresh）：
 * 裸 fetch 的下载 / 预览请求也走它，避免两条链路各自刷新。
 */
export { refreshAccessToken as doRefreshToken } from '../utils/token-refresh'

// Request interceptor - add token
api.interceptors.request.use(
  (config) => {
    const token = getToken()
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }
    return config
  },
  (error) => {
    return Promise.reject(error)
  }
)

// Response interceptor - handle errors with token refresh
api.interceptors.response.use(
  (response) => {
    // 二进制响应（浏览器回放帧 image/jpeg 等）不是 Result JSON 信封，直接放行由调用方处理
    if (response.config.responseType === 'arraybuffer' || response.data instanceof ArrayBuffer) {
      return response
    }
    const { data } = response
    if (data.code !== 0) {
      const config = response.config as InternalAxiosRequestConfig & { skipBusinessCodes?: number[]; skipErrorToast?: boolean }
      const skipCodes = config.skipBusinessCodes
      const err = toApiError(new Error(data.message || '请求失败'))
      err.code = data.code
      // skipErrorToast 同时覆盖 HTTP 错误与 Result 业务错误；会话搜索等调用方会自行处理繁忙 / 冲突。
      if (!config.skipErrorToast && !skipCodes?.includes(data.code)) {
        ElMessage.error(data.message || '请求失败')
        err.toastShown = true
      }
      return Promise.reject(err)
    }
    return data
  },
  async (error) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean; skipErrorToast?: boolean }

    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true

      if (isAuthPath(originalRequest.url)) {
        // 登录/刷新接口自身的 401 交给调用方处理
        return Promise.reject(error)
      }

      if (isRefreshing) {
        // Another request is already refreshing — queue this one
        return new Promise((resolve, reject) => {
          pendingRequests.push({
            resolve: (newToken: string) => {
              originalRequest.headers.Authorization = `Bearer ${newToken}`
              resolve(api(originalRequest))
            },
            reject
          })
        })
      }

      isRefreshing = true
      try {
        const newToken = await refreshAccessToken()
        // isRefreshing 必须在 flush 排队请求之前复位：若等重试请求完成才复位，
        // 窗口期内到达的 401 会继续入队，但队列已被 flush，这些请求将永久挂起
        isRefreshing = false
        // Retry all queued requests with the new token
        pendingRequests.forEach(cb => cb.resolve(newToken))
        pendingRequests = []
        // Retry the original request
        originalRequest.headers.Authorization = `Bearer ${newToken}`
        return api(originalRequest)
      } catch (refreshError) {
        isRefreshing = false
        // refresh 失败必须 reject 排队请求，否则调用方 await 永久挂起
        pendingRequests.forEach(cb => cb.reject(refreshError))
        pendingRequests = []
        // refresh 失败：清本地会话并回登录页（redirectToLogin 自带防抖与「已在登录页」判断）
        void forceRelogin()
        return Promise.reject(error)
      }
    }

    if (error.response) {
      const { status, data } = error.response
      if (status === 403) {
        // 403 是已登录无权限，不是未登录：只提示，不踢回登录页。
        // skipErrorToast 对 403 同样生效：调用方按状态码自行分支（如回放 LOCAL 行归属探测），不该再弹条
        if (!originalRequest.skipErrorToast) {
          ElMessage.error(data?.message || '无权限执行该操作')
          // 能走到这里 error.response 已解引用，error 必为对象，守卫冗余（OD-19）
          toApiError(error).toastShown = true
        }
      } else if (status !== 401 && !originalRequest.skipErrorToast) {
        ElMessage.error(data?.message || '请求失败')
        toApiError(error).toastShown = true
      }
    } else if (!originalRequest.skipErrorToast) {
      ElMessage.error('网络错误')
    }
    return Promise.reject(error)
  }
)

export interface GitCredential {
  id: number
  domain: string
  accessToken: string
  description?: string
  createdAt?: string
  updatedAt?: string
}

export async function getGitCredentials(): Promise<GitCredential[]> {
  const { data } = await api.get('/user/git-credentials')
  return data
}

export async function createGitCredential(payload: {
  domain: string
  accessToken: string
  description?: string
}): Promise<GitCredential> {
  const { data } = await api.post('/user/git-credentials', payload)
  return data
}

export async function updateGitCredential(
  id: number,
  payload: { accessToken?: string; description?: string }
): Promise<GitCredential> {
  const { data } = await api.put(`/user/git-credentials/${id}`, payload)
  return data
}

export async function deleteGitCredential(id: number): Promise<void> {
  await api.delete(`/user/git-credentials/${id}`)
}

export type { NotificationChannel, TaskNotificationPreference }

export async function getTaskNotificationPreference(): Promise<TaskNotificationPreference> {
  const { data } = await api.get('/user-preferences/task-notification')
  return data
}

export async function saveTaskNotificationPreference(payload: {
  enabled: boolean
  channel: NotificationChannel | null
  webhookUrl?: string
  notifyWhenOnline?: boolean
}): Promise<TaskNotificationPreference> {
  const { data } = await api.put('/user-preferences/task-notification', payload)
  return data
}

export async function testTaskNotification(payload: {
  channel: NotificationChannel
  webhookUrl?: string
}): Promise<void> {
  await api.post('/user-preferences/task-notification/test', payload)
}

export interface WeixinPreference {
  voiceReply: boolean
}

export async function getWeixinPreference(): Promise<WeixinPreference> {
  const { data } = await api.get('/user-preferences/weixin')
  return data
}

export async function saveWeixinPreference(payload: {
  voiceReply: boolean
}): Promise<WeixinPreference> {
  const { data } = await api.put('/user-preferences/weixin', payload)
  return data
}

export interface McpServerPreferenceItem {
  id: number
  /** 服务器来源：GLOBAL=全局服务器，USER=用户私有服务器 */
  scope: string
  name: string
  description: string | null
  serverType: string
  /** 服务器状态：ENABLED | DISABLED */
  status: string
  /** 用户级启用状态：true=启用（含未单独配置跟随全局），false=用户已停用或管理员已停用 */
  userEnabled: boolean
}

/** 获取当前用户可用的 MCP 服务器及其用户级启用状态（客户端设置页）。 */
export async function getMcpServerPreferences(): Promise<McpServerPreferenceItem[]> {
  const { data } = await api.get('/mcp-servers/preferences')
  return data
}

/** 保存单个 MCP 服务器的用户级启用/停用偏好。 */
export async function saveMcpServerPreference(serverId: number, enabled: boolean): Promise<void> {
  await api.put('/mcp-servers/preferences', { items: [{ serverId, enabled }] })
}

export interface McpServerConfig {
  id: number
  userId: number
  name: string
  description: string | null
  serverType: string
  command: string | null
  argsJson: string | null
  url: string | null
  status: string
}

export interface SaveMcpServerPayload {
  name: string
  description?: string
  serverType: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
}

export interface McpToolItem {
  serverId: number
  serverName: string
  toolName: string
  description: string
  /** MCP tools/list 注解（只读标记；未标注的 server 不返回）。 */
  annotations?: { readOnlyHint?: boolean } | null
}

/** MCP 工具加载模式：WORKING_SET=工作集（只列名单，schema 按需查） | FULL=全量注入。 */
export type McpLoadMode = 'WORKING_SET' | 'FULL'

/** 读取本人当前生效的 MCP 加载模式（用户偏好 → 全局默认）。 */
export async function getMcpLoadMode(): Promise<McpLoadMode> {
  const { data } = await api.get('/mcp-servers/load-mode')
  return data?.loadMode === 'FULL' ? 'FULL' : 'WORKING_SET'
}

/** 保存本人 MCP 加载模式（用户级单值，与 per-server 启用偏好解耦）。 */
export async function saveMcpLoadMode(loadMode: McpLoadMode): Promise<void> {
  await api.put('/mcp-servers/load-mode', { loadMode })
}

/** 获取当前用户的私有 MCP 服务器列表。 */
export async function getMyMcpServers(): Promise<McpServerConfig[]> {
  const { data } = await api.get('/mcp-servers/me')
  return data
}

/** 创建用户私有 MCP 服务器。 */
export async function createMyMcpServer(payload: SaveMcpServerPayload): Promise<McpServerConfig> {
  const { data } = await api.post('/mcp-servers/me', payload)
  return data
}

/** 编辑用户私有 MCP 服务器。 */
export async function updateMyMcpServer(id: number, payload: SaveMcpServerPayload): Promise<McpServerConfig> {
  const { data } = await api.put(`/mcp-servers/me/${id}`, payload)
  return data
}

/** 删除用户私有 MCP 服务器。 */
export async function deleteMyMcpServer(id: number): Promise<void> {
  await api.delete(`/mcp-servers/me/${id}`)
}

/** 测试用户私有 MCP 服务器连接，返回服务器暴露的工具清单。 */
export async function testMyMcpServer(id: number): Promise<McpToolItem[]> {
  const { data } = await api.post(`/mcp-servers/me/${id}/test`)
  return data
}

// ─── 会话消息搜索 ───

export interface SessionSearchParams {
  /** 起始日期（YYYY-MM-DD），与 dateTo 共同必填。 */
  dateFrom: string
  /** 结束日期（YYYY-MM-DD），与 dateFrom 含首尾，跨度上限取系统设置「会话搜索」（缺省 90 个自然日）。 */
  dateTo: string
  agentId?: number | null
  sessionType?: 'NORMAL' | 'SIDE_TASK' | null
  signal?: AbortSignal
}

/** 在用户选择的任意历史区间内搜索用户消息，结果按会话分组返回。 */
export async function searchSessions(keyword: string, options: SessionSearchParams): Promise<MessageSearchResult> {
  const params: Record<string, unknown> = {
    keyword,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
  }
  if (options.agentId != null) params.agentId = options.agentId
  if (options.sessionType) params.sessionType = options.sessionType
  const { data } = await api.get('/sessions/search', {
    params,
    signal: options.signal,
    skipErrorToast: true
  })
  return data ?? { items: [], truncated: false }
}

export type { SessionFilterMatch, SessionSearchLimits }

/** 当前生效的会话搜索阈值（系统设置「会话搜索」）；取不到时由调用方回落缺省值。 */
export async function fetchSessionSearchLimits(): Promise<SessionSearchLimits> {
  const { data } = await api.get('/sessions/search-limits', { skipErrorToast: true })
  return data
}

export interface SessionFilterResult {
  /** 命中的主会话（含已归档），按最近活跃倒序 */
  items: Session[]
  /** 会话 id → 匹配信息 */
  matches: Record<string, SessionFilterMatch>
  /** 正文没扫完（超出扫描上限或超时）：结果可能不全 */
  partial: boolean
  /** 本次正文扫描实际覆盖的会话数 */
  scannedSessions: number
}

/** 左侧任务列表过滤：标题或用户消息正文命中关键词的主会话。groupKey 为空 = 全部工作区。 */
export async function filterSessions(
  keyword: string,
  options: { groupKey?: string | null; signal?: AbortSignal } = {},
): Promise<SessionFilterResult> {
  const params: Record<string, unknown> = { keyword }
  if (options.groupKey) params.groupKey = options.groupKey
  const { data } = await api.get('/sessions/filter', {
    params,
    signal: options.signal,
    skipErrorToast: true,
  })
  return data ?? { items: [], matches: {}, partial: false, scannedSessions: 0 }
}

// ─── 站内收件箱 ───

export type { InboxItem, InboxKind, InboxListResult, InboxPreference, InboxSource }

/** 收件箱列表（分页 page + size，unreadOnly 只看未读）。 */
export async function fetchInboxList(params?: {
  page?: number
  size?: number
  unreadOnly?: boolean
}): Promise<InboxListResult> {
  const { data } = await api.get('/inbox', { params })
  return data
}

/** 徽标数据源：服务端 COUNT 为唯一权威，前端禁止本地累加。 */
export async function fetchInboxUnreadCount(): Promise<{ unreadCount: number }> {
  const { data } = await api.get('/inbox/unread-count')
  return data
}

export async function markInboxItemRead(id: number): Promise<void> {
  await api.post(`/inbox/${id}/read`)
}

export async function markInboxAllRead(): Promise<void> {
  await api.post('/inbox/read-all')
}

export async function removeInboxItem(id: number): Promise<void> {
  await api.delete(`/inbox/${id}`)
}

export async function getInboxPreference(): Promise<InboxPreference> {
  const { data } = await api.get('/inbox/preferences')
  return data
}

export async function saveInboxPreference(payload: InboxPreference): Promise<InboxPreference> {
  const { data } = await api.put('/inbox/preferences', payload)
  return data
}

// ─── 每日运营摘要 ───

/** 「上一份摘要」三态：待生成 / 已发送 / 无事件未发送。 */
export type YesterdayDigestStatus = 'PENDING' | 'SENT' | 'QUIET'

export interface DigestPreferenceView {
  enabled: boolean
  /** HH:MM（Asia/Shanghai 口径）。 */
  pushTime: string
  outboundEnabled: boolean
  lastDigestDate: string | null
  yesterdayStatus: YesterdayDigestStatus
  /** 状态对应的被汇总日期（昨天）。 */
  yesterdayCoveredDate: string
}

export interface DigestSendNowResult {
  sent: boolean
  /** DISABLED=总开关关闭；QUIET=安静日无数据。 */
  reason?: 'DISABLED' | 'QUIET'
  /** 收件箱浓缩一行（sent=true 时返回）。 */
  line?: string
  coveredDate: string
}

export async function getDigestPreferences(): Promise<DigestPreferenceView> {
  const { data } = await api.get('/digest/preferences')
  return data
}

/** 增量保存：只传要改的字段，未传字段服务端保持原值。 */
export async function saveDigestPreferences(payload: {
  enabled?: boolean
  pushTime?: string
  outboundEnabled?: boolean
}): Promise<Omit<DigestPreferenceView, 'yesterdayStatus' | 'yesterdayCoveredDate'>> {
  const { data } = await api.patch('/digest/preferences', payload)
  return data
}

/** 试发昨日摘要（不推进 last_digest_date，可重复调用）。 */
export async function sendDigestNow(): Promise<DigestSendNowResult> {
  const { data } = await api.post('/digest/send-now')
  return data
}

// ─── 消息点踩反馈 ───

export type { FeedbackReason } from '@mao/contracts'
import type { FeedbackReason } from '@mao/contracts'

/** 提交（或覆盖）某条 assistant 消息的点踩。 */
export async function dislikeMessage(messageId: number, reason: FeedbackReason): Promise<void> {
  await api.put(`/feedback/messages/${messageId}/dislike`, { reason })
}
/** 取消某条消息的点踩。 */
export async function cancelDislikeMessage(messageId: number): Promise<void> {
  await api.delete(`/feedback/messages/${messageId}/dislike`)
}

/** 拉取当前用户在指定会话内已点踩的消息 ID 列表（用于会话历史回显）。 */
export async function fetchDislikedMessageIds(sessionId: number): Promise<number[]> {
  const { data } = await api.get('/feedback/messages/disliked-ids', { params: { sessionId } })
  return data?.ids ?? []
}

// ─── 长期记忆（跨会话记忆） ───

export type { MemoryScope, MemoryStatus, MemorySource, MemoryRule, CreateMemoryRuleRequest, UpdateMemoryRuleRequest } from '@mao/contracts'
import type { MemoryScope, MemoryStatus, MemorySource, MemoryRule, CreateMemoryRuleRequest, UpdateMemoryRuleRequest } from '@mao/contracts'

export interface MemoryItem {
  id: number
  scope: MemoryScope
  projectKey: string | null
  content: string
  source: MemorySource
  status: MemoryStatus
  originSessionId: number | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface MemoryPage {
  records: MemoryItem[]
  total: number
  current: number
  size: number
}

export interface MemoryListParams {
  page?: number
  pageSize?: number
  scope?: MemoryScope | null
  projectKey?: string | null
  status?: MemoryStatus | null
  /** 关键词：服务端对 content / project_key 做包含匹配（通配符按字面转义） */
  keyword?: string | null
}

export async function listMemories(params: MemoryListParams = {}): Promise<MemoryPage> {
  const { data } = await api.get('/memory', { params })
  return data
}

/** 会话存在性探测 + 跳转前校验（仅属主可见；不存在/非本人抛业务错误）。 */
export async function getSession(sessionId: number, options?: { skipErrorToast?: boolean }): Promise<unknown> {
  const config = options?.skipErrorToast
    ? { skipErrorToast: true }
    : undefined
  const { data } = await api.get(`/sessions/${sessionId}`, config)
  return data
}

export async function createMemory(payload: { scope: MemoryScope; content: string; projectKey?: string | null }): Promise<MemoryItem> {
  const { data } = await api.post('/memory', payload)
  return data
}

export async function updateMemory(
  id: number,
  payload: { content?: string; status?: MemoryStatus }
): Promise<MemoryItem> {
  const { data } = await api.patch(`/memory/${id}`, payload)
  return data
}

export async function deleteMemory(id: number): Promise<void> {
  await api.delete(`/memory/${id}`)
}

/** 会话最近一次压缩摘要的现值（技术方案 5.5）。 */
export interface SessionCompactionSummary {
  summaryText: string | null
  lastCompactedMsgId: number | null
  compactCount: number | null
  compactModel: string | null
  updatedAt: string | null
}

/** 读取会话压缩摘要现值；无压缩记录时后端 data 缺省，返回 null。 */
export async function getSessionCompaction(sessionId: number | string): Promise<SessionCompactionSummary | null> {
  const { data } = await api.get(`/sessions/${sessionId}/compaction`)
  return (data ?? null) as SessionCompactionSummary | null
}

export async function getMemorySettings(): Promise<{ autoCaptureEnabled: boolean }> {
  const { data } = await api.get('/memory/settings')
  return data
}

export async function saveMemorySettings(autoCaptureEnabled: boolean): Promise<void> {
  await api.patch('/memory/settings', { autoCaptureEnabled })
}

export async function listMemoryProjects(): Promise<string[]> {
  const { data } = await api.get('/memory/projects')
  return data?.projects ?? []
}

export async function listMemoryRules(): Promise<MemoryRule[]> {
  const { data } = await api.get('/memory/rules')
  return data?.rules ?? []
}

export async function createMemoryRule(payload: CreateMemoryRuleRequest): Promise<MemoryRule> {
  const { data } = await api.post('/memory/rules', payload)
  return data
}

export async function updateMemoryRule(id: number, payload: UpdateMemoryRuleRequest): Promise<MemoryRule> {
  const { data } = await api.patch(`/memory/rules/${id}`, payload)
  return data
}

export async function deleteMemoryRule(id: number): Promise<void> {
  await api.delete(`/memory/rules/${id}`)
}

// ─── 工作区总览与生命周期（技术方案 2026-10-29） ───

export async function fetchWorkspaceOverview(): Promise<WorkspaceOverviewResult> {
  const { data } = await api.get('/files/workspace-overview')
  return data ?? { entries: [], error: null }
}

/** 通道工作区展示信息（飞书私聊机器人名/头像、群聊群名/群头像）：解析不到的字段不下发，前端回退推导名/默认图标。 */
export interface ChannelWorkspaceLabel {
  path: string
  name: string
  avatar?: string
}

export async function fetchChannelWorkspaceLabels(): Promise<ChannelWorkspaceLabel[]> {
  const { data } = await api.get('/files/channel-workspace-labels')
  return data ?? []
}

export async function refreshWorkspaceOverview(path?: string | null): Promise<void> {
  await api.post('/files/workspace-overview/refresh', { path: path ?? null })
}

/** 删除确认弹层取活跃引用清单。失败返回 {ok:false}：弹层提示「读取失败」，
 *  不再与「无引用」视觉混淆（第九节 10）。后端删除接口对进行中引用仍回 409，此处失败不会导致误删。 */
export async function fetchWorkspaceReferences(path: string): Promise<{ ok: boolean; references: WorkspaceReference[] }> {
  try {
    const { data } = await api.get('/files/workspace-overview/references', { params: { path } })
    return { ok: true, references: data ?? [] }
  } catch {
    return { ok: false, references: [] }
  }
}

export async function deleteWorkspaceByPath(path: string): Promise<void> {
  await api.delete('/files/workspace-overview', { data: { path } })
}

// ─── 审批放行规则（LOCAL 工具审批 allowlist） ───

export type { ApprovalRuleType, ApprovalRuleScope } from '@mao/contracts'
import type { ApprovalRuleType, ApprovalRuleScope } from '@mao/contracts'

export interface ApprovalRule {
  id: number
  scope: ApprovalRuleScope
  sessionId: number | null
  ruleType: ApprovalRuleType
  ruleValue: string
  hitCount: number
  lastHitAt: string | null
  enabled: boolean
  /** 来源会话标题（scope=SESSION 时由后端 LEFT JOIN session 带出；USER 级为 null）。 */
  sessionTitle?: string | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface ApprovalRulePage {
  records: ApprovalRule[]
  total: number
}

export async function listApprovalRules(params: {
  page?: number
  pageSize?: number
  /** 级别筛选：USER（默认）/ SESSION；设置页二级 Tab 走此参数 */
  scope?: ApprovalRuleScope | null
  /** 类型筛选（服务端过滤，保证 tab 翻页口径一致）；空 = 全部 */
  ruleType?: ApprovalRuleType | null
} = {}): Promise<ApprovalRulePage> {
  const { data } = await api.get('/approval-rules', { params })
  return data
}

/** 创建用户级规则；服务端归一化（SHELL_PREFIX 取前两 token）并在响应中返回归一化后的值 */
export async function createApprovalRule(payload: { ruleType: ApprovalRuleType; ruleValue: string }): Promise<ApprovalRule> {
  const { data } = await api.post('/approval-rules', payload)
  return data
}

/** 会话级规则提升为用户级（复制语义：原会话级规则保留；同值幂等去重） */
export async function promoteApprovalRule(id: number): Promise<ApprovalRule> {
  const { data } = await api.post(`/approval-rules/${id}/promote`)
  return data
}

export async function updateApprovalRule(
  id: number,
  payload: { enabled?: boolean; ruleValue?: string }
): Promise<ApprovalRule> {
  const { data } = await api.patch(`/approval-rules/${id}`, payload)
  return data
}

export async function deleteApprovalRule(id: number): Promise<void> {
  await api.delete(`/approval-rules/${id}`)
}

// ─── 开放接口（API Token / Webhook 触发器 / 出站订阅） ───

export interface ApiTokenView {
  id: number
  name: string
  tokenPrefix: string
  /** 留有加密明文，可随时重新复制；旧版（V147 前）签发的 Token 为 false */
  canCopy: boolean
  scopes: string[]
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
  autoDisabledAt: string | null
  autoDisableReason: string | null
  logFullBody: boolean
  createdAt: string | null
}

export interface IssuedApiToken extends ApiTokenView {
  plainToken: string
}

export interface WebhookTriggerView {
  id: number
  name: string
  agentId: number
  sessionId: number | null
  enabled: boolean
  url: string | null
  pathToken?: string
  consecutiveFailures: number
  lastFiredAt: string | null
  createdAt: string | null
}

export interface CreatedWebhookTrigger {
  id: number
  pathToken: string
  plainSecret: string
  url: string
}

export interface OutboundSubscriptionView {
  id: number
  event: string
  targetUrl: string
  enabled: boolean
  createdAt: string | null
}

export interface CreatedOutboundSubscription {
  id: number
  event: string
  targetUrl: string
  plainSecret: string
}

export interface OutboundDeliveryView {
  id: number
  event: string
  status: string
  attemptCount: number
  lastHttpStatus: number | null
  lastError: string | null
  createdAt: string | null
  sentAt: string | null
}

export async function listApiTokens(): Promise<ApiTokenView[]> {
  const { data } = await api.get('/open/tokens')
  return data ?? []
}

export async function issueApiToken(payload: { name: string; scopes: string[] }): Promise<IssuedApiToken> {
  const { data } = await api.post('/open/tokens', payload)
  return data
}

/** 再次获取明文 Token（服务端解密 token_cipher）；旧版签发的 Token 会报错 */
export async function revealApiToken(id: number): Promise<string> {
  const { data } = await api.get(`/open/tokens/${id}/plain`)
  return data.plainToken
}

export async function revokeApiToken(id: number): Promise<void> {
  await api.delete(`/open/tokens/${id}`)
}

/** 永久删除。有效 Token 立即失效；调用流水保留。 */
export async function deleteApiToken(id: number): Promise<void> {
  await api.delete(`/open/tokens/${id}/permanent`)
}

export async function setTokenLogFullBody(id: number, enabled: boolean): Promise<void> {
  await api.put(`/open/tokens/${id}/log-full-body`, { enabled })
}

export async function reEnableToken(id: number): Promise<void> {
  await api.post(`/open/tokens/${id}/re-enable`)
}

export interface OpenApiCallView {
  id: number
  tokenId: number | null
  triggerId: number | null
  agentId: number | null
  userId: number | null
  sessionId: number | null
  source: string
  sourceIp: string | null
  httpStatus: number | null
  outcome: string
  errorCode: string | null
  errorSummary: string | null
  durationMs: number | null
  executionMs: number | null
  queueWaitMs: number | null
  createdAt: string | null
  requestSummaryJson?: string | null
  requestFullJson?: string | null
}

export interface OpenApiCallPage {
  records: OpenApiCallView[]
  total: number
}

export async function listOpenApiCalls(params: {
  tokenId?: number
  triggerId?: number
  page?: number
  size?: number
}): Promise<OpenApiCallPage> {
  const { data } = await api.get('/open/calls', { params })
  return data ?? { records: [], total: 0 }
}

export async function getOpenApiCall(id: number): Promise<OpenApiCallView> {
  const { data } = await api.get(`/open/calls/${id}`)
  return data
}

export async function listWebhookTriggers(): Promise<WebhookTriggerView[]> {
  const { data } = await api.get('/open/triggers')
  return data ?? []
}

export async function createWebhookTrigger(payload: { name: string; agentId: number; sessionId?: number | null }): Promise<CreatedWebhookTrigger> {
  const { data } = await api.post('/open/triggers', payload)
  return data
}

export async function updateWebhookTrigger(id: number, payload: { name?: string; agentId?: number; sessionId?: number | null; enabled?: boolean }): Promise<void> {
  await api.put(`/open/triggers/${id}`, payload)
}

export async function deleteWebhookTrigger(id: number): Promise<void> {
  await api.delete(`/open/triggers/${id}`)
}

export async function rotateWebhookTriggerSecret(id: number): Promise<{ plainSecret: string }> {
  const { data } = await api.post(`/open/triggers/${id}/rotate-secret`)
  return data
}

export async function listOutboundSubscriptions(): Promise<OutboundSubscriptionView[]> {
  const { data } = await api.get('/open/subscriptions')
  return data ?? []
}

export async function createOutboundSubscription(payload: { event: string; targetUrl: string }): Promise<CreatedOutboundSubscription> {
  const { data } = await api.post('/open/subscriptions', payload)
  return data
}

export async function setOutboundSubscriptionEnabled(id: number, enabled: boolean): Promise<void> {
  await api.put(`/open/subscriptions/${id}`, { enabled })
}

export async function deleteOutboundSubscription(id: number): Promise<void> {
  await api.delete(`/open/subscriptions/${id}`)
}

export async function listOutboundDeliveries(subscriptionId: number): Promise<OutboundDeliveryView[]> {
  const { data } = await api.get(`/open/subscriptions/${subscriptionId}/deliveries`)
  return data ?? []
}

/** 测试投递结果（零写库，仅同步返回）：error 已含「目标返回 4xx/5xx」或超时文案。 */
export interface OutboundSubscriptionTestResult {
  success: boolean
  httpStatus: number | null
  error: string | null
  durationMs: number
}

export async function testOutboundSubscription(id: number): Promise<OutboundSubscriptionTestResult> {
  const { data } = await api.post(`/open/subscriptions/${id}/test`)
  return data
}

// ─── 自助改密（登录态即可，无需 user:write） ───

export interface ChangeOwnPasswordPayload {
  oldPassword: string
  newPassword: string
  confirmPassword: string
}

export async function changeOwnPassword(payload: ChangeOwnPasswordPayload): Promise<void> {
  await api.put('/users/me/password', payload)
}

export interface SessionShareInfo {
  token: string
  messageWatermark: number
  viewCount: number
  createdAt?: string | null
  expiresAt?: string | null
  lastViewedAt?: string | null
}

export async function getSessionShare(sessionId: string): Promise<SessionShareInfo | null> {
  const { data } = await api.get(`/sessions/${sessionId}/share`)
  return data ?? null
}

export async function createSessionShare(
  sessionId: string,
  payload: { publicLink?: boolean; expiresInDays?: number } = {},
): Promise<SessionShareInfo> {
  const { data } = await api.post(`/sessions/${sessionId}/share`, payload)
  return data
}

export async function refreshSessionShare(sessionId: string): Promise<SessionShareInfo> {
  const { data } = await api.put(`/sessions/${sessionId}/share`)
  return data
}

export async function revokeSessionShare(sessionId: string): Promise<void> {
  await api.delete(`/sessions/${sessionId}/share`)
}

// ─── 我的用量（顶栏抽屉：总览 / 趋势 / 明细） ───
//
// 用量类型（周期枚举 / 聚合行 / 总览与趋势响应）契约下沉 @mao/contracts
// （2026-11-10 用户用量方案），此处只 import type；admin 用户详情抽屉的
// "用量" Tab 消费同一份契约。

import type {
  MyUsageSummary,
  MyUsageTrends,
  UsageDateRange,
  UsageRange,
} from '@mao/contracts'

export type { MyUsageSummary, MyUsageTrends, UsageDateRange, UsageRange } from '@mao/contracts'

export interface MyLlmCallRecord {
  id: number
  createdAt: string | null
  scene: string | null
  modelName: string | null
  providerModelId: string | null
  promptTokens: number | null
  completionTokens: number | null
  cachedTokens: number | null
  totalTokens: number | null
  /** 请求体估算字节数。null = 未记录（历史行 / 图片生成） */
  requestBytes: number | null
  firstTokenMs: number | null
  durationMs: number | null
  success: number | null
  /** 是否取消（0/1，读时按 error_message 推导）：取消不是失败，表格单列一档 */
  cancelled: number | null
  sessionId: number | null
}

/** 我的用量总览：指定周期（缺省由后端回落 last30）总账 + 按模型 + 按场景。 */
export async function fetchMyUsageSummary(
  range: UsageRange,
  dateRange?: UsageDateRange,
): Promise<MyUsageSummary> {
  const { data } = await api.get('/llm-calls/me/summary', { params: { range, ...dateRange } })
  return data
}

/** 我的用量趋势：指定周期按天/小时分桶（后端补零，序列连续无缺口）。 */
export async function fetchMyUsageTrends(
  range: UsageRange,
  granularity: 'day' | 'hour' = 'day',
  dateRange?: UsageDateRange,
): Promise<MyUsageTrends> {
  const { data } = await api.get('/llm-calls/me/trends', { params: { range, granularity, ...dateRange } })
  return data
}

/** 我的调用明细（分页；场景 / 模型 / 成败 / 会话筛选，后端 /v1/llm-calls/me 均已支持）。 */
export async function fetchMyLlmCalls(params: {
  page?: number
  size?: number
  scene?: string
  modelId?: number
  success?: boolean
  /** 取消筛选（第三态）：true = 只要取消，false = 排除取消 */
  cancelled?: boolean
  /** 会话筛选：正整数会话 ID，后端按 JWT 当前用户 + session_id 过滤 */
  sessionId?: number
}): Promise<{ records: MyLlmCallRecord[]; total: number; page: number; size: number }> {
  const { data } = await api.get('/llm-calls/me', { params })
  return data
}

// ── 用量预算（/v1/me/budgets）─────────────────────────────────────────────

export type { BudgetScope, BudgetLimitType, BudgetAction, BudgetStatus, MyBudgetItemVO, MyBudgetsVO } from '@mao/contracts'
import type { MyBudgetsVO } from '@mao/contracts'

/** 对我生效的用量预算（GLOBAL + 本人 USER scope；月度周期，服务器本地时区；单位两侧同口径）。 */
export async function fetchMyBudgets(): Promise<MyBudgetsVO> {
  const { data } = await api.get('/me/budgets')
  return data
}

// ── 信号哨兵（/v1/signal-watchers）─────────────────────────────────────────

export type { SignalCompareMode, SignalTriggerMode, SignalBusyMode, SignalWatcherStatus, SignalProbeType } from '@mao/contracts'
import type { SignalBusyMode, SignalCompareMode, SignalTriggerMode, SignalWatcherStatus, SignalProbeType } from '@mao/contracts'

export interface SignalWatcherView {
  id: number
  name: string
  agentId: number
  url: string
  method: string
  /** 请求头；敏感值已打码为 ••••（服务端 mask）。 */
  headers: Record<string, string>
  hasBody: boolean
  bodyLength: number
  intervalMinutes: number
  compareMode: SignalCompareMode
  jsonPath: string | null
  promptTemplate: string
  /** 探针类型（V189）：HTTP / SCRIPT。 */
  probeType: SignalProbeType
  /** 脚本路径（仅 SCRIPT）：项目工作区内相对路径 `<slug>/<子路径>`。 */
  scriptPath: string | null
  /** 脚本超时秒数（仅 SCRIPT；null=默认 60）。 */
  scriptTimeoutSeconds: number | null
  status: SignalWatcherStatus
  /** 触发方式：NEW_SESSION=每次新建会话，REUSE_SESSION=复用自己的会话，SPECIFIED_SESSION=指定执行会话。 */
  triggerMode: SignalTriggerMode
  /** 忙时行为（V244）：QUEUE=排队（默认），INTERRUPT=插队纠偏；NEW_SESSION 恒为 QUEUE。 */
  busyMode: SignalBusyMode
  /** REUSE_SESSION 模式当前复用的会话 id（只读；指针由系统维护，不接受提交）。 */
  reuseSessionId: number | null
  /** SPECIFIED_SESSION 模式的执行会话 id（只读；保存时服务端已校验归属）。 */
  specifiedSessionId: number | null
  /** 连续失败自动停用阈值（V243）：null=关闭（永不自动停用）。 */
  autoPauseThreshold: number | null
  lastValueHash: string | null
  /** 上次判定内容片段（透出：失败行「上次正常值」用；失败不覆盖它）。 */
  lastValueSnippet: string | null
  /** 上次变化的旧/新值（列表卡一句「上次变化」的数据源；从未变化 / 已重置基线时为 null）。 */
  lastChangeOldSnippet: string | null
  lastChangeNewSnippet: string | null
  lastCheckedAt: string | null
  lastChangedAt: string | null
  consecutiveFailures: number
  createdAt: string | null
}

export interface SignalWatcherCheckView {
  id: number
  checkedAt: string | null
  httpStatus: number | null
  /** 脚本探针的退出码（V189）；HTTP 探针恒 null。 */
  exitCode: number | null
  valueHash: string | null
  /** 本次判定所对照的上次值 / 本次值片段（V185）；失败行与上线前历史行为 null。 */
  oldValueSnippet: string | null
  newValueSnippet: string | null
  changed: number
  triggeredSessionId: number | null
  error: string | null
  durationMs: number | null
  warning: string | null
}

export interface SignalWatcherCheckPage {
  rows: SignalWatcherCheckView[]
  total: number
}

export interface SignalWatcherTestResult {
  httpStatus: number | null
  /** 脚本探针的退出码（V189）；HTTP 探针恒 null。 */
  exitCode: number | null
  durationMs: number
  valueHash: string | null
  parseOk: boolean
  sample: string
  error: string | null
}

export interface SignalWatcherInput {
  name: string
  agentId: number
  /** 探测地址（仅 HTTP 哨兵；SCRIPT 哨兵不下发，服务端按类型归空）。 */
  url?: string
  /** HTTP 方法（仅 HTTP 哨兵）：GET / POST。 */
  method?: string
  /**
   * 请求头整体下发；省略该键 = 服务端保留原值（`undefined`），
   * 显式 `null` / `{}` = 清空。前端按「未填任何请求头就不下发」的语义省略。
   */
  headers?: Record<string, string> | null
  /** 同 headers：省略 = 保留原值，`null` = 清空（POST 下不可为空）。 */
  body?: string | null
  intervalMinutes: number
  compareMode: SignalCompareMode
  jsonPath?: string | null
  promptTemplate: string
  /** 探针类型（V189）；缺省 = HTTP。 */
  probeType?: SignalProbeType
  /** 脚本路径（仅 SCRIPT）：键存在且 null = 清空，省略 = 编辑时保留库值。 */
  scriptPath?: string | null
  /** 脚本超时秒数（仅 SCRIPT）：null = 回到默认 60，省略 = 编辑时保留库值。 */
  scriptTimeoutSeconds?: number | null
  /** 触发方式；缺省 = NEW_SESSION（保持现状语义）。 */
  triggerMode?: SignalTriggerMode
  /**
   * 忙时行为（V244）：QUEUE=排队（默认），INTERRUPT=插队纠偏（仅 REUSE_SESSION /
   * SPECIFIED_SESSION 可配；NEW_SESSION 提交 INTERRUPT 会被服务端拒绝）。
   */
  busyMode?: SignalBusyMode
  /**
   * 指定执行会话 id（仅 SPECIFIED_SESSION 模式下发）：省略该键 = 服务端保留原值，
   * `null` = 清空。非指定模式不下发（服务端单侧归空清列）。
   */
  specifiedSessionId?: number | null
  /**
   * 连续失败自动停用阈值（V243，1~100）：省略该键 = 服务端保留原值，
   * `null` = 关闭（永不自动停用）。新建缺省 = 关闭。
   */
  autoPauseThreshold?: number | null
  /**
   * 复制源哨兵 id（仅新建生效）：敏感请求头与请求体由后端从源行解密继承，
   * 前端不下发明文。reuseSessionId 刻意不在入参里——指针系统维护。
   */
  copyFrom?: number
}

export async function listSignalWatchers(params?: { sessionId?: number }): Promise<SignalWatcherView[]> {
  const { data } = await api.get('/signal-watchers', params?.sessionId != null ? { params: { sessionId: params.sessionId } } : undefined)
  return data ?? []
}

export interface SessionScheduledTaskView {
  id: number
  userId: number
  agentId: number
  sessionId: number
  name: string
  prompt: string
  cronExpression: string
  status: string
  once?: number | null
  lastFireTime: string | null
  lastExecutionStatus: string | null
  nextFireTime: string | null
  fireCount: number
  finished: number
  finishedAt: string | null
  consecutiveFailures?: number
  retryMax?: number
  retryIntervalMinutes?: number
  missedPolicy?: string | null
  createdAt: string
  updatedAt?: string
}

export interface SessionScheduledTaskRunView {
  id: number
  taskId: number
  fireTime: string
  attempt: number
  status: string
  sessionId: number
  durationMs: number | null
  costMicros: number | null
  errorSummary: string | null
  nextRetryAt: string | null
}

/** 查询当前用户定时任务；传 sessionId 时仅返回绑定到该会话的任务（前端亦按 sessionId 兜底过滤）。 */
export async function listScheduledTasks(params?: { sessionId?: number }): Promise<SessionScheduledTaskView[]> {
  const { data } = await api.get(
    '/scheduled-tasks',
    params?.sessionId != null ? { params: { sessionId: params.sessionId } } : undefined,
  )
  const list: SessionScheduledTaskView[] = Array.isArray(data) ? data : []
  if (params?.sessionId != null) {
    return list.filter((t) => Number(t.sessionId) === params.sessionId)
  }
  return list
}

/** 新建定时任务请求体：归属取 JWT，agentId 由所选会话推导，不接收 status。 */
export interface ScheduledTaskCreatePayload {
  sessionId: number
  name: string
  prompt: string
  cronExpression: string
  once?: boolean
  retryMax?: number
  retryIntervalMinutes?: number
  missedPolicy?: 'RUN_ONCE' | 'SKIP'
}

/** 新建定时任务：POST /scheduled-tasks，返回新任务（与列表行同形）。 */
export async function createScheduledTask(payload: ScheduledTaskCreatePayload): Promise<SessionScheduledTaskView> {
  const { data } = await api.post('/scheduled-tasks', payload)
  return data
}

/** 新建对话框的执行会话选项：GET /sessions?keyword=，默认仅返回本人 ACTIVE 主会话。 */
export interface ScheduledTaskSessionOption {
  id: number
  title: string
  agentId: number | null
  agentName: string | null
  executionMode: string | null
}

export async function listScheduledTaskSessionOptions(keyword?: string): Promise<ScheduledTaskSessionOption[]> {
  const { data } = await api.get('/sessions', {
    params: keyword != null && keyword.trim() !== '' ? { keyword: keyword.trim() } : undefined,
    skipErrorToast: true,
  })
  // GET /v1/sessions 返回 SessionVO[]（Result 已被拦截器解包，{ data } 即数组）。
  const list = (Array.isArray(data) ? data : []) as Array<{
    id?: number | null
    title?: string | null
    sessionType?: string | null
    agentId?: number | null
    agentName?: string | null
    executionMode?: string | null
  }>
  return list
    .filter((s) => (s.sessionType ?? 'NORMAL') === 'NORMAL' && s.agentId != null)
    .map((s) => ({
      id: Number(s.id),
      title: String(s.title ?? '').trim() || '未命名会话',
      agentId: Number(s.agentId),
      agentName: s.agentName ?? null,
      executionMode: s.executionMode ?? null,
    }))
}

export async function setScheduledTaskStatus(id: number, status: 'ACTIVE' | 'PAUSED'): Promise<SessionScheduledTaskView> {
  const { data } = await api.put(`/scheduled-tasks/${id}`, { status })
  return data
}

export async function runScheduledTaskNow(id: number): Promise<unknown> {
  const { data } = await api.post(`/scheduled-tasks/${id}/run`)
  return data
}

export async function listScheduledTaskRuns(id: number, limit = 10): Promise<SessionScheduledTaskRunView[]> {
  const { data } = await api.get(`/scheduled-tasks/${id}/runs`, { params: { limit } })
  return Array.isArray(data) ? data : []
}

export async function createSignalWatcher(payload: SignalWatcherInput): Promise<SignalWatcherView> {
  const { data } = await api.post('/signal-watchers', payload)
  return data
}

export async function updateSignalWatcher(id: number, payload: Partial<SignalWatcherInput>): Promise<SignalWatcherView> {
  const { data } = await api.put(`/signal-watchers/${id}`, payload)
  return data
}

export async function deleteSignalWatcher(id: number): Promise<void> {
  await api.delete(`/signal-watchers/${id}`)
}

/** 启停：status 仅支持 ACTIVE/PAUSED（DISABLED 为系统终态，需重新启用）。 */
export async function setSignalWatcherStatus(id: number, status: 'ACTIVE' | 'PAUSED'): Promise<SignalWatcherView> {
  const { data } = await api.post(`/signal-watchers/${id}/status`, { status })
  return data
}

export async function listSignalWatcherChecks(
  id: number,
  params: { page?: number; size?: number } = {},
): Promise<SignalWatcherCheckPage> {
  const { data } = await api.get(`/signal-watchers/${id}/checks`, { params })
  return data ?? { rows: [], total: 0 }
}

/** 立即执行一次探针：不触发、不写库，用于保存前验证 URL/判定模式可用。 */
export async function testSignalWatcher(id: number): Promise<SignalWatcherTestResult> {
  const { data } = await api.post(`/signal-watchers/${id}/test`)
  return data
}

// ---------------------------------------------------------------- 三级环境变量

export interface EnvVariableView {
  id: number
  envKey: string
  note?: string | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface EnvVariablePayload {
  envKey?: string
  envValue: string
  note?: string | null
}

export interface WorkspaceEnvVariablePayload extends EnvVariablePayload {
  workspacePath: string
}

export interface EffectiveEnvItem {
  envKey: string
  source: 'SYSTEM' | 'USER' | 'WORKSPACE' | 'BUILTIN' | 'INHERITED'
  note: string | null
}

export interface EffectiveEnvView {
  enabled: boolean
  items: EffectiveEnvItem[]
  totals: { system: number; user: number; workspace: number; builtin: number; inherited: number }
}

export async function listEnvVariables(): Promise<EnvVariableView[]> {
  const { data } = await api.get('/user/env-variables')
  return data ?? []
}

export async function createEnvVariable(payload: EnvVariablePayload): Promise<EnvVariableView> {
  const { data } = await api.post('/user/env-variables', payload)
  return data
}

export async function updateEnvVariable(id: number, payload: EnvVariablePayload): Promise<EnvVariableView> {
  const { data } = await api.put(`/user/env-variables/${id}`, payload)
  return data
}

export async function deleteEnvVariable(id: number): Promise<void> {
  await api.delete(`/user/env-variables/${id}`)
}

export async function listWorkspaceEnvVariables(workspace?: string | null): Promise<EnvVariableView[]> {
  const { data } = await api.get('/user/workspace-env-variables', {
    params: workspace ? { workspace } : {}
  })
  return data ?? []
}

export async function createWorkspaceEnvVariable(payload: WorkspaceEnvVariablePayload): Promise<EnvVariableView> {
  const { data } = await api.post('/user/workspace-env-variables', payload)
  return data
}

export async function updateWorkspaceEnvVariable(id: number, payload: EnvVariablePayload): Promise<EnvVariableView> {
  const { data } = await api.put(`/user/workspace-env-variables/${id}`, payload)
  return data
}

export async function deleteWorkspaceEnvVariable(id: number): Promise<void> {
  await api.delete(`/user/workspace-env-variables/${id}`)
}

/** 会话最终生效变量（配置态视图：三层 + 内置 + 继承，值一律不回显）。 */
export async function getEffectiveEnv(sessionId: number): Promise<EffectiveEnvView> {
  const { data } = await api.get(`/sessions/${sessionId}/effective-env`)
  return data
}


// ========== 浏览器直播回放（V202，技术方案 2026-11-22 §4.1）==========


/** 场次列表（含 endedAt=null 的未结算场），按开始时间倒序。 */
export async function listBrowserReplays(sessionId: number | string): Promise<ReplaySummary[]> {
  const { data } = await api.get(`/sessions/${sessionId}/browser-live/replays`)
  return (data ?? []) as ReplaySummary[]
}

/** 跨会话回放列表查询参数（技术方案 2026-11-27 §4.2）：时间窗三选一，均缺时后端兜底 30D。 */
export interface BrowserReplayListAllParams {
  /** 预设档位 1D / 3D / 7D / 30D / 90D / ALL（后端按 Asia/Shanghai 日历计算窗口） */
  range?: string
  /** 自定义起始日 YYYY-MM-DD（显式传入优先于 range） */
  dateFrom?: string
  /** 自定义结束日 YYYY-MM-DD */
  dateTo?: string
  page?: number
  /** 默认 20，后端上限 200 */
  size?: number
  /** 跳过 30s 结果缓存 */
  refresh?: boolean
}

/**
 * 本人跨会话回放列表（CLOUD，技术方案 2026-11-27 §4.2）：扫服务端 runtime 目录，
 * 服务端只可能存在 CLOUD 录制，列表项 executionMode 恒为 CLOUD（LOCAL 录制在本机，见 IPC）。
 */
export async function listBrowserReplaysAll(params: BrowserReplayListAllParams = {}): Promise<BrowserReplayListResult> {
  const query: Record<string, string | number> = {}
  if (params.range) query.range = params.range
  if (params.dateFrom) query.dateFrom = params.dateFrom
  if (params.dateTo) query.dateTo = params.dateTo
  if (params.page != null) query.page = params.page
  if (params.size != null) query.size = params.size
  if (params.refresh) query.refresh = 1
  const { data } = await api.get('/browser-live/replays', { params: query })
  return (data ?? { records: [] as BrowserReplayListItem[], total: 0, page: 1, size: 20 }) as BrowserReplayListResult
}

/** 单场 manifest + 全量帧索引；场次不存在（已被清理 / 未录制）返回 null。 */
export async function fetchBrowserReplayTimeline(sessionId: number | string, liveId: string): Promise<ReplayTimeline | null> {
  try {
    const { data } = await api.get(`/sessions/${sessionId}/browser-live/replays/${encodeURIComponent(liveId)}/timeline`, {
      skipErrorToast: true, // 404（场次已清理）是正常分支，不弹错误条
    })
    return (data ?? null) as ReplayTimeline | null
  } catch (e) {
    const status = (e as { response?: { status?: number } }).response?.status
    if (status === 404) return null
    throw e
  }
}

/** 单帧 JPEG 字节（方案 2026-11-28 §6.4.4：去掉 base64 弯路，HTTP 本就返回 image/jpeg 字节）；缺失/过期返回 null。 */
export async function fetchBrowserReplayFrame(sessionId: number | string, liveId: string, seq: number): Promise<Uint8Array | null> {
  try {
    const response = await api.get(`/sessions/${sessionId}/browser-live/replays/${encodeURIComponent(liveId)}/frames/${seq}`, {
      responseType: 'arraybuffer',
      skipErrorToast: true,
    })
    const buffer = (response as { data?: ArrayBuffer }).data
    if (!buffer || buffer.byteLength === 0) return null
    return new Uint8Array(buffer)
  } catch (e) {
    const status = (e as { response?: { status?: number } }).response?.status
    if (status === 404) return null
    throw e
  }
}

// ── 用户级 Agent 默认模型偏好（/v1/users/me/agent-models；方案 2026-12-15 §6.2） ──

export type { UserAgentModelItemVO, UserAgentModelListVO } from '@mao/contracts'
import type { UserAgentModelListVO } from '@mao/contracts'

/** 当前用户的 Agent 模型偏好列表（含全局开关状态、后台默认模型名）。 */
export async function getUserAgentModels(): Promise<UserAgentModelListVO> {
  const { data } = await api.get('/users/me/agent-models')
  return data
}

/** 保存某个 Agent 的个人默认模型（modelId 必须为客户端可选模型）。 */
export async function saveUserAgentModelPreference(agentId: number | string, modelId: number): Promise<void> {
  await api.put(`/users/me/agent-models/${agentId}`, { modelId })
}

/** 清除某个 Agent 的个人默认模型（回落到后台默认）。 */
export async function clearUserAgentModelPreference(agentId: number | string): Promise<void> {
  await api.delete(`/users/me/agent-models/${agentId}`)
}
