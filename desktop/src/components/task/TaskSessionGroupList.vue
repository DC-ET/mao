<template>
  <div v-if="loading" class="panel-loading">
    <el-icon class="is-loading"><Loading /></el-icon>
  </div>
  <div v-else-if="groupedSessions.length === 0" class="panel-empty">
    {{ emptyHint }}
  </div>
  <template v-else>
    <div
      v-for="(group, index) in groupedSessions"
      :key="group.key"
      class="session-group"
      :class="{
        'drag-over': dragOverIndex === index && dragIndex !== index,
        dragging: dragIndex === index,
      }"
      @dragover="onGroupDragOver($event, index)"
      @dragleave="onGroupDragLeave"
      @drop="onGroupDrop($event, index)"
      @dragend="onGroupDragEnd"
    >
      <div
        class="group-header group-item"
        :class="{
          'is-active-group': isActive(group.sessions),
          'is-context-target': contextMenuGroupKey === group.key,
        }"
        draggable="false"
        @dragstart="onGroupDragStart($event, index)"
        @click="onOpen(group.key)"
        @contextmenu.prevent="openGroupContextMenu($event, group.key)"
      >
        <TaskSidebarAvatar
          :mark="avatarMark(group.label)"
          :tone="avatarTone(group.key)"
          :kind="groupIconKind(group.key, group.sessions)"
          :image-url="groupAvatarUrl(group.key)"
          :unread-count="unreadCount(group.sessions)"
        />
        <span class="row-main">
          <span class="row-top">
            <input
              v-if="renamingGroupKey === group.key"
              v-model="renamingValue"
              class="session-title-input group-rename-input"
              :ref="(el) => setGroupRenameInput(group.key, el)"
              @keydown="onGroupRenameKeydown"
              @click.stop
              @blur="onGroupRenameBlur"
            />
            <span
              v-else
              class="row-title group-label"
              :title="groupAliasTooltip(group.key)"
            >{{ group.label }}</span>
            <span class="row-time">{{ groupTime(group.sessions) }}</span>
          </span>
          <span class="row-bottom">
            <span class="row-sub" :class="{ 'is-empty': !preview(group.sessions) }">{{ preview(group.sessions) || '暂无会话' }}</span>
            <span v-if="cue(group.sessions).label" class="status-pill" :class="cue(group.sessions).status">{{ cue(group.sessions).label }}</span>
            <svg v-else class="group-chevron" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m9.5 6 6 6-6 6" />
            </svg>
          </span>
        </span>
      </div>
    </div>
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Loading } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import { useReadinessStore } from '../../stores/readiness'
import { useRelativeTime } from '../../composables/useRelativeTime'
import { groupIconKind } from '../../utils/cloud-project'
import TaskSidebarAvatar from './TaskSidebarAvatar.vue'
import {
  avatarMark,
  avatarTone,
  formatSidebarTime,
  sessionActivityTime,
  latestByTime,
  sessionPrimaryText,
  sidebarStatusLabel,
  type SidebarStatus,
} from './sidebarVisual'

const props = defineProps<{
  loading: boolean
  groupedSessions: { key: string; label: string; sessions: Session[] }[]
  dragOverIndex: number | null
  dragIndex: number | null
  renamingGroupKey: string | null
  renamingValue: string
  activeSessionId: string | null
  contextMenuGroupKey?: string | null
  openGroup: (key: string) => void
  openGroupContextMenu: (e: MouseEvent, key: string) => void
  setGroupRenameInput: (key: string, el: unknown) => void
  onGroupRenameKeydown: (e: KeyboardEvent) => void
  onGroupRenameBlur: () => void
  groupAliasTooltip: (key: string) => string
  groupAvatarUrl: (key: string) => string | undefined
  statusOf: (session: Session) => SidebarStatus
  onGroupDragStart: (e: DragEvent, index: number) => void
  onGroupDragOver: (e: DragEvent, index: number) => void
  onGroupDragLeave: () => void
  onGroupDrop: (e: DragEvent, toIndex: number) => void
  onGroupDragEnd: () => void
}>()

const renamingValue = defineModel<string>('renamingValue', { default: '' })
const readinessStore = useReadinessStore()
const now = useRelativeTime()

const emptyHint = computed(() => {
  const r = readinessStore.readiness
  if (!readinessStore.loaded || r == null) return '暂无任务'
  if (r.modelsConfigured === 0) return '实例尚未配置模型，请联系管理员'
  if (r.agentsEnabled === 0) return '暂无可用智能体，请联系管理员创建'
  return '暂无任务'
})

function onOpen(key: string) {
  if (props.renamingGroupKey === key) return
  props.openGroup(key)
}

function isActive(sessions: Session[]): boolean {
  return sessions.some((session) => String(session.id) === String(props.activeSessionId))
}

function preview(sessions: Session[]): string {
  const latest = latestByTime(sessions)
  return latest ? sessionPrimaryText(latest) : ''
}

function groupTime(sessions: Session[]): string {
  const latest = latestByTime(sessions)
  return formatSidebarTime(latest ? sessionActivityTime(latest) : '', now.value)
}

function unreadCount(sessions: Session[]): number {
  return sessions.filter((session) => props.statusOf(session) === 'unread').length
}

function cue(sessions: Session[]): { status: SidebarStatus | ''; label: string } {
  let waiting = 0
  let question = 0
  let failed = 0
  let running = 0
  for (const session of sessions) {
    const status = props.statusOf(session)
    if (status === 'waiting') waiting++
    else if (status === 'question') question++
    else if (status === 'failed') failed++
    else if (status === 'running') running++
  }
  if (waiting > 0) return { status: 'waiting', label: sidebarStatusLabel('waiting') }
  if (question > 0) return { status: 'question', label: sidebarStatusLabel('question') }
  if (failed > 0) return { status: 'failed', label: sidebarStatusLabel('failed') }
  if (running > 0) return { status: 'running', label: sidebarStatusLabel('running', running) }
  return { status: '', label: '' }
}
</script>
