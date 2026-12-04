<template>
  <div v-if="focusLoading && total === 0" class="panel-loading">
    <el-icon class="is-loading"><Loading /></el-icon>
  </div>
  <div v-else-if="focusError" class="panel-error">
    <span>聚焦列表加载失败</span>
    <button class="retry-btn" @click="loadFocus()">重试</button>
  </div>
  <div v-else-if="total === 0" class="panel-empty">
    暂无任务
  </div>
  <template v-else>
    <template v-for="section in sections" :key="section.key">
      <template v-if="section.items.length > 0">
        <div class="focus-group-label">
          <span class="focus-group-name">{{ section.label }}</span>
          <span class="focus-group-aside">
            <button
              v-if="section.key === 'unread'"
              type="button"
              class="mark-all-read-btn"
              :disabled="markingAllRead"
              aria-label="将待查看全部标为已读"
              @click="markAllUnreadRead"
            >全部标为已读</button>
            <span class="focus-group-count">{{ section.items.length }}</span>
          </span>
        </div>
        <TaskSidebarSessionRow
          v-for="session in section.items"
          :key="session.id"
          :session="session"
          :status="statusOf(session)"
          :active="String(session.id) === String(activeSessionId)"
          :editing="editingSessionId === session.id"
          :confirming-delete="confirmingDeleteId === session.id"
          :show-actions="showItemActions"
          :group-tag="workspaceLabel(session)"
          v-model:editing-title="editingTitle"
          :toggle-select="noopToggle"
          :open-context-menu="openContextMenu"
          :on-edit-keydown="onEditKeydown"
          :on-edit-blur="onEditBlur"
          :confirm-delete="confirmDelete"
          :cancel-delete="cancelDelete"
          :is-deleting="isDeleting"
          :confirm-edit="confirmEdit"
          :cancel-edit="cancelEdit"
          :start-edit="startEdit"
          :start-archive="startArchive"
          :start-delete="startDelete"
          :do-unarchive="noopUnarchive"
          :is-archiving="() => false"
          :select-session="selectSession"
        />
      </template>
    </template>
    <template v-if="doneTotal > 0">
      <button type="button" class="history-toggle" @click="historyCollapsed = !historyCollapsed">
        <span>已完成任务（{{ doneTotal }}）</span>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path v-if="historyCollapsed" d="m9.5 6 6 6-6 6" />
          <path v-else d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <template v-if="!historyCollapsed">
        <TaskSidebarSessionRow
          v-for="session in doneSessions"
          :key="session.id"
          :session="session"
          :status="statusOf(session)"
          :active="String(session.id) === String(activeSessionId)"
          :editing="editingSessionId === session.id"
          :confirming-delete="confirmingDeleteId === session.id"
          :show-actions="showItemActions"
          :group-tag="workspaceLabel(session)"
          v-model:editing-title="editingTitle"
          :toggle-select="noopToggle"
          :open-context-menu="openContextMenu"
          :on-edit-keydown="onEditKeydown"
          :on-edit-blur="onEditBlur"
          :confirm-delete="confirmDelete"
          :cancel-delete="cancelDelete"
          :is-deleting="isDeleting"
          :confirm-edit="confirmEdit"
          :cancel-edit="cancelEdit"
          :start-edit="startEdit"
          :start-archive="startArchive"
          :start-delete="startDelete"
          :do-unarchive="noopUnarchive"
          :is-archiving="() => false"
          :select-session="selectSession"
        />
      </template>
    </template>
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Loading } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'
import type { SidebarStatus } from './sidebarVisual'

const props = defineProps<{
  focusLoading: boolean
  focusError: boolean
  attentionSessions: Session[]
  runningSessions: Session[]
  unreadSessions: Session[]
  doneSessions: Session[]
  doneTotal: number
  activeSessionId: string | null
  confirmingDeleteId: string | null
  editingSessionId: string | null
  showItemActions: boolean
  loadFocus: () => void
  markingAllRead: boolean
  markAllUnreadRead: () => void
  selectSession: (session: Session) => void
  openContextMenu: (e: MouseEvent, session: Session, zone: 'standard' | 'archived') => void
  onEditKeydown: (e: KeyboardEvent) => void
  onEditBlur: () => void
  workspaceLabel: (session: Session) => string
  statusOf: (session: Session) => SidebarStatus
  confirmDelete: (e: MouseEvent, sessionId: string) => void
  cancelDelete: (e?: MouseEvent) => void
  isDeleting: (id: string) => boolean
  confirmEdit: (e?: MouseEvent) => void
  cancelEdit: (e?: MouseEvent) => void
  startEdit: (e: MouseEvent, session: Session) => void
  startArchive: (e: MouseEvent, session: Session) => void
  startDelete: (e: MouseEvent, sessionId: string) => void
}>()

const historyCollapsed = defineModel<boolean>('historyCollapsed', { default: true })
const editingTitle = defineModel<string>('editingTitle', { default: '' })

const sections = computed(() => [
  { key: 'attention', label: '需要你处理', items: props.attentionSessions },
  { key: 'running', label: '执行中', items: props.runningSessions },
  { key: 'unread', label: '待查看', items: props.unreadSessions },
])

const total = computed(() =>
  props.attentionSessions.length
  + props.runningSessions.length
  + props.unreadSessions.length
  + props.doneTotal,
)

function noopToggle() {}
function noopUnarchive() {}
</script>
