import { ref } from 'vue'
import type { InternalAxiosRequestConfig } from 'axios'
import { ElMessage } from 'element-plus'
import { api } from '../api'
import { getToken } from '../utils/auth-storage'
import { isEmbedGroupKey, SIGNAL_GROUP_KEY } from '../utils/cloud-project'
import { safeRemoveItem } from '../utils/safe-storage'

const LEGACY_ORDER_KEY = 'task-group-order'
const LEGACY_ALIASES_KEY = 'task-group-aliases'
const LEGACY_FOLDED_KEY = 'task-group-folded'

const groupOrder = ref<string[]>([])
const collapsedGroups = ref<Set<string>>(new Set())
const groupAliases = ref<Record<string, string>>({})
const groupAvatars = ref<Record<string, string>>({})
const foldedGroups = ref<Set<string>>(new Set())
const loaded = ref(false)
const loading = ref(false)

let saveTimer: ReturnType<typeof setTimeout> | null = null
let savePromise: Promise<void> | null = null
/** 首次加载去重：多组件同时调用 loadPrefs 只发一次请求 */
let loadPromise: Promise<void> | null = null

function readLegacyOrder(): string[] {
  try {
    const saved = localStorage.getItem(LEGACY_ORDER_KEY)
    return saved ? JSON.parse(saved) : []
  } catch {
    return []
  }
}

function clearLegacyOrder() {
  safeRemoveItem(LEGACY_ORDER_KEY)
}

/** 未登录兜底：分组别名写入 localStorage，LOCAL 分组重命名在未登录态也可用。 */
function readLegacyAliases(): Record<string, string> {
  try {
    const saved = localStorage.getItem(LEGACY_ALIASES_KEY)
    const parsed = saved ? JSON.parse(saved) : null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeLegacyAliases(aliases: Record<string, string>) {
  try {
    localStorage.setItem(LEGACY_ALIASES_KEY, JSON.stringify(aliases))
  } catch {
    // localStorage 不可用（隐私模式等）时静默放弃，仅本次会话内生效
  }
}

function clearLegacyAliases() {
  safeRemoveItem(LEGACY_ALIASES_KEY)
}

/** 未登录兜底：折叠的工作区集合写入 localStorage（数组形式，与 PUT body 一致）。 */
function readLegacyFolded(): string[] {
  try {
    const saved = localStorage.getItem(LEGACY_FOLDED_KEY)
    const parsed = saved ? JSON.parse(saved) : null
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function writeLegacyFolded(keys: Set<string>) {
  try {
    localStorage.setItem(LEGACY_FOLDED_KEY, JSON.stringify(Array.from(keys)))
  } catch {
    // localStorage 不可用（隐私模式等）时静默放弃，仅本次会话内生效
  }
}

function clearLegacyFolded() {
  safeRemoveItem(LEGACY_FOLDED_KEY)
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void persistPrefs()
  }, 300)
}

/** 保存失败后的重试间隔（毫秒）：与「稍后将自动重试」文案对应，指数退避。 */
const RETRY_DELAYS_MS = [1000, 3000, 10_000]
const MAX_SAVE_ATTEMPTS = RETRY_DELAYS_MS.length + 1
/** 服务端 PREFERENCE_CONFLICT（code 3032）：别端刚写过这行，需重取后合并再保存。 */
const PREFERENCE_CONFLICT_CODE = 3032

/**
 * 冲突是「可自愈」的：3032 由 mergeWithServerThenSave 重取合并后重试成功，
 * 拦截器默认弹的红色错误条只会在用户已经无感的情况下造成误报，因此屏蔽。
 * 真实失败（重试耗尽）由本模块自行提示。
 */
const PREFS_REQUEST_CONFIG = {
  skipBusinessCodes: [PREFERENCE_CONFLICT_CODE],
} as unknown as InternalAxiosRequestConfig

/** GET 返回的版本号，PUT 时回传以启用乐观锁校验。 */
let savedVersion: number | null = null

function conflictCodeOf(error: unknown): number | null {
  // 响应拦截器对 HTTP 200 + code≠0 的 reject 会把 data.code 挂到 Error 上（无 response）；
  // axios error（HTTP 4xx/5xx）则保留原始 response 对象。
  const directCode = (error as { code?: unknown })?.code
  if (typeof directCode === 'number') return directCode
  const respCode = (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code
  return typeof respCode === 'number' ? respCode : null
}

async function persistPrefs() {
  if (!getToken()) {
    writeLegacyAliases(groupAliases.value)
    writeLegacyFolded(foldedGroups.value)
    return
  }

  // 等待在途请求结束，保证同一时刻只有一个 PUT（后端是读-改-整行写，并发会互相覆盖）。
  if (savePromise) {
    await savePromise
  }

  // 失败重试闭环：文案承诺「稍后将自动重试」，就必须真的重试。
  // 重试时始终发送当前 ref 快照，因此不会把旧状态写回服务端；
  // 遇到 3032（别端并发写过）先重取最新版本，再把本地修改合上去重试。
  savePromise = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        const { data } = await api.put('/user-preferences/task-panel', {
          groupOrder: groupOrder.value,
          collapsedGroups: Array.from(collapsedGroups.value),
          groupAliases: groupAliases.value,
          groupAvatars: groupAvatars.value,
          foldedGroups: Array.from(foldedGroups.value),
          ...(savedVersion == null ? {} : { expectedVersion: savedVersion }),
        }, PREFS_REQUEST_CONFIG)
        if (typeof data?.version === 'number') savedVersion = data.version
        clearLegacyOrder()
        clearLegacyAliases()
        clearLegacyFolded()
        return
      } catch (error) {
        if (conflictCodeOf(error) === PREFERENCE_CONFLICT_CODE) {
          // 服务端已被别端改写：以服务端为基线，只重放本地相对它的修改，避免丢改动。
          if (await mergeWithServerThenSave(attempt)) return
        }
        if (attempt >= MAX_SAVE_ATTEMPTS) {
          ElMessage.error('任务面板偏好保存失败，请检查网络后手动再试一次')
          return
        }
        if (attempt === 1 && conflictCodeOf(error) !== PREFERENCE_CONFLICT_CODE) {
          ElMessage.warning('任务面板偏好保存失败，稍后将自动重试')
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]))
      }
    }
  })().finally(() => {
    savePromise = null
  })

  await savePromise
}

/**
 * 分组顺序合并：以服务端顺序为基线，把本地新增的 key 追加到末尾。
 * 本地没有的 key（手机上新建工作区产生的分组）保留；两边都有的保持服务端相对顺序，
 * 避免用本地旧快照把手机端的拖拽结果覆盖回旧顺序。
 */
function mergeKeyOrder(serverOrder: string[], localOrder: string[]): string[] {
  const merged = [...serverOrder]
  const seen = new Set(merged)
  for (const key of localOrder) {
    if (!seen.has(key)) {
      merged.push(key)
      seen.add(key)
    }
  }
  return merged
}

/** 冲突后重取服务端版本，并把本地尚未持久化的改动合并回去（增量重试一次）。 */
async function mergeWithServerThenSave(attempt: number): Promise<boolean> {
  try {
    const { data } = await api.get('/user-preferences/task-panel', PREFS_REQUEST_CONFIG)
    if (typeof data?.version === 'number') savedVersion = data.version
    const serverAliases = readStringMap(data?.groupAliases)
    const serverAvatars = readStringMap(data?.groupAvatars)
    const serverOrder = Array.isArray(data?.groupOrder) ? data.groupOrder : []
    const serverCollapsed = Array.isArray(data?.collapsedGroups) ? data.collapsedGroups : []
    const serverFolded = Array.isArray(data?.foldedGroups) ? data.foldedGroups : []
    // 服务端为基线，本地独有的分组 key 优先保留（重命名/拖拽/折叠/头像的结果），其余以服务端为准。
    const mergedAliases: Record<string, string> = { ...serverAliases, ...groupAliases.value }
    const mergedAvatars: Record<string, string> = { ...serverAvatars, ...groupAvatars.value }
    const mergedOrder = serverOrder.length > 0 ? mergeKeyOrder(serverOrder, groupOrder.value) : groupOrder.value
    const mergedCollapsed = new Set([...serverCollapsed, ...collapsedGroups.value])
    // 折叠是用户显式意图，两端并集最不丢数据（与 mergedCollapsed 同策略）。
    const mergedFolded = new Set([...serverFolded, ...foldedGroups.value])
    const { data: updated } = await api.put('/user-preferences/task-panel', {
      groupOrder: mergedOrder,
      collapsedGroups: Array.from(mergedCollapsed),
      groupAliases: mergedAliases,
      groupAvatars: mergedAvatars,
      foldedGroups: Array.from(mergedFolded),
      ...(savedVersion == null ? {} : { expectedVersion: savedVersion }),
    }, PREFS_REQUEST_CONFIG)
    if (typeof updated?.version === 'number') savedVersion = updated.version
    groupOrder.value = mergedOrder
    collapsedGroups.value = mergedCollapsed
    groupAliases.value = mergedAliases
    groupAvatars.value = mergedAvatars
    foldedGroups.value = mergedFolded
    clearLegacyOrder()
    clearLegacyAliases()
    clearLegacyFolded()
    return true
  } catch {
    if (attempt >= MAX_SAVE_ATTEMPTS) {
      ElMessage.error('任务面板偏好保存失败：其他端的修改与本地冲突，请刷新页面')
      return true
    }
    return false
  }
}

/**
 * 任务面板 UI 偏好：分组顺序 + 展开收起状态
 * 持久化到服务端，支持多端同步
 */
export function useTaskPanelPrefs() {
  async function loadPrefs() {
    if (loadPromise) return loadPromise
    if (loaded.value) return

    if (!getToken()) {
      groupOrder.value = readLegacyOrder()
      groupAliases.value = readLegacyAliases()
      foldedGroups.value = new Set(readLegacyFolded())
      loaded.value = true
      return
    }

    loading.value = true
    loadPromise = (async () => {
      try {
        const { data } = await api.get('/user-preferences/task-panel')
        if (typeof data?.version === 'number') savedVersion = data.version
        const serverOrder = Array.isArray(data?.groupOrder) ? data.groupOrder : []
        const serverCollapsed = Array.isArray(data?.collapsedGroups) ? data.collapsedGroups : []
        const serverAliases = readStringMap(data?.groupAliases)
        const serverAvatars = readStringMap(data?.groupAvatars)
        const serverFolded = Array.isArray(data?.foldedGroups) ? data.foldedGroups : []

        if (
          serverOrder.length > 0
          || serverCollapsed.length > 0
          || Object.keys(serverAliases).length > 0
          || Object.keys(serverAvatars).length > 0
          || serverFolded.length > 0
        ) {
          groupOrder.value = serverOrder
          collapsedGroups.value = new Set(serverCollapsed)
          groupAliases.value = serverAliases
          groupAvatars.value = serverAvatars
          foldedGroups.value = new Set(serverFolded)
          clearLegacyOrder()
          clearLegacyAliases()
          clearLegacyFolded()
        } else {
          groupAvatars.value = {}
          const legacyOrder = readLegacyOrder()
          groupOrder.value = legacyOrder
          collapsedGroups.value = new Set()
          groupAliases.value = readLegacyAliases()
          foldedGroups.value = new Set(readLegacyFolded())
          // localStorage 已有本地偏好（顺序、别名或折叠集合）时推送到服务端，登录后多端同步
          if (legacyOrder.length > 0 || Object.keys(groupAliases.value).length > 0 || foldedGroups.value.size > 0) {
            scheduleSave()
          }
        }
      } catch {
        groupOrder.value = readLegacyOrder()
        groupAliases.value = readLegacyAliases()
        foldedGroups.value = new Set(readLegacyFolded())
      } finally {
        loaded.value = true
        loading.value = false
        loadPromise = null
      }
    })()
    await loadPromise
  }

  function saveOrder(order: string[]) {
    groupOrder.value = order
    scheduleSave()
  }

  /**
   * 重命名分组（设置别名）。分组 key 是会话归属/排序/折叠的唯一事实源，这里只动别名 map。
   * 注意：groupOrder / collapsedGroups / groupAliases / foldedGroups 四个 map 均按 key 存取，key 永不重命名；
   * 若未来支持删除分组记录，需同步清理这四个 map。
   */
  function renameGroup(key: string, name: string) {
    const trimmed = name.trim().slice(0, 50)  // 与后端 GROUP_ALIAS_MAX_LENGTH 一致
    if (!trimmed) {
      resetGroupAlias(key)
      return
    }
    groupAliases.value = { ...groupAliases.value, [key]: trimmed }
    scheduleSave()
  }

  /** 恢复默认名：等价保存时不带该 key。 */
  function resetGroupAlias(key: string) {
    if (!(key in groupAliases.value)) return
    const next = { ...groupAliases.value }
    delete next[key]
    groupAliases.value = next
    scheduleSave()
  }

  /** 设置或清除分组头像。url 为空时恢复字母头像。 */
  function setGroupAvatar(key: string, url: string | null) {
    const trimmed = url?.trim() ?? ''
    const next = { ...groupAvatars.value }
    if (!trimmed) delete next[key]
    else next[key] = trimmed
    groupAvatars.value = next
    scheduleSave()
  }

  function isGroupCollapsed(key: string): boolean {
    return collapsedGroups.value.has(key)
  }

  function toggleGroupCollapsed(key: string) {
    const next = new Set(collapsedGroups.value)
    if (next.has(key)) {
      next.delete(key)
    } else {
      next.add(key)
    }
    collapsedGroups.value = next
    scheduleSave()
  }

  /** 深链定位：只展开，已展开时不改偏好。 */
  function expandGroup(key: string) {
    if (!collapsedGroups.value.has(key)) return
    const next = new Set(collapsedGroups.value)
    next.delete(key)
    collapsedGroups.value = next
    scheduleSave()
  }

  function isGroupFolded(key: string): boolean {
    return foldedGroups.value.has(key)
  }

  /** 折叠工作区：该组从标准列表第一层移入折叠区。幂等，重复折叠不改偏好。 */
  function foldGroup(key: string) {
    if (foldedGroups.value.has(key)) return
    const next = new Set(foldedGroups.value)
    next.add(key)
    foldedGroups.value = next
    scheduleSave()
  }

  /** 移出折叠区：组回标准列表。幂等，未折叠时不改偏好。 */
  function unfoldGroup(key: string) {
    if (!foldedGroups.value.has(key)) return
    const next = new Set(foldedGroups.value)
    next.delete(key)
    foldedGroups.value = next
    scheduleSave()
  }

  function sortGroups<T extends { key: string }>(groups: T[]): T[] {
    if (groupOrder.value.length === 0) {
      return groups
    }

    const orderMap = new Map(groupOrder.value.map((key, i) => [key, i]))
    const known: T[] = []
    const unknown: T[] = []

    for (const g of groups) {
      if (orderMap.has(g.key)) {
        known.push(g)
      } else {
        unknown.push(g)
      }
    }

    known.sort((a, b) => orderMap.get(a.key)! - orderMap.get(b.key)!)

    unknown.sort((a, b) => {
      if (a.key === 'CLOUD:临时工作区') return -1
      if (b.key === 'CLOUD:临时工作区') return 1
      if (isEmbedGroupKey(a.key) !== isEmbedGroupKey(b.key)) return isEmbedGroupKey(a.key) ? -1 : 1
      if (a.key.startsWith('CLOUD:') && !b.key.startsWith('CLOUD:')) return -1
      if (!a.key.startsWith('CLOUD:') && b.key.startsWith('CLOUD:')) return 1
      // 信号哨兵分组排最后：与 TaskIndexPanel.groupedSessions、后端 compareKeys 同规则
      if (a.key === SIGNAL_GROUP_KEY) return b.key === SIGNAL_GROUP_KEY ? 0 : 1
      if (b.key === SIGNAL_GROUP_KEY) return -1
      return a.key.localeCompare(b.key)
    })

    return [...unknown, ...known]
  }

  function onDragEnd(fromIndex: number, toIndex: number, currentKeys: string[]) {
    const newOrder = [...currentKeys]
    const [moved] = newOrder.splice(fromIndex, 1)
    // 指示线画在目标分组上边缘，语义是「插到它前面」；向下拖时先删除会使目标前移一位，需 -1 校正。
    newOrder.splice(fromIndex < toIndex ? toIndex - 1 : toIndex, 0, moved)
    saveOrder(newOrder)
  }

  return {
    groupOrder,
    collapsedGroups,
    groupAliases,
    groupAvatars,
    foldedGroups,
    loaded,
    loading,
    loadPrefs,
    saveOrder,
    isGroupCollapsed,
    toggleGroupCollapsed,
    expandGroup,
    isGroupFolded,
    foldGroup,
    unfoldGroup,
    sortGroups,
    onDragEnd,
    renameGroup,
    resetGroupAlias,
    setGroupAvatar,
  }
}

function readStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, string>
}
