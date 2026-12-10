import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api } from '../api'
import { useSessionStore } from './session'
import { useDraftStore } from './draft'
import { useStreamWS } from '../composables/useStreamWS'
import { useTerminalWS } from '../composables/useTerminalWS'
import { clearTokens, getToken, setTokens } from '../utils/auth-storage'
import { redirectToLogin } from '../utils/login-redirect'

interface User {
  id: number
  username: string
  displayName: string
  email: string
  avatarUrl: string
  authSource: 'LOCAL' | 'LDAP' | 'FEISHU' | string
  /** GET /users/me 返回；登录响应不含，需登录后补拉一次 */
  permissions?: string[]
  isAdmin?: boolean
}

interface LoginResponse {
  accessToken: string
  refreshToken: string
  expiresIn: number
  user: User
}

export interface FeishuQrCode {
  authUrl: string
  qrCodeUrl: string
  state: string
  expiresIn: number
  pollInterval: number
}

export interface FeishuLoginStatus {
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'EXPIRED'
  message?: string
  login?: LoginResponse
}

export interface AuthFeatures {
  /** 缺省视为开启：旧接口没这个字段时仍显示用户名密码。 */
  passwordEnabled: boolean
  feishuEnabled: boolean
  ecpEnabled: boolean
}

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(getToken())
  const user = ref<User | null>(null)
  const features = ref<AuthFeatures>({ passwordEnabled: true, feishuEnabled: false, ecpEnabled: false })

  const permissions = computed(() => user.value?.permissions ?? [])
  const isAdmin = computed(() => Boolean(user.value?.isAdmin))

  function hasPermission(code: string): boolean {
    return permissions.value.includes(code)
  }

  /** 清掉本地会话状态（token、WS、会话与草稿）。不调用后端，供登出与 401 强制下线共用。 */
  async function clearLocalSession() {
    try {
      // 动态引入：workspace-upload-queue → workspace-file-write → api → auth 形成模块环，
      // 与 useTerminal / useCenterTabs 等清理点同样在函数内加载。
      const { resetAllWorkspaceUploadQueues } = await import('../composables/workspace-upload-queue')
      resetAllWorkspaceUploadQueues()
    } catch {
      // 队列清理失败不能阻断登出 / 401 强制下线。
    }
    // 先把内存草稿冲进本机库，再清内存。登出不删库，同一浏览器再登录还能恢复。
    await useDraftStore().flushAll()
    token.value = null
    user.value = null
    await clearTokens()
    useStreamWS().disconnect()
    useTerminalWS().disconnect()
    // 动态引入：useTerminal/useChat 依赖 api，静态引入会与 api → auth 形成模块环
    const { useTerminal } = await import('../composables/useTerminal')
    useTerminal().reset()
    useSessionStore().reset()
    useDraftStore().reset()
    // 模块级单例同样按用户残留：中心 Tab / 待审批队列 / 边路关闭标记（key 不含用户维度，
    // sessionId 为服务端自增数字，同机换号后 ID 碰撞会复活或误隐藏旧数据）
    const { resetCenterTabs } = await import('../composables/useCenterTabs')
    resetCenterTabs()
    const { useToolApprovals } = await import('../composables/useChat')
    useToolApprovals().clearPendingApprovals()
    const { clearAllClosedSideTasks } = await import('../utils/side-task-tabs')
    clearAllClosedSideTasks()
    const { clearAllPersistedActiveTabs } = await import('../utils/center-active-tab')
    clearAllPersistedActiveTabs()
    // Pane 归属记录同样按用户残留（center-pane-persistence §2 清理链）
    const { clearAllPersistedCenterPanes } = await import('../utils/center-panes')
    clearAllPersistedCenterPanes()
    // 任务面板偏好同样是模块级状态（别名/头像/折叠 + loaded 短路 + savedVersion）：
    // 不清会让 B 登录后直接回显 A 的偏好，后续保存还会把 A 的整表写进 B（2026-12-06 BUG-3）。
    // 动态引入：useTaskPanelPrefs 依赖 api，静态引入与 api → auth 形成模块环（同 useTerminal）。
    const { resetTaskPanelPrefs } = await import('../composables/useTaskPanelPrefs')
    resetTaskPanelPrefs()
    // 浏览器直播状态同样按用户残留（审计 2026-11-28 问题 6）：sessions 里的定格帧
    // base64 是上一账号的浏览器画面（隐私），换号后 chip 因残留 isLive 误报绿点、
    // replayAvailability 按 sessionId 碰撞误报。$reset 回到初始态（模块级通道注入点
    // 不受影响，事件回调仍指向同一 store 实例）。动态引入：browserLive store 依赖
    // browserReplayProvider → api，静态引入与 api → auth 形成模块环（同 useTerminal）
    const { useBrowserLiveStore } = await import('./browserLive')
    const browserLiveStore = useBrowserLiveStore()
    browserLiveStore.$reset()
  }

  async function applyLogin(data: LoginResponse) {
    token.value = data.accessToken
    user.value = data.user
    await setTokens(data.accessToken, data.refreshToken)
    // 重登不刷新页面：登出时 $reset 清空了浏览器直播状态，枢纽里可能仍有进行中的
    // 直播（同账号或同机另一账号的会话）——重灌快照恢复 isLive/chip（审查 🟡2）；
    // 非 Electron（无 getState）内部直接返回。动态引入同上避免模块环
    const { useBrowserLiveStore } = await import('./browserLive')
    void useBrowserLiveStore().syncFromSnapshot()
    // 登录响应不含 permissions/isAdmin，进入应用前补拉完整档案（权限门禁依赖它）。
    // 失败不阻断登录：router 守卫会再补拉，缺 permissions 时按钮按不可用渲染
    await fetchUserInfo().catch(() => {})
  }

  async function login(username: string, password: string) {
    const { data } = await api.post('/auth/login', { username, password })
    await applyLogin(data)
  }

  async function startFeishuLogin(): Promise<FeishuQrCode> {
    const { data } = await api.get('/auth/feishu/qrcode')
    return data
  }

  async function fetchAuthFeatures() {
    const { data } = await api.get('/auth/features')
    features.value = {
      passwordEnabled: data?.passwordEnabled !== false,
      feishuEnabled: Boolean(data?.feishuEnabled),
      ecpEnabled: Boolean(data?.ecpEnabled),
    }
    return features.value
  }

  async function startEcpFeishuLogin(): Promise<FeishuQrCode> {
    const { data } = await api.post('/auth/ecp/feishu/start', { target: 'desktop' })
    return data
  }

  async function pollEcpFeishuLogin(state: string): Promise<FeishuLoginStatus> {
    const { data } = await api.get('/auth/ecp/feishu/status', { params: { state } })
    if (data.status === 'SUCCESS' && data.login) {
      await applyLogin(data.login)
    }
    return data
  }

  async function pollFeishuLogin(state: string): Promise<FeishuLoginStatus> {
    const { data } = await api.get('/auth/feishu/status', { params: { state } })
    if (data.status === 'SUCCESS' && data.login) {
      await applyLogin(data.login)
    }
    return data
  }

  /** 登出：尽量通知后端，然后清本地会话并回登录页（不带 redirect）。 */
  async function logout() {
    try {
      await api.post('/auth/logout')
    } finally {
      await clearLocalSession()
    }
    // 动态引入 router：避免模块加载期创建路由，破坏 Node 环境单测
    const { default: router } = await import('../router')
    // 不带 redirect：登出后回跳到需登录页没有意义
    redirectToLogin(router, '/')
  }

  async function fetchUserInfo() {
    if (!token.value) return
    const { data } = await api.get('/users/me')
    user.value = data
    if (typeof data?.id === 'number' && Number.isInteger(data.id)) {
      await useDraftStore().hydrate(data.id)
    }
  }

  return {
    token,
    user,
    features,
    permissions,
    isAdmin,
    hasPermission,
    login,
    applyLogin,
    fetchAuthFeatures,
    startFeishuLogin,
    startEcpFeishuLogin,
    pollFeishuLogin,
    pollEcpFeishuLogin,
    logout,
    clearLocalSession,
    fetchUserInfo
  }
})
