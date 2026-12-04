<template>
  <div class="archive-section">
    <button type="button" class="history-toggle" @click="toggleArchive">
      <span>已归档（{{ archivedCount }}）</span>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path v-if="archiveCollapsed" d="m9.5 6 6 6-6 6" />
        <path v-else d="m6 9 6 6 6-6" />
      </svg>
    </button>
    <template v-if="!archiveCollapsed">
      <div v-if="archivedLoading && archivedSessions.length === 0" class="panel-loading">
        <el-icon class="is-loading"><Loading /></el-icon>
      </div>
      <div v-else-if="archivedSessions.length === 0" class="panel-empty">
        暂无已归档任务
      </div>
      <TaskSidebarSessionRow
        v-for="session in archivedSessions"
        :key="session.id"
        :session="session"
        status="idle"
        zone="archived"
        :active="String(session.id) === String(activeSessionId)"
        :context-target="contextMenuSessionId === String(session.id)"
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
        :start-archive="noopArchive"
        :start-delete="startDelete"
        :do-unarchive="doUnarchive"
        :is-archiving="isArchiving"
        :select-session="selectSession"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { Loading } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'

defineProps<{
  archiveCollapsed: boolean
  archivedCount: number
  archivedLoading: boolean
  archivedSessions: Session[]
  activeSessionId: string | null
  contextMenuSessionId?: string | null
  confirmingDeleteId: string | null
  editingSessionId: string | null
  showItemActions: boolean
  toggleArchive: () => void
  loadArchive: (force?: boolean) => void
  selectSession: (session: Session) => void
  openContextMenu: (e: MouseEvent, session: Session, zone: 'standard' | 'archived') => void
  onEditKeydown: (e: KeyboardEvent) => void
  onEditBlur: () => void
  workspaceLabel: (session: Session) => string
  confirmDelete: (e: MouseEvent, sessionId: string) => void
  cancelDelete: (e?: MouseEvent) => void
  isDeleting: (id: string) => boolean
  doUnarchive: (id: string) => void
  isArchiving: (id: string) => boolean
  startEdit: (e: MouseEvent, session: Session) => void
  startDelete: (e: MouseEvent, sessionId: string) => void
  confirmEdit: (e?: MouseEvent) => void
  cancelEdit: (e?: MouseEvent) => void
}>()

const editingTitle = defineModel<string>('editingTitle', { default: '' })

function noopToggle() {}
function noopArchive() {}
</script>
