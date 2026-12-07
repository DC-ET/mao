import { ref } from 'vue'
import type { InternalAxiosRequestConfig } from 'axios'
import { ElMessage } from 'element-plus'
import { api } from '../api'
import { clipByCodePoints } from '../utils/clip'
import { getToken } from '../utils/auth-storage'
import { safeRemoveItem } from '../utils/safe-storage'

const LEGACY_ALIASES_KEY = 'task-group-aliases'
const LEGACY_FOLDED_KEY = 'task-group-folded'

const groupAliases = ref<Record<string, string>>({})
const groupAvatars = ref<Record<string, string>>({})
const foldedGroups = ref<Set<string>>(new Set())
const loaded = ref(false)
const loading = ref(false)

let saveTimer: ReturnType<typeof setTimeout> | null = null
let savePromise: Promise<void> | null = null
/** 首次加载去重：多组件同时调用 loadPrefs 只发一次请求 */
let loadPromise: Promise<void> | null = null
/** 在途加载令牌：finally 只清自己那一次（登出换号后旧 promise 不得清掉新账号的 loadPromise） */
let loadPromiseToken: object | null = null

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

/** 重置代次：登出换号后自增，在途 GET/PUT 的旧响应据此作废，不得写回新账号状态。 */
let resetEpoch = 0

/**
 * 登出/换号重置（auth.clearLocalSession 调用，与 resetCenterTabs 同范式）：
 * 别名/头像/折叠与 loaded/savedVersion 都是模块级状态，不清会让 B 登录后 loadPrefs 被
 * loaded 短路回显 A 的偏好；后续任一保存还会把 A 的整表写进 B 的偏好行。
 */
export function resetTaskPanelPrefs(): void {
  resetEpoch += 1
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  loadPromise = null
  loadPromiseToken = null
  groupAliases.value = {}
  groupAvatars.value = {}
  foldedGroups.value = new Set()
  loaded.value = false
  loading.value = false
  savedVersion = null
}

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
  const epoch = resetEpoch
  savePromise = (async () => {
    for (let attempt = 1; ; attempt++) {
      // 登出/换号后本轮的旧快照作废：不得把上一账号的偏好写进下一账号。
      if (epoch !== resetEpoch) return
      try {
        const { data } = await api.put('/user-preferences/task-panel', {
          groupAliases: groupAliases.value,
          groupAvatars: groupAvatars.value,
          foldedGroups: Array.from(foldedGroups.value),
          ...(savedVersion == null ? {} : { expectedVersion: savedVersion }),
        }, PREFS_REQUEST_CONFIG)
        // PUT 在途期间登出/换号：版本号不得写进新账号的模块状态。
        if (epoch !== resetEpoch) return
        if (typeof data?.version === 'number') savedVersion = data.version
        clearLegacyAliases()
        clearLegacyFolded()
        return
      } catch (error) {
        if (conflictCodeOf(error) === PREFERENCE_CONFLICT_CODE) {
          // 服务端已被别端改写：以服务端为基线，只重放本地相对它的修改，避免丢改动。
          if (await mergeWithServerThenSave(attempt, epoch)) return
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

/** 冲突后重取服务端版本，并把本地尚未持久化的改动合并回去（增量重试一次）。 */
async function mergeWithServerThenSave(attempt: number, epoch: number): Promise<boolean> {
  try {
    const { data } = await api.get('/user-preferences/task-panel', PREFS_REQUEST_CONFIG)
    // 重取期间登出/换号：这次快照属于上一账号，直接结束本轮（不写新账号）。
    if (epoch !== resetEpoch) return true
    if (typeof data?.version === 'number') savedVersion = data.version
    const serverAliases = readStringMap(data?.groupAliases)
    const serverAvatars = readStringMap(data?.groupAvatars)
    const serverFolded = Array.isArray(data?.foldedGroups) ? data.foldedGroups : []
    // 服务端为基线，本地独有的分组 key 优先保留（重命名/折叠/头像的结果），其余以服务端为准。
    const mergedAliases: Record<string, string> = { ...serverAliases, ...groupAliases.value }
    const mergedAvatars: Record<string, string> = { ...serverAvatars, ...groupAvatars.value }
    // 折叠是用户显式意图，两端并集最不丢数据。
    const mergedFolded = new Set([...serverFolded, ...foldedGroups.value])
    if (epoch !== resetEpoch) return true
    const { data: updated } = await api.put('/user-preferences/task-panel', {
      groupAliases: mergedAliases,
      groupAvatars: mergedAvatars,
      foldedGroups: Array.from(mergedFolded),
      ...(savedVersion == null ? {} : { expectedVersion: savedVersion }),
    }, PREFS_REQUEST_CONFIG)
    // 合并 PUT 在途期间登出/换号：不得用上一账号的合并结果覆盖新账号的内存状态。
    if (epoch !== resetEpoch) return true
    if (typeof updated?.version === 'number') savedVersion = updated.version
    groupAliases.value = mergedAliases
    groupAvatars.value = mergedAvatars
    foldedGroups.value = mergedFolded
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
 * 任务面板偏好变更事件（服务端在 task-panel PUT 成功后按用户广播，sessionId=null）。
 * 与 backend-ts `preference/preference.routes.ts` 的 TASK_PANEL_UPDATED_EVENT 对齐。
 */
export const TASK_PANEL_UPDATED_EVENT = 'task_panel_updated'

/**
 * 应用别端写入带来的偏好变更（CLI / 另一台设备 / 飞书改过头像、别名或折叠）。
 *
 * 只在「本地没有在途写入」时整表覆盖：本地改动走 300ms 防抖的 scheduleSave，
 * 此刻若直接套用服务端快照，会把用户刚改、还没 PUT 出去的别名/头像冲掉。
 * 有在途写入时跳过，让本地这次保存落地后由它自己的返回值收敛版本。
 */
export async function applyRemoteTaskPanelUpdate(version: unknown): Promise<void> {
  if (!getToken()) return
  if (saveTimer || savePromise) return
  const epoch = resetEpoch
  const incoming = typeof version === 'number' ? version : null
  // 自己 PUT 成功也会收到同一帧：版本没前进就是回环，不必重拉。
  if (incoming != null && savedVersion != null && incoming <= savedVersion) return
  try {
    const { data } = await api.get('/user-preferences/task-panel', PREFS_REQUEST_CONFIG)
    // GET 期间本地又发起了保存：这次结果可能落后于本地改动，放弃覆盖。
    if (saveTimer || savePromise) return
    // GET 期间登出/换号：上一账号的响应不得写回新账号。
    if (epoch !== resetEpoch) return
    if (typeof data?.version === 'number') savedVersion = data.version
    groupAliases.value = readStringMap(data?.groupAliases)
    groupAvatars.value = readStringMap(data?.groupAvatars)
    foldedGroups.value = new Set(Array.isArray(data?.foldedGroups) ? data.foldedGroups : [])
    clearLegacyAliases()
    clearLegacyFolded()
    loaded.value = true
  } catch {
    // 拉取失败保持当前 UI，等下一次事件或刷新收敛
  }
}

/**
 * 任务面板 UI 偏好：分组别名 / 分组头像 / 折叠的工作区集合。
 * 持久化到服务端，支持多端同步
 */
export function useTaskPanelPrefs() {
  async function loadPrefs() {
    if (loadPromise) return loadPromise
    if (loaded.value) return

    if (!getToken()) {
      groupAliases.value = readLegacyAliases()
      foldedGroups.value = new Set(readLegacyFolded())
      loaded.value = true
      return
    }

    loading.value = true
    const epoch = resetEpoch
    const token = {}
    const task = (async () => {
      try {
        const { data } = await api.get('/user-preferences/task-panel')
        // GET 期间登出/换号：丢弃上一账号的响应，也不得把 loaded 置回 true。
        if (epoch !== resetEpoch) return
        if (typeof data?.version === 'number') savedVersion = data.version
        const serverAliases = readStringMap(data?.groupAliases)
        const serverAvatars = readStringMap(data?.groupAvatars)
        const serverFolded = Array.isArray(data?.foldedGroups) ? data.foldedGroups : []

        if (
          Object.keys(serverAliases).length > 0
          || Object.keys(serverAvatars).length > 0
          || serverFolded.length > 0
        ) {
          groupAliases.value = serverAliases
          groupAvatars.value = serverAvatars
          foldedGroups.value = new Set(serverFolded)
          clearLegacyAliases()
          clearLegacyFolded()
        } else {
          groupAvatars.value = {}
          groupAliases.value = readLegacyAliases()
          foldedGroups.value = new Set(readLegacyFolded())
          // localStorage 已有本地偏好（别名或折叠集合）时推送到服务端，登录后多端同步
          if (Object.keys(groupAliases.value).length > 0 || foldedGroups.value.size > 0) {
            scheduleSave()
          }
        }
      } catch {
        if (epoch !== resetEpoch) return
        groupAliases.value = readLegacyAliases()
        foldedGroups.value = new Set(readLegacyFolded())
      } finally {
        if (epoch === resetEpoch) {
          loaded.value = true
          loading.value = false
        }
        if (loadPromiseToken === token) {
          loadPromise = null
          loadPromiseToken = null
        }
      }
    })()
    loadPromise = task
    loadPromiseToken = token
    await task
  }

  /**
   * 重命名分组（设置别名）。分组 key 是会话归属/排序/折叠的唯一事实源，这里只动别名 map。
   * 注意：groupAliases / groupAvatars / foldedGroups 均按 key 存取，key 永不重命名；
   * 若未来支持删除分组记录，需同步清理这三个 map。
   */
  function renameGroup(key: string, name: string) {
    const trimmed = clipByCodePoints(name.trim(), 50)  // 与后端 GROUP_ALIAS_MAX_LENGTH 同口径（码点截断）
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

  return {
    groupAliases,
    groupAvatars,
    foldedGroups,
    loaded,
    loading,
    loadPrefs,
    isGroupFolded,
    foldGroup,
    unfoldGroup,
    renameGroup,
    resetGroupAlias,
    setGroupAvatar,
  }
}

function readStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, string>
}
