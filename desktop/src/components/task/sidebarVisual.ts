import { localGroupPlatform, type GroupIconKind } from '../../utils/cloud-project'
import { devicePlatformKind } from '../../utils/devicePlatform'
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

/** 可识别设备平台对应的磁贴色调（与新建 LOCAL 设备列表 / 设置页「我的设备」同一套平台配色）。 */
export function knownDevicePlatformTone(platform: string | null | undefined): AvatarTone | null {
  const kind = devicePlatformKind(platform)
  if (kind === 'macos') return 'violet'
  if (kind === 'windows') return 'cyan'
  if (kind === 'linux') return 'orange'
  return null
}

/** 设备行与本地工作区头像共用：平台未知时回落 slate 中性色。 */
export function devicePlatformTone(platform: string | null | undefined): AvatarTone {
  return knownDevicePlatformTone(platform) ?? 'slate'
}

/** 分组头像色调：本地目录能识别所属设备平台时采用平台色调，否则沿用按 key 哈希的色调。 */
export function groupAvatarTone(
  key: string,
  sessions?: ReadonlyArray<{ platform?: string | null }> | null,
): AvatarTone {
  return knownDevicePlatformTone(localGroupPlatform(key, sessions)) ?? avatarTone(key)
}

/**
 * 头像字：中文取首字；以 1–2 个拉丁字母开头（如 ET快跑）取这组字母；
 * 更长的英文名取首字母（workspace → W）。
 */
/** 本地工作区设备名来源：会话上的绑定快照。 */
export interface LocalGroupDeviceSource {
  targetDeviceId?: string | null
  targetDeviceName?: string | null
}

export interface LocalDeviceNameSource {
  deviceId: string
  deviceName: string
}

/**
 * 本地工作区（LOCAL: 分组）名称后括号里的设备名：
 * 优先用设备清单里的最新名称（用户重命名后即时生效），没有时回落会话快照；
 * 绑定过设备但名称缺失时兜底「本地设备」。同组出现多台设备时按出现顺序去重并用「、」连接。
 * 非本地分组返回 null。
 */
export function localGroupDeviceName(
  key: string,
  sessions?: ReadonlyArray<LocalGroupDeviceSource> | null,
  devices?: ReadonlyArray<LocalDeviceNameSource> | null,
): string | null {
  if (!key.startsWith('LOCAL:')) return null
  const names: string[] = []
  for (const session of sessions ?? []) {
    const id = (session.targetDeviceId ?? '').trim()
    const bound = id ? devices?.find((item) => item.deviceId === id) : undefined
    const name = (bound?.deviceName || session.targetDeviceName || '').trim()
    const display = name || (id ? '本地设备' : '')
    if (display && !names.includes(display)) names.push(display)
  }
  return names.length > 0 ? names.join('、') : null
}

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
    case 'folder':
    case 'macos':
    case 'windows':
    case 'linux':
      return '本地目录'
    case 'feishu': return '飞书渠道'
    case 'dingtalk': return '钉钉渠道'
    case 'weixin': return '微信渠道'
    case 'signal': return '信号哨兵'
    case 'embed': return '嵌入渠道'
    case 'fold': return '折叠区'
    case 'archive': return '已归档'
    case 'shared': return '共享工作区'
  }
}

export function sessionPrimaryText(session: { title?: string; summary?: string | null }): string {
  const text = (session.summary || session.title || '新任务').trim()
  return text || '新任务'
}

/**
 * 列表过滤行的主文本（技术方案 2026-12-20 §5.7）：关键词为空走原逻辑；否则在摘要、
 * 标题里取第一个包含关键词的（忽略大小写），都没有则回落原主文本——关键词只命中标题时，
 * 原逻辑显示的是摘要，命中处看不到高亮。
 */
export function filterPrimaryText(session: { title?: string; summary?: string | null }, keyword: string): string {
  const needle = keyword.trim().toLowerCase()
  const summary = (session.summary || '').trim()
  const title = (session.title || '').trim()
  if (needle && summary.toLowerCase().includes(needle)) return summary
  if (needle && title.toLowerCase().includes(needle)) return title
  return sessionPrimaryText(session)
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

/**
 * 列表副标题落在根主会话行上。边路任务 id 先反查根，查不到就用传入的 id。
 * 占位 tab、非数字 id 原样返回。
 */
export function sessionListRowId(
  sessionId: string | number | null | undefined,
  findRoot: (id: number) => string | null,
): string {
  const id = sessionId == null ? '' : String(sessionId)
  const numeric = Number(id)
  if (!Number.isInteger(numeric) || numeric <= 0) return id
  return findRoot(numeric) ?? id
}

/** 把刚出现的用户消息写到会话列表副标题。边路任务写回它所属的根主会话。 */
export function applySessionListUserPreview(
  sessionId: string | number | null | undefined,
  content: string | null | undefined,
  hasImages: boolean,
  deps: {
    findSideTaskRootKey: (id: number) => string | null
    updateSession: (id: string, updates: { lastUserText: string }) => void
  },
): void {
  const preview = lastUserPreviewText(content, hasImages)
  if (!preview) return
  const rowId = sessionListRowId(sessionId, deps.findSideTaskRootKey)
  if (!rowId) return
  deps.updateSession(rowId, { lastUserText: preview })
}

interface PreviewFrame {
  preview: string
  /** 这次写入之前，列表上实际显示的副标题。 */
  before: string | null
}

interface PreviewClaimDeps {
  findSideTaskRootKey: (id: number) => string | null
  updateSession: (id: string, updates: { lastUserText: string | null }) => void
  readPreview: (rowId: string) => string | null | undefined
}

/**
 * 同一条主会话行上可能有多个边路面板同时乐观写入。
 * 按写入顺序叠在一起：失败只撤掉自己这次；上面还有更新的写入时不动显示。
 */
const previewClaims = new Map<string, PreviewFrame[]>()

export interface SessionListPreviewClaim {
  rollback(): void
  commit(): void
}

/** 乐观写入副标题，并返回这次发送专属的回滚 / 确认。空预览是空操作。 */
export function claimSessionListUserPreview(
  sessionId: string | number | null | undefined,
  content: string | null | undefined,
  hasImages: boolean,
  deps: PreviewClaimDeps,
): SessionListPreviewClaim {
  const preview = lastUserPreviewText(content, hasImages)
  const rowId = sessionListRowId(sessionId, deps.findSideTaskRootKey)
  const noop = { rollback() {}, commit() {} }
  if (!preview || !rowId) return noop
  const stack = previewClaims.get(rowId) ?? []
  const frame: PreviewFrame = { preview, before: deps.readPreview(rowId) ?? null }
  stack.push(frame)
  previewClaims.set(rowId, stack)
  deps.updateSession(rowId, { lastUserText: preview })
  let settled = false
  const settle = (mode: 'rollback' | 'commit') => {
    if (settled) return
    settled = true
    const frames = previewClaims.get(rowId)
    if (!frames) return
    const index = frames.indexOf(frame)
    if (index < 0) return
    const wasTop = index === frames.length - 1
    frames.splice(index, 1)
    if (mode === 'rollback' && !wasTop) {
      for (let cursor = index; cursor < frames.length; cursor++) {
        const later = frames[cursor]
        if (later != null && later.before === frame.preview) later.before = frame.before
      }
    }
    if (frames.length === 0 || (mode === 'commit' && wasTop)) previewClaims.delete(rowId)
    if (mode !== 'rollback' || !wasTop) return
    if ((deps.readPreview(rowId) ?? null) !== frame.preview) return
    const next = frames[frames.length - 1]
    deps.updateSession(rowId, { lastUserText: next ? next.preview : frame.before })
  }
  return {
    rollback() { settle('rollback') },
    commit() { settle('commit') },
  }
}

/** 刚发出的用户消息压成一行，给列表副标题即时用。纯图片显示「图片」。 */
export function lastUserPreviewText(content?: string | null, hasImages = false): string {
  // IM 来源（飞书 / 钉钉群聊）落库的是给模型看的段落包装，副标题只显示用户正文
  const visible = stripImageUrlLines(stripPromptSectionsForDisplay(content || '')).replace(/\s+/g, ' ').trim()
  if (visible) return visible.length > USER_PREVIEW_LIMIT ? clipByCodePoints(visible, USER_PREVIEW_LIMIT) : visible
  return hasImages ? '图片' : ''
}

/**
 * 列表过滤的正文命中摘要（技术方案 2026-12-20）：服务端已围绕关键词截取，
 * 这里只做展示清洗（提示词段落包装 / 图片标注行）与一行限长，口径同副标题。
 */
export function filterSnippetText(snippet?: string | null): string {
  return lastUserPreviewText(snippet)
}

/**
 * 副标题始终展示最近一条用户消息；没有这条时，
 * 再在摘要和标题不同的情况下展示另一条。
 */
export function sessionSecondaryText(session: { title?: string; summary?: string | null; lastUserText?: string | null }): string {
  const primary = sessionPrimaryText(session)
  const last = (session.lastUserText || '').replace(/\s+/g, ' ').trim()
  if (last) return last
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
