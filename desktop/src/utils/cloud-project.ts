import type { CloudProject, Session } from '../stores/session'
import { devicePlatformKind } from './devicePlatform'
import { channelWorkspaceDisplayName } from './channel-labels'
import { sharedWorkspaceDisplayName } from './sharedWorkspaceNames'

/** 飞书群聊工作区路径标记：{workspaceRoot}/feishu-chat/{botId}/{chatId}，每个机器人×群聊独立目录。 */
const FEISHU_CHAT_SEGMENT = 'feishu-chat'
/** 钉钉工作区路径标记：{workspaceRoot}/dingtalk-chat/{botId}/{leaf}。 */
const DINGTALK_CHAT_SEGMENT = 'dingtalk-chat'

/** 微信通道固定 projectKey（与后端 WEIXIN_PROJECT_KEY 对齐）。 */
export const WEIXIN_PROJECT_KEY = 'weixin-bot'

/** Web 嵌入 SDK（source=embed）会话按 Agent 分组：EMBED:{agentId}，与后端 SessionGroupKey.EMBED_PREFIX 对齐。 */
export const EMBED_GROUP_PREFIX = 'EMBED:'

/** 信号哨兵会话（source=signal）独立分组：一个用户的全部哨兵会话进同一组，与后端 SIGNAL_GROUP_KEY 对齐。 */
export const SIGNAL_GROUP_KEY = 'SIGNAL'

/** 非共享项目、非通道的临时会话全部落进同一个兜底分组。 */
export const TEMP_WORKSPACE_GROUP_KEY = 'CLOUD:临时工作区'

export const LOCAL_UNSET_GROUP_KEY = 'LOCAL:未设置'
export const LOCAL_GROUP_PREFIX = 'LOCAL:'
/** 绑定执行端设备的本地工作区：LOCAL_DEV:<deviceId>:<workspace>（与后端 SessionGroupKey 同口径）。 */
export const LOCAL_DEVICE_GROUP_PREFIX = 'LOCAL_DEV:'
const LOCAL_DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export interface LocalGroupKeyParts {
  deviceId: string | null
  workspace: string
}

export function isLocalGroupKey(key: string | null | undefined): boolean {
  return key != null && (key.startsWith(LOCAL_GROUP_PREFIX) || key.startsWith(LOCAL_DEVICE_GROUP_PREFIX))
}

/** 生成 LOCAL 分组 key：设备绑定的会话带设备 id，避免两台设备同名路径并成一组。 */
export function localGroupKey(workspace: string | null | undefined, deviceId?: string | null): string {
  const id = (deviceId ?? '').trim()
  if (id.length > 0 && LOCAL_DEVICE_ID_PATTERN.test(id)) {
    return `${LOCAL_DEVICE_GROUP_PREFIX}${id}:${workspace ?? ''}`
  }
  return workspace != null && workspace.length > 0 ? `${LOCAL_GROUP_PREFIX}${workspace}` : LOCAL_UNSET_GROUP_KEY
}

export function parseLocalGroupKey(key: string): LocalGroupKeyParts | null {
  if (key.startsWith(LOCAL_DEVICE_GROUP_PREFIX)) {
    const rest = key.slice(LOCAL_DEVICE_GROUP_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep <= 0) return null
    const deviceId = rest.slice(0, sep)
    if (!LOCAL_DEVICE_ID_PATTERN.test(deviceId)) return null
    return { deviceId, workspace: rest.slice(sep + 1) }
  }
  if (key.startsWith(LOCAL_GROUP_PREFIX)) {
    return { deviceId: null, workspace: key.slice(LOCAL_GROUP_PREFIX.length) }
  }
  return null
}

/** 本地工作区路径（LOCAL 分组通用，兼容未绑定的旧分组）。非本地分组返回 null。 */
export function localGroupWorkspace(key: string): string | null {
  return parseLocalGroupKey(key)?.workspace ?? null
}

/**
 * 会话执行端设备显示名：设备清单里的最新名称优先（重命名即时生效），会话快照兜底。
 * 会话刷新早期设备清单可能尚未返回，或历史快照缺名称时仍能拿到可读设备名。
 */
export function resolveSessionTargetDeviceName(
  session: { targetDeviceId?: string | null; targetDeviceName?: string | null } | null | undefined,
  devices?: ReadonlyArray<{ deviceId: string; deviceName: string }> | null,
): string | null {
  if (!session) return null
  const boundId = (session.targetDeviceId ?? '').trim()
  const boundName = boundId
    ? (devices?.find((item) => item.deviceId === boundId)?.deviceName ?? '').trim()
    : ''
  const snapshot = (session.targetDeviceName ?? '').trim()
  return boundName || snapshot || null
}

export function isEmbedGroupKey(key: string): boolean {
  return key.startsWith(EMBED_GROUP_PREFIX)
}

export function isSignalGroupKey(key: string): boolean {
  return key === SIGNAL_GROUP_KEY
}

/** 分组图标类型：飞书 / 微信 / 普通云端 / 临时工作区 / 网页嵌入 / 本地文件夹 / 信号哨兵 / 折叠区入口 / 已归档入口 / 本地目录所属设备平台。 */
export type GroupIconKind = 'feishu' | 'dingtalk' | 'weixin' | 'cloud' | 'temp' | 'embed' | 'folder' | 'signal' | 'fold' | 'archive' | 'shared' | 'macos' | 'windows' | 'linux'

export const SHARED_GROUP_PREFIX = 'SHARED:'

export function isSharedGroupKey(key: string): boolean {
  return key.startsWith(SHARED_GROUP_PREFIX)
}

export function sharedWorkspaceIdFromGroupKey(key: string): number | null {
  if (!isSharedGroupKey(key)) return null
  const id = Number(key.slice(SHARED_GROUP_PREFIX.length))
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function validateSharedWorkspaceName(raw: string | null | undefined): string | null {
  const name = (raw ?? '').trim()
  if (name.length < 1) return '请填写共享工作区名称'
  if (name.length > 64) return '共享工作区名称不能超过 64 个字'
  return null
}

export function isFeishuGroupKey(key: string): boolean {
  return key.startsWith('FEISHU_PRIVATE:') || key.startsWith('FEISHU_GROUP:')
}

export function isDingtalkGroupKey(key: string): boolean {
  return key.startsWith('DINGTALK_PRIVATE:') || key.startsWith('DINGTALK_GROUP:')
}

export function isWeixinGroupSession(session: Pick<Session, 'projectKey'> | undefined | null): boolean {
  return session?.projectKey === WEIXIN_PROJECT_KEY
}

/** LOCAL 分组所属设备平台：取组内首个带 platform 快照的会话（未绑定 / 旧会话缺省返回 null）。 */
export function localGroupPlatform(
  key: string,
  sessions?: ReadonlyArray<{ platform?: string | null }> | null,
): string | null {
  if (!isLocalGroupKey(key)) return null
  for (const session of sessions ?? []) {
    const platform = session.platform?.trim()
    if (platform) return platform
  }
  return null
}

export function groupIconKind(
  key: string,
  sessions?: Pick<Session, 'projectKey' | 'platform'>[]
): GroupIconKind {
  if (isEmbedGroupKey(key)) return 'embed'
  if (isSignalGroupKey(key)) return 'signal'
  if (isSharedGroupKey(key)) return 'shared'
  if (isFeishuGroupKey(key)) return 'feishu'
  if (isDingtalkGroupKey(key)) return 'dingtalk'
  if (sessions?.some(isWeixinGroupSession)) return 'weixin'
  if (key === TEMP_WORKSPACE_GROUP_KEY) return 'temp'
  if (key.startsWith('CLOUD:')) return 'cloud'
  if (isLocalGroupKey(key)) {
    // 能识别本地设备类型（macOS / Windows / Linux）时使用平台图标，未知仍回落文件夹
    for (const session of sessions ?? []) {
      const platformKind = devicePlatformKind(session.platform)
      if (platformKind !== 'other') return platformKind
    }
  }
  return 'folder'
}

/**
 * 路径中是否包含通道工作区段，且该段之后至少还有 accountId/leaf 两段（通道根/账号级目录不算）；
 * `projects/` 下的项目目录即使 slug 恰好叫 feishu-chat / dingtalk-chat 也不是通道工作区。
 */
function isChannelWorkspaceBySegment(workspace: string | undefined | null, segment: string): boolean {
  if (!workspace) return false
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean)
  const idx = parts.indexOf(segment)
  if (idx < 0 || idx + 2 >= parts.length) return false
  // 只把「紧邻通道段之前的 projects」视为项目目录（用户根下 projects/{slug}）；
  // WORKSPACE_ROOT 的祖先路径恰好包含 projects 段（如 /srv/projects/mao-data/workspace）时不能误伤。
  return parts[idx - 1] !== 'projects'
}

export function isFeishuChatWorkspace(workspace: string | undefined | null): boolean {
  return isChannelWorkspaceBySegment(workspace, FEISHU_CHAT_SEGMENT)
}

export function isDingtalkChatWorkspace(workspace: string | undefined | null): boolean {
  return isChannelWorkspaceBySegment(workspace, DINGTALK_CHAT_SEGMENT)
}

/** 私聊 leaf：后端 PRIVATE_LEAF_RE 对飞书/钉钉统一接受 private-{uid} / p2p-{uid} 两种前缀。 */
function isChannelPrivateLeaf(workspace: string | undefined | null): boolean {
  if (!workspace) return false
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean)
  return /^(?:private|p2p)-\d+$/.test(parts[parts.length - 1] ?? '')
}

/** 飞书私聊工作区：…/feishu-chat/{botId}/{private|p2p}-{userId}（跨前缀目录与后端口径一致）。 */
export function isFeishuPrivateWorkspace(workspace: string | undefined | null): boolean {
  return isFeishuChatWorkspace(workspace) && isChannelPrivateLeaf(workspace)
}

/** 钉钉私聊工作区：…/dingtalk-chat/{botId}/{private|p2p}-{userId}（跨前缀目录与后端口径一致）。 */
export function isDingtalkPrivateWorkspace(workspace: string | undefined | null): boolean {
  return isDingtalkChatWorkspace(workspace) && isChannelPrivateLeaf(workspace)
}

export function isSharedCloudProject(session: Pick<Session, 'executionMode' | 'workspace'>): boolean {
  return session.executionMode === 'CLOUD' && !!session.workspace?.includes('/projects/')
}

/** 通道（飞书 / 钉钉）会话工作区路径：{workspaceRoot}/feishu-chat|dingtalk-chat/{accountId}/{leaf}。 */
export function isChannelWorkspacePath(workspace: string | undefined | null): boolean {
  return isFeishuChatWorkspace(workspace) || isDingtalkChatWorkspace(workspace)
}

/**
 * 通道工作区对应的任务面板分组 key（与后端 SessionGroupKey.of 同一口径）：
 * 群聊按工作区路径分组（FEISHU_GROUP: / DINGTALK_GROUP:），私聊按 Agent 分组（*_PRIVATE:{agentId}）。
 * 非通道工作区返回 null，调用方应回落原有展示逻辑。
 *
 * 判定顺序与后端对齐：先看 projectKey 的私聊正则，再看 workspace 群组；只有 projectKey 缺失
 * （新建态从分组进入时尚未填 key）才用 leaf 正则兜底识别私聊，避免与后端分组漂移。
 */
export function channelGroupKey(
  workspace: string | undefined | null,
  projectKey: string | null | undefined,
  agentId: string | null | undefined,
): string | null {
  if (projectKey && /^feishu-\d+-private-\d+$/.test(projectKey)) return `FEISHU_PRIVATE:${agentId ?? 'null'}`
  if (projectKey && /^dingtalk-\d+-private-\d+$/.test(projectKey)) return `DINGTALK_PRIVATE:${agentId ?? 'null'}`
  if (projectKey) {
    if (isFeishuChatWorkspace(workspace)) return `FEISHU_GROUP:${workspace}`
    if (isDingtalkChatWorkspace(workspace)) return `DINGTALK_GROUP:${workspace}`
    return null
  }
  if (isFeishuPrivateWorkspace(workspace)) return `FEISHU_PRIVATE:${agentId ?? 'null'}`
  if (isDingtalkPrivateWorkspace(workspace)) return `DINGTALK_PRIVATE:${agentId ?? 'null'}`
  if (isFeishuChatWorkspace(workspace)) return `FEISHU_GROUP:${workspace}`
  if (isDingtalkChatWorkspace(workspace)) return `DINGTALK_GROUP:${workspace}`
  return null
}

/**
 * 通道工作区展示名：任务面板里给该分组重命名的别名优先（与分组列表同一事实源），
 * 无别名时回落接口名称（飞书机器人名 / 群名称），再回落路径推导标签（飞书群2·oc_fb9ef40 / 飞书私聊 / 钉钉群…）。
 * 非通道工作区返回 null，交由调用方沿用原展示口径。
 */
export function channelWorkspaceLabel(
  workspace: string | undefined | null,
  projectKey: string | null | undefined,
  agentId: string | null | undefined,
  aliases: Record<string, string> | undefined,
): string | null {
  const key = channelGroupKey(workspace, projectKey, agentId)
  if (!key) return null
  const alias = aliases?.[key]?.trim()
  if (alias) return alias
  if (key.startsWith('FEISHU_PRIVATE:')) return channelWorkspaceDisplayName(workspace) || '飞书私聊'
  if (key.startsWith('DINGTALK_PRIVATE:')) return '钉钉私聊'
  if (workspace) return formatCloudGroupLabel(`CLOUD:${workspace}`)
  return projectKey ?? ''
}

/** 新建会话工作区下拉条目（projects 下的项目 / 受管机器人通道工作区）。 */
export interface CloudProjectOption {
  name: string
  path: string
  kind?: 'project' | 'channel' | 'shared'
  sharedWorkspaceId?: number
}

/**
 * 工作区下拉展示名：通道分组别名 > 项目分组别名 > 原始 key。
 * 与任务面板分组别名同源，用户在左侧重命名后下拉同步更新。
 * 共享工作区例外：名称归工作区所有、成员共用一份，不吃个人别名。
 */
export function cloudProjectOptionLabel(
  project: CloudProjectOption,
  agentId: string | null | undefined,
  aliases: Record<string, string> | undefined,
): string {
  const channelLabel = channelWorkspaceLabel(project.path, project.name, agentId, aliases)
  if (channelLabel) return channelLabel
  if (project.kind === 'shared') return project.name
  return aliases?.[`CLOUD:${project.path}`]?.trim() || project.name
}

/** 下拉 option 唯一值：project 与 channel 的 name 可能同名（项目 slug 恰好形如通道 key），加来源前缀区分。 */
export function cloudProjectOptionValue(project: Pick<CloudProjectOption, 'name' | 'kind' | 'sharedWorkspaceId'>): string {
  if (project.kind === 'shared') return `shared:${project.sharedWorkspaceId ?? project.name}`
  return `${project.kind === 'channel' ? 'channel' : 'project'}:${project.name}`
}

/** 从下拉 option 值还原真实工作区 key（识别 channel:/project:/shared: 前缀，裸 key 原样返回）。 */
export function cloudProjectKeyFromOptionValue(value: string): string {
  const match = /^(?:channel|project|shared):/.exec(value)
  return match ? value.slice(match[0].length) : value
}

/**
 * 新建态保存的工作区键。
 * 项目 / 通道去掉来源前缀，共享工作区必须保留 `shared:{id}`：
 * 剥成裸数字后，选择器对不上名称，芯片也会把 id 当成项目名显示。
 */
export function storedCloudProjectKeyFromOptionValue(value: string): string {
  return sharedWorkspaceIdFromOptionValue(value) != null ? value : cloudProjectKeyFromOptionValue(value)
}

export function sharedWorkspaceIdFromOptionValue(value: string | null | undefined): number | null {
  if (value == null || !value.startsWith('shared:')) return null
  const id = Number(value.slice('shared:'.length))
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function sharedWorkspaceIdFromProjectKey(projectKey: string | null | undefined): number | null {
  const match = /^shared-workspace-(\d+)$/.exec(projectKey ?? '')
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function sharedWorkspaceIdFromPath(workspace: string | null | undefined): number | null {
  const match = /(?:^|\/)shared-workspaces\/(\d+)(?:\/|$)/.exec((workspace ?? '').replace(/\\/g, '/'))
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * 从列表里选出当前 key 对应的条目：同名 project / channel 时优先用 workspace 路径精确匹配，
 * 避免回显永远落在排序靠前的项目条目上。
 */
/** 通道 projectKey 形态：feishu-chat-{botId}-… / feishu-{botId}-private-… / dingtalk-…。 */
export function isChannelProjectKey(key: string): boolean {
  return /^(?:feishu|dingtalk)-(?:chat-)?\d+-/.test(key)
}

/**
 * 从列表里选出当前 key 对应的条目：同名 project / channel 时优先用 workspace 路径精确匹配，
 * 避免回显永远落在排序靠前的项目条目上；workspace 为空（旧链接/手输 key）时按通道 key
 * 形态优先通道条目。
 */
export function findCloudProjectOption(
  projects: readonly CloudProjectOption[],
  key: string | null | undefined,
  workspace?: string | null,
): CloudProjectOption | undefined {
  if (!key) return undefined
  const sharedId = sharedWorkspaceIdFromOptionValue(key)
  if (sharedId != null) {
    const shared = projects.find(p => p.kind === 'shared' && (p.sharedWorkspaceId === sharedId || p.name === String(sharedId)))
    if (shared) return shared
  }
  const sameName = projects.filter(p => p.name === key)
  if (sameName.length <= 1) return sameName[0]
  const matchedByPath = sameName.find(p => !!workspace && p.path === workspace)
  if (matchedByPath) return matchedByPath
  return sameName.find(p => p.kind === 'channel' && isChannelProjectKey(key)) ?? sameName[0]
}

/** 当前选中项的下拉唯一值：同名条目按 workspace 精确匹配，找不到时回退原始 key。 */
export function selectedCloudProjectOptionValue(
  projects: readonly CloudProjectOption[],
  key: string | null | undefined,
  workspace?: string | null,
): string {
  const picked = findCloudProjectOption(projects, key, workspace)
  return picked ? cloudProjectOptionValue(picked) : (key ?? '')
}

/**
 * 新建态要沿用的会话工作区：LOCAL 所选目录，以及通道（飞书群/私聊、钉钉）共享工作区。
 *
 * 通道会话的 projectKey 是通道标识而非 projects/ 下的项目 slug，只能靠显式 workspace
 * 预填才能让新会话继续落在同一目录（与总览「新任务」同链路，后端对本人参与过的通道
 * 工作区放行）。临时工作区与其他自定义目录不预填，仍由后端自动建独立目录。
 */
export function newTaskWorkspaceFromSession(session: Pick<Session, 'executionMode' | 'workspace'>): string {
  if (session.executionMode === 'LOCAL') return session.workspace || ''
  return isChannelWorkspacePath(session.workspace) ? (session.workspace || '') : ''
}

/**
 * Cloud project slug to carry into a new CLOUD task (undefined for independent workspaces).
 *
 * 只有共享云项目（工作区在 projects/ 下）才带回 projectKey。通道会话（飞书群/私聊、钉钉、微信）
 * 的 projectKey 是通道工作区标识（feishu-chat-{botId}-{chatId} 等），不是项目 slug：带进新建态
 * 会把工作区来源切成「选择工作区」，首条消息按 existing 解析 {root}/{userId}/projects/<通道key>，
 * 目录不存在直接报「工作区不存在」。任务列表分组新建入口（TaskIndexPanel.onGroupNewTask）本就是
 * 这个口径，此处与它对齐。
 */
export function cloudProjectKeyForNewTask(
  session: Pick<Session, 'executionMode' | 'projectKey' | 'id' | 'workspace'> & Partial<Pick<Session, 'sharedWorkspaceId'>>
): string | undefined {
  if (session.sharedWorkspaceId != null && session.sharedWorkspaceId > 0) {
    return `shared:${session.sharedWorkspaceId}`
  }
  if (session.executionMode !== 'CLOUD' || !session.projectKey) {
    return undefined
  }
  // Independent CLOUD sessions derive projectKey from session id — not a shared project slug.
  if (String(session.projectKey) === String(session.id)) {
    return undefined
  }
  if (!isSharedCloudProject(session)) {
    return undefined
  }
  return session.projectKey
}

/**
 * 新建态要预填的工作区路径（技术方案 2026-10-29「用于新任务」）：
 * LOCAL 沿用所选目录；CLOUD 仅在「显式复用」（总览行操作带入 reuseWorkspace 标记）时
 * 才预填绝对路径——后端 POST /v1/sessions 接受 CLOUD + 本人根下绝对 workspace 并复用它。
 * 其余入口（上次查看的会话回退、分组新建、路由直开）一律不预填，新建会话由后端自动建目录。
 */
export function newTaskWorkspacePrefill(
  executionMode: string,
  defaults: { workspace?: string; reuseWorkspace?: boolean } | null | undefined
): string {
  if (!defaults?.workspace) return ''
  if (executionMode === 'LOCAL') return defaults.workspace
  return defaults.reuseWorkspace ? defaults.workspace : ''
}

export function cloudGroupKey(session: Pick<Session, 'executionMode' | 'workspace'> & Partial<Pick<Session, 'projectKey' | 'agentId' | 'source' | 'sharedWorkspaceId' | 'targetDeviceId'>>): string {
  if (session.source === 'embed') {
    return `${EMBED_GROUP_PREFIX}${session.agentId ?? 'null'}`
  }
  // 哨兵会话优先于模式/工作区分流：不隔离会混进置顶的「临时工作区」（与后端 of() 同序）
  if (session.source === 'signal') {
    return SIGNAL_GROUP_KEY
  }
  if (session.sharedWorkspaceId != null && session.sharedWorkspaceId > 0) {
    return `${SHARED_GROUP_PREFIX}${session.sharedWorkspaceId}`
  }
  if (session.executionMode !== 'CLOUD') {
    return localGroupKey(session.workspace, session.targetDeviceId)
  }
  if (session.projectKey && /^feishu-\d+-private-\d+$/.test(session.projectKey)) {
    return `FEISHU_PRIVATE:${session.agentId ?? 'null'}`
  }
  if (session.projectKey && /^dingtalk-\d+-private-\d+$/.test(session.projectKey)) {
    return `DINGTALK_PRIVATE:${session.agentId ?? 'null'}`
  }
  if (isSharedCloudProject(session)) {
    return `CLOUD:${session.workspace}`
  }
  if (isFeishuChatWorkspace(session.workspace)) {
    return `FEISHU_GROUP:${session.workspace}`
  }
  if (isDingtalkChatWorkspace(session.workspace)) {
    return `DINGTALK_GROUP:${session.workspace}`
  }
  return TEMP_WORKSPACE_GROUP_KEY
}

/** 取工作区路径末段作为展示名（兼容 Windows 反斜杠路径，如 D:\projects\aiprojects → aiprojects）。 */
export function workspaceTailLabel(workspace: string): string {
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || workspace
}

/**
 * LOCAL 工作区展示名：任务面板分组别名 > 路径末段（与工作区选择器同一事实源）。
 * 分组 key 与任务面板一致用 localGroupKey：先按当前选中设备拼 key，未命中再回退
 * 未绑定分组与同路径的已绑定设备分组（输入区未必知道会话绑定的设备 id）。
 */
export function localWorkspaceLabel(
  workspace: string,
  deviceId: string | null | undefined,
  aliases: Record<string, string>,
): string {
  const trimmed = workspace.trim()
  if (!trimmed) return ''
  const direct = aliases[localGroupKey(trimmed, deviceId)]?.trim()
  if (direct) return direct
  const unbound = aliases[localGroupKey(trimmed, null)]?.trim()
  if (unbound) return unbound
  for (const [key, alias] of Object.entries(aliases)) {
    const value = alias?.trim()
    if (!value) continue
    const parsed = parseLocalGroupKey(key)
    if (parsed && parsed.workspace.trim() === trimmed) return value
  }
  return workspaceTailLabel(trimmed)
}

function localGroupLabel(key: string): string | null {
  const parsed = parseLocalGroupKey(key)
  if (!parsed) return null
  if (parsed.workspace === '' || parsed.workspace === '未设置') return '未设置'
  return workspaceTailLabel(parsed.workspace)
}

export function formatCloudGroupLabel(
  key: string,
  session?: { agentName?: string | null; title?: string | null; workspace?: string | null }
): string {
  const localLabel = localGroupLabel(key)
  if (localLabel != null) return localLabel
  if (key.startsWith('FEISHU_PRIVATE:')) {
    // 私聊工作区名称 = 该飞书机器人的名称（接口解析）；未命中回退 Agent 名（历史口径）。
    return channelWorkspaceDisplayName(session?.workspace) || session?.agentName || '未知 Agent'
  }
  if (key.startsWith('DINGTALK_PRIVATE:')) return session?.agentName || '未知 Agent'
  if (key.startsWith('DINGTALK_GROUP:')) {
    const ws = key.substring('DINGTALK_GROUP:'.length)
    return `${session?.agentName || '未知 Agent'}:${formatCloudGroupLabel(`CLOUD:${ws}`)}`
  }
  if (key.startsWith('FEISHU_GROUP:')) {
    // 群聊工作区名称 = 群名称（不带 Agent 前缀、不带 chatId）；未命中回退路径推导名。
    const ws = key.substring('FEISHU_GROUP:'.length)
    return formatCloudGroupLabel(`CLOUD:${ws}`)
  }
  if (key === TEMP_WORKSPACE_GROUP_KEY) return '临时工作区'
  if (isSharedGroupKey(key)) {
    const id = Number(key.slice(SHARED_GROUP_PREFIX.length))
    return sharedWorkspaceDisplayName(id) || `共享工作区 ${key.slice(SHARED_GROUP_PREFIX.length)}`
  }
  if (isEmbedGroupKey(key)) return session?.agentName || '未知 Agent'
  // 信号哨兵分组不带 agentId：固定文案，传 agentName 也不改变
  if (isSignalGroupKey(key)) return '信号哨兵'
  if (key.startsWith('CLOUD:')) {
    const ws = key.substring(6)
    const resolved = channelWorkspaceDisplayName(ws)
    if (resolved) return resolved
    const parts = ws.replace(/\\/g, '/').split('/').filter(Boolean)
    const projectsIdx = parts.indexOf('projects')
    if (projectsIdx >= 0 && projectsIdx < parts.length - 1) {
      return parts[projectsIdx + 1]
    }
    // 飞书群聊工作区：…/feishu-chat/{botId}/{chatId} → 飞书群聊·{chatId 前缀}
    const dingtalkIdx = parts.indexOf(DINGTALK_CHAT_SEGMENT)
    if (dingtalkIdx >= 0 && dingtalkIdx < parts.length - 1) {
      const botId = parts[dingtalkIdx + 1]
      const lastSegment = parts[dingtalkIdx + 2] ?? ''
      // 私聊 leaf 与后端 PRIVATE_LEAF_RE 同口径：两种前缀都可能是私聊目录
      if (/^(?:private|p2p)-\d+$/.test(lastSegment)) return '钉钉私聊'
      return `钉钉群${botId}·${lastSegment.slice(0, 10)}`
    }
    const chatIdx = parts.indexOf(FEISHU_CHAT_SEGMENT)
    if (chatIdx >= 0 && chatIdx < parts.length - 1) {
      const botId = parts[chatIdx + 1]
      const lastSegment = parts[chatIdx + 2] ?? ''
      if (/^(?:private|p2p)-\d+$/.test(lastSegment)) return '飞书私聊'
      return `飞书群${botId}·${lastSegment.slice(0, 10)}`
    }
    return workspaceTailLabel(ws)
  }
  return key
}

/**
 * 哪些分组 key 允许用户重命名：方案 A 全部放开（含系统桶与飞书/钉钉身份分组）。
 * 与后端 normalize 规则一致；空 key 无意义仍拒绝。
 */
export function isGroupRenameable(key: string): boolean {
  return key.trim().length > 0
}

/**
 * 分组显示名：用户别名 > 路径推导名。
 * 全部分组均可设别名；无别名或别名为空白时回落推导名。
 * 共享工作区例外：名称归工作区所有、成员共用一份，不吃个人别名（改名由管理员写工作区本身）。
 */
export function resolveGroupLabel(
  key: string,
  aliases: Record<string, string>,
  session?: { agentName?: string | null; title?: string | null; projectKey?: string; executionMode?: string; workspace?: string | null }
): string {
  const fallback = formatFallbackGroupLabel(key, session)
  if (!isGroupRenameable(key) || isSharedGroupKey(key)) return fallback
  const alias = aliases[key]?.trim()
  return alias ? alias : fallback
}

/** formatCloudGroupLabel 的超集：额外覆盖 LOCAL 前缀（原 TaskIndexPanel.formatGroupLabel 逻辑）。 */
function formatFallbackGroupLabel(
  key: string,
  session?: { agentName?: string | null; title?: string | null }
): string {
  const localLabel = localGroupLabel(key)
  if (localLabel != null) return localLabel
  return formatCloudGroupLabel(key, session)
}

export function collectCloudProjectKeys(sessions: Session[]): string[] {  const keys = new Set<string>()
  for (const s of sessions) {
    if (isSharedCloudProject(s) && s.projectKey) {
      keys.add(s.projectKey)
    }
  }
  return Array.from(keys).sort()
}

/**
 * 工作区 slug 规则与错误文案（2026-12-09 Unicode 宽口径）：与后端
 * `backend-ts/src/harness/safety/cloud-workspace-resolver.ts` 逐字对齐，勿单改一侧。
 * 类白名单：仅 Unicode 字母/数字 + `-_`，首字符限字母或数字；u flag 下量词按码点计数。
 * 不下沉 @mao/contracts：双份镜像 + 双端同组样例单测锁定一致（决策 D8）。
 */
export const PROJECT_SLUG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u
/** UTF-8 字节上限（与后端 SLUG_MAX_UTF8_BYTES 对齐）：兜底 4 字节字符击穿 255 字节文件名上限。 */
export const PROJECT_SLUG_MAX_UTF8_BYTES = 128
export const RESERVED_PROJECT_SLUGS: ReadonlySet<string> = new Set(['projects', 'sessions'])

/** 规则文案：与后端 WORKSPACE_NAME_RULE_TEXT 逐字对齐。 */
export const PROJECT_SLUG_RULE_TEXT =
  '工作区名称仅允许中文、字母、数字、下划线和连字符，长度 1-64 个字符（按 Unicode 码点计），必须以中文、字母或数字开头'
/** 字节超限文案：与后端 WORKSPACE_NAME_TOO_LONG_TEXT 逐字对齐。 */
export const PROJECT_SLUG_TOO_LONG_TEXT = '工作区名称过长：UTF-8 编码不超过 128 字节，请缩短名称'

/** 新建工作区名即时校验：返回错误文案，null=可用。顺序与后端一致：trim → NFC → . / .. → 正则 → 字节 → 保留字。 */
export function validateProjectSlug(raw: string | null | undefined): string | null {
  const slug = (raw ?? '').trim().normalize('NFC')
  if (!slug) return '工作区名称不能为空'
  if (slug === '.' || slug === '..') return '工作区名称非法'
  if (!PROJECT_SLUG_PATTERN.test(slug)) return PROJECT_SLUG_RULE_TEXT
  if (new TextEncoder().encode(slug).length > PROJECT_SLUG_MAX_UTF8_BYTES) return PROJECT_SLUG_TOO_LONG_TEXT
  if (RESERVED_PROJECT_SLUGS.has(slug.toLowerCase())) return '工作区名称不能使用保留字: ' + slug
  return null
}

/** Git 目标 slug 与已有项目重名（后端 clone 进非空目录必失败，面板需提示由用户决定）。 */
export function gitSlugCollidesWithProject(
  url: string,
  projects: readonly Pick<CloudProject, 'name'>[],
): boolean {
  const slug = extractGitRepoSlug(url)
  return !!slug && projects.some(p => p.name === slug)
}

/**
 * 会话数数值口径（overview 富化字段缺省=null）：优先 totalSessions；旧后端无该字段时
 * 以 active+archived 近似（activeSessions 只是运行相位数，空闲会话不计）。
 */
export function cloudProjectSessionTotal(
  p: Pick<CloudProject, 'activeSessions' | 'archivedSessions' | 'totalSessions'>,
): number | null {
  if (p.totalSessions == null && p.activeSessions == null && p.archivedSessions == null) return null
  return p.totalSessions ?? (p.activeSessions ?? 0) + (p.archivedSessions ?? 0)
}

/**
 * 项目列表右侧的会话数副标题（overview 富化字段缺省=「—」，技术方案 2026-12-05 §4.2）。
 */
export function cloudProjectSessionCount(
  p: Pick<CloudProject, 'activeSessions' | 'archivedSessions' | 'totalSessions'>,
): string {
  const total = cloudProjectSessionTotal(p)
  return total == null ? '—' : `${total} 会话`
}

/**
 * 通用列表排序（2026-12-06）：会话数倒序，未富化（无任何计数）垫底；
 * 同数按名称稳定排序。返回新数组，不改入参顺序。云端选择器已改为最近使用倒序，
 * 此函数保留给仍按会话数展示的列表（如 LocalWorkspaceList）。
 */
export function sortBySessionsDesc<T>(
  list: readonly T[],
  countOf: (item: T) => number | null,
  nameOf: (item: T) => string,
): T[] {
  // 防御非数组入参：上游一旦传了畸形载荷（如把对象当数组缓存），[...list] 的
  // TypeError 会在渲染期抛出、中断整棵组件树（新建态中央区空白）。排序降级为原样返回。
  if (!Array.isArray(list)) return []
  return [...list].sort((a, b) => {
    const ca = countOf(a)
    const cb = countOf(b)
    if (ca !== cb) return (cb ?? -1) - (ca ?? -1)
    return nameOf(a).localeCompare(nameOf(b), 'zh-Hans-CN')
  })
}

/** 最近使用时间解析：兼容 SQL datetime（YYYY-MM-DD HH:mm:ss）与 ISO 字符串，空值/非法值返回 null。 */
function lastUsedTimestamp(raw: string | null | undefined): number | null {
  const text = raw?.trim()
  if (!text) return null
  const ms = Date.parse(text.includes('T') ? text : text.replace(' ', 'T'))
  return Number.isNaN(ms) ? null : ms
}

/**
 * 选择器列表排序（2026-12-25）：最近使用时间倒序，从未使用（无 lastUsedAt）垫底；
 * 同时间按名称稳定排序。返回新数组，不改入参顺序。
 */
export function sortByLastUsedDesc<T>(
  list: readonly T[],
  lastUsedAtOf: (item: T) => string | null | undefined,
  nameOf: (item: T) => string,
): T[] {
  // 防御非数组入参：上游一旦传了畸形载荷（如把对象当数组缓存），[...list] 的
  // TypeError 会在渲染期抛出、中断整棵组件树（新建态中央区空白）。排序降级为原样返回。
  if (!Array.isArray(list)) return []
  return [...list].sort((a, b) => {
    const ta = lastUsedTimestamp(lastUsedAtOf(a))
    const tb = lastUsedTimestamp(lastUsedAtOf(b))
    if (ta !== tb) {
      if (ta == null) return 1
      if (tb == null) return -1
      return tb - ta
    }
    return nameOf(a).localeCompare(nameOf(b), 'zh-Hans-CN')
  })
}

/** 云端工作区列表按最近使用时间倒序（排序规则见 sortByLastUsedDesc）。 */
export function sortCloudWorkspaceOptions(
  list: readonly CloudProject[],
): CloudProject[] {
  return sortByLastUsedDesc(list, p => p.lastUsedAt, p => p.name)
}

/** 工作区路径压成尾段展示（摘要块第二行）：多于两段时只保留最后两级，如 …/projects/mao。 */
export function shortWorkspacePath(workspace: string): string {
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : workspace
}

export interface WorkspacePathParts {
  /** 路径前缀（不含末尾分隔符）；宽度不够时由这段从尾部省略 */
  prefix: string
  /** 路径末段（含前面的分隔符，如 /workspace、\proj），始终保留可见 */
  tail: string
}

/**
 * 本地路径拆成「前缀 + 末段」两段展示，供列表副标题配合 CSS 做中部省略：
 * 前缀可收缩并显示 ellipsis、末段保持可见，视觉上等价于省略路径中间部分；
 * 整条路径放得下时两段拼回原文（除了去掉末尾多余分隔符）。
 */
export function splitWorkspacePath(path: string): WorkspacePathParts {
  const value = (path ?? '').trim()
  if (!value) return { prefix: '', tail: '' }
  const match = /^(.*)[\\/]([^\\/]+?)[\\/]*$/.exec(value)
  if (!match) return { prefix: '', tail: value }
  const prefix = match[1] ?? ''
  const tail = value.slice(prefix.length).replace(/[\\/]+$/, '')
  return { prefix, tail }
}

/**
 * Best-effort repo slug from a Git URL for UI preview (invalid/partial URLs return undefined).
 */
const HTTPS_GIT_URL_RE = /^https:\/\/[^\s/]+(\/[^\s]+)+/

const SSH_REJECTED_MESSAGE = '不支持 SSH 地址，请使用 HTTPS 格式，如 https://git.example.com/xx/xxx.git'
const SSH_CUSTOM_PORT_MESSAGE = '带非默认端口的 SSH 地址无法转为 HTTPS，请填写 HTTPS 地址'

/** 输入框把常见 SSH 地址改写成 HTTPS 后的说明。 */
export const SSH_CONVERTED_HINT =
  '已将 SSH 地址转为 HTTPS。云端克隆使用「设置 → Git 凭证」中的 Access Token。'

/** Returns an error message when invalid, or null when the URL is a valid HTTPS Git address. */
export function validateHttpsGitUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return 'Git 地址不能为空'
  if (/^ssh:\/\//i.test(trimmed) || trimmed.startsWith('git@')) {
    const port = trimmed.match(/^ssh:\/\/(?:[^@/\s]+@)?[^:/\s]+:(\d+)(?:\/|$)/i)
    if (port && port[1] !== '22') return SSH_CUSTOM_PORT_MESSAGE
    return SSH_REJECTED_MESSAGE
  }
  if (trimmed.startsWith('http://')) {
    return '不支持 HTTP 明文地址，请使用 HTTPS'
  }
  // 带账号/Token 的 HTTPS：后端 git-url-parser 直接拒绝（审查 P2-9），门禁同步前置
  if (/^https:\/\/[^/@\s]+@/.test(trimmed)) {
    return '仓库地址不能携带账号或 Token，请在「设置 → Git 凭证」配置对应域名的 Access Token 后重试'
  }
  if (!HTTPS_GIT_URL_RE.test(trimmed)) {
    return 'Git URL 格式无效，示例: https://github.com/user/repo.git'
  }
  return null
}

export interface NormalizeGitCloneInputOptions {
  /**
   * 一次粘贴进「无分组、无 .git」的短路径时也转换。
   * 逐字输入不打开，避免敲到一半就把 `git@host:r` 改写成 HTTPS。
   */
  acceptShortPath?: boolean
}

export interface GitCloneInputNormalization {
  /** 写回输入框的地址。能对应上的 SSH 已换成 HTTPS。 */
  url: string
  /** 本次输入被从 SSH 改写成了 HTTPS。 */
  convertedFromSsh: boolean
}

/**
 * 整理新建任务里粘贴的 Git 地址。
 * 去掉首尾空白、成对引号和 `git clone` 前缀；`git@host:group/repo.git` 与
 * `ssh://`（端口缺省或 22）改写成对应的 HTTPS。非 22 端口、SSH 别名主机、
 * 还没写完的路径保持原样，交给 {@link validateHttpsGitUrl} 提示。
 */
export function normalizeGitCloneInput(
  raw: string,
  options: NormalizeGitCloneInputOptions = {},
): GitCloneInputNormalization {
  const text = stripCloneCommand(raw)
  const https = sshToHttps(text, options.acceptShortPath === true)
  if (https && validateHttpsGitUrl(https) === null) {
    return { url: https, convertedFromSsh: true }
  }
  return { url: text, convertedFromSsh: false }
}

function unquote(value: string): string {
  const match = value.match(/^(['"])([\s\S]*)\1$/)
  return match ? match[2].trim() : value
}

function stripCloneCommand(text: string): string {
  const trimmed = unquote(text.trim())
  if (!/^git\s+clone\s+/i.test(trimmed)) return trimmed
  const rest = trimmed.replace(/^git\s+clone\s+/i, '').trim()
  const token = rest
    .split(/\s+/)
    .map(unquote)
    .find((part) => /^(git@|ssh:\/\/|https:\/\/|http:\/\/)/i.test(part))
  return token ?? rest
}

function isGitHost(host: string): boolean {
  if (!host || host.length > 253 || host.includes('@')) return false
  if (host === 'localhost') return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)
}

function cleanGitPath(path: string): string {
  return path.replace(/^\/+/, '').replace(/\/+$/, '')
}

function pathReady(path: string, acceptShortPath: boolean): boolean {
  if (!path || path === '.' || path === '..') return false
  if (path.includes('/') || /\.git$/i.test(path)) return true
  return acceptShortPath
}

function sshToHttps(input: string, acceptShortPath: boolean): string | null {
  const scp = input.match(/^git@([^:\s]+):([^\s]+)$/)
  if (scp) {
    const host = scp[1]
    const path = cleanGitPath(scp[2])
    if (!isGitHost(host) || !pathReady(path, acceptShortPath)) return null
    return `https://${host}/${path}`
  }
  const ssh = input.match(/^ssh:\/\/(?:([^@/\s]+)@)?([^:/\s]+)(?::(\d+))?\/(.+)$/i)
  if (!ssh) return null
  const user = ssh[1]
  const host = ssh[2]
  const port = ssh[3]
  const path = cleanGitPath(ssh[4])
  if (user?.includes(':')) return null
  if (port && port !== '22') return null
  if (!isGitHost(host) || !pathReady(path, acceptShortPath)) return null
  return `https://${host}/${path}`
}

export function isHttpsGitUrl(url: string): boolean {
  return validateHttpsGitUrl(url) === null
}

export function extractGitRepoSlug(url: string): string | undefined {
  const trimmed = url.trim()
  if (!trimmed || !isHttpsGitUrl(trimmed)) return undefined

  let path: string | undefined
  try {
    path = new URL(trimmed).pathname
  } catch {
    return undefined
  }

  // 与后端 GitUrlParser.extractSlug 同口径（D12）：WHATWG URL.pathname 保留 percent-encoding，
  // 中文仓库名须显式解码后再展示/比对，否则回显 %E4%B8%AD… 且重名提示永不命中。
  // 解码产物仅用于展示与重名预检，最终校验在后端；坏序列按解析失败处理。
  try {
    path = decodeURIComponent(path)
  } catch {
    return undefined
  }

  if (!path) return undefined
  let normalized = path.startsWith('/') ? path.substring(1) : path
  if (normalized.endsWith('.git')) {
    normalized = normalized.substring(0, normalized.length - 4)
  }
  const lastSlash = normalized.lastIndexOf('/')
  const name = (lastSlash >= 0 ? normalized.substring(lastSlash + 1) : normalized).trim()
  return name || undefined
}

export interface CloudWorkspaceIndicatorOptions {
  /** 新建任务的云端项目键：优先展示。 */
  draftProjectKey?: string
  workspaceMode?: string
  gitCloneUrl?: string
}

export function cloudWorkspaceIndicator(
  executionMode: string | undefined,
  workspace: string | undefined,
  projectKey: string | undefined,
  options: CloudWorkspaceIndicatorOptions = {}
): string {
  if (executionMode !== 'CLOUD') return ''
  if (options.workspaceMode === 'git') {
    return extractGitRepoSlug(options.gitCloneUrl || '') || 'Git 仓库'
  }
  const sharedId = sharedWorkspaceIdFromOptionValue(options.draftProjectKey)
    ?? sharedWorkspaceIdFromProjectKey(projectKey)
    ?? sharedWorkspaceIdFromPath(workspace)
  if (sharedId != null) return sharedWorkspaceDisplayName(sharedId) || `共享工作区 ${sharedId}`
  if (options.draftProjectKey) {
    return cloudProjectKeyFromOptionValue(options.draftProjectKey)
  }
  if (isSharedCloudProject({ executionMode: 'CLOUD', workspace })) {
    return projectKey || formatCloudGroupLabel(`CLOUD:${workspace}`)
  }
  if (isFeishuPrivateWorkspace(workspace)) {
    return channelWorkspaceDisplayName(workspace) || '飞书私聊'
  }
  if (isFeishuChatWorkspace(workspace)) {
    // 话题多会话：session.title 是话题标题，不是群名；工作区展示用稳定合成标签。
    return formatCloudGroupLabel(`CLOUD:${workspace}`)
  }
  return '临时工作区'
}
