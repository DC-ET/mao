import type { SubagentResultTriggerItem, SubagentResultWakeupTrigger } from '@mao/contracts'
import type { ChatMessage } from '../types/chat'

function parseSubagentItem(raw: unknown): SubagentResultTriggerItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const node = raw as Record<string, unknown>
  const name = typeof node.name === 'string' ? node.name.trim() : ''
  if (!name) return null
  const executionId = typeof node.executionId === 'number' && Number.isFinite(node.executionId)
    ? node.executionId
    : 0
  const childSessionId = typeof node.childSessionId === 'number' && Number.isFinite(node.childSessionId)
    ? node.childSessionId
    : null
  const eventId = typeof node.eventId === 'number' && Number.isFinite(node.eventId)
    ? node.eventId
    : undefined
  const outcome = typeof node.outcome === 'string' && node.outcome.trim()
    ? node.outcome.trim()
    : undefined
  return {
    ...(eventId != null ? { eventId } : {}),
    executionId,
    childSessionId,
    name,
    ...(outcome ? { outcome } : {}),
  }
}

/**
 * 严格校验并解析一份唤醒 trigger 载荷（持久化 `metadata.triggerSource` 或 WS
 * `session_status`/`session_snapshot` 的 `wakeupTrigger` 字段共用同一口径）。
 * 绝不通过正文关键词或正则猜测；形状非法返回 null。
 */
export function parseSubagentWakeupTrigger(raw: unknown): SubagentResultWakeupTrigger | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const node = raw as Record<string, unknown>
  if (node.type !== 'subagent_result_wakeup') return null
  const runId = typeof node.runId === 'string' ? node.runId : ''
  const rawList = Array.isArray(node.subagents) ? node.subagents : []
  const subagents = rawList.map(parseSubagentItem).filter((item): item is SubagentResultTriggerItem => item != null)
  return {
    type: 'subagent_result_wakeup',
    runId,
    subagents,
  }
}

/**
 * 严格从服务端持久化的 `message.metadata.triggerSource` 提取子代理结果唤醒来源。
 * 绝不通过正文关键词或正则猜测触发来源；无元数据的旧消息一律返回 null 按普通消息展示。
 */
export function getSubagentWakeupTrigger(message?: ChatMessage | null): SubagentResultWakeupTrigger | null {
  if (!message || message.role !== 'assistant') return null
  const meta = message.metadata
  if (!meta || typeof meta !== 'object') return null
  return parseSubagentWakeupTrigger((meta as { triggerSource?: unknown }).triggerSource)
}

/**
 * 生成系统分隔条的完整可读文本（用于无障碍 aria-label 与单测断言）。
 * 单条：`子代理「验收风险检查」已回传结果 · 自动唤醒主代理`
 * 多条：`子代理「风险检查」「资料整理」已回传结果 · 自动唤醒主代理`
 */
export function formatSubagentWakeupText(trigger: SubagentResultWakeupTrigger): string {
  const names = trigger.subagents.map(item => `「${item.name}」`).join('')
  return names
    ? `子代理${names}已回传结果 · 自动唤醒主代理`
    : '子代理已回传结果 · 自动唤醒主代理'
}
