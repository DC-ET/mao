import type { ChatMessage, ToolCall } from '../types/chat'
import { clipByCodePoint } from './toolDisplay'

/** 后台子代理完成通知的 metadata，由后端 persistCompletionNotice 写入 */
export interface BackgroundCompletionMeta {
  childSessionId?: number
  executionId?: number
  status?: string
  agentType?: string | null
}

/** 通知正文超过此长度默认折叠成摘要，避免子代理输出占满主会话时间线 */
export const NOTICE_COLLAPSE_CHARS = 200

/** 折叠态摘要的截断长度 */
export const NOTICE_EXCERPT_CHARS = 120

export function getBackgroundCompletion(message: ChatMessage): BackgroundCompletionMeta | null {
  const node = message.metadata?.backgroundSubagentCompletion
  if (!node || typeof node !== 'object') return null
  return node as BackgroundCompletionMeta
}

/** 失败/取消时保留原因摘要——入口卡片只显示状态，错误信息有诊断价值 */
export function isBackgroundNoticeFailed(status?: string): boolean {
  return status === 'FAILED' || status === 'CANCELLED'
}

export function isNoticeLong(content?: string): boolean {
  return (content ?? '').length > NOTICE_COLLAPSE_CHARS
}

/** 压成一行纯文本摘要。通知正文是后端纯文本拼装的，折叠态不需要 markdown 渲染 */
export function noticeExcerpt(content?: string): string {
  const text = (content ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= NOTICE_EXCERPT_CHARS) return text
  return `${clipByCodePoint(text, NOTICE_EXCERPT_CHARS)}…`
}

const COLLECTOR_TOOL_NAMES = new Set(['wait_subagents', 'check_subagent'])

/**
 * 工具结果是否引用了通知对应的子代理：wait_subagents 返回 results[]（每项带
 * child_session_id / task_id，见 background-subagent-manager buildResultPayload），
 * check_subagent 单个任务结果带 task_id，进度列表 background_subagents 各项带 task_id。
 * 元数据缺 childSessionId/executionId 时无法匹配，返回 false。
 */
function matchesSubagentResult(result: string | undefined, meta: BackgroundCompletionMeta): boolean {
  if (meta.childSessionId == null && meta.executionId == null) return false
  if (typeof result !== 'string' || result === '') return false
  let node: unknown
  try {
    node = JSON.parse(result)
  } catch {
    return false
  }
  if (node == null || typeof node !== 'object' || Array.isArray(node)) return false
  const record = node as Record<string, unknown>
  const itemMatches = (item: unknown): boolean => {
    if (item == null || typeof item !== 'object' || Array.isArray(item)) return false
    const it = item as Record<string, unknown>
    if (meta.childSessionId != null && Number(it.child_session_id) === meta.childSessionId) return true
    if (meta.executionId != null && Number(it.task_id) === meta.executionId) return true
    return false
  }
  if (itemMatches(record)) return true
  if (Array.isArray(record.results) && record.results.some(itemMatches)) return true
  if (Array.isArray(record.background_subagents) && record.background_subagents.some(itemMatches)) return true
  return false
}

/**
 * 找「收集该子代理结果」的工具调用（2026-12-07 锚点规则）：完成卡片贴在观察点旁边——
 * wait/check 行就是主线程获知完成的位置，比「落库时刻的最后已完成轮」更符合阅读预期，
 * 且实时与刷新两条渲染路径能用同一规则定位。
 *
 * 第一优先取最后一条结果匹配的 wait/check 调用；allowPending 时（实时流式，结果尚未
 * 返回）回退取最早一条仍在运行的 wait_subagents——阻塞等待中的完成通知就落在它旁边，
 * 结果落地后第一优先自然命中同一位置。找不到返回 null（调用方回退轮次边界/原位渲染）。
 */
export function findSubagentCollectorCall(
  calls: ToolCall[] | undefined,
  meta: BackgroundCompletionMeta,
  options?: { allowPending?: boolean },
): string | null {
  if (calls == null || calls.length === 0) return null
  let lastMatch: string | null = null
  let firstPendingWait: string | null = null
  for (const call of calls) {
    if (!COLLECTOR_TOOL_NAMES.has(call.name)) continue
    if (matchesSubagentResult(call.result, meta)) {
      lastMatch = call.id
      continue
    }
    if (firstPendingWait == null
      && options?.allowPending === true
      && call.name === 'wait_subagents'
      && (call.status === 'running' || call.status === 'pending')) {
      firstPendingWait = call.id
    }
  }
  return lastMatch ?? firstPendingWait
}
