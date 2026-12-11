import type { GroupIconKind } from '../../utils/cloud-project'
import { clipByCodePoints } from '../../utils/clip'
import { stripImageUrlLines } from '../../utils/imageUrlAnnotation'
import { stripPromptSectionsForDisplay } from '../../utils/promptSections'

/** 侧栏行状态。优先级：待审批 > 待回答 > 已失败 > 执行中 > 未读 > 空闲。 */
export type SidebarStatus = 'waiting' | 'question' | 'failed' | 'running' | 'unread' | 'idle'

export const AVATAR_TONES = ['blue', 'mint', 'violet', 'orange', 'cyan', 'rose', 'slate'] as const
export type AvatarTone = (typeof AVATAR_TONES)[number]

export function avatarTone(seed: string): AvatarTone {
  let hash = 0
  const text = seed || '?'
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

/**
 * 头像字：中文取首字；以 1–2 个拉丁字母开头（如 ET快跑）取这组字母；
 * 更长的英文名取首字母（workspace → W）。
 */
export function avatarMark(name: string): string {
  const text = name.trim()
  if (!text) return '?'
  const leading = text.match(/^[A-Za-z]{1,2}/)
  if (leading && (leading[0].length === text.length || text.length > leading[0].length)) {
    if (leading[0].length <= 2 && !/^[A-Za-z]{3}/.test(text)) return leading[0].toUpperCase()
  }
  if (/[\u3400-\u9fff]/.test(text[0])) return text[0]
  return text[0].toUpperCase()
}

export function groupKindLabel(kind: GroupIconKind): string {
  switch (kind) {
    case 'cloud': return '云端项目'
    case 'temp': return '临时工作区'
    case 'folder': return '本地目录'
    case 'feishu': return '飞书渠道'
    case 'dingtalk': return '钉钉渠道'
    case 'weixin': return '微信渠道'
    case 'signal': return '信号哨兵'
    case 'embed': return '嵌入渠道'
    case 'fold': return '折叠区'
  }
}

export function sessionPrimaryText(session: { title?: string; summary?: string | null }): string {
  const text = (session.summary || session.title || '新任务').trim()
  return text || '新任务'
}

const USER_PREVIEW_LIMIT = 160
const DRAFT_PREVIEW_LIMIT = 60

/** 草稿在列表里只需要结构信息；用最小字段，避免侧栏文案依赖 draft store 类型。 */
export interface DraftPreviewSource {
  text?: string
  files?: Array<{ previewUrl?: string; type?: string }>
  quotes?: unknown[]
}

/**
 * 会话列表副标题用的草稿预览：正文压成一行；只有待发图片/附件或引用时给占位文案。
 * 草稿只存在本机，发送或清空后列表自动回退到最近一条用户消息。
 */
export function draftPreviewText(entry?: DraftPreviewSource | null): string {
  if (!entry) return ''
  const text = (entry.text || '').replace(/\s+/g, ' ').trim()
  if (text) return text.length > DRAFT_PREVIEW_LIMIT ? clipByCodePoints(text, DRAFT_PREVIEW_LIMIT) : text
  const files = entry.files ?? []
  if (files.length > 0) return files.some(file => file.previewUrl || (file.type ?? '').startsWith('image/')) ? '图片' : '附件'
  if ((entry.quotes?.length ?? 0) > 0) return '引用回复'
  return ''
}

/** 刚发出的用户消息压成一行，给列表副标题即时用。纯图片显示「图片」。 */
export function lastUserPreviewText(content?: string | null, hasImages = false): string {
  // IM 来源（飞书 / 钉钉群聊）落库的是给模型看的段落包装，副标题只显示用户正文
  const visible = stripImageUrlLines(stripPromptSectionsForDisplay(content || '')).replace(/\s+/g, ' ').trim()
  if (visible) return visible.length > USER_PREVIEW_LIMIT ? clipByCodePoints(visible, USER_PREVIEW_LIMIT) : visible
  return hasImages ? '图片' : ''
}

/**
 * 副标题优先用最近一条用户消息。没有这条，或它和主标题完全一样时，
 * 再在摘要和标题不同的情况下展示另一条。
 */
export function sessionSecondaryText(session: { title?: string; summary?: string | null; lastUserText?: string | null }): string {
  const primary = sessionPrimaryText(session)
  const last = (session.lastUserText || '').replace(/\s+/g, ' ').trim()
  if (last && last !== primary) return last
  const title = (session.title || '').trim()
  const summary = (session.summary || '').trim()
  if (summary && title && summary !== title) return primary === summary ? title : summary
  return ''
}

/** 列表时间与分组排序共用：树活跃时间优先，没有则用会话 updatedAt。 */
export function sessionActivityTime(session: {
  treeLastActivityAt?: string | null
  updatedAt?: string
  createdAt?: string
}): string {
  return session.treeLastActivityAt || session.updatedAt || session.createdAt || ''
}

/** 同一栏里的会话：按右侧展示的活跃时间倒序，时间相同再按 id 倒序。 */
export function compareSessionsByRecentActivity<T extends {
  id?: string | number
  treeLastActivityAt?: string | null
  updatedAt?: string
  createdAt?: string
}>(a: T, b: T): number {
  const diff = activityStamp(b) - activityStamp(a)
  if (diff !== 0) return diff
  return Number(b.id ?? 0) - Number(a.id ?? 0)
}

function activityStamp(item: { treeLastActivityAt?: string | null; updatedAt?: string; createdAt?: string }): number {
  const raw = sessionActivityTime(item)
  const time = raw ? new Date(raw).getTime() : 0
  return Number.isFinite(time) ? time : 0
}

/** 分组最近活跃时间：组内会话树活跃时间（缺省 updatedAt / createdAt）的最大值。 */
export function groupRecentActivity(sessions: Array<{ treeLastActivityAt?: string | null; updatedAt?: string; createdAt?: string }>): number {
  let best = 0
  for (const session of sessions) {
    const time = activityStamp(session)
    if (time > best) best = time
  }
  return best
}

/** 第一层分组：最近活跃倒序，时间相同再按分组 key 稳定排序。 */
export function compareGroupsByRecentActivity<T extends { key: string; sessions: Array<{ treeLastActivityAt?: string | null; updatedAt?: string; createdAt?: string }> }>(a: T, b: T): number {
  const diff = groupRecentActivity(b.sessions) - groupRecentActivity(a.sessions)
  if (diff !== 0) return diff
  return a.key.localeCompare(b.key)
}

/**
 * 会话磁贴字：优先用标题生成时落库的关键词，2 个字单行、4 个字按两行（每行 2 字）显示；
 * 没有或不合法时回退标题前两字。
 */
export function sessionAvatarText(session: { title?: string | null; summary?: string | null; titleMark?: string | null }): string {
  const stored = compactMark(session.titleMark)
  const storedLength = Array.from(stored).length
  if (storedLength === 2 || storedLength === 4) return stored
  const title = (session.title || '').trim() || (session.summary || '').trim()
  const fromTitle = compactMark(title)
  return fromTitle.slice(0, 2) || '?'
}

/** 4 字关键词拆成两行、每行 2 字；其他长度返回 null 走单行渲染。 */
export function avatarMarkLines(mark: string): string[] | null {
  const chars = Array.from(mark || '')
  if (chars.length !== 4) return null
  return [chars.slice(0, 2).join(''), chars.slice(2).join('')]
}

function compactMark(raw?: string | null): string {
  return Array.from((raw || '').replace(/\s+/g, '')).join('')
}

export function latestByTime<T extends { treeLastActivityAt?: string | null; updatedAt?: string; createdAt?: string }>(items: T[]): T | undefined {
  let best: T | undefined
  let bestTime = -1
  for (const item of items) {
    const raw = sessionActivityTime(item)
    const time = raw ? new Date(raw).getTime() : 0
    const stamp = Number.isFinite(time) ? time : 0
    if (!best || stamp >= bestTime) {
      best = item
      bestTime = stamp
    }
  }
  return best
}

/** 今天显示 HH:mm，昨天 / 前天用中文，更早显示 M/D。 */
export function formatSidebarTime(time?: string | number | Date | null, now = Date.now()): string {
  if (time == null || time === '') return ''
  const date = time instanceof Date ? time : new Date(time)
  const stamp = date.getTime()
  if (Number.isNaN(stamp)) return ''
  const startOf = (value: number) => {
    const d = new Date(value)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const dayDiff = Math.round((startOf(now) - startOf(stamp)) / 86_400_000)
  if (dayDiff <= 0) {
    const hh = String(date.getHours()).padStart(2, '0')
    const mm = String(date.getMinutes()).padStart(2, '0')
    return `${hh}:${mm}`
  }
  if (dayDiff === 1) return '昨天'
  if (dayDiff === 2) return '前天'
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export function resolveSidebarStatus(input: {
  phase?: string
  pendingApproval?: boolean
  pendingQuestion?: boolean
  failed?: boolean
  running?: boolean
  unread?: boolean
}): SidebarStatus {
  if (input.pendingApproval || input.phase === 'WAITING_APPROVAL') return 'waiting'
  if (input.pendingQuestion) return 'question'
  if (input.failed || input.phase === 'FAILED') return 'failed'
  if (input.running || input.phase === 'RUNNING' || input.phase === 'RESUMING' || input.phase === 'CANCELLING') return 'running'
  if (input.unread) return 'unread'
  return 'idle'
}

export function sidebarStatusLabel(status: SidebarStatus, runningCount = 1): string {
  if (status === 'waiting') return '待审批'
  if (status === 'question') return '待回答'
  if (status === 'failed') return '已失败'
  if (status === 'running') return runningCount > 1 ? `${runningCount} 执行中` : '执行中'
  return ''
}

export function isActionableStatus(status: SidebarStatus): boolean {
  return status === 'waiting' || status === 'question' || status === 'failed' || status === 'running' || status === 'unread'
}
