<template>
  <div class="ldw-picker" :class="{ 'is-mobile': isMobile }">
    <div class="ws-section-title">本地设备</div>
    <div v-if="loading" class="ldw-empty">正在加载设备…</div>
    <div v-else-if="devices.length === 0" class="ldw-empty">
      还没有已登记的本地设备。请先在电脑上打开桌面客户端或运行 mao-agent local --serve。
    </div>
    <div v-else class="ldw-device-list">
      <button
        v-for="device in devices"
        :key="device.deviceId"
        type="button"
        class="ldw-device"
        :class="{ on: device.deviceId === selectedId, disabled: !device.canCreateLocal }"
        :disabled="!device.canCreateLocal"
        :title="deviceHint(device)"
        @click="chooseDevice(device.deviceId)"
      >
        <span class="ldw-device-main">
          <DevicePlatformIcon :platform="device.platform" class="ldw-device-icon" />
          <span class="ldw-device-name">{{ device.deviceName }}</span>
        </span>
        <span class="ldw-device-meta">
          {{ device.online ? '在线' : '离线' }}
          <template v-if="device.current"> · 本机</template>
          <template v-if="!device.canCreateLocal && device.online"> · 不可远程新建</template>
        </span>
      </button>
    </div>

    <template v-if="selectedId">
      <div class="ws-section-title">工作区</div>
      <div v-if="workspaceLoading" class="ldw-empty">正在加载工作区…</div>
      <div v-else-if="workspaces.length === 0" class="ldw-empty">该设备还没有可用工作区</div>
      <button
        v-for="item in workspaces"
        :key="item.workspace"
        type="button"
        class="ldw-workspace"
        :class="{ on: sameWorkspace(modelValue, item.workspace) }"
        @click="emit('update:modelValue', item.workspace)"
      >
        <span class="ldw-workspace-name">{{ item.name }}</span>
        <span class="ldw-workspace-meta">
          {{ item.isDefault ? '默认目录' : `${item.sessionCount} 个任务` }}
        </span>
      </button>
      <LocalWorkspacePickButton
        v-if="canPickLocalDirectory"
        :is-mobile="isMobile"
        @pick="emit('pick-local-directory')"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { DeviceLocalWorkspaceVo, MyLocalDeviceVo } from '@mao/contracts'
import { useSessionStore } from '../../stores/session'
import { getLocalDeviceId } from '../../utils/device-info'
import { isElectronClient } from '../../utils/platform'
import LocalWorkspacePickButton from './LocalWorkspacePickButton.vue'
import DevicePlatformIcon from '../common/DevicePlatformIcon.vue'

const props = withDefaults(defineProps<{
  modelValue?: string
  isMobile?: boolean
}>(), {
  modelValue: '',
  isMobile: false,
})

const emit = defineEmits<{
  'update:modelValue': [workspace: string]
  'pick-local-directory': []
}>()

const sessionStore = useSessionStore()
const loading = ref(false)
const workspaceLoading = ref(false)
const currentDeviceId = ref<string | null>(null)

const devices = computed(() => sessionStore.myDevices.localDevices)
const selectedId = computed(() => sessionStore.selectedLocalDeviceId)
const workspaces = computed(() => sessionStore.deviceLocalWorkspaces)
const selectedDevice = computed(() => sessionStore.selectedLocalDevice())
const canPickLocalDirectory = computed(() =>
  isElectronClient() && selectedDevice.value?.current === true,
)

function sameWorkspace(left?: string, right?: string): boolean {
  if (!left || !right) return false
  return normalizeWorkspace(left) === normalizeWorkspace(right)
}

function normalizeWorkspace(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed.replace(/[\\/]+$/, (m) => (trimmed.startsWith('/') ? '/' : m[0] ?? ''))
  }
  return trimmed.replace(/[\\/]+$/, '')
}

function deviceHint(device: MyLocalDeviceVo): string {
  if (!device.online) return '设备离线，不能作为新建目标'
  if (!device.canCreateLocal) {
    return '当前是交互式 mao-agent，远程新建请打开桌面客户端或运行 mao-agent local --serve'
  }
  return device.deviceName
}

async function loadDevices() {
  loading.value = true
  try {
    currentDeviceId.value = await getLocalDeviceId()
    await sessionStore.fetchMyDevices(currentDeviceId.value)
    const preselected = sessionStore.selectedLocalDeviceId
    if (preselected && devices.value.some((item) => item.deviceId === preselected)) {
      await chooseDevice(preselected, true)
      return
    }
    // 未绑定设备的历史工作区：保持今天的认领口径，不假装它属于某台设备。
    if (props.modelValue) {
      sessionStore.selectLocalDevice(null)
      return
    }
    const preferred = sessionStore.canCreateLocalDevices().find((item) => item.current)
      ?? sessionStore.canCreateLocalDevices()[0]
      ?? null
    if (preferred) await chooseDevice(preferred.deviceId)
  } finally {
    loading.value = false
  }
}

/** 设备切换代次：只认最后一次点击的设备，后返回的旧设备工作区被丢弃 */
let chooseSeq = 0

async function chooseDevice(deviceId: string, preserveWorkspace = false) {
  const seq = ++chooseSeq
  sessionStore.selectLocalDevice(deviceId)
  workspaceLoading.value = true
  try {
    const items = await sessionStore.fetchDeviceLocalWorkspaces(deviceId)
    if (seq !== chooseSeq) return
    const matched = items.find((item: DeviceLocalWorkspaceVo) => sameWorkspace(item.workspace, props.modelValue))
    if (matched) {
      if (matched.workspace !== props.modelValue) emit('update:modelValue', matched.workspace)
      return
    }
    if (preserveWorkspace && props.modelValue) return
    if (props.modelValue && canPickLocalDirectory.value) return
    const fallback = items.find((item) => item.isDefault) ?? items[0]
    if (fallback) emit('update:modelValue', fallback.workspace)
    // 新设备没有可用工作区：清掉上一台设备 / 本机选目录留下的路径，避免本地路径绑到远程设备
    else if (props.modelValue) emit('update:modelValue', '')
  } finally {
    if (seq === chooseSeq) workspaceLoading.value = false
  }
}

onMounted(() => { void loadDevices() })
</script>

<style scoped>
.ldw-picker { display: flex; flex-direction: column; gap: 8px; }
.ldw-empty { color: var(--aw-ink-muted, #888); font-size: 12px; padding: 6px 2px; }
.ldw-device-list { display: flex; flex-direction: column; gap: 4px; }
.ldw-device, .ldw-workspace {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  border: 1px solid var(--aw-divider-soft, #eee); background: transparent;
  border-radius: 8px; padding: 8px 10px; text-align: left; cursor: pointer;
}
.ldw-device.on, .ldw-workspace.on { border-color: var(--aw-accent, #3b82f6); }
.ldw-device.disabled { opacity: 0.55; cursor: not-allowed; }
.ldw-device-main { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.ldw-device-icon { width: 15px; height: 15px; color: var(--aw-ink-muted, #888); }
.ldw-device.on .ldw-device-icon { color: var(--aw-accent, #3b82f6); }
.ldw-device-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ldw-device-name, .ldw-workspace-name { font-size: 13px; }
.ldw-device-meta, .ldw-workspace-meta { font-size: 12px; color: var(--aw-ink-muted, #888); }
</style>
