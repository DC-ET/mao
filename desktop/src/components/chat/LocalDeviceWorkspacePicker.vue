<template>
  <div class="ldw-picker" :class="{ 'is-mobile': isMobile }">
    <div class="ws-section-title">本地设备</div>
    <div v-if="loading" aria-hidden="true">
      <div class="pp-skeleton"></div>
      <div class="pp-skeleton"></div>
    </div>
    <div v-else-if="devices.length === 0" class="ldw-empty">
      还没有已登记的本地设备。请先在电脑上打开桌面客户端或运行 mao-agent local --serve。
    </div>
    <div v-else class="pp-list" :class="{ 'pp-mobile': isMobile }">
      <button
        v-for="device in devices"
        :key="device.deviceId"
        type="button"
        class="pp-item ldw-device"
        :class="{ on: device.deviceId === selectedId, disabled: !device.canCreateLocal }"
        :disabled="!device.canCreateLocal"
        :aria-pressed="device.deviceId === selectedId"
        :title="deviceHint(device)"
        @click="chooseDevice(device.deviceId)"
      >
        <span class="pp-avatar" :class="`tone-${devicePlatformTone(device.platform)}`">
          <DevicePlatformIcon :platform="device.platform" class="ldw-device-icon" />
        </span>
        <span class="pp-item-text">
          <span class="pp-item-name">{{ device.deviceName }}</span>
          <span class="pp-item-sub">{{ deviceSub(device) }}</span>
        </span>
        <span class="pp-item-meta">
          <span class="ldw-status-dot" :class="{ online: device.online }"></span>
          {{ device.online ? '在线' : '离线' }}
        </span>
      </button>
    </div>

    <template v-if="selectedId">
      <div
        ref="workspacePaneEl"
        class="ldw-workspace-pane"
        :class="{ 'is-switching': workspaceSwitching }"
        :style="workspacePaneStyle"
        :aria-busy="workspaceLoading ? 'true' : undefined"
      >
      <div class="ws-section-title">工作区</div>
      <el-input
        v-if="showSearch"
        v-model="search"
        :prefix-icon="Search"
        placeholder="搜索工作区"
        :size="isMobile ? 'large' : 'small'"
        :disabled="workspaceSwitching"
        clearable
        class="pp-search"
      />
      <div v-if="showWorkspaceSkeleton" aria-hidden="true">
        <div class="pp-skeleton"></div>
        <div class="pp-skeleton"></div>
      </div>
      <div v-else-if="visibleWorkspaces.length === 0 && !pinnedRow" class="ldw-empty">该设备还没有可用工作区</div>
      <div v-else class="pp-list" :class="{ 'pp-mobile': isMobile }">
        <!-- 刚用原生对话框选中、尚无历史任务的目录不在设备列表里；置顶才能看出当前选中项 -->
        <button
          v-if="pinnedRow"
          type="button"
          class="pp-item ldw-workspace ldw-workspace-pinned on"
          aria-pressed="true"
          :disabled="workspaceSwitching"
          :title="pinnedRow.workspace"
          @click="emit('update:modelValue', pinnedRow.workspace)"
        >
          <span class="pp-avatar" :class="`tone-${workspaceAvatarTone(pinnedRow.workspace, visiblePlatform)}`">
            <img
              v-if="workspaceAvatarUrl(pinnedRow.workspace)"
              class="pp-avatar-img"
              :src="workspaceAvatarUrl(pinnedRow.workspace)"
              alt=""
            />
            <DevicePlatformIcon
              v-else-if="isKnownPlatform(visiblePlatform)"
              :platform="visiblePlatform"
              class="pp-avatar-platform"
            />
            <svg v-else class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1a2 2 2 0 0 1 1.66.89l.74 1.11H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z" />
            </svg>
          </span>
          <span class="pp-item-text">
            <span class="pp-item-name">{{ pinnedRow.name }}</span>
            <span class="pp-item-sub ldw-workspace-path">
              <span class="ldw-path-prefix">{{ pinnedRow.path.prefix }}</span>
              <span class="ldw-path-tail">{{ pinnedRow.path.tail }}</span>
            </span>
          </span>
          <span class="pp-item-meta">当前目录</span>
        </button>
        <button
          v-for="row in filteredWorkspaceRows"
          :key="row.item.workspace"
          type="button"
          class="pp-item ldw-workspace"
          :class="{ on: sameWorkspace(modelValue, row.item.workspace) }"
          :aria-pressed="sameWorkspace(modelValue, row.item.workspace)"
          :disabled="workspaceSwitching"
          :title="row.item.workspace"
          @click="emit('update:modelValue', row.item.workspace)"
        >
          <span class="pp-avatar" :class="`tone-${workspaceAvatarTone(row.item.workspace, visiblePlatform)}`">
            <img
              v-if="workspaceAvatarUrl(row.item.workspace)"
              class="pp-avatar-img"
              :src="workspaceAvatarUrl(row.item.workspace)"
              alt=""
            />
            <DevicePlatformIcon
              v-else-if="isKnownPlatform(visiblePlatform)"
              :platform="visiblePlatform"
              class="pp-avatar-platform"
            />
            <svg v-else class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1a2 2 2 0 0 1 1.66.89l.74 1.11H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z" />
            </svg>
          </span>
          <span class="pp-item-text">
            <span class="pp-item-name">{{ workspaceLabel(row.item) }}</span>
            <span class="pp-item-sub ldw-workspace-path">
              <span class="ldw-path-prefix">{{ row.path.prefix }}</span>
              <span class="ldw-path-tail">{{ row.path.tail }}</span>
            </span>
          </span>
          <span class="pp-item-meta">{{ workspaceMeta(row.item) }}</span>
        </button>
        <div v-if="filteredWorkspaces.length === 0 && !pinnedRow" class="pp-item pp-item-empty">
          <span>没有匹配的工作区</span>
        </div>
      </div>
      <LocalWorkspacePickButton
        v-if="showPickLocalDirectory"
        :is-mobile="isMobile"
        @pick="onPickLocalDirectory"
      />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { Search } from '@element-plus/icons-vue'
import type { DeviceLocalWorkspaceVo, MyLocalDeviceVo } from '@mao/contracts'
import { useSessionStore } from '../../stores/session'
import { getLocalDeviceId } from '../../utils/device-info'
import { isElectronClient } from '../../utils/platform'
import { devicePlatformLabel } from '../../utils/devicePlatform'
import { resolveAvatarUrl } from '../../utils/avatar'
import { localGroupKey, splitWorkspacePath, workspaceTailLabel } from '../../utils/cloud-project'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { avatarTone, devicePlatformTone, knownDevicePlatformTone, type AvatarTone } from '../task/sidebarVisual'
import LocalWorkspacePickButton from './LocalWorkspacePickButton.vue'
import DevicePlatformIcon from '../common/DevicePlatformIcon.vue'
import './workspace-picker-list.css'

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
const search = ref('')
const workspacePaneEl = ref<HTMLElement | null>(null)
const workspacePaneMinHeight = ref<number | null>(null)
/** 切设备期间继续展示上一屏工作区，避免列表被骨架替换后抽屉高度来回跳 */
const holdWorkspaceList = ref(false)
const heldWorkspaces = ref<DeviceLocalWorkspaceVo[]>([])
const heldCanPickLocalDirectory = ref<boolean | null>(null)
const heldPlatform = ref<string | null>(null)

const devices = computed(() => sessionStore.myDevices.localDevices)
const selectedId = computed(() => sessionStore.selectedLocalDeviceId)
const workspaces = computed(() => sessionStore.deviceLocalWorkspaces)
const selectedDevice = computed(() => sessionStore.selectedLocalDevice())
const selectedPlatform = computed(() => selectedDevice.value?.platform ?? null)
/** 切换设备 loading 期间保留旧列表时，头像也沿用旧设备的平台，不提前闪成新设备平台 */
const visiblePlatform = computed(() => (holdWorkspaceList.value ? heldPlatform.value : selectedPlatform.value))
const canPickLocalDirectory = computed(() =>
  isElectronClient() && selectedDevice.value?.current === true,
)
const workspaceSwitching = computed(() => workspaceLoading.value && holdWorkspaceList.value)
const showWorkspaceSkeleton = computed(() => workspaceLoading.value && !holdWorkspaceList.value)
const visibleWorkspaces = computed(() =>
  holdWorkspaceList.value ? heldWorkspaces.value : workspaces.value,
)
const showPickLocalDirectory = computed(() =>
  holdWorkspaceList.value && heldCanPickLocalDirectory.value != null
    ? heldCanPickLocalDirectory.value
    : canPickLocalDirectory.value,
)
const workspacePaneStyle = computed(() =>
  workspacePaneMinHeight.value ? { minHeight: `${workspacePaneMinHeight.value}px` } : undefined,
)

// 工作区展示名与头像和任务面板分组同一事实源（自定义别名/头像 > 设备平台图标 > 默认文件夹头像）
const { groupAliases, groupAvatars, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

const showSearch = computed(() => visibleWorkspaces.value.length >= 5)
const filteredWorkspaces = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return visibleWorkspaces.value
  return visibleWorkspaces.value.filter((item) => {
    const label = workspaceLabel(item).toLowerCase()
    return label.includes(q) || item.workspace.toLowerCase().includes(q)
  })
})
/** 渲染行携带拆好的路径前缀/末段，列表副标题用 CSS 收缩前缀实现路径中部省略 */
const filteredWorkspaceRows = computed(() =>
  filteredWorkspaces.value.map((item) => ({ item, path: splitWorkspacePath(item.workspace) })),
)

/** 当前选中路径不在设备工作区列表里时置顶补一行，避免「选了但列表里找不到」。 */
const pinnedRow = computed(() => {
  if (showWorkspaceSkeleton.value) return null
  const current = (props.modelValue || '').trim()
  if (!current) return null
  if (visibleWorkspaces.value.some((item) => sameWorkspace(current, item.workspace))) return null
  const name = groupAliases.value[workspaceGroupKey(current)]?.trim() || workspaceTailLabel(current)
  const q = search.value.trim().toLowerCase()
  if (q && !name.toLowerCase().includes(q) && !current.toLowerCase().includes(q)) return null
  return { workspace: current, name, path: splitWorkspacePath(current) }
})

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

function isKnownPlatform(platform: string | null | undefined): boolean {
  return knownDevicePlatformTone(platform) !== null
}

function workspaceAvatarTone(workspace: string, platform: string | null | undefined): AvatarTone {
  return knownDevicePlatformTone(platform) ?? avatarTone(workspace)
}

function deviceSub(device: MyLocalDeviceVo): string {
  const parts = [devicePlatformLabel(device.platform)]
  if (device.current) parts.push('本机')
  if (!device.canCreateLocal && device.online) parts.push('不可远程新建')
  return parts.filter(part => part && part !== '—').join(' · ')
}

function workspaceGroupKey(workspace: string): string {
  return localGroupKey(workspace, selectedId.value)
}

function workspaceLabel(item: DeviceLocalWorkspaceVo): string {
  return groupAliases.value[workspaceGroupKey(item.workspace)]?.trim() || item.name
}

function workspaceAvatarUrl(workspace: string): string | undefined {
  return resolveAvatarUrl(groupAvatars.value[workspaceGroupKey(workspace)])
}

function workspaceMeta(item: DeviceLocalWorkspaceVo): string {
  if (item.isDefault) {
    return item.sessionCount > 0 ? `默认目录 · ${item.sessionCount} 个任务` : ''
  }
  return `${item.sessionCount} 个任务`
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

function captureWorkspaceHold() {
  const visible = holdWorkspaceList.value ? heldWorkspaces.value : workspaces.value
  const showingList = Boolean(selectedId.value) && (
    visible.length > 0 || Boolean(pinnedRow.value) || holdWorkspaceList.value
  )
  if (showingList) {
    heldWorkspaces.value = visible.slice()
    heldCanPickLocalDirectory.value = showPickLocalDirectory.value
    heldPlatform.value = visiblePlatform.value
    holdWorkspaceList.value = true
    const height = workspacePaneEl.value?.offsetHeight ?? 0
    workspacePaneMinHeight.value = height > 0 ? height : workspacePaneMinHeight.value
    return
  }
  if (workspaceLoading.value) return
  holdWorkspaceList.value = false
  heldWorkspaces.value = []
  heldCanPickLocalDirectory.value = null
  heldPlatform.value = null
  workspacePaneMinHeight.value = null
}

async function releaseWorkspaceHold() {
  holdWorkspaceList.value = false
  heldWorkspaces.value = []
  heldCanPickLocalDirectory.value = null
  heldPlatform.value = null
  await nextTick()
  workspacePaneMinHeight.value = null
}

function onPickLocalDirectory() {
  if (workspaceSwitching.value) return
  emit('pick-local-directory')
}

async function chooseDevice(deviceId: string, preserveWorkspace = false) {
  // 再点当前已展示列表的设备不必重拉，避免无意义闪一下
  if (
    !preserveWorkspace
    && deviceId === sessionStore.selectedLocalDeviceId
    && !workspaceLoading.value
    && sessionStore.deviceLocalWorkspaces.length > 0
  ) {
    return
  }
  const seq = ++chooseSeq
  captureWorkspaceHold()
  sessionStore.selectLocalDevice(deviceId)
  workspaceLoading.value = true
  try {
    const items = await sessionStore.fetchDeviceLocalWorkspaces(deviceId)
    if (seq !== chooseSeq) return
    search.value = ''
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
    if (seq === chooseSeq) {
      workspaceLoading.value = false
      await releaseWorkspaceHold()
    }
  }
}

onMounted(() => { void loadDevices() })
</script>

<style scoped>
/* 面板内容整体作为一个滚动区（与云端 .pp-body 同思路）：列表不再被 flex 压扁，
   空间不够时滚动而不是把行裁成一条；滚动条隐藏，滚轮/触摸不受影响 */
.ldw-picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 2px 4px;
  scrollbar-width: none;
}
.ldw-picker::-webkit-scrollbar { display: none; }
.ldw-picker > * { flex: none; }
.ldw-workspace-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ldw-workspace-pane.is-switching {
  opacity: 0.62;
  pointer-events: none;
}
.ldw-workspace:disabled {
  cursor: default;
  opacity: 1;
}
/* 名称 + 路径副标题两行压进原单行高度：原行高 = 24px 头像 + 上下 9px 内边距 = 42px
   （加 1px 分隔线 43px）；两行字号行高 20 + 14 + 上下 4px 内边距 = 42px，不额外增高 */
.ldw-workspace.pp-item {
  padding-top: 4px;
  padding-bottom: 4px;
}
.ldw-workspace .pp-item-text {
  gap: 0;
}
.ldw-workspace .pp-item-text .pp-item-name {
  line-height: 20px;
}
.pp-item-sub.ldw-workspace-path {
  display: flex;
  align-items: baseline;
  min-width: 0;
  line-height: 14px;
  overflow: hidden;
  white-space: nowrap;
}
/* 路径过长时只收缩前缀并省略尾部，末段目录名保留：视觉上即省略路径中间部分 */
.ldw-workspace-path .ldw-path-prefix {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ldw-workspace-path .ldw-path-tail {
  flex: 0 0 auto;
  min-width: 0;
  max-width: 80%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pp-mobile .ldw-workspace.pp-item {
  padding-top: 7px;
  padding-bottom: 7px;
}
.ldw-picker .pp-list { max-height: none; overflow: hidden; }
.ldw-empty { color: var(--aw-ink-muted-48); font-size: var(--aw-text-fine); padding: 2px 2px 4px; line-height: 1.5; }
.ldw-workspace-pinned { border-bottom-style: dashed; }
.ldw-workspace-pinned .pp-item-sub { color: var(--aw-primary); }
.ws-section-title {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  font-weight: 500;
  margin-top: 2px;
}
.pp-item-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.pp-item-text .pp-item-name { flex: none; }
.pp-item-sub {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ldw-device.disabled { opacity: 0.55; cursor: not-allowed; }
.ldw-device.disabled:hover { background: var(--aw-surface); }
.ldw-device-icon { width: 15px; height: 15px; }
.ldw-status-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 4px;
  border-radius: 50%;
  background: var(--aw-ink-muted-48);
  vertical-align: 1px;
}
.ldw-status-dot.online { background: var(--aw-success, #1a7f37); }
.pp-skeleton {
  height: 36px;
  border-radius: var(--aw-radius-sm);
  background: linear-gradient(90deg, var(--aw-divider), var(--aw-surface-pearl), var(--aw-divider));
  background-size: 200% 100%;
  animation: ldw-sk 1.2s linear infinite;
  margin-bottom: 8px;
}
@keyframes ldw-sk {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}
</style>
