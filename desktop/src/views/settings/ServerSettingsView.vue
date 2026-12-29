<template>
  <div class="server-page">
    <div v-if="!embedded" class="page-header">
      <h1 class="page-title">服务器</h1>
      <p class="page-desc">{{ pageDesc }}</p>
    </div>

    <!-- 安卓 -->
    <div v-if="isAndroid" class="info-card">
      <div class="info-row">
        <span class="info-label">当前站点</span>
        <span class="info-value mono">{{ browserOrigin }}</span>
      </div>
      <template v-if="androidPlugin">
        <div class="info-row">
          <span class="info-label">允许 HTTP</span>
          <span class="info-value">{{ androidInfo?.allowHttp ? '是' : '否' }}</span>
        </div>
        <div v-if="androidInfo?.shellVersionName" class="info-row">
          <span class="info-label">壳版本</span>
          <span class="info-value">{{ androidInfo.shellVersionName }}（{{ androidInfo.shellVersionCode ?? '—' }}）</span>
        </div>
        <div class="card-actions">
          <button type="button" class="action-btn is-primary" :class="{ 'is-loading': androidOpening }" :disabled="androidOpening" @click="openAndroidPicker">
            打开服务器设置
          </button>
        </div>
        <p class="field-hint">切换会重新加载目标站点；登录态、草稿和偏好按站点隔离。</p>
        <div v-if="androidMessage" class="status-msg" :class="androidMessageType">{{ androidMessage }}</div>
      </template>
      <div v-else class="warn-banner">当前安卓壳版本不支持切换服务器，请升级 App。</div>
    </div>

    <!-- 浏览器访问 -->
    <div v-else-if="!isElectron" class="info-card">
      <p class="info-text">当前为浏览器访问，服务器地址由部署环境决定，无需在此配置。</p>
      <div class="info-row">
        <span class="info-label">当前站点</span>
        <span class="info-value mono">{{ browserOrigin }}</span>
      </div>
    </div>

    <!-- Electron -->
    <template v-else>
      <!-- 连接状态卡 -->
      <div class="status-card" :class="statusState">
        <div class="status-dot-col">
          <span class="status-dot" />
        </div>
        <div class="status-body">
          <div class="status-line">
            <span class="status-label">{{ statusLabel }}</span>
            <span class="status-url">{{ form.serverBaseUrl || '—' }}</span>
          </div>
          <div v-if="statusDetail" class="status-detail">{{ statusDetail }}</div>
        </div>
        <button type="button" class="action-btn is-sm" :class="{ 'is-loading': checkingCurrent }" :disabled="checkingCurrent" @click="probeCurrent">
          重新检测
        </button>
      </div>

      <div v-if="envOverride" class="warn-banner">
        当前客户端通过环境变量 <code>MAO_DESKTOP_SERVER_URL</code> 锁定服务器，界面不可修改。
      </div>

      <!-- 历史服务器 -->
      <div v-if="history.length" class="history-section">
        <div class="section-label">连接过的服务器</div>
        <div class="history-list">
          <div
            v-for="entry in history"
            :key="entry.serverBaseUrl"
            class="history-card"
            :class="{ 'is-current': isCurrent(entry) }"
          >
            <div class="history-avatar" :style="{ background: avatarColor(entry.serverBaseUrl) }">
              {{ hostOf(entry.serverBaseUrl).charAt(0).toUpperCase() }}
            </div>
            <div class="history-info">
              <div class="history-host">
                <span class="host-name">{{ hostOf(entry.serverBaseUrl) }}</span>
                <span v-if="entry.allowHttp" class="badge-http">HTTP</span>
                <span v-if="isCurrent(entry)" class="badge-current">当前</span>
              </div>
              <div class="history-sub" :title="entry.serverBaseUrl">
                {{ entry.serverBaseUrl }}{{ entry.lastConnectedAt ? ` · ${formatRelative(entry.lastConnectedAt)}` : '' }}
              </div>
            </div>
            <div v-if="!isCurrent(entry)" class="history-actions">
              <button
                type="button"
                class="row-action-btn"
                :class="{ 'is-loading': switchingUrl === entry.serverBaseUrl }"
                :disabled="envOverride || switchingUrl === entry.serverBaseUrl"
                @click="switchTo(entry)"
              >切换</button>
              <button
                type="button"
                class="row-action-btn is-danger"
                :disabled="envOverride"
                @click="removeEntry(entry)"
              >删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 配置表单 -->
      <div class="form-card">
        <div class="form-field">
          <label class="field-label">服务器地址</label>
          <el-input v-model="form.serverBaseUrl" placeholder="https://mao.example.com" :disabled="loading || envOverride" />
          <p class="field-hint">支持站点根 / /api / /api/v1，保存时自动归一化。</p>
        </div>
        <div class="form-field">
          <label class="field-label">自动更新源</label>
          <el-select v-model="form.updateFeedMode" style="width: 100%" :disabled="loading || envOverride">
            <el-option label="跟随当前服务器" value="follow-site" />
            <el-option label="使用安装包内置地址" value="package-default" />
            <el-option label="关闭自动更新" value="disabled" />
          </el-select>
        </div>
        <div class="form-field">
          <el-checkbox v-model="form.allowHttp" :disabled="loading || envOverride">
            允许 HTTP（仅内网，有安全风险）
          </el-checkbox>
        </div>
        <div class="card-actions">
          <button type="button" class="action-btn" :class="{ 'is-loading': probing }" :disabled="probing" @click="probeOnly">
            检测连通性
          </button>
          <button type="button" class="action-btn is-primary" :class="{ 'is-loading': saving }" :disabled="envOverride || saving" @click="save">
            保存并切换
          </button>
        </div>
        <div v-if="message" class="status-msg" :class="messageType">{{ message }}</div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'

withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
import { ElMessage, ElMessageBox } from 'element-plus'
import { isElectronClient } from '../../utils/platform'
import { isAndroidCapacitor } from '../../utils/capacitor'
import { getAndroidServerConfigPlugin, type AndroidServerInfo } from '../../utils/android-server-config'

type ServerUpdateFeedMode = 'follow-site' | 'package-default' | 'disabled'
type ProbeState = 'unconfigured' | 'checking' | 'ok' | 'error' | 'unknown'

const isElectron = isElectronClient()
const isAndroid = isAndroidCapacitor()
const androidPlugin = getAndroidServerConfigPlugin()
const browserOrigin = typeof window !== 'undefined' ? window.location.origin : ''
const pageDesc = computed(() =>
  isAndroid
    ? '查看当前 App 连接的 Mao 站点。切换会重新加载目标站点；登录态、草稿和偏好按站点隔离。'
    : '查看当前桌面客户端连接的 Mao 站点。切换会重新加载对应站点；该站曾在本机登录且登录仍有效时直接进入。'
)

const androidInfo = ref<AndroidServerInfo | null>(null)
const androidOpening = ref(false)
const androidMessage = ref('')
const androidMessageType = ref<'ok' | 'error'>('ok')

const loading = ref(false)
const saving = ref(false)
const probing = ref(false)
const checkingCurrent = ref(false)
const envOverride = ref(false)
const message = ref('')
const messageType = ref<'ok' | 'error'>('ok')
const currentHostKey = ref('')
const appVersion = ref('')
const updateFeedLabel = ref('')
const configured = ref(false)
const probeState = ref<ProbeState>('unknown')
const probeDetail = ref('')
const history = ref<ServerConfigHistoryEntry[]>([])
const switchingUrl = ref('')

const form = reactive({
  serverBaseUrl: '',
  updateFeedMode: 'follow-site' as ServerUpdateFeedMode,
  allowHttp: false,
})

const AVATAR_PALETTE = ['#0066cc', '#6c5ce7', '#0097a7', '#2e7d32', '#b26a00', '#c62828', '#5c6bc0']

function hostOf(url: string): string {
  try { return new URL(url).hostname || url } catch { return url }
}

function hostKeyOf(url: string): string {
  try {
    const p = new URL(url)
    const host = p.hostname || 'default'
    return p.port ? `${host}_${p.port}` : host
  } catch { return 'default' }
}

function avatarColor(url: string): string {
  const host = hostOf(url)
  return AVATAR_PALETTE[(host.charCodeAt(0) || 0) % AVATAR_PALETTE.length]
}

function formatRelative(iso: string | null): string {
  if (!iso) return ''
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return ''
  const diff = Date.now() - then
  if (diff < 0) return ''
  const min = 60000
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = new Date(then)
  if (diff < min) return '刚刚'
  if (diff < 60 * min) return `${Math.floor(diff / min)} 分钟前`
  if (diff < 24 * 60 * min) return `${Math.floor(diff / (60 * min))} 小时前`
  if (diff < 7 * 24 * 60 * min) return `${Math.floor(diff / (24 * 60 * min))} 天前`
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  if (then >= dayStart.getTime() - 24 * 60 * 60 * min) return `昨天 ${hhmm}`
  if (d.getFullYear() === new Date().getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const statusState = computed<ProbeState>(() => {
  if (!configured.value) return 'unconfigured'
  return probeState.value
})

const statusLabel = computed(() => {
  switch (statusState.value) {
    case 'unconfigured': return '尚未配置服务器'
    case 'checking': return '正在检测…'
    case 'ok': return '已连接'
    case 'error': return '无法连接'
    default: return '未检测'
  }
})

const metaText = computed(() => {
  const parts: string[] = []
  if (appVersion.value) parts.push(`壳版本 ${appVersion.value}`)
  if (currentHostKey.value) parts.push(`命名空间 ${currentHostKey.value}`)
  if (updateFeedLabel.value) parts.push(`更新源 ${updateFeedLabel.value}`)
  return parts.join(' · ')
})

const statusDetail = computed(() =>
  [probeDetail.value, metaText.value].filter(Boolean).join(' · ')
)

function isCurrent(entry: ServerConfigHistoryEntry): boolean {
  return hostKeyOf(entry.serverBaseUrl) === currentHostKey.value
}

function setMessage(text: string, type: 'ok' | 'error' = 'ok') {
  message.value = text
  messageType.value = type
}

async function loadAndroid() {
  if (!androidPlugin) return
  try { androidInfo.value = await androidPlugin.get() }
  catch (e) { androidMessageType.value = 'error'; androidMessage.value = (e as Error)?.message || '读取安卓服务器配置失败' }
}

async function openAndroidPicker() {
  if (!androidPlugin || androidOpening.value) return
  androidOpening.value = true; androidMessage.value = ''
  try { await androidPlugin.openPicker() }
  catch (e) { androidMessageType.value = 'error'; androidMessage.value = (e as Error)?.message || '打开服务器设置失败' }
  finally { androidOpening.value = false }
}

async function load() {
  if (!isElectron || !window.electronAPI?.serverConfig) return
  loading.value = true
  try {
    const info = await window.electronAPI.serverConfig.get()
    form.serverBaseUrl = info.serverBaseUrl || ''
    form.updateFeedMode = info.updateFeedMode || 'follow-site'
    form.allowHttp = !!info.allowHttp
    envOverride.value = !!info.envOverride
    configured.value = !!info.configured
    currentHostKey.value = info.hostKey || hostKeyOf(info.serverBaseUrl || '')
    appVersion.value = info.appVersion || ''
    updateFeedLabel.value = info.updateFeed?.url || info.updateFeed?.mode || ''
    history.value = Array.isArray(info.history) ? info.history : []
    setMessage('')
    if (configured.value) void probeCurrent()
  } catch (e) {
    setMessage((e as Error)?.message || '读取服务器配置失败', 'error')
  } finally { loading.value = false }
}

async function probeCurrent() {
  if (!window.electronAPI?.serverConfig || !form.serverBaseUrl) return
  checkingCurrent.value = true; probeState.value = 'checking'
  try {
    const result = await window.electronAPI.serverConfig.probe(form.serverBaseUrl, { allowHttp: form.allowHttp })
    if (result.ok) { probeState.value = 'ok'; probeDetail.value = result.detail || '站点可达' }
    else { probeState.value = 'error'; probeDetail.value = result.error || '检测失败' }
  } catch (e) {
    probeState.value = 'error'; probeDetail.value = (e as Error)?.message || '检测失败'
  } finally { checkingCurrent.value = false }
}

async function probeOnly() {
  if (!window.electronAPI?.serverConfig) return
  probing.value = true; setMessage('正在检测…')
  try {
    const result = await window.electronAPI.serverConfig.probe(form.serverBaseUrl, { allowHttp: form.allowHttp })
    if (result.ok) setMessage(`检测通过：${result.baseUrl}${result.detail ? `（${result.detail}）` : ''}`, 'ok')
    else setMessage(result.error || '检测失败', 'error')
  } catch (e) { setMessage((e as Error)?.message || '检测失败', 'error') }
  finally { probing.value = false }
}

async function switchTo(entry: ServerConfigHistoryEntry) {
  if (!window.electronAPI?.serverConfig) return
  const target = entry.serverBaseUrl
  switchingUrl.value = target; setMessage('正在检测…')
  try {
    const probe = await window.electronAPI.serverConfig.probe(target, { allowHttp: entry.allowHttp })
    if (!probe.ok) { setMessage(probe.error || '服务器检测失败', 'error'); return }
    if (hostKeyOf(target) !== currentHostKey.value) {
      try {
        await ElMessageBox.confirm(
          `将切换到 ${target}。将重新加载该站点；若此服务器曾在本机登录且登录仍有效，将直接进入。LOCAL 任务数据按服务器隔离。确认继续？`,
          '切换服务器', { type: 'warning', confirmButtonText: '切换', cancelButtonText: '取消' }
        )
      } catch { setMessage(''); return }
    }
    setMessage('正在切换…')
    const result = await window.electronAPI.serverConfig.set({ serverBaseUrl: target, allowHttp: entry.allowHttp })
    if (result?.ok) { ElMessage.success(`已切换到 ${result.serverBaseUrl}`); setMessage(`已切换到 ${result.serverBaseUrl}`, 'ok') }
    else setMessage(result?.error || '切换失败', 'error')
  } catch (e) { setMessage((e as Error)?.message || '切换失败', 'error') }
  finally { switchingUrl.value = '' }
}

async function removeEntry(entry: ServerConfigHistoryEntry) {
  if (!window.electronAPI?.serverConfig) return
  try {
    await ElMessageBox.confirm(
      `从历史记录中移除 ${entry.serverBaseUrl}？不影响当前正在连接的站点。若没有其他地址属于同一服务器，本机保存的该站登录会一并清除。`,
      '删除历史地址', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch { return }
  try {
    const result = await window.electronAPI.serverConfig.removeHistory(entry.serverBaseUrl)
    if (result?.ok) {
      history.value = Array.isArray(result.history)
        ? result.history
        : history.value.filter((e) => e.serverBaseUrl !== entry.serverBaseUrl)
      if (result.authCleared) setMessage('已从历史中删除，本机保存的该站登录已清除', 'ok')
    } else setMessage(result?.error || '删除失败', 'error')
  } catch (e) { setMessage((e as Error)?.message || '删除失败', 'error') }
}

async function save() {
  if (!window.electronAPI?.serverConfig) return
  const target = form.serverBaseUrl.trim()
  if (!target) { setMessage('请填写服务器地址', 'error'); return }
  try {
    await ElMessageBox.confirm(
      '切换服务器将重新加载对应站点。若该服务器曾在本机登录且登录仍有效，将直接进入。LOCAL 任务数据按服务器隔离。确认继续？',
      '切换服务器', { type: 'warning', confirmButtonText: '切换', cancelButtonText: '取消' }
    )
  } catch { return }
  saving.value = true; setMessage('正在切换…')
  try {
    const result = await window.electronAPI.serverConfig.set({
      serverBaseUrl: target, updateFeedMode: form.updateFeedMode, allowHttp: form.allowHttp,
    })
    if (result?.ok) { ElMessage.success(`已切换到 ${result.serverBaseUrl}`); setMessage(`已切换到 ${result.serverBaseUrl}`, 'ok') }
    else setMessage(result?.error || '切换失败', 'error')
  } catch (e) { setMessage((e as Error)?.message || '切换失败', 'error') }
  finally { saving.value = false }
}

onMounted(() => { isAndroid ? void loadAndroid() : void load() })
</script>

<style scoped>
.server-page {
  max-width: 560px;
}

/* ── 页头（独立访问时） ── */
.page-header { margin-bottom: 20px; }
.page-title { margin: 0 0 6px; color: var(--aw-ink); font-size: 20px; font-weight: 600; }
.page-desc  { margin: 0; color: var(--aw-ink-muted); font-size: 13px; line-height: 1.5; }

/* ── 通用信息卡（安卓/浏览器） ── */
.info-card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 16px 18px;
  margin-bottom: 16px;
}

.info-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 13px;
  line-height: 1.6;
}
.info-label { color: var(--aw-ink-muted); flex-shrink: 0; }
.info-value  { color: var(--aw-ink); }
.info-text   { margin: 0 0 10px; color: var(--aw-ink-muted); font-size: 13px; line-height: 1.5; }
.mono        { font-family: var(--aw-font-mono, monospace); font-size: 12px; }

/* ── 警告 banner ── */
.warn-banner {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: var(--aw-radius-sm);
  background: var(--panel-amber-soft);
  border: 1px solid color-mix(in srgb, var(--panel-amber) 35%, transparent);
  color: var(--panel-amber);
  font-size: 12px;
  line-height: 1.5;
}

/* ── 连接状态卡 ── */
.status-card {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-card, 0 1px 3px rgba(0,0,0,.06));
  margin-bottom: 14px;
  overflow: hidden;
}

/* 左侧竖条 —— 颜色跟随连接状态 */
.status-card::before {
  content: '';
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 3px;
  border-radius: var(--aw-radius-md) 0 0 var(--aw-radius-md);
  background: var(--aw-ink-muted);
}
.status-card.ok::before      { background: var(--panel-green); }
.status-card.error::before   { background: var(--panel-red); }
.status-card.checking::before{ background: var(--panel-amber); }

.status-dot-col {
  display: flex;
  align-items: center;
  padding-top: 3px;
}

.status-dot {
  width: 8px; height: 8px;
  border-radius: 50%;
  background: var(--aw-ink-muted);
  flex-shrink: 0;
}
.status-card.ok .status-dot      { background: var(--panel-green); }
.status-card.error .status-dot   { background: var(--panel-red); }
.status-card.checking .status-dot {
  background: var(--panel-amber);
  animation: dot-pulse 1.2s ease-in-out infinite;
}

@keyframes dot-pulse { 50% { opacity: 0.3; } }

.status-body {
  flex: 1;
  min-width: 0;
}

.status-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

.status-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
}

.status-url {
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
  word-break: break-all;
}

.status-detail {
  margin-top: 3px;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
  word-break: break-all;
}

/* ── 历史服务器 ── */
.history-section {
  margin-bottom: 16px;
}

.section-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  margin-bottom: 8px;
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.history-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-card, 0 1px 3px rgba(0,0,0,.06));
  overflow: hidden;
  transition: border-color 0.15s;
}

.history-card::before {
  content: '';
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 3px;
  background: var(--aw-divider);
  border-radius: var(--aw-radius-md) 0 0 var(--aw-radius-md);
}

.history-card.is-current::before {
  background: var(--aw-primary);
  opacity: 0.8;
}

.history-card:hover { border-color: var(--aw-divider); }

.history-avatar {
  flex-shrink: 0;
  width: 30px; height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  color: #fff;
}

.history-info {
  flex: 1;
  min-width: 0;
}

.history-host {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  min-width: 0;
  margin-bottom: 2px;
}

.host-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge-http {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
  border-radius: 4px;
  padding: 0 4px;
  line-height: 16px;
}

.badge-current {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--aw-primary);
  border: 1px solid rgba(var(--aw-accent-rgb), 0.4);
  border-radius: 999px;
  padding: 1px 8px;
}

.history-sub {
  font-size: 12px;
  color: var(--aw-ink-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}

/* ── 配置表单卡 ── */
.form-card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 16px 18px;
  margin-bottom: 16px;
}

.form-field {
  margin-bottom: 14px;
}

.form-field:last-child { margin-bottom: 0; }

.field-label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
  margin-bottom: 6px;
}

.field-hint {
  margin-top: 6px;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.45;
}

.card-actions {
  display: flex;
  gap: 8px;
  margin-top: 16px;
  flex-wrap: wrap;
}

/* ── 通用按钮 ── */
.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: var(--aw-btn-height, 30px);
  padding: 0 14px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink);
  font-size: var(--aw-text-fine, 13px);
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.action-btn:hover:not(:disabled) {
  background: var(--aw-surface-hover);
  border-color: var(--aw-divider);
}
.action-btn.is-primary {
  background: var(--aw-primary);
  border-color: var(--aw-primary);
  color: #fff;
}
.action-btn.is-primary:hover:not(:disabled) {
  opacity: 0.85;
  background: var(--aw-primary);
}
.action-btn.is-sm {
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  flex-shrink: 0;
}
.action-btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* ── 历史行操作按钮 ── */
.row-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: color 0.15s, background 0.15s, border-color 0.15s;
  white-space: nowrap;
}
.row-action-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
  border-color: var(--aw-divider);
}
.row-action-btn.is-danger:hover:not(:disabled) {
  color: var(--aw-danger, #c62828);
  border-color: rgba(198, 40, 40, 0.3);
  background: rgba(198, 40, 40, 0.06);
}
.row-action-btn:disabled { opacity: 0.45; cursor: not-allowed; }

/* ── 状态消息 ── */
.status-msg {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.45;
}
.status-msg.ok    { color: var(--aw-primary); }
.status-msg.error { color: var(--aw-danger, #c62828); }
</style>
