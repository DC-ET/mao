import {
  normalizeMessageRole,
  type ChatMessage,
  type Citation,
  type CompactionEvent,
  type FileChange,
  type LiveBackgroundNotice,
  type MessageSegment,
  type PendingQuestion,
  type ProgressNote,
  type ToolCall
} from '../types/chat'
import { isToolApprovalMarkMode } from '@mao/contracts'
import { formatDateTime } from './datetime'
import { findSubagentCollectorCall, getBackgroundCompletion, isHiddenBackgroundNotice } from './backgroundNotice'
import { getToken } from './auth-storage'
import { apiBaseUrl } from './api-base'
import { maskCloudApprovalDenial } from './cloudApprovalMask'

/** 乐观回显匹配：两侧都有发送人时必须相同；缺一侧则回落到内容比对。 */
export function sameMessageSender(left?: number | null, right?: number | null): boolean {
  if (left == null || right == null) return true
  return Number(left) === Number(right)
}

/** 解析工具参数（后端 arguments 为 JSON 字符串） */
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

/**
 * 把后端注入的相对下载地址（`/sessions/.../attachments/0`）补成可直接用于 `<img src>` 的
 * 完整 URL：拼 apiBase 与 query token（<img> 带不了 Authorization 头，与 workspace-download 同通道）。
 * data:/blob:/http(s) 绝对地址原样返回；空值返回 undefined。
 */
function resolveApiDownloadUrl(pathOrUrl: unknown): string | undefined {
  if (typeof pathOrUrl !== 'string' || pathOrUrl.length === 0) return undefined
  if (/^(?:https?:|data:|blob:)/i.test(pathOrUrl)) return pathOrUrl
  const base = apiBaseUrl().replace(/\/+$/, '')
  const path = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`
  const token = getToken()
  const sep = path.includes('?') ? '&' : '?'
  return `${base}${path}${token ? `${sep}token=${encodeURIComponent(token)}` : ''}`
}

/** 从 TOOL 消息 metadata 提取图片预览 */
export function extractToolPreviewFromMetadata(metadata: unknown): ToolCall['preview'] | undefined {
  if (metadata == null) return undefined
  try {
    const root = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    const attachments = (root as { attachments?: unknown[] })?.attachments
    if (!Array.isArray(attachments) || attachments.length === 0) return undefined
    const first = attachments[0] as {
      mime?: string
      data_uri?: string
      downloadUrl?: string
      url?: string
    }
    if (first?.data_uri) {
      // 实时事件 / 旧载荷 / 导出文件仍是内联 base64，直接渲染
      return {
        media_type: 'image',
        mime: first.mime,
        data_uri: first.data_uri
      }
    }
    // compact 历史：base64 已剥离，后端在附件上注入属主按需下载地址，渲染期补 apiBase + token。
    const url = resolveApiDownloadUrl(first?.downloadUrl ?? first?.url)
    if (!url) return undefined
    return {
      media_type: 'image',
      mime: first?.mime,
      url
    }
  } catch {
    return undefined
  }
}

/** 从 TOOL 消息 metadata 提取审批放行标记（替我审批 / 前置决策 / 规则放行） */
export function extractApprovalMarkFromMetadata(metadata: unknown): ToolCall['approvalMark'] | undefined {
  if (metadata == null) return undefined
  try {
    const root = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    const mark = (root as { approvalMark?: unknown })?.approvalMark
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
  } catch {
    return undefined
  }
}

/** 从 TOOL 消息 metadata 提取后端截断标识（技术方案 5.6：结果 JSON 顶层 truncated 落库为 resultTruncated）。 */
export function extractResultTruncatedFromMetadata(metadata: unknown): boolean {
  if (metadata == null) return false
  try {
    const root = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    return (root as { resultTruncated?: unknown })?.resultTruncated === true
  } catch {
    return false
  }
}

/**
 * 从 ASSISTANT 消息 metadata 提取引用来源（回复引用溯源，技术方案 2026-10-12）。
 * 后端已做白名单校验，这里仍逐条校验形态：n 为正整数、url 仅 http/https、
 * title 为字符串（缺失回落空串，前端展示时回落域名 + 路径）；非法条目跳过。
 */
export function extractCitationsFromMetadata(metadata: unknown): Citation[] {
  if (metadata == null) return []
  try {
    const root = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    const raw = (root as { citations?: unknown })?.citations
    if (!Array.isArray(raw)) return []
    const out: Citation[] = []
    for (const item of raw) {
      if (item == null || typeof item !== 'object') continue
      const node = item as { n?: unknown; url?: unknown; title?: unknown }
      if (typeof node.n !== 'number' || !Number.isInteger(node.n) || node.n < 1) continue
      if (typeof node.url !== 'string' || !/^https?:\/\//i.test(node.url)) continue
      out.push({ n: node.n, url: node.url, title: typeof node.title === 'string' ? node.title : '' })
    }
    // 后端按 n 升序写入，这里防御性重排 + 去重，保证展示序号稳定
    const seen = new Set<number>()
    return out
      .sort((a, b) => a.n - b.n)
      .filter((c) => (seen.has(c.n) ? false : (seen.add(c.n), true)))
  } catch {
    return []
  }
}

/** OpenAI / 后端 ToolCall → 前端 UI 结构 */
export function normalizeApiToolCall(
  tc: Record<string, unknown>,
  overrides?: Partial<ToolCall>
): ToolCall {
  const fn = tc.function as { name?: string; arguments?: unknown } | undefined
  if (fn) {
    return {
      id: String(tc.id ?? overrides?.id ?? ''),
      name: String(fn.name ?? ''),
      input: parseToolArguments(fn.arguments),
      result: overrides?.result,
      summary: (tc.summary as string | undefined) ?? overrides?.summary,
      status: (tc.status as ToolCall['status'] | undefined) ?? overrides?.status ?? 'success',
      isExpanded: false,
      argsStreaming: false
    }
  }

  return {
    id: String(tc.id ?? ''),
    name: String(tc.name ?? ''),
    input: (tc.input as Record<string, unknown> | undefined) ?? parseToolArguments(tc.arguments),
    result: (tc.result as string | undefined) ?? overrides?.result,
    summary: (tc.summary as string | undefined) ?? overrides?.summary,
    status: (tc.status as ToolCall['status']) ?? overrides?.status ?? 'success',
    isExpanded: false,
    argsStreaming: false
  }
}

const TASK_TOOL_NAMES = new Set(['task_create', 'task_update', 'task_delete', 'task_list'])

// 用户隐藏工具（report_issue，2026-11-27 agent-issue-report）：问题上报对用户不可见；
// 服务端历史出口已过滤，此处为纵深防御（防未来新数据路径漏过滤）。
const USER_HIDDEN_TOOL_NAMES = new Set(['report_issue'])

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

/** 过滤掉 task_* 工具（仅供内部 todo 管理，不展示）与用户隐藏工具（report_issue） */
function filterTaskTools(toolCalls: ToolCall[]): ToolCall[] {
  return toolCalls.filter(tc =>
    !TASK_TOOL_NAMES.has(tc.name)
    && !USER_HIDDEN_TOOL_NAMES.has(tc.name)
    && !(tc.name === 'ask_user_questions' && tc.status === 'running')
  )
}

/** 从最新页 REST 消息提取待答提问（兼容库中 running 标注行与 pending-ask-* 合成行）。 */
export function extractPendingQuestionsFromApiMessages(raw: Array<Record<string, unknown>>): PendingQuestion[] {
  const out: PendingQuestion[] = []
  const seen = new Set<string>()
  for (const m of raw) {
    const calls = normalizeToolCallsList(m.toolCalls)
    for (const call of calls) {
      if (call.name !== 'ask_user_questions' || call.status !== 'running') continue
      const requestId = String(call.id ?? '')
      if (!requestId || seen.has(requestId)) continue
      const questions = Array.isArray(call.input?.questions) ? call.input.questions as PendingQuestion['questions'] : []
      if (questions.length === 0) continue
      seen.add(requestId)
      out.push({
        requestId,
        questions,
        ...(call.input?.metadata != null && typeof call.input.metadata === 'object' && !Array.isArray(call.input.metadata)
          ? { metadata: call.input.metadata as Record<string, unknown> }
          : {}),
      })
    }
  }
  return out
}

/** 由正文 + 工具列表构建时间线（历史消息每轮一条 assistant） */
export function buildSegmentsFromContentAndTools(
  content: string,
  toolCalls: ToolCall[]
): MessageSegment[] {
  const segments: MessageSegment[] = []
  // 文本在前，与实际流式时序一致（LLM 先输出文本，再输出工具调用）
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

/** 流式追加文本：同轮合并到末尾 text 段，跨轮新建段（round 供播报定位）。 */
export function appendTextDelta(msg: ChatMessage, delta: string, round?: number) {
  if (!delta) return
  if (!msg.segments) msg.segments = []
  msg.content += delta

  const last = msg.segments[msg.segments.length - 1]
  if (last?.type === 'text' && last.round === round) {
    last.content += delta
  } else {
    msg.segments.push({ type: 'text', content: delta, ...(round != null ? { round } : {}) })
  }
}

/** 流式思考内容增量：同轮合并到尾部 thinking segment，跨轮新建段。 */
export function appendThinkingDelta(msg: ChatMessage, delta: string, round?: number) {
  if (!delta) return
  if (!msg.segments) msg.segments = []
  msg.thinkingContent = (msg.thinkingContent || '') + delta

  const last = msg.segments[msg.segments.length - 1]
  if (last?.type === 'thinking' && last.round === round) {
    last.content += delta
  } else {
    msg.segments.push({ type: 'thinking', content: delta, ...(round != null ? { round } : {}) })
  }
}

/** 流式工具开始：追加 tool 段（已存在则更新 input）。 */
export function appendToolCallStart(msg: ChatMessage, call: ToolCall, round?: number) {
  if (!msg.toolCalls) msg.toolCalls = []
  if (!msg.segments) msg.segments = []
  const existing = msg.toolCalls.find(c => c.id === call.id)
  if (existing) {
    if (call.name && (!existing.name || existing.name === 'tool')) existing.name = call.name
    if (call.input) existing.input = call.input
    // 起表时刻只认首次、缺省才补：刷新后 REST 先建出无计时字段的在途调用，紧随其后的
    // 订阅重放（带服务端换算过的基座）补上；已在跑的调用不被重置
    if (existing.startedAtMs == null && call.startedAtMs != null) existing.startedAtMs = call.startedAtMs
    if (call.status === 'running' || call.status === 'pending') {
      existing.status = call.status
      existing.argsStreaming = call.argsStreaming
    }
    return
  }
  msg.toolCalls.push(call)
  msg.segments.push({ type: 'tool', callId: call.id, ...(round != null ? { round } : {}) })
}

/**
 * 工具组在轮边界处是否断开（2026-12-10 播报落点拆分，替代 2026-12-09 的气泡级开关）：
 * 相邻工具轮默认跨轮合并成一组——每轮通常只发一个 read_file / edit_file，逐轮拆开会让
 * 单调用组各占一行（单调用组不画组头），看起来就像「工具调用不再折叠」。
 * 只有边界轮（缓冲区里已累积调用的最后一轮）恰好是某条实时播报的触发轮——播报要插在
 * 该轮工具之后——才在此断开；播报晚到时调用方依赖 computed 重算，已合并的组会在落点处
 * 重新断开。有后台子代理完成通知时保守回到逐轮拆：通知按 wait/check 收集行（callId）
 * 锚定，组越细落点越准，而这类条目少，折叠损失可接受。
 */
export function shouldFlushToolBufferAtRound(
  boundaryRound: number | undefined,
  noteRounds: ReadonlySet<number>,
  hasBackgroundNotices: boolean,
): boolean {
  if (hasBackgroundNotices) return true
  return boundaryRound != null && noteRounds.has(boundaryRound)
}

/**
 * 把实时播报插回它触发的轮次（2026-11-30 乱序修复）：一条流式气泡累积多轮，
 * 播报又是即发即忘、可能晚到，不能固定挂在气泡末尾。按 segment.round 找第一条
 * 更晚轮次，插在它前面；没有轮次元数据（历史/重放兜底）时维持末尾展示。
 * 返回新数组，合成段不写进 message.segments，因此不会落库或被流式重置逻辑清掉。
 */
export function insertProgressNoteAtRound<T extends object>(
  segments: T[],
  note: ProgressNote,
): Array<T | { type: 'progress-note'; note: ProgressNote }> {
  const round = Number(note.round)
  const index = Number.isFinite(round) && round > 0
    ? segments.findIndex(seg => {
        const segmentRound = (seg as { round?: unknown }).round
        return typeof segmentRound === 'number' && segmentRound > round
      })
    : -1
  const result: Array<T | { type: 'progress-note'; note: ProgressNote }> = [...segments]
  result.splice(index < 0 ? result.length : index, 0, { type: 'progress-note', note })
  return result
}

/**
 * 把后台子代理完成通知卡片插回它落库时所在的轮次边界（2026-12-07）：通知落库顺序是
 * 「当时最后已落库轮之后」，anchorRound 即登记时刻的最后已完成轮（round_end 在落库后才
 * 发出）。按 segment.round 找第一条更晚轮次插在它前面，与刷新后 REST 历史的位置一致；
 * 没有轮次元数据（历史/重放兜底）时维持末尾展示。返回新数组，合成段不写进 message.segments。
 */
export function insertBackgroundNoticeAtRound<T extends object>(
  segments: T[],
  notice: LiveBackgroundNotice,
): Array<T | { type: 'background-notice'; notice: LiveBackgroundNotice }> {
  const round = Number(notice.anchorRound)
  const index = Number.isFinite(round) && round >= 0
    ? segments.findIndex(seg => {
        const segmentRound = (seg as { round?: unknown }).round
        return typeof segmentRound === 'number' && segmentRound > round
      })
    : -1
  const result: Array<T | { type: 'background-notice'; notice: LiveBackgroundNotice }> = [...segments]
  result.splice(index < 0 ? result.length : index, 0, { type: 'background-notice', notice })
  return result
}

/**
 * 把完成通知卡片插到「收集该子代理结果的 wait/check 行」之后（2026-12-07 锚点规则）：
 * wait/check 行是主线程获知完成的位置，卡片紧随其后（wait 行下方），与刷新后历史视图
 * 的重定位规则（relocateNoticesAfterCollectors）一致。按 callId 找包含它的 tool-group
 * 段插在其后；同组后已有通知段时排在其后保持多条通知的相对顺序。callId 找不到（无
 * 收集点/被过滤）时回退 anchorRound 轮次边界，再不行挂末尾。
 */
export function insertBackgroundNoticeAtCall<T extends object>(
  segments: T[],
  notice: LiveBackgroundNotice,
  collectorCallId: string | null | undefined,
): Array<T | { type: 'background-notice'; notice: LiveBackgroundNotice }> {
  const result: Array<T | { type: 'background-notice'; notice: LiveBackgroundNotice }> = [...segments]
  if (collectorCallId) {
    const groupIndex = result.findIndex(seg => {
      if ((seg as { type?: unknown }).type !== 'tool-group') return false
      const group = seg as { toolCalls?: Array<{ id?: string }> }
      return Array.isArray(group.toolCalls) && group.toolCalls.some(tc => tc.id === collectorCallId)
    })
    if (groupIndex >= 0) {
      let insertAt = groupIndex + 1
      while (insertAt < result.length && (result[insertAt] as { type?: unknown }).type === 'background-notice') {
        insertAt += 1
      }
      result.splice(insertAt, 0, { type: 'background-notice', notice })
      return result
    }
  }
  return insertBackgroundNoticeAtRound(result, notice)
}

/**
 * 历史视图的完成通知重定位（2026-12-07 锚点规则）：通知落库顺序停在「完成时刻的最后
 * 已落库轮」，而卡片应贴在观察点——收集该子代理结果的 wait/check 行（下方）——旁边，
 * 否则阻塞等待场景下卡片会落在 wait 轮之前、隔着一段主线正文（用户实测反馈）。
 * 把通知消息移到收集消息之后：实时气泡内由 MessageBubble 按同一规则内联（insert
 * BackgroundNoticeAtCall + findSubagentCollectorCall），两条路径位置一致。收集消息不在
 * 已加载窗口（分页）时保持原位，绝不丢卡片。返回原数组表示没有需要移动的通知。
 */
export function relocateNoticesAfterCollectors(messages: ChatMessage[]): ChatMessage[] {
  const collectorOf = new Map<number, number>()
  const pendingAfter = new Map<number, ChatMessage[]>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== 'assistant') continue
    const meta = getBackgroundCompletion(msg)
    if (meta == null) continue
    for (let j = i + 1; j < messages.length; j++) {
      const calls = messages[j]!.toolCalls ?? []
      if (calls.length > 0 && findSubagentCollectorCall(calls, meta) != null) {
        collectorOf.set(i, j)
        const list = pendingAfter.get(j) ?? []
        list.push(msg)
        pendingAfter.set(j, list)
        break
      }
    }
  }
  if (collectorOf.size === 0) return messages
  const result: ChatMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    if (collectorOf.has(i)) continue
    result.push(messages[i]!)
    const move = pendingAfter.get(i)
    if (move != null) {
      result.push(...move)
      pendingAfter.delete(i)
    }
  }
  return result
}

/**
 * 时间线可见消息（2026-12-09；2026-12-16 追加取消态）：先丢掉完成/取消的后台子代理通知——
 * 卡片只剩失败一种，其余留着只会变成一个空气泡占位（完成信息在 spawn/wait/check 工具行里
 * 已有，取消只是回显用户自己的操作）；再把通知重定位到收集点之后（见 relocateNoticesAfterCollectors）。
 * claimedMessageIds 是实时内联已经代表的通知消息 id，用于避免同屏两份。
 */
export function visibleTimelineMessages(
  messages: ChatMessage[],
  claimedMessageIds?: ReadonlySet<string>,
): ChatMessage[] {
  const kept = messages.filter(m => !isHiddenBackgroundNotice(m))
  const relocated = relocateNoticesAfterCollectors(kept)
  if (claimedMessageIds == null || claimedMessageIds.size === 0) return relocated
  return relocated.filter(m => !claimedMessageIds.has(String(m.id)))
}

const COMPLETED_TOOL_STATUSES = new Set<ToolCall['status']>(['success', 'error'])

/**
 * 丢掉当前这趟未完成的 LLM 生成（尾部正文/思考、仍在 running/pending 的工具），
 * 保留同一条流式气泡里已经结束的工具轮次。
 * `llm_stream_reset` 只针对当前模型调用；整轮执行共用一条气泡，不能整段清空。
 */
export function discardAbortedStreamTail(msg: ChatMessage): void {
  const toolCalls = msg.toolCalls ?? []
  const completed = toolCalls.filter(tc => COMPLETED_TOOL_STATUSES.has(tc.status))
  const completedIds = new Set(completed.map(tc => tc.id))

  if (completedIds.size === 0) {
    msg.content = ''
    msg.thinkingContent = undefined
    msg.toolCalls = []
    msg.segments = []
    return
  }

  msg.toolCalls = completed
  const segments = msg.segments ?? []
  if (segments.length === 0) {
    return
  }

  const kept: MessageSegment[] = []
  for (const seg of segments) {
    if (seg.type === 'tool') {
      if (completedIds.has(seg.callId)) kept.push(seg)
      continue
    }
    kept.push(seg)
  }

  let lastToolIdx = -1
  for (let i = 0; i < kept.length; i++) {
    if (kept[i].type === 'tool') lastToolIdx = i
  }
  msg.segments = lastToolIdx >= 0 ? kept.slice(0, lastToolIdx + 1) : []
  msg.content = msg.segments.filter(s => s.type === 'text').map(s => s.content).join('')
  const thinking = msg.segments.filter(s => s.type === 'thinking').map(s => s.content).join('')
  msg.thinkingContent = thinking || undefined
}

/** API / WS 的单个文件变更载荷 → 前端 FileChange（含摘要模式的 id / contentOmitted）。 */
export function mapFileChange(fc: Record<string, unknown>): FileChange {
  const changeId = Number(fc.id)
  return {
    id: Number.isSafeInteger(changeId) && changeId > 0 ? changeId : undefined,
    path: String(fc.path),
    type: fc.type as FileChange['type'],
    linesAdded: Number(fc.linesAdded) || 0,
    linesDeleted: Number(fc.linesDeleted) || 0,
    diffMode: fc.diffMode as FileChange['diffMode'],
    beforeContent: fc.beforeContent != null ? String(fc.beforeContent) : undefined,
    afterContent: fc.afterContent != null ? String(fc.afterContent) : undefined,
    patchContent: fc.patchContent != null ? String(fc.patchContent) : undefined,
    patchTruncated: Boolean(fc.patchTruncated),
    diffUnavailableReason: fc.diffUnavailableReason != null ? String(fc.diffUnavailableReason) : undefined,
    contentOmitted: fc.contentOmitted === true ? true : undefined,
  }
}

/** 将 API 消息映射为聊天消息，并附加 fileChanges */
export function mapMessagesWithFileChanges(raw: Array<Record<string, unknown>>) {
  const messages = mapApiMessagesToChat(raw)
  const rawById = new Map(raw.map(m => [String(m.id), m]))
  const allChanges: FileChange[] = []
  for (const msg of messages) {
    const rawMsg = rawById.get(msg.id)
    if (Array.isArray(rawMsg?.fileChanges)) {
      const changes = (rawMsg.fileChanges as Array<Record<string, unknown>>).map(mapFileChange)
      msg.fileChanges = changes
      allChanges.push(...changes)
    }
  }
  return { messages, allChanges }
}

/**
 * 执行进展播报映射（2026-11-30 §3.7）：后端 detail_json 已解析成 anchorMsgId/round，
 * 这里只做类型收敛与空值兜底。
 *
 * `allowEmptyId` 区分两条通道：历史通道（REST 首屏）落库失败的条目压根不存在，空 id 直接丢；
 * 实时通道（WS）恰恰是落库失败时 id 为 null——那条播报必须照样显示（仅实时可见，不进历史），
 * 由 store 的 upsertProgressNote 用 round+锚点合成键收纳。
 */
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

/** 将 API / WS 压缩事件转为前端结构 */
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
    // 执行中气泡没有落库 id，实时分隔线靠它认领（后端随 marker 帧下发，REST 历史不带）
    toolCallId: e.toolCallId != null ? String(e.toolCallId) : undefined,
  })).filter(e => e.id && e.boundaryMsgId)
}

/** 工具结果不单独成气泡，但其消息 id 是压缩分隔线的常见锚点，要记在所属助手上。 */
function rememberAbsorbedToolMessage(message: ChatMessage, toolMsgId: string | undefined) {
  if (!toolMsgId) return
  if (message.absorbedToolMsgIds?.includes(toolMsgId)) return
  message.absorbedToolMsgIds = [...(message.absorbedToolMsgIds ?? []), toolMsgId]
}

function toolMessageId(raw: Record<string, unknown>): string | undefined {
  if (raw.id == null || raw.id === '') return undefined
  return String(raw.id)
}

/** 将 API 原始消息列表转为聊天 UI 消息（合并 TOOL 结果、过滤 tool 气泡） */
export function mapApiMessagesToChat(raw: Array<Record<string, unknown>>): ChatMessage[] {
  const result: ChatMessage[] = []
  /** 第一轮未匹配的 TOOL 消息，留到第二轮处理 */
  const pendingToolResults: Array<{ toolMsgId?: string; toolCallId: string; content: string; preview?: ToolCall['preview']; approvalMark?: ToolCall['approvalMark']; resultTruncated?: boolean }> = []

  for (const m of raw) {
    // 合成待答消息由 QuestionPanel 承接，不落成聊天气泡/工具卡。
    if (String(m.id ?? '').startsWith('pending-ask-')) continue
    const roleRaw = String(m.role ?? 'assistant').toLowerCase()

    if (roleRaw === 'tool' || roleRaw === 'function') {
      const toolMsgId = toolMessageId(m)
      const toolCallId = m.toolCallId != null ? String(m.toolCallId) : ''
      const content = String(m.content ?? '')
      const preview = extractToolPreviewFromMetadata(m.metadata)
      const approvalMark = extractApprovalMarkFromMetadata(m.metadata)
      const resultTruncated = extractResultTruncatedFromMetadata(m.metadata)
      // 云端审批拒绝（2026-12-16）：回放层映射为普通失败，不透出评分/阈值/审批语义
      const displayContent = maskCloudApprovalDenial(content)
      let matched = false
      for (let j = result.length - 1; j >= 0; j--) {
        const prev = result[j]
        if (prev.role !== 'assistant' || !prev.toolCalls?.length) continue
        const call = prev.toolCalls.find(c => c.id === toolCallId)
        if (call) {
          call.result = displayContent
          call.status = inferToolStatus(displayContent)
          if (preview) call.preview = preview
          if (approvalMark) call.approvalMark = approvalMark
          if (resultTruncated) call.resultTruncated = true
          rememberAbsorbedToolMessage(prev, toolMsgId)
          matched = true
          break
        }
      }
      if (!matched) {
        pendingToolResults.push({ toolMsgId, toolCallId, content, preview, approvalMark, resultTruncated })
      }
      continue
    }

    // normalizeMessageRole 只会返回三个合法角色（脏值回落 assistant），无需再过滤（OD-17）
    const role = normalizeMessageRole(String(m.role ?? 'assistant'))

    // Parse content: may be string or ContentPart[] (multimodal)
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

    // Also pick up images from the API response if present
    if (Array.isArray(m.images)) {
      images = m.images as string[]
    }

    const rawToolCalls = normalizeToolCallsList(m.toolCalls)
    const toolCalls = filterTaskTools(rawToolCalls)
    // 正文若伴随过被隐藏的内部工具（task_*/report_issue），过滤后只剩正文、末尾是 text，
    // 会被轮次分段误判成「最终答复」而错误封段；记下「原本带隐藏工具」供分段判定（仅展示期）。
    const hadHiddenToolCalls = rawToolCalls.length !== toolCalls.length

    // Skip assistant messages that are empty (e.g. task_* tool-only messages)
    if (role === 'assistant' && !content.trim() && toolCalls.length === 0) continue

    const thinkingContent = m.thinkingContent ? String(m.thinkingContent) : undefined
    const segments = buildSegmentsFromContentAndTools(content, toolCalls)
    if (thinkingContent) {
      segments.unshift({ type: 'thinking', content: thinkingContent })
    }

    result.push({
      id: String(m.id ?? `msg_${Date.now()}_${Math.random()}`),
      role,
      content,
      thinkingContent: thinkingContent || undefined,
      createdAt: formatDateTime(m.createdAt != null ? String(m.createdAt) : ''),
      updatedAt: m.updatedAt ? formatDateTime(String(m.updatedAt)) : undefined,
      images: images.length > 0 ? images : undefined,
      toolCalls,
      segments,
      hadHiddenToolCalls: hadHiddenToolCalls || undefined,
      metadata: parseMessageMetadata(m.metadata),
      sender: (m.sender && typeof m.sender === 'object') ? m.sender as ChatMessage['sender'] : undefined,
      senderUserId: m.senderUserId != null ? Number(m.senderUserId) : (m.sender && typeof m.sender === 'object' && (m.sender as { id?: number }).id != null ? Number((m.sender as { id?: number }).id) : undefined),
    })
  }

  // 第二轮：匹配第一轮因顺序问题未关联的 TOOL 消息
  if (pendingToolResults.length > 0) {
    for (const { toolMsgId, toolCallId, content, preview, approvalMark, resultTruncated } of pendingToolResults) {
      // 云端审批拒绝：第二轮补挂同样脱敏
      const displayContent = maskCloudApprovalDenial(content)
      for (const msg of result) {
        if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue
        const call = msg.toolCalls.find(c => c.id === toolCallId)
        if (call) {
          call.result = displayContent
          call.status = inferToolStatus(displayContent)
          if (preview) call.preview = preview
          if (approvalMark) call.approvalMark = approvalMark
          if (resultTruncated) call.resultTruncated = true
          rememberAbsorbedToolMessage(msg, toolMsgId)
          break
        }
      }
    }
  }

  return result
}

function inferToolStatus(result: string): ToolCall['status'] {
  const text = result || ''
  // Try JSON-based detection: {"error": ...} or {"exit_code": non-zero}
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object') {
      if (obj.error) return 'error'
      // 等待窗口到了或 wait_for 命中：命令还在跑，exit_code -1 是占位，卡片不要画成失败
      if (obj.completed === false) return 'success'
      if (typeof obj.exit_code === 'number' && obj.exit_code !== 0) return 'error'
    }
  } catch {
    // Not JSON — fall back to plain text heuristic
  }
  if (text.startsWith('Tool execution failed')) return 'error'
  return 'success'
}

/** 解析后端消息 metadata（可能是 JSON 字符串或对象）为前端可读结构。 */
function parseMessageMetadata(raw: unknown): Record<string, unknown> | undefined {
  if (raw == null) return undefined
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
