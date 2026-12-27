<template>
  <div v-if="showBanner" class="open-in-client-banner" role="status">
    <template v-if="failed">
      <span class="open-in-client-text">{{ failureText }}</span>
      <button type="button" class="open-in-client-btn" @click="dismissForever">不再提示</button>
    </template>
    <template v-else>
      <span class="open-in-client-text">已安装 Mao 客户端？</span>
      <button
        type="button"
        class="open-in-client-btn open-in-client-btn-primary"
        :disabled="opening"
        @click="openInClient"
      >
        {{ opening ? '正在打开…' : '在客户端中打开' }}
      </button>
      <button
        type="button"
        class="open-in-client-btn open-in-client-close"
        aria-label="关闭提示"
        title="关闭提示"
        @click="hide"
      >
        ×
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 浏览器任务页的「在客户端中打开」提示条（技术方案 2026-12-26 §4.6）。
 *
 * 只在「浏览器 + 已登录 + 任务页 + Windows / macOS / 安卓浏览器」渲染，可见性与唤起地址
 * 都是 utils/openInClient.ts 的纯函数。点击后用 3 秒内页面是否失焦 / 隐藏判定唤起结果：
 * 浏览器拿不到自定义协议的处理回执，失焦是各浏览器一致可观测的信号。安卓 Chrome 未装 App
 * 时会把标签页带走，所以 intent:// 带 S.browser_fallback_url，并由尝试记录在回到本页后还原失败态。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { getToken } from '../../utils/auth-storage'
import { isAndroidBrowser } from '../../utils/app-return'
import { detectClientPlatform } from '../../utils/client-download'
import { clientKind } from '../../utils/platform'
import {
  buildOpenInClientHref,
  launchOpenInClient,
  resolveOpenInClientTarget,
} from '../../utils/openInClient'
import {
  safeGetItem,
  safeSessionGetItem,
  safeSessionRemoveItem,
  safeSessionSetItem,
  safeSetItem,
} from '../../utils/safe-storage'

/** 「不再提示」：本浏览器的永久关闭记忆 */
const DISMISS_KEY = 'aw-open-in-client-dismissed'
/** 一次唤起尝试：页面被 fallback 带回本页后据此还原失败态 */
const ATTEMPT_KEY = 'aw-open-in-client-attempt'
/** 冷启动到窗口夺焦常超过 1.5 秒，太短会把「正在启动」误报成未安装 */
const LAUNCH_DETECT_MS = 3000
/** 尝试记录有效期：被带回本页通常在数秒内 */
const ATTEMPT_TTL_MS = 30_000
const failureText = '未检测到客户端响应。请确认已安装并升级到支持深链的版本；若客户端正在启动，稍候片刻即可。'

interface LaunchAttempt {
  sessionId: string
  at: number
}

const route = useRoute()
const hidden = ref(false)
const failed = ref(false)
const opening = ref(false)
const dismissed = ref(safeGetItem(DISMISS_KEY) === '1')
const platform = detectClientPlatform()
const androidBrowser = isAndroidBrowser()

const target = computed(() =>
  resolveOpenInClientTarget({
    clientKind: clientKind(),
    loggedIn: getToken() !== null,
    routeName: route.name,
    sessionId: route.params.sessionId,
    platform,
    androidBrowser,
    dismissed: dismissed.value,
  }),
)
const showBanner = computed(() => target.value != null && !hidden.value)

let timer: ReturnType<typeof setTimeout> | null = null

function stopLaunchWatch() {
  if (timer != null) clearTimeout(timer)
  timer = null
  window.removeEventListener('blur', onLaunchSignal)
  document.removeEventListener('visibilitychange', onVisibilityChange)
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') onLaunchSignal()
}

function onLaunchSignal() {
  finishLaunch(true)
}

function finishLaunch(launched: boolean) {
  stopLaunchWatch()
  safeSessionRemoveItem(ATTEMPT_KEY)
  opening.value = false
  // 唤起成功只收起、不写关闭记忆：浏览器的外部协议确认框本身就会夺焦，用户取消也会走到这里，
  // 下次进任务页仍能看到提示
  hidden.value = launched
  failed.value = !launched
}

function openInClient() {
  const kind = target.value?.kind
  if (!kind || opening.value) return
  const sessionId = String(route.params.sessionId ?? '')
  const href = buildOpenInClientHref({ kind, sessionId, currentUrl: window.location.href })
  if (!href) return
  opening.value = true
  // 先落尝试记录再导航：安卓 Chrome 未装 App 时页面会被带走，回来后由它还原失败态
  safeSessionSetItem(ATTEMPT_KEY, JSON.stringify({ sessionId, at: Date.now() }))
  window.addEventListener('blur', onLaunchSignal)
  document.addEventListener('visibilitychange', onVisibilityChange)
  timer = setTimeout(() => finishLaunch(false), LAUNCH_DETECT_MS)
  try {
    launchOpenInClient(href)
  } catch {
    finishLaunch(false)
  }
}

function readLaunchAttempt(): LaunchAttempt | null {
  try {
    const raw = safeSessionGetItem(ATTEMPT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<LaunchAttempt>
    if (typeof parsed.sessionId !== 'string' || typeof parsed.at !== 'number') return null
    return { sessionId: parsed.sessionId, at: parsed.at }
  } catch {
    return null
  }
}

onMounted(() => {
  const attempt = readLaunchAttempt()
  if (!attempt) return
  safeSessionRemoveItem(ATTEMPT_KEY)
  // 同一任务页上刚发起过唤起、页面却重新加载了：被 S.browser_fallback_url 带了回来（未安装 App）
  const age = Date.now() - attempt.at
  if (attempt.sessionId === String(route.params.sessionId ?? '') && age >= 0 && age <= ATTEMPT_TTL_MS) {
    failed.value = true
  }
})

// 切换会话：失败态 / 收起态复位，上一轮的监听与记录一并清掉
watch(
  () => route.params.sessionId,
  () => {
    stopLaunchWatch()
    safeSessionRemoveItem(ATTEMPT_KEY)
    failed.value = false
    hidden.value = false
    opening.value = false
  },
)

// 组件内卸载只可能是站内路由切换；整页导航（被 fallback 带走）不会走这里。
// 所以在途的尝试记录不该留给下一次挂载，否则回到同一任务页会被误判成「被带回」
onBeforeUnmount(() => {
  stopLaunchWatch()
  safeSessionRemoveItem(ATTEMPT_KEY)
})

function hide() {
  hidden.value = true
}

function dismissForever() {
  dismissed.value = true
  safeSetItem(DISMISS_KEY, '1')
}
</script>

<style scoped>
.open-in-client-banner {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap; /* 窄屏折行 */
  gap: 6px 12px;
  padding: 6px 16px;
  font-size: 12px;
  line-height: 18px;
  color: var(--aw-body);
  background: var(--aw-accent-bg);
  border-bottom: 1px solid var(--aw-border);
  flex-shrink: 0;
}

.open-in-client-btn {
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--aw-border);
  border-radius: var(--aw-radius-pill);
  background: transparent;
  color: var(--aw-accent);
  font-size: 12px;
  line-height: 22px;
  cursor: pointer;
}

.open-in-client-btn:hover:not(:disabled) {
  background: var(--aw-primary-soft);
}

.open-in-client-btn-primary {
  border-color: var(--aw-primary);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.open-in-client-btn-primary:hover:not(:disabled) {
  border-color: var(--aw-primary-hover);
  background: var(--aw-primary-hover);
}

.open-in-client-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.open-in-client-close {
  width: 24px;
  padding: 0;
  border-color: transparent;
  color: var(--aw-body-muted);
  font-size: 16px;
  line-height: 20px;
}
</style>
