<template>
  <div class="devices-page">
    <div class="page-header">
      <h1 class="page-title">我的设备</h1>
      <p class="page-desc">已登记的本地执行端与当前在线的客户端。</p>
    </div>

    <!-- 本地设备 -->
    <section class="devices-section">
      <div class="section-header">
        <span class="section-label">本地设备</span>
        <span v-if="!loading" class="section-count">{{ localDevices.length }}</span>
      </div>

      <div v-if="loading" class="skeleton-grid">
        <div v-for="i in 2" :key="i" class="skeleton-card"></div>
      </div>

      <p v-else-if="localDevices.length === 0" class="empty-hint">
        还没有已登记的本地设备。打开桌面客户端或运行 mao-agent 后会出现在这里。
      </p>

      <div v-else class="device-grid">
        <div
          v-for="device in localDevices"
          :key="device.deviceId"
          class="device-card"
          :class="{ current: device.current, online: device.online, offline: !device.online }"
        >
          <!-- 卡片顶部：图标 + 状态指示（点 + 文字紧靠） -->
          <div class="card-top">
            <div class="device-icon" :class="device.lastClientType">
              <svg v-if="device.lastClientType === 'electron'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="3" width="20" height="14" rx="2"/>
                <path d="M8 21h8M12 17v4"/>
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="4 17 10 11 4 5"/>
                <line x1="12" y1="19" x2="20" y2="19"/>
              </svg>
            </div>
            <div class="status-badge" :class="device.online ? 'status-online' : 'status-offline'">
              <span class="status-dot-sm"></span>
              {{ device.online ? '在线' : '离线' }}
            </div>
          </div>

          <!-- 设备名 + 徽章 -->
          <div class="card-name">
            {{ device.deviceName }}
            <span v-if="device.current" class="badge badge-current">当前</span>
          </div>

          <!-- 元信息 -->
          <div class="card-meta">
            <span class="meta-item">{{ platformLabel(device.platform) }}</span>
            <span class="meta-sep">·</span>
            <span class="meta-item">{{ LOCAL_DEVICE_CLIENT_LABELS[device.lastClientType] }}</span>
            <template v-if="device.clientVersion">
              <span class="meta-sep">·</span>
              <span class="meta-item">v{{ device.clientVersion }}</span>
            </template>
          </div>

          <!-- 工作区路径 -->
          <div v-if="device.defaultWorkspace" class="card-workspace" :title="device.defaultWorkspace">
            <svg class="ws-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2 4.5A1.5 1.5 0 013.5 3h3l1.5 1.5h4A1.5 1.5 0 0113.5 6v5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11V4.5z"/>
            </svg>
            <span class="ws-path">{{ shortenPath(device.defaultWorkspace) }}</span>
          </div>

          <!-- 最后在线（离线时才显示） -->
          <div v-if="!device.online" class="card-lastseen">
            最后在线 {{ device.lastSeenAt }}
          </div>

          <!-- 设备 ID -->
          <div class="card-deviceid">
            <span class="deviceid-label" :title="device.deviceId">{{ device.deviceId }}</span>
            <button
              type="button"
              class="copy-btn"
              :aria-label="`复制设备 ID`"
              title="复制设备 ID"
              @click="copyDeviceId(device.deviceId)"
            >
              <svg v-if="copiedId !== device.deviceId" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <rect x="5" y="5" width="8" height="9" rx="1.2"/>
                <path d="M3 11V3.5A1.5 1.5 0 014.5 2H10"/>
              </svg>
              <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 8.5 6.5 12 13 5"/>
              </svg>
            </button>
          </div>

          <!-- 警告 -->
          <div v-if="!device.defaultWorkspace" class="card-warn">
            <svg viewBox="0 0 16 16" fill="currentColor" class="warn-icon"><path d="M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM0 8a8 8 0 1116 0A8 8 0 010 8zm7-3a1 1 0 112 0v3a1 1 0 11-2 0V5zm1 6a1 1 0 100-2 1 1 0 000 2z"/></svg>
            默认目录不可用，需升级或检查权限
          </div>
          <div v-if="device.online && !device.canCreateLocal" class="card-warn">
            <svg viewBox="0 0 16 16" fill="currentColor" class="warn-icon"><path d="M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM0 8a8 8 0 1116 0A8 8 0 010 8zm7-3a1 1 0 112 0v3a1 1 0 11-2 0V5zm1 6a1 1 0 100-2 1 1 0 000 2z"/></svg>
            交互式 agent，远程新建需 mao-agent local --serve
          </div>

          <!-- 移除按钮 -->
          <button
            v-if="device.removable"
            type="button"
            class="remove-btn"
            :aria-label="`移除设备 ${device.deviceName}`"
            :title="`移除设备 ${device.deviceName}`"
            @click="removeDevice(device)"
          >
            移除
          </button>
        </div>
      </div>
    </section>

    <!-- 其他在线端 -->
    <section class="devices-section">
      <div class="section-header">
        <span class="section-label">其他在线端</span>
        <span v-if="onlineClients.length > 0" class="section-count">{{ onlineClients.length }}</span>
      </div>

      <p v-if="onlineClients.length === 0" class="empty-hint">当前没有其他端在线</p>

      <div v-else class="online-list">
        <div
          v-for="(client, index) in onlineClients"
          :key="`${client.clientType}-${client.connectedAt}-${index}`"
          class="online-row"
        >
          <div class="online-dot"></div>
          <span class="online-label">{{ ONLINE_CLIENT_LABELS[client.clientType] }}</span>
          <span v-if="client.clientVersion" class="online-version">v{{ client.clientVersion }}</span>
          <span class="online-duration">已连接 {{ formatDuration(client.connectedAt) }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { api } from '../../api'
import { useSessionStore } from '../../stores/session'
import { getLocalDeviceId } from '../../utils/device-info'
import { LOCAL_DEVICE_CLIENT_LABELS, ONLINE_CLIENT_LABELS } from '../../utils/deviceLabels'
import type { MyLocalDeviceVo } from '@mao/contracts'

const sessionStore = useSessionStore()
const loading = ref(false)
const localDevices = computed(() => sessionStore.myDevices.localDevices)
const onlineClients = computed(() => sessionStore.myDevices.onlineClients)
const copiedId = ref<string | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

async function refresh() {
  loading.value = localDevices.value.length === 0
  try {
    const deviceId = await getLocalDeviceId()
    await sessionStore.fetchMyDevices(deviceId)
  } finally {
    loading.value = false
  }
}

function platformLabel(platform: string): string {
  if (!platform) return '—'
  const p = platform.toLowerCase()
  if (p.includes('darwin') || p.includes('mac')) return 'macOS'
  if (p.includes('win')) return 'Windows'
  if (p.includes('linux')) return 'Linux'
  return platform
}

function shortenPath(p: string): string {
  if (!p) return ''
  // 把 home 目录缩为 ~
  const home = p.match(/^(\/Users\/[^/]+|\/home\/[^/]+|C:\\Users\\[^\\]+)/)
  if (home) return '~' + p.slice(home[0].length)
  return p
}

function formatDuration(connectedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时`
}

async function copyDeviceId(id: string) {
  try {
    await navigator.clipboard.writeText(id)
    copiedId.value = id
    setTimeout(() => { copiedId.value = null }, 2000)
  } catch {
    ElMessage.error('复制失败，请手动选中设备 ID')
  }
}

async function removeDevice(device: MyLocalDeviceVo) {
  try {
    await ElMessageBox.confirm(
      `确定从清单中移除「${device.deviceName}」？已绑定该设备的本地任务不会被改动。`,
      '移除设备',
      { type: 'warning', confirmButtonText: '移除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    await api.delete(`/users/me/devices/${encodeURIComponent(device.deviceId)}`)
    ElMessage.success('已移除')
    await refresh()
  } catch {
    // 业务错误由 api 拦截器提示
  }
}

onMounted(() => {
  void refresh()
  timer = setInterval(() => { void refresh() }, 10_000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})
</script>

<style scoped>
.devices-page {
  max-width: 760px;
}

.page-header {
  margin-bottom: 28px;
}

.page-title {
  margin: 0 0 6px;
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
}

.page-desc {
  margin: 0;
  font-size: 13px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
}

/* ——— Section ——— */
.devices-section {
  margin-bottom: 32px;
}

.section-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 14px;
}

.section-label {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--aw-ink-muted);
}

.section-count {
  font-size: 11px;
  font-weight: 600;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
  text-align: center;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
}

/* ——— Skeleton ——— */
.skeleton-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 14px;
}

.skeleton-card {
  height: 160px;
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-hover);
  animation: pulse 1.4s ease-in-out infinite;
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

/* ——— Device Grid ——— */
.device-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 14px;
}

.device-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 18px 18px 14px;
  border-radius: var(--aw-radius-md);
  border: 1px solid var(--aw-divider-soft);
  background: var(--aw-surface);
  transition: border-color 0.15s, box-shadow 0.15s;
}

.device-card.current {
  border-color: var(--aw-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--aw-primary) 12%, transparent);
}

.device-card.offline {
  opacity: 0.75;
}

/* ——— Card Top ——— */
.card-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 4px;
}

.device-icon {
  width: 36px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
  flex-shrink: 0;
}

.device-icon.electron {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-primary) 10%, transparent);
}

.device-icon svg {
  width: 18px;
  height: 18px;
}

.status-badge {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 999px;
  flex-shrink: 0;
}

.status-online {
  color: #15803d;
  background: color-mix(in srgb, #22c55e 14%, transparent);
}

.status-offline {
  color: var(--aw-ink-muted);
  background: var(--aw-surface-hover);
}

.status-dot-sm {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.status-online .status-dot-sm {
  background: #22c55e;
}

.status-offline .status-dot-sm {
  background: var(--aw-divider-soft);
}

/* ——— Card Body ——— */
.card-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  line-height: 1.3;
}

.badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  letter-spacing: 0.03em;
}

.badge-current {
  background: color-mix(in srgb, var(--aw-primary) 12%, transparent);
  color: var(--aw-primary);
}

.card-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  font-size: 11px;
  color: var(--aw-ink-muted);
}

.meta-sep {
  opacity: 0.4;
}

.card-workspace {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--aw-ink-muted);
  margin-top: 2px;
  overflow: hidden;
}

.ws-icon {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  opacity: 0.5;
}

.ws-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono, monospace);
  font-size: 10.5px;
}

.card-lastseen {
  font-size: 11px;
  color: var(--aw-ink-muted);
  margin-top: 2px;
}

/* ——— Device ID ——— */
.card-deviceid {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--aw-divider-soft);
  overflow: hidden;
}

.deviceid-label {
  flex: 1;
  min-width: 0;
  font-size: 10.5px;
  font-family: var(--aw-font-mono, monospace);
  color: var(--aw-ink-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.copy-btn {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}

.copy-btn:hover {
  color: var(--aw-primary);
  background: var(--aw-surface-hover);
}

.copy-btn svg {
  width: 13px;
  height: 13px;
}

/* ——— Warnings ——— */
.card-warn {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  font-size: 11px;
  color: #b45309;
  line-height: 1.4;
  margin-top: 4px;
}

.warn-icon {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  margin-top: 1px;
}

/* ——— Remove Button ——— */
.remove-btn {
  align-self: flex-start;
  margin-top: 10px;
  padding: 3px 10px;
  font-size: 12px;
  border-radius: var(--aw-radius-xs);
  border: 1px solid var(--aw-divider-soft);
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.remove-btn:hover {
  border-color: #ef4444;
  color: #ef4444;
  background: color-mix(in srgb, #ef4444 6%, transparent);
}

/* ——— Online Clients ——— */
.online-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.online-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
}

.online-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #22c55e;
  box-shadow: 0 0 0 2px color-mix(in srgb, #22c55e 20%, transparent);
  flex-shrink: 0;
}

.online-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
}

.online-version {
  font-size: 11px;
  color: var(--aw-ink-muted);
  font-family: var(--aw-font-mono, monospace);
}

.online-duration {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-left: auto;
}

/* ——— Empty ——— */
.empty-hint {
  font-size: 13px;
  color: var(--aw-ink-muted);
  padding: 20px 0;
  line-height: 1.6;
}

/* ——— Responsive ——— */
@media (max-width: 480px) {
  .device-grid {
    grid-template-columns: 1fr;
  }
}
</style>
