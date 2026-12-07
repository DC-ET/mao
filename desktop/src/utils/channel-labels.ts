import { ref } from 'vue'

/**
 * 通道工作区展示信息（飞书私聊 = 机器人名称/头像，群聊 = 群名称/群头像）。
 *
 * 数据源：GET /files/channel-workspace-labels（后端按本人可见性枚举，解析不到的字段不下发）。
 * 展示层是纯同步函数（cloud-project.ts / TaskIndexPanel）调用，未命中时回退路径推导名
 * （飞书群2·oc_xxx / 飞书私聊）与默认图标；这里维护模块级 Map + 版本号，异步加载完成后
 * 递增版本号，触发各展示组件的 computed 重算。
 */
interface ChannelWorkspaceMeta {
  name: string
  avatar: string
}

const labels = new Map<string, ChannelWorkspaceMeta>()
const TTL_MS = 5 * 60 * 1000
let loadedAt = 0
let inflight: Promise<void> | null = null

/** 名称表版本号：展示组件的 computed 读取它，保证异步加载完成后刷新显示。 */
export const channelLabelsVersion = ref(0)

function normalizePath(path: string | undefined | null): string | null {
  if (path == null) return null
  const trimmed = path.trim()
  return trimmed === '' ? null : trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** 路径 → 展示名；未命中返回 null（调用方回退路径推导名）。 */
export function channelWorkspaceDisplayName(path: string | undefined | null): string | null {
  const normalized = normalizePath(path)
  if (normalized == null) return null
  const name = labels.get(normalized)?.name ?? ''
  return name === '' ? null : name
}

/** 路径 → 头像 URL（飞书 CDN）；未命中返回 null（调用方回退用户上传/默认图标）。 */
export function channelWorkspaceAvatarUrl(path: string | undefined | null): string | null {
  const normalized = normalizePath(path)
  if (normalized == null) return null
  const avatar = labels.get(normalized)?.avatar ?? ''
  return avatar === '' ? null : avatar
}

/** 覆盖名称/头像表（测试与接口响应共用）；invalidate 保证已渲染的组件重算。 */
export function setChannelWorkspaceLabels(
  entries: Array<{ path: string; name?: string | null; avatar?: string | null }>,
): void {
  labels.clear()
  for (const entry of entries) {
    const normalized = normalizePath(entry.path)
    const name = entry.name?.trim() ?? ''
    const avatar = entry.avatar?.trim() ?? ''
    if (normalized == null || (name === '' && avatar === '')) continue
    labels.set(normalized, { name, avatar })
  }
  loadedAt = Date.now()
  channelLabelsVersion.value += 1
}

/** 加载通道工作区展示信息：并发单飞 + 5 分钟节流；失败静默保留旧表（不阻塞界面）。 */
export async function loadChannelWorkspaceLabels(options?: { force?: boolean }): Promise<void> {
  if (inflight != null) return inflight
  if (!options?.force && loadedAt > 0 && Date.now() - loadedAt < TTL_MS) return
  inflight = (async () => {
    try {
      // 动态引入 api：展示名工具被纯函数测试直接引用，避免同级测试连带初始化 HTTP 客户端。
      const { fetchChannelWorkspaceLabels } = await import('../api')
      setChannelWorkspaceLabels(await fetchChannelWorkspaceLabels())
    } catch {
      // 展示信息是增强内容：请求失败保持旧表/推导名，不向用户报错。
    } finally {
      inflight = null
    }
  })()
  return inflight
}

/** 测试用：清空名称表与节流状态。 */
export function resetChannelWorkspaceLabelsForTest(): void {
  labels.clear()
  loadedAt = 0
  inflight = null
  channelLabelsVersion.value = 0
}
