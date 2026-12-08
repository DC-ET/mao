<template>
  <div class="login-page">
    <div class="login-topbar" aria-hidden="true" />
    <div class="login-theme-toggle">
      <div class="theme-toggle" role="button" :aria-label="themeTooltip" @click="toggleTheme">
        <el-icon :size="16">
          <Sunrise v-if="theme === 'auto'" />
          <Moon v-else-if="theme === 'light'" />
          <Sunny v-else />
        </el-icon>
      </div>
    </div>

    <div class="login-card">
      <div class="login-header">
        <img :src="appIcon" alt="Mao" class="login-logo-img" />
        <h2 class="login-title">Mao</h2>
      </div>

      <el-form
        v-if="mode === 'password'"
        ref="formRef"
        :model="form"
        :rules="formRules"
        class="login-form"
        @submit.prevent="handleLogin"
      >
        <template v-if="authStore.features.passwordEnabled">
        <el-form-item prop="username">
          <el-input
            ref="usernameInputRef"
            v-model="form.username"
            placeholder="用户名"
            prefix-icon="User"
            size="large"
            @keyup.enter="handleLogin"
          />
        </el-form-item>
        <el-form-item prop="password">
          <el-input
            ref="passwordInputRef"
            v-model="form.password"
            type="password"
            placeholder="密码"
            prefix-icon="Lock"
            show-password
            size="large"
            @keyup.enter="handleLogin"
          />
        </el-form-item>
        <el-form-item class="remember-item">
          <el-checkbox v-model="rememberUsername">记住用户名</el-checkbox>
        </el-form-item>
        <el-form-item class="submit-item">
          <el-button
            type="primary"
            native-type="submit"
            :loading="passwordLoading"
            class="login-btn"
          >
            登录
          </el-button>
        </el-form-item>
        </template>
        <p
          v-if="!authStore.features.passwordEnabled && !authStore.features.feishuEnabled && !authStore.features.ecpEnabled"
          class="login-closed"
        >
          当前未开放登录方式，请联系管理员
        </p>
        <div
          v-if="authStore.features.passwordEnabled && (authStore.features.feishuEnabled || authStore.features.ecpEnabled)"
          class="login-or"
          role="separator"
        >
          <span>或</span>
        </div>
        <el-form-item
          v-if="authStore.features.feishuEnabled || authStore.features.ecpEnabled"
          class="feishu-actions-item"
        >
          <div class="feishu-actions">
            <el-button
              v-if="authStore.features.feishuEnabled"
              class="feishu-brand-btn"
              :loading="feishuLoading && activeFeishuProvider === 'mao'"
              @click="startFeishuLogin('mao')"
            >
              <img class="feishu-mark" :src="feishuLogo" alt="" width="18" height="18" />
              飞书登录
            </el-button>
            <el-button
              v-if="authStore.features.ecpEnabled"
              class="feishu-brand-btn"
              :loading="feishuLoading && activeFeishuProvider === 'ecp'"
              @click="startFeishuLogin('ecp')"
            >
              <img class="feishu-mark" :src="feishuLogo" alt="" width="18" height="18" />
              飞书登录(ECP)
            </el-button>
          </div>
        </el-form-item>
      </el-form>

      <div v-else-if="mode === 'feishu'" class="feishu-panel">
        <el-icon class="feishu-icon" :size="48"><Connection /></el-icon>
        <p class="feishu-status">{{ feishuStatusText }}</p>
        <el-button
          type="primary"
          class="feishu-brand-btn"
          :loading="feishuLoading"
          @click="startFeishuLogin(activeFeishuProvider)"
        >
          <img class="feishu-mark" :src="feishuLogo" alt="" width="18" height="18" />
          {{ activeFeishuProvider === 'ecp' ? '飞书登录(ECP)' : '飞书登录' }}
        </el-button>
        <el-button class="password-entry" link @click="backToPasswordLogin">
          返回密码登录
        </el-button>
      </div>

      <div v-if="androidServerPlugin" class="login-server-entry">
        <el-button link :loading="androidOpening" @click="openServerPicker">服务器设置</el-button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Sunrise, Moon, Sunny } from '@element-plus/icons-vue'
import { toApiError } from '../../utils/apiError'
import type { FormInstance, FormRules, InputInstance } from 'element-plus'
import { api } from '../../api'
import { useAuthStore } from '../../stores/auth'
import appIcon from '../../assets/app-icon-small.png'
import feishuLogo from '../../assets/feishu-logo.svg'
import { useTheme } from '../../utils/theme'
import { readRedirectQuery, safeRedirect } from '../../utils/login-redirect'
import { isAndroidCapacitor, openExternalUrl } from '../../utils/capacitor'
import { getAndroidServerConfigPlugin } from '../../utils/android-server-config'
import { feishuPollPhase, openFeishuAuthPopup } from '../../utils/feishu-login-poll'
import { safeRemoveItem, safeSetItem } from '../../utils/safe-storage'

type LoginMode = 'password' | 'feishu'
type FeishuProvider = 'mao' | 'ecp'

const authStore = useAuthStore()
const route = useRoute()
const router = useRouter()
const { theme, toggleTheme } = useTheme()
const androidServerPlugin = getAndroidServerConfigPlugin()
const androidOpening = ref(false)

async function openServerPicker() {
  if (!androidServerPlugin || androidOpening.value) return
  androidOpening.value = true
  try {
    await androidServerPlugin.openPicker()
  } catch (e) {
    ElMessage.error((e as Error)?.message || '打开服务器设置失败')
  } finally {
    androidOpening.value = false
  }
}

const themeTooltip = computed(() => {
  if (theme.value === 'auto') return '跟随系统（点击切换浅色）'
  if (theme.value === 'light') return '浅色（点击切换深色）'
  return '深色（点击跟随系统）'
})

const mode = ref<LoginMode>('password')
const activeFeishuProvider = ref<FeishuProvider>('mao')
const passwordLoading = ref(false)
const feishuLoading = ref(false)
const feishuStatusText = ref('')
const rememberUsername = ref(localStorage.getItem('rememberMe') === '1')
const formRef = ref<FormInstance>()
const usernameInputRef = ref<InputInstance>()
const passwordInputRef = ref<InputInstance>()
const form = ref({
  username: localStorage.getItem('rememberedUsername') ?? '',
  password: ''
})

const formRules: FormRules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }]
}

let pollTimer: number | null = null
let popupWatchTimer: number | null = null
let polling = false
let feishuState = ''
/** 飞书轮询取消标志：返回密码登录/卸载时终止仍在进行的 pollFeishuResult 循环 */
let pollCancelled = false
/** 飞书状态轮询连续失败计数：达到阈值才停止，瞬时网络错误继续重试 */
let feishuPollFailures = 0

onMounted(() => {
  void authStore.fetchAuthFeatures().catch(() => {
    authStore.features.feishuEnabled = false
    authStore.features.ecpEnabled = false
  })
})

onMounted(() => {
  document.title = 'Mao'
})

/** 登录成功后的统一出口：回跳 redirect 或首页（已登录访问 /login 的守卫也会走这里）。 */
async function finishLogin() {
  const target = safeRedirect(readRedirectQuery(route.query))
  await router.replace(target)
}

async function handleLogin() {
  if (!authStore.features.passwordEnabled || passwordLoading.value) return
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) {
    await nextTick()
    if (!form.value.username.trim()) {
      usernameInputRef.value?.focus()
    } else if (!form.value.password) {
      passwordInputRef.value?.focus()
    }
    return
  }

  passwordLoading.value = true
  try {
    await authStore.login(form.value.username, form.value.password)
    saveRememberedUsername()
    form.value.username = ''
    form.value.password = ''
    formRef.value?.clearValidate()
    await finishLogin()
  } catch (error: any) {
    // 登录失败按仓库约定是 HTTP 200 + code≠0，响应拦截器已经弹过同一条并打了 toastShown
    // 标记；这里不判标记再弹就是两条（管理后台 stores/auth.ts 的 skipErrorToast 是同一处坑）。
    // 只有拦截器静默的失败（如 /auth/login 的 401）才需要这行兜底。
    if (error?.toastShown) return
    ElMessage.error(error?.response?.data?.message || error?.message || '登录失败，请检查用户名和密码')
  } finally {
    passwordLoading.value = false
  }
}

function saveRememberedUsername() {
  if (rememberUsername.value) {
    safeSetItem('rememberMe', '1')
    safeSetItem('rememberedUsername', form.value.username.trim())
  } else {
    safeRemoveItem('rememberMe')
    safeRemoveItem('rememberedUsername')
  }
}

const isEcpProvider = () => activeFeishuProvider.value === 'ecp'

async function startFeishuLogin(provider: FeishuProvider) {
  if (provider === 'mao' && !authStore.features.feishuEnabled) return
  if (provider === 'ecp' && !authStore.features.ecpEnabled) return
  activeFeishuProvider.value = provider
  mode.value = 'feishu'
  feishuStatusText.value = '正在打开飞书授权页面…'
  feishuLoading.value = true

  try {
    const qr = isEcpProvider()
      ? await authStore.startEcpFeishuLogin()
      : await authStore.startFeishuLogin()
    const authUrl = qr.authUrl || qr.qrCodeUrl
    feishuState = qr.state

    if (window.electronAPI?.openFeishuAuthWindow) {
      // Electron: 内嵌窗口打开飞书授权页
      feishuStatusText.value = '请在打开的飞书授权窗口中完成登录'
      const callbackPath = isEcpProvider() ? '/auth/ecp/feishu-callback' : undefined
      const result = await window.electronAPI.openFeishuAuthWindow(authUrl, callbackPath)
      if (isEcpProvider() && result.state && result.code) {
        feishuStatusText.value = '登录成功，正在获取用户信息…'
        const { data } = await api.post('/auth/ecp/feishu/callback', { state: result.state, code: result.code })
        await authStore.applyLogin(data)
        await finishLogin()
      } else if (result.state) {
        feishuStatusText.value = '登录成功，正在获取用户信息…'
        await pollFeishuResult(feishuState)
      } else {
        feishuStatusText.value = '授权窗口已关闭'
        backToPasswordLogin()
      }
    } else if (isAndroidCapacitor()) {
      // 安卓壳交给系统浏览器，授权完成后由用户回到 App，原页面继续轮询
      feishuStatusText.value = '请在打开的飞书授权页面中完成登录'
      const opened = await openExternalUrl(authUrl)
      if (!opened) {
        feishuStatusText.value = '授权页面被浏览器拦截，请允许弹窗后重试'
        ElMessage.error('授权页面被浏览器拦截，请允许弹窗后重试')
        backToPasswordLogin()
        return
      }
      startPolling(qr.pollInterval || 2)
    } else {
      // Web: 弹窗授权。回调页会关掉自己，焦点回到这个登录页。
      feishuStatusText.value = '请在弹出的飞书窗口中完成登录'
      const popup = openFeishuAuthPopup(authUrl)
      if (!popup) {
        feishuStatusText.value = '授权页面被浏览器拦截，请允许弹窗后重试'
        ElMessage.error('授权页面被浏览器拦截，请允许弹窗后重试')
        backToPasswordLogin()
        return
      }
      watchFeishuPopup(popup)
      startPolling(qr.pollInterval || 2)
    }
  } catch (error) {
    feishuStatusText.value = '飞书登录启动失败'
    showError(error, '飞书登录启动失败')
  } finally {
    feishuLoading.value = false
  }
}

function watchFeishuPopup(popup: Window) {
  clearPopupWatch()
  popupWatchTimer = window.setInterval(() => {
    if (!popup.closed) return
    clearPopupWatch()
    void onFeishuPopupClosed()
  }, 300)
}

function clearPopupWatch() {
  if (popupWatchTimer) {
    window.clearInterval(popupWatchTimer)
    popupWatchTimer = null
  }
}

/** 弹窗关掉后立刻问一次结果。还在换票就继续等；用户提前关掉且仍未开始，则回到密码登录。 */
async function onFeishuPopupClosed() {
  const deadline = Date.now() + 3000
  while (polling && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await checkFeishuStatus()
  if (!feishuState || !pollTimer) return
  if (feishuStatusText.value === '正在完成登录…' || feishuStatusText.value === '登录成功') return
  feishuStatusText.value = '授权窗口已关闭'
  backToPasswordLogin()
}

function startPolling(intervalSeconds: number) {
  clearPollTimer()
  pollCancelled = false
  feishuPollFailures = 0
  pollTimer = window.setInterval(() => {
    void checkFeishuStatus()
  }, Math.max(1, intervalSeconds) * 1000)
}

async function checkFeishuStatus() {
  if (!feishuState || polling) return
  polling = true
  try {
    const result = isEcpProvider()
      ? await authStore.pollEcpFeishuLogin(feishuState)
      : await authStore.pollFeishuLogin(feishuState)
    feishuPollFailures = 0
    const phase = feishuPollPhase(result.status)
    // 回调换票期间是 PROCESSING。把它当成结束会停掉轮询，页面停在「飞书登录未完成」。
    if (phase === 'pending' || phase === 'processing') {
      feishuStatusText.value = phase === 'processing' ? '正在完成登录…' : '等待飞书确认'
      return
    }
    clearPollTimer()
    if (phase === 'success') {
      feishuStatusText.value = '登录成功'
      feishuState = ''
      await finishLogin()
      return
    }
    feishuStatusText.value = result.message || statusText(result.status)
  } catch (error) {
    // 瞬时网络错误不应永久停止轮询；连续失败达到阈值才停止并提示
    feishuPollFailures += 1
    if (feishuPollFailures >= 5) {
      clearPollTimer()
      feishuStatusText.value = '登录状态获取失败'
      showError(error, '飞书登录状态获取失败')
    }
  } finally {
    polling = false
  }
}

async function pollFeishuResult(state: string) {
  // Wait for the server-side callback to complete, then poll for result
  pollCancelled = false
  await new Promise(resolve => setTimeout(resolve, 1500))
  if (pollCancelled) return
  let attempts = 0
  const maxAttempts = 30
  while (attempts < maxAttempts) {
    if (pollCancelled) return
    attempts++
    try {
      const result = isEcpProvider()
        ? await authStore.pollEcpFeishuLogin(state)
        : await authStore.pollFeishuLogin(state)
      if (pollCancelled) return
      if (result.status === 'SUCCESS') {
        feishuStatusText.value = '登录成功'
        await finishLogin()
        return
      }
      if (result.status === 'FAILED' || result.status === 'EXPIRED') {
        feishuStatusText.value = result.message || statusText(result.status)
        showError(new Error(feishuStatusText.value), '飞书登录失败')
        backToPasswordLogin()
        return
      }
    } catch {
      // continue polling
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  feishuStatusText.value = '登录超时'
  backToPasswordLogin()
}

function backToPasswordLogin() {
  pollCancelled = true
  clearPopupWatch()
  clearPollTimer()
  mode.value = 'password'
  feishuState = ''
  feishuStatusText.value = ''
}

function clearPollTimer() {
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
  polling = false
}

function statusText(status: string) {
  if (status === 'EXPIRED') return '二维码已过期'
  if (status === 'FAILED') return '飞书登录失败'
  return '飞书登录未完成'
}

function showError(error: unknown, fallback: string) {
  if (toApiError(error)?.toastShown) return
  ElMessage.error(error instanceof Error ? error.message : fallback)
}

onBeforeUnmount(() => {
  pollCancelled = true
  clearPopupWatch()
  clearPollTimer()
})
</script>

<style scoped>
.login-page {
  position: relative;
  display: flex;
  justify-content: center;
  align-items: center;
  min-height: 100vh;
  min-height: 100dvh;
  background: var(--aw-canvas-parchment);
  padding: 16px;
  box-sizing: border-box;
}

[data-theme="dark"] .login-page {
  background: var(--aw-canvas);
}

/* Electron 红绿灯避让 + 可拖拽顶栏；Web/安卓为透明占位 */
.login-topbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--aw-nav-height);
  -webkit-app-region: drag;
}

.login-theme-toggle {
  position: absolute;
  top: 6px;
  right: 12px;
  z-index: 10;
  -webkit-app-region: no-drag;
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
}

.theme-toggle:hover {
  color: var(--aw-nav-text);
  background: rgba(0, 0, 0, 0.06);
}

[data-theme="dark"] .theme-toggle:hover {
  background: rgba(255, 255, 255, 0.08);
}

.login-card {
  width: 380px;
  max-width: 100%;
  padding: 36px 32px 28px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-border);
  border-radius: var(--aw-radius-lg);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.06);
  box-sizing: border-box;
}

[data-theme="dark"] .login-card {
  box-shadow: none;
}

.login-header {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  margin-bottom: 28px;
}

.login-logo-img {
  width: 64px;
  height: 64px;
  object-fit: contain;
  border-radius: var(--aw-radius-lg);
}

.login-title {
  margin: 0;
  font-family: var(--aw-font-display);
  font-size: var(--aw-text-tagline);
  font-weight: 600;
  color: var(--aw-ink);
}

.login-form :deep(.el-input__wrapper) {
  border-radius: var(--aw-radius-pill);
  padding: 0 16px;
  min-height: 44px;
  background: var(--aw-canvas-parchment);
  box-shadow: 0 0 0 1px var(--aw-border) inset;
}

[data-theme="dark"] .login-form :deep(.el-input__wrapper) {
  background: var(--aw-canvas);
}

.login-form :deep(.el-input__wrapper.is-focus) {
  box-shadow: 0 0 0 1px var(--aw-primary) inset;
}

.login-form :deep(.el-form-item) {
  margin-bottom: 14px;
}

.remember-item {
  margin-bottom: 12px !important;
}

.submit-item {
  margin-bottom: 0 !important;
}

.feishu-actions-item {
  margin-bottom: 0 !important;
}

.login-or {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 16px 0 14px;
  color: var(--aw-muted);
  font-size: var(--aw-text-fine);
  line-height: 1;
}

.login-or::before,
.login-or::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--aw-divider);
}

.feishu-actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}

/* 登录页按钮统一成 44px 胶囊。密码是唯一实心主按钮，飞书是线框次按钮。 */
.login-btn,
.feishu-brand-btn {
  width: 100%;
  height: 44px;
  margin: 0;
  padding: 0 18px;
  border-radius: var(--aw-radius-pill) !important;
  font-size: var(--aw-text-caption);
  font-weight: 500;
  letter-spacing: var(--aw-tracking);
}

.login-btn:active,
.feishu-brand-btn:active {
  transform: none;
}

.login-btn {
  border: none !important;
  background: var(--aw-primary) !important;
  color: var(--aw-on-primary) !important;
}

.login-btn:hover,
.login-btn:focus {
  background: var(--aw-primary-focus) !important;
  color: var(--aw-on-primary) !important;
}

.feishu-brand-btn {
  border: 1px solid var(--aw-border) !important;
  background: var(--aw-surface) !important;
  color: var(--aw-ink) !important;
}

.feishu-brand-btn:hover,
.feishu-brand-btn:focus {
  border-color: var(--aw-ink-muted-40) !important;
  background: var(--aw-canvas-parchment) !important;
  color: var(--aw-ink) !important;
}

[data-theme="dark"] .feishu-brand-btn {
  background: var(--aw-canvas) !important;
}

[data-theme="dark"] .feishu-brand-btn:hover,
[data-theme="dark"] .feishu-brand-btn:focus {
  background: var(--aw-surface-hover) !important;
}

.login-btn:focus-visible,
.feishu-brand-btn:focus-visible {
  outline: 2px solid var(--aw-primary);
  outline-offset: 2px;
}

.feishu-brand-btn :deep(> span) {
  display: inline-flex;
  align-items: center;
}

.feishu-mark {
  width: 18px;
  height: 18px;
  margin-right: 8px;
  display: block;
  flex: none;
}

.feishu-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
}

.feishu-icon {
  color: var(--aw-muted);
}

.feishu-status {
  min-height: 22px;
  margin: 0;
  color: var(--aw-muted);
  font-size: var(--aw-text-caption);
  line-height: 22px;
  text-align: center;
}

.password-entry {
  padding: 0;
}

.login-server-entry {
  margin-top: 4px;
  text-align: center;
}

.login-closed {
  margin: 0;
  color: var(--aw-muted);
  font-size: var(--aw-text-caption);
  line-height: 22px;
  text-align: center;
}
</style>
