<template>
  <div class="filter-result">
    <div v-if="showLoadingState" class="panel-loading filter-result-state">
      <el-icon class="is-loading"><Loading /></el-icon>
      <span>搜索中</span>
    </div>
    <div v-else-if="status === 'error'" class="panel-error filter-result-state">
      <span>搜索失败，请稍后重试</span>
      <button class="retry-btn" type="button" @click="retry()">重试</button>
    </div>
    <div v-else-if="status === 'empty'" class="panel-empty filter-result-state">
      <span>没有匹配的任务</span>
      <span v-if="emptyTip" class="filter-result-tip">{{ emptyTip }}</span>
    </div>
    <template v-else-if="showResults">
      <div class="filter-result-head">
        <span class="filter-result-count">匹配 {{ sessions.length }} 个</span>
        <span v-if="scopeNote" class="filter-result-tip">{{ scopeNote }}</span>
      </div>
    </template>
    <!-- 正文没扫完时无论有没有结果都提示：否则「没有匹配」会被读成「确实不存在」 -->
    <div v-if="partial && (status === 'empty' || showResults)" class="filter-result-hint" role="status">
      {{ partialHint }}
    </div>
    <template v-if="showResults">
      <TaskSidebarSessionRow
        v-for="session in sessions"
        :key="session.id"
        :session="session"
        :status="rowStatus(session)"
        :active="String(session.id) === String(activeSessionId)"
        :context-target="contextMenuSessionId === String(session.id) && contextMenuZone === rowZone(session)"
        :editing="editingSessionId === session.id"
        :confirming-delete="confirmingDeleteId === session.id"
        :confirming-archive="confirmingArchiveId === session.id"
        :show-actions="showItemActions"
        :group-tag="groupTag && workspaceLabel ? workspaceLabel(session) : ''"
        :zone="rowZone(session)"
        :show-archived-tag="showArchivedTag !== false"
        :filter-keyword="keyword"
        :filter="matches.get(String(session.id))"
        v-model:editing-title="editingTitle"
        :toggle-select="noopToggle"
        :open-context-menu="openContextMenu"
        :on-edit-keydown="onEditKeydown"
        :on-edit-blur="onEditBlur"
        :confirm-delete="confirmDelete"
        :cancel-delete="cancelDelete"
        :confirm-archive="confirmArchive"
        :cancel-archive="cancelArchive"
        :is-deleting="isDeleting"
        :confirm-edit="confirmEdit"
        :cancel-edit="cancelEdit"
        :start-archive="startArchive"
        :start-delete="startDelete"
        :do-unarchive="doUnarchive"
        :is-archiving="isArchiving"
        :select-session="selectSession"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Loading } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import type { ListFilterMatch, ListFilterStatus } from '../../stores/session/listFilter'
import { listFilterPartialHint } from '../../utils/taskListFilter'
import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'
import type { SidebarStatus } from './sidebarVisual'

/**
 * 列表过滤的结果区（技术方案 2026-12-20 §5.7）：原地替换所在范围的会话列表，
 * 行样式与普通列表一致；已归档命中项混排并打「已归档」标签。
 */
const props = defineProps<{
  sessions: Session[]
  keyword: string
  matches: Map<string, ListFilterMatch>
  status: ListFilterStatus
  partial: boolean
  scannedSessions: number
  /** 结果数旁的范围说明（聚焦：正文只搜最近 N 天） */
  scopeNote?: string
  /** 空结果时的补充提示（说明正文的时间限制） */
  emptyTip?: string
  /** 全部工作区范围：行首显示所属工作区标签（需同时传 workspaceLabel） */
  groupTag?: boolean
  /** 混排结果里给已归档行打「已归档」标签；已归档视图本身不传或传 false */
  showArchivedTag?: boolean
  activeSessionId: string | null
  /** 右键菜单锚定的会话与所在区：已归档命中项走归档区口径（恢复 / 删除），不显示归档 */
  contextMenuSessionId?: string | null
  contextMenuZone?: 'standard' | 'archived' | null
  confirmingDeleteId: string | null
  confirmingArchiveId: string | null
  editingSessionId: string | null
  showItemActions: boolean
  workspaceLabel?: (session: Session) => string
  statusOf: (session: Session) => SidebarStatus
  selectSession: (session: Session) => void
  openContextMenu: (e: MouseEvent, session: Session, zone: 'standard' | 'archived') => void
  onEditKeydown: (e: KeyboardEvent) => void
  onEditBlur: () => void
  confirmDelete: (e: MouseEvent, sessionId: string) => void
  cancelDelete: (e?: MouseEvent) => void
  confirmArchive: (e: MouseEvent, sessionId: string) => void
  cancelArchive: (e?: MouseEvent) => void
  isDeleting: (id: string) => boolean
  confirmEdit: (e?: MouseEvent) => void
  cancelEdit: (e?: MouseEvent) => void
  startArchive: (e: MouseEvent, session: Session) => void
  startDelete: (e: MouseEvent, sessionId: string) => void
  doUnarchive: (id: string) => void
  isArchiving: (id: string) => boolean
  retry: () => void
}>()

const editingTitle = defineModel<string>('editingTitle', { default: '' })

const partialHint = computed(() => listFilterPartialHint(props.scannedSessions))

/** 敲下首个字符后的防抖期（idle）或首轮 loading：还没有旧结果可暂用，显示「搜索中」而不是空白。 */
const showLoadingState = computed(() =>
  (props.status === 'loading' || (props.status === 'idle' && props.keyword.trim().length > 0))
  && props.sessions.length === 0,
)

/**
 * 有结果可展示：新一轮请求在途（loading）时沿用旧结果渲染——store 在途不清旧数据，
 * 等响应到了整体替换，避免「结果 → 搜索中 → 结果」的闪烁。
 */
const showResults = computed(() =>
  props.sessions.length > 0 && (props.status === 'results' || props.status === 'loading'),
)

/** 已归档行按已归档区口径：行内操作与右键菜单给「恢复」，不显示运行 / 未读状态。 */
function rowZone(session: Session): 'standard' | 'archived' {
  return session.status === 'ARCHIVED' ? 'archived' : 'standard'
}

function rowStatus(session: Session): SidebarStatus {
  return session.status === 'ARCHIVED' ? 'idle' : props.statusOf(session)
}

function noopToggle() {}
</script>
