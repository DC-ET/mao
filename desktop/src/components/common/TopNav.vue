<template>
  <nav class="top-nav">
    <div class="nav-left" :class="{ 'is-mac': reserveTrafficLightInset }">
      <div class="nav-left-actions">
        <!-- Windows/Linux 原生菜单已移除，菜单入口收进顶栏最左；macOS 仍用系统菜单栏 -->
        <el-popover
          v-if="showAppMenu"
          v-model:visible="appMenuOpen"
          trigger="click"
          placement="bottom-start"
          :width="244"
          popper-class="app-menu-popper"
        >
          <template #reference>
            <div class="theme-toggle app-menu-toggle" role="button" aria-label="应用菜单" title="应用菜单">
              <el-icon :size="16"><Menu /></el-icon>
            </div>
          </template>
          <div class="app-menu" role="menu" aria-label="应用菜单">
            <div v-for="group in appMenuGroups" :key="group.label" class="app-menu-group" role="group">
              <div class="app-menu-group-label">{{ group.label }}</div>
              <button
                v-for="item in group.items"
                :key="item.id"
                type="button"
                class="app-menu-item"
                role="menuitem"
                :disabled="item.disabled"
                @click="runAppMenuAction(item)"
              >
                <span>{{ item.label }}</span>
                <kbd v-if="item.shortcut" class="app-menu-shortcut">{{ item.shortcut }}</kbd>
              </button>
            </div>
          </div>
        </el-popover>
        <!--
          「我的工作区」文件夹入口暂时隐藏（功能打磨中，暂不面向用户开放）。
          恢复：放回下方注释掉的 el-tooltip 块，并恢复 script 里的 openMyWorkspaces
          与 FolderOpened / openWorkspaceOverviewTabFor 两处 import（git 历史可查）。
        -->
        <!--
        <el-tooltip content="我的工作区" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
          <div class="theme-toggle" role="button" aria-label="我的工作区" @click="openMyWorkspaces">
            <el-icon :size="16"><FolderOpened /></el-icon>
          </div>
        </el-tooltip>
        -->
        <button
          v-if="isSettingsRoute"
          type="button"
          class="nav-back-btn"
          aria-label="返回工作台"
          @click="goBackFromSettings"
        >
          <el-icon :size="14"><ArrowLeft /></el-icon>
          <span>返回工作台</span>
        </button>
        <el-tooltip v-if="!isSettingsRoute" content="左侧面板" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
          <div class="theme-toggle" role="button" aria-label="左侧面板" @click="toggleLeft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </div>
        </el-tooltip>
      </div>
    </div>
    <!--
      中间区：浏览器访问时给「下载客户端」入口，靠右贴住右侧图标组。
      清单读不到（没有该平台的安装包 / 404 / 超时）时整个按钮不渲染，
      不给用户一个下不了的链接；Electron 客户端与移动端也不渲染。
    -->
    <div v-if="clientDownload" class="nav-center">
      <el-dropdown
        v-if="clientDownload.options.length > 1"
        trigger="click"
        placement="bottom-end"
        popper-class="client-download-popper"
        @command="openClientDownload"
      >
        <div class="client-download-btn" role="button" aria-label="下载客户端">
          <el-icon :size="14"><Download /></el-icon>
          <span>下载客户端</span>
          <svg
            class="client-download-caret"
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </div>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item
              v-for="option in clientDownload.options"
              :key="option.key"
              :command="option.url"
            >
              <span>{{ option.label }}</span>
              <span v-if="option.key === clientDownload.preferred" class="client-download-hint">推荐</span>
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <div
        v-else
        class="client-download-btn"
        role="button"
        :aria-label="`下载客户端（${clientDownload.options[0].label}）`"
        @click="openClientDownload(clientDownload.options[0].url)"
      >
        <el-icon :size="14"><Download /></el-icon>
        <span>下载客户端</span>
      </div>
    </div>
    <div class="nav-right">
      <el-tooltip v-if="!isSettingsRoute" content="右侧面板" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
        <div class="theme-toggle" role="button" aria-label="右侧面板" @click="toggleRight">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
          </svg>
        </div>
      </el-tooltip>
        <!--
          命令面板入口图标暂时隐藏（功能打磨中，暂不面向用户开放）。
          恢复：放回下方注释掉的 el-tooltip 块，并在 script 的 import 里补回 MagicStick。
          注意：命令面板本体与 Ctrl/Cmd+Shift+P 快捷键始终保留，勿删 <CommandPalette>。
        -->
        <!--
        <el-tooltip content="命令面板 (Ctrl/Cmd+Shift+P)" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
          <div class="theme-toggle palette-toggle" role="button" aria-label="命令面板" @click="commandPaletteRef?.toggle()">
            <el-icon :size="16"><MagicStick /></el-icon>
          </div>
        </el-tooltip>
        -->
        <CommandPalette ref="commandPaletteRef" :host="commandHost" />
      <SessionSearchPopover ref="searchPopoverRef" />
      <UsageBell />
      <el-tooltip v-if="!isSettingsRoute" content="我的指令" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
        <div
          class="theme-toggle commands-toggle"
          role="button"
          aria-label="我的指令"
          :class="{ active: commandsDrawerVisible }"
          @click="commandsDrawerVisible = true"
        >
          <el-icon :size="16"><Reading /></el-icon>
        </div>
      </el-tooltip>
      <el-tooltip :content="terminalAvailability.tooltip" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
        <div
          class="theme-toggle terminal-toggle"
          role="button"
          :aria-label="terminalAvailability.tooltip"
          :class="{ active: terminalOpen, disabled: !terminalAvailability.enabled }"
          @click="toggleTerminal"
        >
          <!--
            终端图形是横向矩形，原为 18×14，在 24 格 viewBox 里比同排方形图标矮一截，
            图形本身放大到 20×17 补上高度差。盒子保持与邻居一致的 16px ——
            17px 会让墨迹涨到 15.2×13.1，明显大于同排图标。
          -->
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="3.5" width="20" height="17" rx="2" /><polyline points="6.5 12 9 9.8 6.5 7.6" /><line x1="11.5" y1="13.2" x2="16" y2="13.2" />
          </svg>
        </div>
      </el-tooltip>
      <!-- 浏览器直播入口已迁至 ChatPanel 输入框上方状态条（browser-live-chip），顶栏不再放图标。 -->
      <el-tooltip :content="updateTooltip" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
        <div
          class="theme-toggle refresh-btn"
          role="button"
          :aria-label="updateTooltip"
          :class="{ 'has-update': showUpdateIndicator }"
          @click="handleUpdateClick"
        >
          <el-icon :size="16"><Refresh /></el-icon>
          <span v-if="showUpdateIndicator" class="update-dot" />
        </div>
      </el-tooltip>
      <template v-if="authStore.user">
        <el-tooltip v-if="!isSettingsRoute" content="设置" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
          <div
            class="theme-toggle settings-toggle"
            role="button"
            aria-label="设置"
            @click="router.push('/settings/profile')"
          >
            <el-icon :size="16"><Setting /></el-icon>
          </div>
        </el-tooltip>
        <el-tooltip :content="themeTooltip" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
          <div
            class="theme-toggle theme-mode-toggle"
            role="button"
            :aria-label="themeTooltip"
            @click="toggleTheme"
          >
            <el-icon :size="16">
              <Sunrise v-if="theme === 'auto'" />
              <Moon v-else-if="theme === 'light'" />
              <Sunny v-else />
            </el-icon>
          </div>
        </el-tooltip>
        <el-dropdown @command="handleCommand" trigger="click">
          <div class="nav-user" role="button" aria-label="用户菜单">
            <el-avatar :size="24" :src="authStore.user?.avatarUrl || undefined">
              <el-icon v-if="!authStore.user?.avatarUrl"><User /></el-icon>
            </el-avatar>
          </div>
          <template #dropdown>
            <el-dropdown-menu class="nav-dropdown">
              <el-dropdown-item command="commands">
                <el-icon><Reading /></el-icon>
                我的指令
              </el-dropdown-item>
              <el-dropdown-item command="inbox">
                <el-icon><ChatLineSquare /></el-icon>
                站内收件箱
              </el-dropdown-item>
              <el-dropdown-item command="settings">
                <el-icon><Setting /></el-icon>
                设置
              </el-dropdown-item>
              <el-dropdown-item command="profile">
                <el-icon><User /></el-icon>
                个人信息
              </el-dropdown-item>
              <el-dropdown-item command="logout">
                <el-icon><SwitchButton /></el-icon>
                退出登录
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </template>
    </div>
    <CommandManagerDrawer v-model="commandsDrawerVisible" />
    <InboxDrawer v-model="inboxDrawerVisible" />
    <ShortcutHelpDialog ref="shortcutHelpRef" />
  </nav>
</template><script setup lang="ts">
import { ArrowLeft, ChatLineSquare, Download, Menu, Moon, Reading, Refresh, Setting, Sunrise, Sunny, SwitchButton, User } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '../../stores/auth'
import { useSessionStore } from '../../stores/session'
import { useTerminal } from '../../composables/useTerminal'
import { usePanelLayout, isMobileDevice } from '../../composables/usePanelLayout'
import { useCenterTabs } from '../../composables/useCenterTabs'
import { useVersionCheck } from '../../composables/useVersionCheck'
import { clientKind } from '../../utils/platform'
import { loadClientDownload, type ClientDownloadInfo } from '../../utils/client-download'
import { readScreenFillingWindow, reserveMacTrafficLightInset as shouldReserveMacTrafficLightInset } from '../../utils/macTrafficLightInset'
import { resolveUpdateClickAction, summarizeUpdateError } from '../../utils/update-click'
import { isElectronClient } from '../../utils/platform'
import { APP_MENU_GROUPS, type AppMenuItem } from '../../utils/appMenu'
import { terminalAvailability as computeTerminalAvailability } from '../../utils/terminal-availability'
import { getLocalDeviceId } from '../../utils/device-info'
import { goBackToWorkbench } from '../../utils/workbench-nav'
import { useTheme } from '../../utils/theme'
import SessionSearchPopover from '../search/SessionSearchPopover.vue'
import UsageBell from '../usage/UsageBell.vue'
import CommandManagerDrawer from '../command/CommandManagerDrawer.vue'
import InboxDrawer from '../inbox/InboxDrawer.vue'
import CommandPalette from '../palette/CommandPalette.vue'
import ShortcutHelpDialog from '../palette/ShortcutHelpDialog.vue'
import type { CommandHostActions } from '../../composables/useCommandRegistry'

// macOS Electron 窗口态（hiddenInset）红绿灯盖住内容区左上角，需要预留；
// Web 浏览器或全屏态左上角无红绿灯，按钮贴左（与非 macOS / 移动端一致）。
// 原生全屏不走 Fullscreen API，用内容区是否铺满整屏判断。
const isMacPlatform = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '')
const isElectron = isElectronClient()
const screenFilling = ref(readScreenFillingWindow())
const reserveTrafficLightInset = computed(() =>
  shouldReserveMacTrafficLightInset(isMacPlatform, screenFilling.value, isElectron)
)

function syncScreenFilling() {
  screenFilling.value = readScreenFillingWindow()
}

const searchPopoverRef = ref()
const commandPaletteRef = ref()
const shortcutHelpRef = ref()
const commandsDrawerVisible = ref(false)
const inboxDrawerVisible = ref(false)

/** 应用菜单：仅 Electron 非 macOS 显示（macOS 保留系统菜单栏，避免破坏平台习惯） */
const appMenuOpen = ref(false)
const appMenuPlatform = ref('')
const showAppMenu = computed(() =>
  isElectronClient() && appMenuPlatform.value !== '' && appMenuPlatform.value !== 'darwin'
)
type AppMenuItemView = AppMenuItem & { disabled?: boolean }

/**
 * 命令面板宿主动作（技术方案 D4）：12 个回调（含批次 29 提案 3 的三个上下文动作转发，
 * 指向下方 paletteCenterTabs / 既有事件通道），其余指向 TopNav 既有函数 / ref。
 * 箭头体只存引用不取值，terminalAvailability / handleCommand / paletteCenterTabs 的 TDZ 无影响。
 */
const commandHost: CommandHostActions = {
  openSearch: () => searchPopoverRef.value?.toggle(),
  toggleTerminal,
  canUseTerminal: () => terminalAvailability.value.enabled,
  toggleLeft: () => toggleLeft(),
  toggleRight: () => toggleRight(),
  openInbox: () => {
    inboxDrawerVisible.value = true
  },
  openCommands: () => {
    commandsDrawerVisible.value = true
  },
  logout: () => {
    void handleCommand('logout')
  },
  openShortcutHelp: () => shortcutHelpRef.value?.open(),
  openWorkspaceFiles: () => paletteCenterTabs.openFileManagerTab(),
  openRunTrace: () => paletteCenterTabs.openTraceTab(),
  openUsage: () => {
    // UsageBell 跨组件入口：无 detail 派发只开抽屉不改 Tab（既有容错），即「查看我的用量」
    window.dispatchEvent(new CustomEvent('open_usage_drawer'))
  }
}

const sessionStore = useSessionStore()
const authStore = useAuthStore()
const { theme, toggleTheme } = useTheme()

/** 与登录页同一循环：浅色 → 深色 → 跟随系统。文案同时说明当前档和下一次点击。 */
const themeTooltip = computed(() => {
  if (theme.value === 'auto') return '跟随系统（点击切换浅色）'
  if (theme.value === 'light') return '浅色（点击切换深色）'
  return '深色（点击跟随系统）'
})
// 命令面板上下文动作的既有入口（批次 29 提案 3）：useCenterTabs 工厂内 watch 在组件作用域外
// 创建会泄漏（永不自停），必须 setup 顶层建一次实例——TopNav 常驻不卸载，无回收问题
const paletteCenterTabs = useCenterTabs(computed(() => sessionStore.activeSessionId))
const { isOpen: terminalOpen, togglePanel } = useTerminal()
const { toggleLeft, toggleRight } = usePanelLayout()

/** 本机设备 id（技术方案 2026-11-05 共享设备文件）：执行端判定用，异步取一次缓存。 */
const localDeviceId = ref<string | null>(null)
void getLocalDeviceId().then((id) => { localDeviceId.value = id })

/** 终端按钮可用性矩阵（技术方案 2026-11-18 §4.2）：判定抽在 utils/terminal-availability 纯函数里。 */
const terminalAvailability = computed<{ enabled: boolean; tooltip: string }>(() => {
  return computeTerminalAvailability(sessionStore.activeSession, {
    isElectronClient: isElectronClient(),
    hasTerminalUsePermission: authStore.hasPermission('terminal:use'),
    localDeviceId: localDeviceId.value,
  })
})

function toggleTerminal() {
  if (!terminalAvailability.value.enabled) return
  const session = sessionStore.activeSession
  let cwd: string | undefined
  if (session?.executionMode === 'LOCAL' && session.workspace) {
    cwd = session.workspace
  }
  togglePanel(cwd)
}

const router = useRouter()
const route = useRoute()
const {
  hasUpdate,
  appUpdateStatus,
  appUpdateAvailable,
  appUpdateDownloaded,
  appUpdateVersion,
  appUpdateProgress,
  appUpdateError,
  reloadApp,
  startPolling,
  stopPolling,
  startAppUpdater,
  stopAppUpdater,
  installAppUpdate,
  isAndroidForcedUpdate,
  isAndroidCapacitor
} = useVersionCheck()

/** 原生菜单移除后由 TopNav 接管；检查更新项跟随本组件已有的 useVersionCheck 状态 */
const appMenuGroups = computed(() => APP_MENU_GROUPS.map((group) => ({
  ...group,
  items: group.items.map((item): AppMenuItemView => {
    if (item.id !== 'check-update') return item
    if (appUpdateDownloaded.value) return { ...item, label: '重启完成更新' }
    if (appUpdateStatus.value === 'downloading' || appUpdateStatus.value === 'available') {
      const percent = appUpdateProgress.value == null ? '' : ` ${Math.round(appUpdateProgress.value)}%`
      return { ...item, label: `正在下载新版本${percent}`, disabled: true }
    }
    if (appUpdateStatus.value === 'checking') return { ...item, label: '正在检查更新', disabled: true }
    return item
  })
})))

const isSettingsRoute = computed(() => route.path.startsWith('/settings'))
/** 浏览器访问时的客户端下载入口；null = 不渲染按钮。 */
const clientDownload = ref<ClientDownloadInfo | null>(null)

function openClientDownload(url: string) {
  window.open(url, '_blank', 'noopener')
}

const showUpdateIndicator = computed(() => hasUpdate.value || appUpdateAvailable.value)
const updateTooltip = computed(() => {
  if (appUpdateDownloaded.value) {
    return appUpdateVersion.value ? `客户端 ${appUpdateVersion.value} 已下载，点击安装` : '客户端更新已下载，点击安装'
  }
  if (appUpdateStatus.value === 'downloading') {
    const percent = appUpdateProgress.value == null ? '' : ` ${Math.round(appUpdateProgress.value)}%`
    return `正在下载客户端更新${percent}`
  }
  if (appUpdateStatus.value === 'available') {
    return appUpdateVersion.value ? `发现客户端 ${appUpdateVersion.value}，正在下载` : '发现客户端更新，正在下载'
  }
  if (hasUpdate.value) return '发现页面新版本，点击刷新'
  if (appUpdateStatus.value === 'checking') return '正在检查客户端更新，点击刷新页面'
  if (appUpdateStatus.value === 'error') return summarizeUpdateError(appUpdateError.value)
  return '刷新页面'
})

function goBackFromSettings() {
  const active = sessionStore.activeSession
  goBackToWorkbench(router, active?.id ?? sessionStore.sessions[0]?.id)
}

onMounted(() => {
  startPolling()
  startAppUpdater()
  if (clientKind() === 'browser') {
    void loadClientDownload().then((info) => {
      clientDownload.value = info
    })
  }
  document.addEventListener('keydown', handleSearchShortcut)
  syncScreenFilling()
  window.addEventListener('resize', syncScreenFilling)
  if (isElectronClient()) {
    void window.electronAPI?.getPlatform().then((platform) => {
      appMenuPlatform.value = platform
    })
  }
})

onUnmounted(() => {
  stopPolling()
  stopAppUpdater()
  document.removeEventListener('keydown', handleSearchShortcut)
  window.removeEventListener('resize', syncScreenFilling)
})

/** Ctrl/Cmd+K：搜索浮窗；Ctrl/Cmd+`：终端；Ctrl/Cmd+Shift+P：命令面板；`?`：快捷键速查表（常驻注册，不随页面切换失效）。 */
function handleSearchShortcut(e: KeyboardEvent) {
  if (e.repeat) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    searchPopoverRef.value?.toggle()
  }
  if ((e.ctrlKey || e.metaKey) && e.key === '`') {
    e.preventDefault()
    toggleTerminal()
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
    e.preventDefault()
    commandPaletteRef.value?.toggle()
  }
  if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)) {
    e.preventDefault()
    shortcutHelpRef.value?.open()
  }
}

/** 文本输入焦点守卫：`?` 速查表快捷键不得在输入框 / 编辑器（TipTap contenteditable）聚焦时触发。 */
function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

let installPromptVisible = false

watch(appUpdateDownloaded, (downloaded) => {
  if (downloaded && !isAndroidCapacitor()) {
    void confirmInstallUpdate()
  }
})

let androidUpdatePromptVisible = false

watch(appUpdateAvailable, (available) => {
  if (available && isAndroidCapacitor() && appUpdateStatus.value === 'available') {
    void confirmAndroidUpdate()
  }
})

async function confirmAndroidUpdate() {
  if (androidUpdatePromptVisible) return
  androidUpdatePromptVisible = true
  const forced = isAndroidForcedUpdate()
  try {
    await ElMessageBox.confirm(
      appUpdateVersion.value ? `发现安卓客户端 ${appUpdateVersion.value}，是否立即更新？` : '发现安卓客户端新版本，是否立即更新？',
      forced ? '必须更新' : '发现新版本',
      {
        confirmButtonText: '立即更新',
        cancelButtonText: forced ? undefined : '稍后',
        distinguishCancelAndClose: !forced,
        showCancelButton: !forced,
        // 点弹窗外不关闭：避免误触把「立即更新」提示吞掉（关闭等同于「稍后」，不再永久忽略该版本）
        closeOnClickModal: false,
        closeOnPressEscape: !forced,
        showClose: !forced,
        customClass: 'app-update-message-box',
        type: forced ? 'warning' : 'success'
      }
    )
    const result = await installAppUpdate()
    if (result?.error && result.error !== 'need-permission') {
      ElMessage.error(result.error)
    } else if (result?.error === 'need-permission') {
      ElMessage.warning('请开启“允许安装未知来源应用”后返回 Mao 再次点击更新')
    }
  } catch {
    // 「稍后」或关闭弹窗都只做会话内稍后：保留红点与可用状态，
    // 下次启动或点顶栏刷新图标可再次弹出，不再永久忽略该版本。
    if (forced) {
      void confirmAndroidUpdate()
    }
  } finally {
    androidUpdatePromptVisible = false
  }
}

async function confirmInstallUpdate() {
  if (installPromptVisible) return
  installPromptVisible = true
  try {
    await ElMessageBox.confirm(
      '客户端新版本已下载完成，重启 Mao 后将自动完成安装。',
      '客户端更新已就绪',
      {
        confirmButtonText: '重启安装',
        cancelButtonText: '稍后',
        customClass: 'app-update-message-box',
        type: 'success'
      }
    )
    const result = await installAppUpdate()
    if (result?.error) {
      ElMessage.error(result.error)
    }
  } catch {
    // 用户选择稍后安装
  } finally {
    installPromptVisible = false
  }
}

function handleUpdateClick() {
  switch (resolveUpdateClickAction({
    downloaded: appUpdateDownloaded.value,
    available: appUpdateAvailable.value,
    status: appUpdateStatus.value,
    android: isAndroidCapacitor()
  })) {
    case 'install':
      void confirmInstallUpdate()
      return
    case 'android-prompt':
      void confirmAndroidUpdate()
      return
    case 'progress':
      ElMessage.info(updateTooltip.value)
      return
    default:
      // 刷新页面绝不等待客户端更新检查：更新源故障或检查挂起时也必须能刷新。
      // 重载后 TopNav 挂载会立即重新检查客户端更新，不会漏掉新版本。
      reloadApp()
  }
}

/** 应用菜单动作分发：窗口动作走既有 IPC，其余走白名单 app-menu-action */
function runAppMenuAction(item: AppMenuItemView) {
  if (item.disabled) return
  appMenuOpen.value = false
  const api = window.electronAPI
  if (!api) return
  if (item.id === 'check-update' && appUpdateDownloaded.value) {
    void confirmInstallUpdate()
    return
  }
  if (item.channel === 'window') {
    if (item.id === 'minimize') void api.minimizeWindow()
    else if (item.id === 'close') void api.closeWindow()
    return
  }
  void api.appMenuAction(item.id)
}

async function handleCommand(command: string) {
  if (command === 'commands') {
    commandsDrawerVisible.value = true
  } else if (command === 'inbox') {
    inboxDrawerVisible.value = true
  } else if (command === 'settings') {
    router.push('/settings/profile')
  } else if (command === 'profile') {
    router.push('/settings/profile')
  } else if (command === 'logout') {
    await authStore.logout()
  }
}
</script>

<style scoped>
.top-nav {
  display: flex !important;
  align-items: center;
  justify-content: space-between;
  height: var(--aw-nav-height);
  min-height: var(--aw-nav-height);
  padding: 0 16px;
  background: var(--aw-nav-bg);
  border-bottom: 1px solid var(--aw-divider-soft);
  flex-shrink: 0;
  visibility: visible !important;
  opacity: 1 !important;
  -webkit-app-region: drag;
}

.nav-left {
  display: flex;
  align-items: center;
  gap: 24px;
  -webkit-app-region: no-drag;
}

/* 仅 macOS Electron 窗口态为红绿灯预留；Web 浏览器与全屏态去掉 is-mac，按钮贴左 */
.nav-left.is-mac {
  padding-left: 78px;
}

.nav-logo {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  flex-shrink: 0;
}

.logo-icon {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  color: var(--aw-on-primary);
}

.logo-text {
  font-family: var(--aw-font-display);
  font-size: var(--aw-text-fine);
  font-weight: 400;
  color: var(--aw-nav-text);
  letter-spacing: var(--aw-tracking);
}

.nav-left-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  -webkit-app-region: no-drag;
  margin-right: 5px;
}

.nav-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px 0 6px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-nav-text-muted);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  line-height: 1;
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  position: relative;
  transition: color 0.15s, background 0.15s;
}

@media (pointer: coarse) {
  .nav-back-btn::before {
    content: '';
    position: absolute;
    inset: 50% 0 auto;
    height: 44px;
    transform: translateY(-50%);
  }
}

.nav-back-btn:hover {
  color: var(--aw-nav-text);
  background: rgba(0, 0, 0, 0.06);
}

[data-theme="dark"] .nav-back-btn:hover {
  background: rgba(255, 255, 255, 0.08);
}

.nav-back-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.nav-links {
  display: flex;
  align-items: center;
  gap: 4px;
}

.nav-link {
  font-size: var(--aw-text-fine);
  font-weight: 400;
  color: var(--aw-nav-text-muted);
  letter-spacing: var(--aw-tracking);
  padding: 4px 10px;
  border-radius: var(--aw-radius-xs);
  text-decoration: none;
  transition: color 0.15s, background 0.15s;
  line-height: 1.4;
}

.nav-link:hover {
  color: var(--aw-nav-text);
  text-decoration: none;
  background: rgba(0, 0, 0, 0.06);
}

[data-theme="dark"] .nav-link:hover {
  background: rgba(255, 255, 255, 0.08);
}

.nav-link.active {
  color: var(--aw-nav-text);
}

.nav-right {
  display: flex;
  align-items: center;
  gap: 5px;
  -webkit-app-region: no-drag;
}

/*
 * 顶栏中间区：只在浏览器访问且清单可读时出现。
 * flex: 1 吃掉两端之间的空白并让内容靠右，窗口变窄时先压缩这里，不影响右侧图标组。
 */
.nav-center {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 0;
  padding-right: 10px;
  -webkit-app-region: no-drag;
}

/*
 * 「下载客户端」是顶栏唯一的行动点：右侧图标组全是灰色图标按钮，这里用强调色胶囊
 * 拉开层级，同时保持 28px 高度与图标按钮同一基线。
 * 底色用 5% 强调色 + 20% 描边，而不是实心主色——实心按钮在 44px 顶栏里会过重，
 * 抢走消息区的注意力；描边用带色 hairline，比原来的中性灰线更"有内容"。
 */
.client-download-btn {
  --cd-fg: var(--aw-primary);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px 0 9px;
  border: 1px solid var(--aw-primary-line);
  border-radius: var(--aw-radius-pill);
  background: var(--aw-primary-soft);
  color: var(--cd-fg);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  line-height: 1;
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
  cursor: pointer;
  transition:
    color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

/* 暗色下 --aw-primary 压在深色导航上对比度不够，换成亮蓝档 */
[data-theme="dark"] .client-download-btn {
  --cd-fg: var(--aw-primary-on-dark);
}

.client-download-btn:hover {
  background: var(--aw-primary-lighter);
  border-color: color-mix(in srgb, var(--cd-fg) 40%, transparent);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--cd-fg) 18%, transparent);
}

.client-download-btn:active {
  background: var(--aw-primary-hover);
  box-shadow: none;
}

.client-download-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--aw-primary-ring);
}

/* 下载箭头悬停时下沉 1px：按钮在"往下拿东西"的方向上给一点手感 */
.client-download-btn :deep(.el-icon) {
  transition: transform var(--aw-motion-fast) var(--aw-ease-standard);
}

.client-download-btn:hover :deep(.el-icon) {
  transform: translateY(1px);
}

/* 多平台时的小箭头：告诉用户这里能展开选架构，不是单纯的链接 */
.client-download-caret {
  margin-left: -1px;
  opacity: 0.55;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.client-download-btn:hover .client-download-caret {
  opacity: 0.9;
}

/* 下拉里标出与当前机器匹配的那个包（识别不到架构时不会出现） */
.client-download-hint {
  margin-left: 8px;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  color: var(--aw-primary);
  background: var(--aw-primary-lighter);
}

[data-theme="dark"] .client-download-hint {
  color: var(--aw-primary-on-dark);
}

/*
 * 下拉面板 teleport 到 body，scoped 选择器打不到，统一用 popper-class + :global。
 * 边框 / 圆角 / 阴影交给 popper 外层（EP 默认就画在这一层，内层菜单再画会叠成双层框），
 * 选择器带上 .el-dropdown__popper 提到 (0,3,0)，稳压 EP 的 (0,2,0) 默认值。
 */
:global(.el-dropdown__popper.client-download-popper.el-popper) {
  border: 1px solid var(--aw-divider);
  border-radius: var(--aw-radius-sm);
  box-shadow: var(--aw-shadow-menu);
  overflow: hidden;
}

:global(.el-dropdown__popper.client-download-popper .el-popper__arrow::before) {
  border-color: var(--aw-divider);
}

/* 条目做成"标签靠左、推荐标靠右"的两栏，与按钮的胶囊语言一致 */
:global(.client-download-popper .el-dropdown-menu) {
  min-width: 188px;
  padding: 5px;
  border-radius: var(--aw-radius-sm);
}

:global(.client-download-popper .el-dropdown-menu__item) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 7px 10px;
  border-radius: var(--aw-radius-xs);
  font-size: var(--aw-text-caption);
  line-height: 1.4;
  color: var(--aw-nav-text);
}

:global(.client-download-popper .el-dropdown-menu__item:not(.is-disabled):hover) {
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
}

/* 整条选择器都放 :global：外层带 scoped 属性会被写到 [data-theme]（html）上，永远匹配不到 */
:global([data-theme="dark"] .client-download-popper .el-dropdown-menu__item:not(.is-disabled):hover) {
  color: var(--aw-primary-on-dark);
}

.nav-user {
  display: flex;
  align-items: center;
  cursor: pointer;
  padding: 4px;
  border-radius: var(--aw-radius-xs);
  transition: background 0.15s;
  color: var(--aw-nav-text-muted);
}

.nav-user:hover {
  background: rgba(0, 0, 0, 0.06);
}

[data-theme="dark"] .nav-user:hover {
  background: rgba(255, 255, 255, 0.08);
}

.nav-user :deep(.el-avatar) {
  background: var(--aw-surface-chip);
  color: var(--aw-ink);
}


.nav-dropdown :deep(.el-dropdown-menu__item) {
  font-size: var(--aw-text-caption);
  padding: 4px 12px;
}

.theme-toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  color: var(--aw-nav-text-muted);
  transition: color 0.15s, background 0.15s;
  position: relative;
}

@media (pointer: coarse) {
  .theme-toggle::before {
    content: '';
    position: absolute;
    inset: 50% auto auto 50%;
    width: 44px;
    height: 44px;
    transform: translate(-50%, -50%);
  }
}

.theme-toggle:hover {
  color: var(--aw-nav-text);
  background: rgba(0, 0, 0, 0.06);
}

/* 应用菜单：替代 Windows/Linux 原生菜单栏，浮层由 el-popover teleport 到 body */
.app-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
  /* 主窗最小高度 600px，菜单比它高时改为内部滚动，不让末项被窗口裁掉 */
  max-height: calc(100vh - 96px);
  overflow-y: auto;
}

.app-menu-group + .app-menu-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--aw-divider-soft);
}

.app-menu-group-label {
  padding: 2px 10px 4px;
  font-size: var(--aw-text-caption);
  color: var(--aw-nav-text-muted);
}

.app-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  padding: 5px 10px;
  border: 0;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-nav-text);
  font-size: var(--aw-text-caption);
  text-align: left;
  cursor: pointer;
}

.app-menu-item:hover:not(:disabled) {
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
}

.app-menu-item:disabled {
  opacity: 0.45;
  cursor: default;
}

.app-menu-shortcut {
  font-family: inherit;
  font-size: var(--aw-text-caption);
  color: var(--aw-nav-text-muted);
  white-space: nowrap;
}

.commands-toggle {
  text-decoration: none;
  color: var(--aw-nav-text-muted);
}

.settings-toggle {
  text-decoration: none;
  color: var(--aw-nav-text-muted);
}

.theme-toggle.active {
  color: var(--aw-primary);
  background: var(--aw-primary-lighter);
}

[data-theme="dark"] .theme-toggle:hover {
  background: rgba(255, 255, 255, 0.08);
}

.terminal-toggle.disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.terminal-toggle.disabled:hover {
  color: var(--aw-nav-text-muted);
  background: transparent;
}

.refresh-btn {
  position: relative;
}

.refresh-btn.has-update {
  color: var(--aw-warning, #e6a23c);
  animation: pulse-update 2s ease-in-out infinite;
}

.update-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--aw-warning, #e6a23c);
}

@keyframes pulse-update {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

:global(.app-update-message-box) {
  width: 420px;
  max-width: calc(100vw - 48px);
  padding: 18px 20px 16px;
  border-radius: 8px;
}

:global(.app-update-message-box .el-message-box__header) {
  padding: 0 28px 12px 0;
}

:global(.app-update-message-box .el-message-box__title) {
  font-size: 18px;
  line-height: 1.35;
  font-weight: 600;
  letter-spacing: var(--aw-tracking);
}

:global(.app-update-message-box .el-message-box__headerbtn) {
  top: 14px;
  right: 14px;
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  font-size: 16px;
}

:global(.app-update-message-box .el-message-box__content) {
  padding: 4px 0 16px;
  min-height: 0;
}

:global(.app-update-message-box .el-message-box__status) {
  font-size: 22px !important;
}

:global(.app-update-message-box .el-message-box__message p) {
  margin: 0;
  font-size: 14px;
  line-height: 1.65;
  letter-spacing: var(--aw-tracking);
}

:global(.app-update-message-box .el-message-box__btns) {
  padding: 0;
  gap: 8px;
}

:global(.app-update-message-box .el-message-box__btns .el-button) {
  min-width: 76px;
  height: 34px;
  padding: 0 16px;
  font-size: 14px;
  font-weight: 500;
  border-radius: 8px;
}
</style>
