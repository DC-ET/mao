<template>
  <div class="devices-page">
    <div class="page-header">
      <h1 class="page-title">设备</h1>
      <p class="page-desc">查看已登记的本地执行端，以及当前在线的其他客户端。</p>
    </div>

    <section class="devices-card">
      <h2 class="section-title">本地设备</h2>
      <p v-if="loading" class="empty">正在加载…</p>
      <p v-else-if="localDevices.length === 0" class="empty">还没有已登记的本地设备。打开桌面客户端或 mao-agent 后会出现在这里。</p>
      <ul v-else class="device-list">
        <li v-for="device in localDevices" :key="device.deviceId" class="device-row">
          <div class="device-main">
            <div class="device-name">
              {{ device.deviceName }}
              <span v-if="device.current" class="tag">当前设备</span>
              <span class="tag" :class="device.online ? 'on' : 'off'">{{ device.online ? '在线' : '离线' }}</span>
            </div>
            <div class="device-meta">
              {{ device.platform }} · {{ LOCAL_DEVICE_CLIENT_LABELS[device.lastClientType] }}
              · 版本 {{ device.clientVersion || '—' }}
              · 最后在线 {{ device.lastSeenAt }}
            </div>
            <div v-if="!device.defaultWorkspace" class="device-warn">默认目录不可用，需升级或检查本机目录权限</div>
            <div v-if="device.online && !device.canCreateLocal" class="device-warn">
              当前是交互式 mao-agent，远程新建请打开桌面客户端或运行 mao-agent local --serve
            </div>
          </div>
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
        </li>
      </ul>
    </section>

    <section class="devices-card">
      <h2 class="section-title">其他在线端</h2>
      <p v-if="onlineClients.length === 0" class="empty">当前没有其他端在线</p>
      <ul v-else class="device-list">
        <li v-for="(client, index) in onlineClients" :key="`${client.clientType}-${client.connectedAt}-${index}`" class="device-row">
          <div class="device-main">
            <div class="device-name">{{ ONLINE_CLIENT_LABELS[client.clientType] }}</div>
            <div class="device-meta">
              版本 {{ client.clientVersion || '—' }} · 已连接 {{ formatDuration(client.connectedAt) }}
            </div>
          </div>
        </li>
      </ul>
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

function formatDuration(connectedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时`
}

async function removeDevice(device: MyLocalDeviceVo) {
  try {
    await ElMessageBox.confirm(`确定从清单中移除「${device.deviceName}」？已绑定该设备的本地任务不会被改动。`, '移除设备', {
      type: 'warning',
      confirmButtonText: '移除',
      cancelButtonText: '取消',
    })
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
.devices-page { padding: 24px 28px; }
.page-title { margin: 0 0 8px; font-size: 20px; }
.page-desc { margin: 0 0 20px; color: var(--aw-ink-muted, #888); }
.devices-card { margin-bottom: 20px; padding: 16px; border: 1px solid var(--aw-divider-soft, #eee); border-radius: 12px; }
.section-title { margin: 0 0 12px; font-size: 15px; }
.empty { color: var(--aw-ink-muted, #888); }
.device-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.device-row { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
.device-name { font-weight: 600; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.device-meta, .device-warn { font-size: 12px; color: var(--aw-ink-muted, #888); margin-top: 4px; }
.device-warn { color: #b45309; }
.tag { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--aw-surface-pearl); }
.tag.on { color: #047857; }
.tag.off { color: #6b7280; }
.remove-btn { border: 1px solid var(--aw-divider-soft, #ddd); background: transparent; border-radius: 8px; padding: 4px 10px; cursor: pointer; }
</style>
