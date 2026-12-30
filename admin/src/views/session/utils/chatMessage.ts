import {
  normalizeMessageRole,
  type ChatMessage,
  type Citation,
  type CompactionEvent,
  type MessageSegment,
  type ProgressNote,
  type ToolCall
} from '../types/chat'
import { isToolApprovalMarkMode } from '@mao/contracts'
import { maskCloudApprovalDenial } from '../../../utils/cloudApprovalMask'

export function parseToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw == null || raw === '') return undefined
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function parseMetadataObject(metadata: unknown): Record<string, unknown> | undefined {
  if (metadata == null) return undefined
  if (typeof metadata === 'object' && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>
  }
  if (typeof metadata === 'string') {
    try {
      const parsed = JSON.parse(metadata)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

export function extractToolPreviewFromMetadata(metadata: unknown): ToolCall['preview'] | undefined {
  const root = parseMetadataObject(metadata)
  const attachments = root?.attachments
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined
  const first = attachments[0] as { mime?: string; path?: string; data_uri?: string }
  if (first?.data_uri) {
    // 旧载荷 / 导出文件仍是内联 base64，直接渲染
    return {
      media_type: 'image',
      mime: first.mime,
      data_uri: first.data_uri
    }
  }
  // compact 列表不再内联图片，只留定位信息；展开工具卡片时按需取
  return {
    media_type: 'image',
    mime: first?.mime,
    path: first?.path,
    attachmentIndex: 0
  }
}

/** 从 TOOL metadata 提取审批放行标记（替我审批 / 前置决策 / 规则放行）。 */
export function extractApprovalMarkFromMetadata(metadata: unknown): ToolCall['approvalMark'] | undefined {
  const mark = parseMetadataObject(metadata)?.approvalMark
  if (mark == null || typeof mark !== 'object') return undefined
  const node = mark as { mode?: unknown; approved?: unknown; reason?: unknown; ruleId?: unknown }
  if (!isToolApprovalMarkMode(node.mode)) return undefined
  if (typeof node.approved !== 'boolean') return undefined
  return {
    mode: node.mode,
    approved: node.approved,
    reason: typeof node.reason === 'string' ? node.reason : '',
    ...(node.mode === 'rule' && typeof node.ruleId === 'number' ? { ruleId: node.ruleId } : {})
  }
}

/** 后端在工具实现内已截断输出（结果 JSON 顶层 truncated===true）。 */
export function extractResultTruncatedFromMetadata(metadata: unknown): boolean {
  return parseMetadataObject(metadata)?.resultTruncated === true
}

/** 提取合法引用来源，按 n 升序并去重；admin 正文沿用剥标记策略。 */
export function extractCitationsFromMetadata(metadata: unknown): Citation[] {
  const raw = parseMetadataObject(metadata)?.citations
  if (!Array.isArray(raw)) return []
  const out: Citation[] = []
  for (const item of raw) {
    if (item == null || typeof item !== 'object') continue
    const node = item as { n?: unknown; url?: unknown; title?: unknown }
    if (typeof node.n !== 'number' || !Number.isInteger(node.n) || node.n < 1) continue
    if (typeof node.url !== 'string' || !/^https?:\/\//i.test(node.url)) continue
    out.push({ n: node.n, url: node.url, title: typeof node.title === 'string' ? node.title : '' })
  }
  const seen = new Set<number>()
  return out
    .sort((a, b) => a.n - b.n)
    .filter(c => (seen.has(c.n) ? false : (seen.add(c.n), true)))
}

function optionalStartedAtMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** OpenAI / 后端 ToolCall → 前端 UI 结构 */
export function normalizeApiToolCall(
  tc: Record<string, unknown>,
  overrides?: Partial<ToolCall>
): ToolCall {
  const fn = tc.function as { name?: string; arguments?: unknown } | undefined
  const base = {
    id: String(tc.id ?? overrides?.id ?? ''),
    summary: (tc.summary as string | undefined) ?? overrides?.summary,
    approvalMark: (tc.approvalMark as ToolCall['approvalMark'] | undefined) ?? overrides?.approvalMark,
    resultTruncated: tc.resultTruncated === true || overrides?.resultTruncated === true
      ? true
      : undefined,
    startedAtMs: optionalStartedAtMs(tc.startedAtMs) ?? overrides?.startedAtMs,
    argsStreaming: typeof tc.argsStreaming === 'boolean' ? tc.argsStreaming : overrides?.argsStreaming,
    argumentsText: typeof tc.argumentsText === 'string' ? tc.argumentsText : overrides?.argumentsText,
    isExpanded: false
  }
  if (fn) {
    return {
      ...base,
      name: String(fn.name ?? ''),
      input: parseToolArguments(fn.arguments),
      result: overrides?.result,
      status: (tc.status as ToolCall['status'] | undefined) ?? overrides?.status ?? 'success'
    }
  }

  return {
    ...base,
    name: String(tc.name ?? ''),
    input: (tc.input as Record<string, unknown> | undefined) ?? parseToolArguments(tc.arguments),
    result: (tc.result as string | undefined) ?? overrides?.result,
    status: (tc.status as ToolCall['status']) ?? overrides?.status ?? 'success'
  }
}

const TASK_TOOL_NAMES = new Set(['task_create', 'task_update', 'task_delete', 'task_list'])

export function normalizeToolCallsList(raw: unknown): ToolCall[] {
  if (!raw) return []
  let list: unknown[] = []
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw) as unknown[]
    } catch {
      return []
    }
  } else if (Array.isArray(raw)) {
    list = raw
  } else {
    return []
  }
  return list
    .filter((item): item is Record<string, unknown> => item != null && typeof item === 'object')
    .map(tc => normalizeApiToolCall(tc))
}

function filterTaskTools(toolCalls: ToolCall[]): ToolCall[] {
  return toolCalls.filter(tc => !TASK_TOOL_NAMES.has(tc.name))
}

export function buildSegmentsFromContentAndTools(
  content: string,
  toolCalls: ToolCall[]
): MessageSegment[] {
  const segments: MessageSegment[] = []
  if (content?.trim()) {
    segments.push({ type: 'text', content })
  }
  for (const tc of toolCalls) {
    if (tc.id) {
      segments.push({ type: 'tool', callId: tc.id })
    }
  }
  return segments
}

/** compact 列表的图片预览只带附件下标，这里补上会话 / 消息 id 供 ToolCallCard 按需取图。 */
function attachPreviewLocator(
  preview: ToolCall['preview'] | undefined,
  sessionId: string | undefined,
  messageId: unknown
): ToolCall['preview'] | undefined {
  if (preview == null || preview.data_uri != null) return preview
  if (sessionId == null || messageId == null) return preview
  return { ...preview, sessionId, messageId: String(messageId) }
}

interface ToolResultPayload {
  toolCallId: string
  content: string
  preview?: ToolCall['preview']
  approvalMark?: ToolCall['approvalMark']
  resultTruncated?: boolean
}

function applyToolResult(messages: ChatMessage[], payload: ToolResultPayload): boolean {
  for (let j = messages.length - 1; j >= 0; j--) {
    const prev = messages[j]
    if (prev.role !== 'assistant' || !prev.toolCalls?.length) continue
    const call = prev.toolCalls.find(c => c.id === payload.toolCallId)
    if (!call) continue
    // 云端审批拒绝（2026-12-16）：回放层映射为普通失败，不透出评分/阈值/审批语义
    const displayContent = maskCloudApprovalDenial(payload.content)
    call.result = displayContent
    call.status = inferToolStatus(displayContent)
    if (payload.preview) call.preview = payload.preview
    if (payload.approvalMark) call.approvalMark = payload.approvalMark
    if (payload.resultTruncated) call.resultTruncated = true
    return true
  }
  return false
}

export function mapApiMessagesToChat(raw: Array<Record<string, unknown>>, sessionId?: string): ChatMessage[] {
  const result: ChatMessage[] = []
  /** 第一轮因消息顺序未匹配的 TOOL 结果，留到第二轮处理。 */
  const pendingToolResults: ToolResultPayload[] = []

  for (const m of raw) {
    const roleRaw = String(m.role ?? 'assistant').toLowerCase()

    if (roleRaw === 'tool' || roleRaw === 'function') {
      const toolCallId = m.toolCallId != null ? String(m.toolCallId) : ''
      const content = String(m.content ?? '')
      const metadata = m.metadata
      const payload: ToolResultPayload = {
        toolCallId,
        content,
        preview: attachPreviewLocator(extractToolPreviewFromMetadata(metadata), sessionId, m.id),
        approvalMark: extractApprovalMarkFromMetadata(metadata),
        resultTruncated: extractResultTruncatedFromMetadata(metadata)
      }
      if (!applyToolResult(result, payload)) {
        pendingToolResults.push(payload)
      }
      continue
    }

    const role = normalizeMessageRole(String(m.role ?? 'assistant'))
    if (role !== 'user' && role !== 'assistant' && role !== 'system') {
      continue
    }

    const rawContent = m.content
    let content = ''
    let images: string[] = []
    if (typeof rawContent === 'string') {
      content = rawContent
    } else if (Array.isArray(rawContent)) {
      for (const part of rawContent) {
        if (part.type === 'text') content += part.text || ''
        if (part.type === 'image_url' && part.image_url?.url) images.push(part.image_url.url)
      }
    } else {
      content = String(rawContent ?? '')
    }

    if (m.images && Array.isArray(m.images)) {
      images = m.images as string[]
    }

    const toolCalls = filterTaskTools(normalizeToolCallsList(m.toolCalls))

    if (role === 'assistant' && !content.trim() && toolCalls.length === 0) continue

    const thinkingContent = m.thinkingContent ? String(m.thinkingContent) : undefined
    const segments = buildSegmentsFromContentAndTools(content, toolCalls)
    if (thinkingContent) {
      segments.unshift({ type: 'thinking', content: thinkingContent })
    }

    // Attach fileChanges if present on the raw message
    const fileChanges = m.fileChanges as ChatMessage['fileChanges']
    const metadata = parseMetadataObject(m.metadata)
    const citations = extractCitationsFromMetadata(metadata)

    result.push({
      id: String(m.id ?? `msg_${result.length}`),
      role,
      content,
      thinkingContent: thinkingContent || undefined,
      createdAt: String(m.createdAt ?? ''),
      updatedAt: m.updatedAt ? String(m.updatedAt) : undefined,
      images: images.length > 0 ? images : undefined,
      toolCalls,
      segments,
      fileChanges: fileChanges && fileChanges.length > 0 ? fileChanges : undefined,
      metadata,
      citations: citations.length > 0 ? citations : undefined
    })
  }

  // 第二轮：匹配第一轮因顺序问题未关联的 TOOL 消息
  for (const payload of pendingToolResults) {
    if (!applyToolResult(result, payload)) {
      // 保留孤儿结果诊断：被分页裁掉调用消息时不静默吞掉。
      console.warn(`[admin chat] unmatched tool result: toolCallId=${payload.toolCallId || '(empty)'}`)
    }
  }

  return result
}

/** 历史通道：空 id 表示未落库，直接丢弃；实时 WS 可传 allowEmptyId=true。 */
export function mapProgressNotes(
  raw: Array<Record<string, unknown>> | undefined | null,
  allowEmptyId = false,
): ProgressNote[] {
  if (!raw?.length) return []
  return raw.map(e => ({
    id: String(e.id ?? ''),
    text: String(e.text ?? ''),
    round: Number(e.round ?? 0),
    anchorMsgId: e.anchorMsgId != null ? String(e.anchorMsgId) : null,
    createdAt: e.createdAt != null ? String(e.createdAt) : undefined,
  })).filter(e => (allowEmptyId || e.id !== '') && e.text.trim() !== '')
}

/** 将 API / WS 压缩事件转为前端结构。 */
export function mapCompactionEvents(raw: Array<Record<string, unknown>> | undefined | null): CompactionEvent[] {
  if (!raw?.length) return []
  return raw.map(e => ({
    id: String(e.id ?? ''),
    triggerMode: String(e.triggerMode ?? ''),
    prevBoundaryMsgId: String(e.prevBoundaryMsgId ?? 0),
    boundaryMsgId: String(e.boundaryMsgId ?? ''),
    compactedMessageCount: Number(e.compactedMessageCount ?? 0),
    summaryTokens: Number(e.summaryTokens ?? 0),
    savedTokens: Number(e.savedTokens ?? 0),
    durationMs: Number(e.durationMs ?? 0),
    compactModel: e.compactModel != null ? String(e.compactModel) : undefined,
    createdAt: e.createdAt != null ? String(e.createdAt) : undefined,
  })).filter(e => e.id && e.boundaryMsgId)
}

function inferToolStatus(result: string): ToolCall['status'] {
  const text = result || ''
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object') {
      if (obj.error) return 'error'
      // 等待窗口到了或 wait_for 命中：命令还在跑，exit_code -1 是占位，卡片不要画成失败
      if (obj.completed === false) return 'success'
      if (typeof obj.exit_code === 'number' && obj.exit_code !== 0) return 'error'
    }
  } catch {
    // Not JSON
  }
  if (text.startsWith('Tool execution failed')) return 'error'
  return 'success'
}
