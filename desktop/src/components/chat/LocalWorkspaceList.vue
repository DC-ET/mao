<template>
  <div class="pp-list" :class="{ 'pp-mobile': isMobile }">
    <button
      v-for="lw in sortedWorkspaces"
      :key="lw.workspace"
      type="button"
      class="pp-item"
      :class="{ on: modelValue === lw.workspace }"
      :aria-pressed="modelValue === lw.workspace"
      @click="emit('update:modelValue', lw.workspace)"
    >
      <!-- 本地目录用文件夹图标：与云端列表同款头像位（tone 哈希按路径，同路径同色） -->
      <span class="pp-avatar" :class="`tone-${avatarTone(lw.workspace)}`">
        <svg class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1a2 2 0 0 1 1.66.89l.74 1.11H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z" />
        </svg>
      </span>
      <span class="pp-item-text">
        <span class="pp-item-name">{{ lw.name }}</span>
        <span class="pp-item-sub">{{ localWorkspaceDeviceLabel(lw) }}</span>
      </span>
      <span class="pp-item-meta">{{ rowMeta(lw) }}</span>
    </button>
    <div v-if="!sortedWorkspaces.length" class="pp-item pp-item-empty">
      <span>{{ emptyText }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 本地工作区列表（2026-12-06）：与云端 ProjectPicker 同款列表观感——头像（文件夹）+
 * 名称 + 会话数，名称下方副行保留绑定设备与在线态（旧下拉的信息不丢）。
 * 排序与会话数口径与云端一致：sessionCount 倒序、同数按名称。
 */
import { computed } from 'vue'
import type { LocalWorkspaceSummary } from '../../stores/session'
import { sortBySessionsDesc } from '../../utils/cloud-project'
import { localWorkspaceDeviceLabel } from '../../utils/local-workspace'
import { avatarTone } from '../task/sidebarVisual'
import './workspace-picker-list.css'

const props = withDefaults(defineProps<{
  /** 已有本地工作区条目（/sessions/local-workspaces）。 */
  localWorkspaces?: LocalWorkspaceSummary[]
  /** 当前选中的本地工作区路径。 */
  modelValue?: string
  /** 移动抽屉：列表行加大到触屏可用尺寸。 */
  isMobile?: boolean
  /** 列表为空时的占位文案（浏览器端与 Electron 端能力不同，由调用方给准话）。 */
  emptyText?: string
}>(), {
  localWorkspaces: () => [],
  modelValue: '',
  isMobile: false,
  emptyText: '暂无本地工作区',
})

const emit = defineEmits<{
  'update:modelValue': [workspace: string]
}>()

const sortedWorkspaces = computed(() =>
  sortBySessionsDesc(props.localWorkspaces, lw => lw.sessionCount, lw => lw.name),
)

function rowMeta(lw: LocalWorkspaceSummary): string {
  return lw.sessionCount == null ? '—' : `${lw.sessionCount} 会话`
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
</style>
