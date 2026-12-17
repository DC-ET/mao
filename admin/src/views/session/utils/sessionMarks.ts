import type { SessionSource } from '@mao/contracts'
import { executionModeLabel, sessionTypeTag } from '../../../utils/labels'

/** 主会话用 Agent 头像；边路 / 子代理用客户端同款图标；未知类型保留原文。 */
export type SessionTypeKind = 'agent' | 'side_task' | 'subagent' | 'text'

export function sessionTypeKind(code: string | null | undefined): SessionTypeKind {
  if (code === 'SIDE_TASK') return 'side_task'
  if (code === 'SUBAGENT') return 'subagent'
  if (code == null || code === '' || code === 'NORMAL') return 'agent'
  return 'text'
}

export function sessionTypeTip(row: {
  sessionType?: string | null
  parentSessionId?: number | null
  agentName?: string | null
}): string {
  const label = sessionTypeTag(row.sessionType).label
  if (row.parentSessionId != null) return `${label} · 父会话 #${row.parentSessionId}`
  if (row.sessionType === 'SIDE_TASK') return '由主会话拉起的边路任务'
  if (row.sessionType === 'SUBAGENT') return '由主会话委派的子代理'
  if (row.sessionType == null || row.sessionType === '' || row.sessionType === 'NORMAL') {
    return row.agentName ? `主会话 · ${row.agentName}` : label
  }
  return label
}

/** 无头像时的字：中文取首字，拉丁字母大写。 */
export function agentInitial(name?: string | null): string {
  const first = Array.from((name ?? '').trim())[0]
  return first ? first.toUpperCase() : '?'
}

export type ExecutionModeKind = 'cloud' | 'local' | 'text'

export function executionModeKind(code: string | null | undefined): ExecutionModeKind {
  if (code === 'CLOUD') return 'cloud'
  if (code === 'LOCAL') return 'local'
  return 'text'
}

export function executionModeTip(code: string | null | undefined): string {
  return executionModeLabel(code)
}

/**
 * 来源图标。键是契约 `SessionSource`，漏一项编译期失败。
 * 飞书 / 钉钉 / 微信 / 嵌入 / 信号哨兵与客户端侧栏同一套图形；
 * 其余来源用能和「执行模式」分开的入口图标（浏览器、笔记本、终端、手机、连接）。
 */
export const SESSION_SOURCE_GLYPHS = {
  web: 'web',
  embed: 'embed',
  desktop: 'desktop',
  cli: 'cli',
  android: 'android',
  feishu: 'feishu',
  dingtalk: 'dingtalk',
  weixin: 'weixin',
  signal: 'signal',
  openapi: 'openapi',
} as const satisfies Record<SessionSource, string>

export type SourceGlyph = (typeof SESSION_SOURCE_GLYPHS)[SessionSource]

export function sessionSourceGlyph(source?: string | null): SourceGlyph | null {
  if (!source) return SESSION_SOURCE_GLYPHS.web
  const glyph = SESSION_SOURCE_GLYPHS[source as SessionSource]
  return glyph ?? null
}
