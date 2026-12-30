import type { DeliveryRef, ToolApprovalMarkMode } from '@mao/contracts'

export interface ToolCall {
  id: string
  name: string
  input?: Record<string, unknown>
  result?: string
  summary?: string
  preview?: {
    media_type?: string
    mime?: string
    /** 旧响应 / 导出仍可能内联 base64；compact 列表已改为按需取，见下方定位字段 */
    data_uri?: string
    path?: string
    /** compact 列表里图片只留定位信息，展开工具卡片时再向附件端点取字节 */
    sessionId?: string
    messageId?: string
    attachmentIndex?: number
  }
  status: 'pending' | 'running' | 'success' | 'error'
  isExpanded: boolean
  argsStreaming?: boolean
  argumentsText?: string
  /** 替我审批 / 前置决策 / 规则放行；未经审批放行的调用为空。 */
  approvalMark?: {
    mode: ToolApprovalMarkMode
    approved: boolean
    reason: string
    ruleId?: number
  }
  /** 工具实现内已截断输出（结果 JSON 顶层 truncated===true）。 */
  resultTruncated?: boolean
  /** 执行中走表的起点（epoch ms）；历史完成调用没有该字段。 */
  startedAtMs?: number
}

export type FileChangeType = 'CREATED' | 'MODIFIED' | 'DELETED' | 'RENAMED' | 'COPIED' | string

export interface FileChange {
  path: string
  type: FileChangeType
  linesAdded: number
  linesDeleted: number
  toolCallId?: string
  diffMode?: 'SNAPSHOT' | 'PATCH' | 'UNSUPPORTED'
  beforeContent?: string
  afterContent?: string
  patchContent?: string
  patchTruncated?: boolean
  diffUnavailableReason?: string
}

/** round 仅实时流式展示使用，历史消息没有该字段。 */
export type MessageSegment =
  | { type: 'text'; content: string; round?: number }
  | { type: 'tool'; callId: string; round?: number }
  | { type: 'thinking'; content: string; round?: number }

/** 最终回复 metadata.citations 中的合法来源条目。 */
export interface Citation {
  n: number
  url: string
  title: string
}

/** send_image / send_file 的投递信息，供轮次汇总展示。 */
export interface SendDelivery {
  kind: 'image' | 'file'
  url?: string
  ref?: DeliveryRef
  mime?: string
  bytes?: number
  filename: string
}

/** 执行进展播报：按 anchorMsgId 内联到对应助手消息之后。 */
export interface ProgressNote {
  id: string
  text: string
  round: number
  anchorMsgId: string | null
  createdAt?: string
}

/** 上下文压缩事件：boundaryMsgId 是消息流中的分隔锚点。 */
export interface CompactionEvent {
  id: string
  triggerMode: 'request_start' | 'mid_loop' | string
  prevBoundaryMsgId: string
  boundaryMsgId: string
  compactedMessageCount: number
  summaryTokens: number
  savedTokens: number
  durationMs: number
  compactModel?: string
  createdAt?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  thinkingContent?: string
  createdAt: string
  updatedAt?: string
  images?: string[]
  toolCalls?: ToolCall[]
  segments?: MessageSegment[]
  fileChanges?: FileChange[]
  durationMs?: number
  metadata?: Record<string, unknown>
  /** 已解析的来源列表；admin 正文只剥引用标记，不渲染来源区。 */
  citations?: Citation[]
  /** 展示期相邻纯工具消息合并来源，用于找回播报/压缩锚点。 */
  mergedSourceIds?: string[]
}

export function normalizeMessageRole(role: string): ChatMessage['role'] {
  const r = (role || '').toLowerCase()
  if (r === 'user' || r === 'assistant' || r === 'system') return r
  return 'assistant'
}
