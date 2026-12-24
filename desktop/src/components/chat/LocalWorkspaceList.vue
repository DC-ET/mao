<template>
  <div class="pp-list" :class="{ 'pp-mobile': isMobile }">
    <!-- 当前选中但无历史会话的目录（桌面端刚选的新目录）：置顶一行，否则列表里
         找不到自己刚选的那条，看着像「没选中」（2026-12-06 修复） -->
    <button
      v-if="pinnedRow"
      type="button"
      class="pp-item pp-item-pinned on"
      aria-pressed="true"
      @click="emit('update:modelValue', pinnedRow.workspace)"
    >
      <span class="pp-avatar" :class="`tone-${avatarTone(pinnedRow.workspace)}`">
        <svg class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1a2 2 0 0 1 1.66.89l.74 1.11H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z" />
        </svg>
      </span>
      <span class="pp-item-text">
        <span class="pp-item-name">{{ pinnedRow.name }}</span>
        <span class="pp-item-sub">当前目录 · 尚无任务</span>
      </span>
      <span class="pp-item-meta">—</span>
    </button>
    <button
      v-for="lw in sortedWorkspaces"
      :key="lw.workspace"
      type="button"
      class="pp-item"
      :class="{ on: modelValue === lw.workspace }"
      :aria-pressed="modelValue === lw.workspace"
      @click="emit('update:modelValue', lw.workspace)"
    >
      <!-- 本地目录：能识别设备平台时显示平台图标与配色（同设置页「我的设备」），否则用文件夹图标 -->
      <span class="pp-avatar" :class="`tone-${workspaceAvatarTone(lw.workspace, lw.platform)}`">
        <DevicePlatformIcon v-if="isKnownPlatform(lw.platform)" :platform="lw.platform" class="pp-avatar-platform" />
        <svg v-else class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1a2 2 0 0 1 1.66.89l.74 1.11H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z" />
        </svg>
      </span>
      <span class="pp-item-text">
        <span class="pp-item-name">{{ lw.name }}</span>
        <span class="pp-item-sub">{{ localWorkspaceDeviceLabel(lw) }}</span>
      </span>
      <span class="pp-item-meta">{{ rowMeta(lw) }}</span>
    </button>
    <div v-if="!hasRows" class="pp-item pp-item-empty">
      <span>{{ emptyText }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 本地工作区列表（2026-12-06）：与云端 ProjectPicker 同款列表观感——头像（可识别设备平台时用平台图标，
 * 否则文件夹）+ 名称 + 会话数，名称下方副行保留绑定设备与在线态（旧下拉的信息不丢）。
 * 排序与会话数口径与云端一致：sessionCount 倒序、同数按名称。
 */
import { computed } from 'vue'
import type { LocalWorkspaceSummary } from '../../stores/session'
import { sortBySessionsDesc, workspaceTailLabel } from '../../utils/cloud-project'
import { localWorkspaceDeviceLabel } from '../../utils/local-workspace'
import { avatarTone, knownDevicePlatformTone, type AvatarTone } from '../task/sidebarVisual'
import DevicePlatformIcon from '../common/DevicePlatformIcon.vue'
import './workspace-picker-list.css'

const props = withDefaults(defineProps<{
  /** 已有本地工作区条目（/sessions/local-workspaces）。 */
  localWorkspaces?: LocalWorkspaceSummary[]
  /** 当前选中的本地工作区路径。 */
  modelValue?: string
  /**
   * 把当前选中路径置顶展示（即使它没有任何历史会话）：桌面端刚用原生对话框选的
   * 新目录不在聚合条目里，不置顶就会「选了但列表空着」。浏览器端保持原样——
   * 那边只能复用已有条目，不存在这种临时路径。
   */
  pinCurrent?: boolean
  /** 移动抽屉：列表行加大到触屏可用尺寸。 */
  isMobile?: boolean
  /** 列表为空时的占位文案（浏览器端与 Electron 端能力不同，由调用方给准话）。 */
  emptyText?: string
}>(), {
  localWorkspaces: () => [],
  modelValue: '',
  pinCurrent: false,
  isMobile: false,
  emptyText: '暂无本地工作区',
})

const emit = defineEmits<{
  'update:modelValue': [workspace: string]
}>()

const sortedWorkspaces = computed(() =>
  sortBySessionsDesc(props.localWorkspaces, lw => lw.sessionCount, lw => lw.name),
)

/** 选中路径不在聚合条目里时才置顶补一行（已在列表中的走正常选中态，不重复）。 */
const pinnedRow = computed(() => {
  const current = props.modelValue.trim()
  if (!props.pinCurrent || !current) return null
  if (sortedWorkspaces.value.some(lw => lw.workspace === current)) return null
  return { workspace: current, name: workspaceTailLabel(current) }
})

const hasRows = computed(() => sortedWorkspaces.value.length > 0 || pinnedRow.value != null)

function rowMeta(lw: LocalWorkspaceSummary): string {
  return lw.sessionCount == null ? '—' : `${lw.sessionCount} 会话`
}

function isKnownPlatform(platform: string | null | undefined): boolean {
  return knownDevicePlatformTone(platform) !== null
}

function workspaceAvatarTone(workspace: string, platform: string | null | undefined): AvatarTone {
  return knownDevicePlatformTone(platform) ?? avatarTone(workspace)
}
</script>

<style scoped>
/* 名称 + 设备副行两行结构：覆盖共享样式里 name 的 flex:1（纵向拉伸无意义） */
.pp-item-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.pp-item-text .pp-item-name {
  flex: none;
}

.pp-item-sub {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 置顶的「当前目录」：与选中行同底色，但用虚线底边与历史条目区隔 */
.pp-item-pinned {
  border-bottom-style: dashed;
}

.pp-item-pinned .pp-item-sub {
  color: var(--aw-primary);
}
</style>
