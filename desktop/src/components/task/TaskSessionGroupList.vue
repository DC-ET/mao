<template>
  <div v-if="loading" class="panel-loading">
    <el-icon class="is-loading"><Loading /></el-icon>
  </div>
  <div v-else-if="renderItems.length === 0" class="panel-empty">
    {{ emptyHint }}
  </div>
  <template v-else>
    <!-- renderItems：在 foldEntry.index 处插入折叠区入口行；groupIndex 保持对原数组的映射，拖拽下标不错位 -->
    <template v-for="item in renderItems" :key="item.kind === 'fold' ? '__fold-entry__' : item.group.key">
      <!-- 折叠区入口行：不绑拖拽 handlers（不可拖、不可作为落点） -->
      <div
        v-if="item.kind === 'fold'"
        class="session-group session-group--fold-entry"
      >
        <div
          class="group-header group-item fold-entry-row"
          :class="{ 'has-pending': item.pendingCount > 0 }"
          role="button"
          tabindex="0"
          title="打开折叠区"
          aria-label="打开折叠区"
          @click="$emit('open-fold')"
          @keydown.enter.prevent="$emit('open-fold')"
        >
          <TaskSidebarAvatar mark="" tone="slate" kind="fold" />
          <span class="row-main">
            <span class="row-top">
              <span class="row-title group-label">折叠区</span>
            </span>
            <span class="row-bottom">
              <span class="row-sub">{{ item.pendingCount > 0 ? `${item.pendingCount}个待处理` : `${item.count}个工作区` }}</span>
              <svg class="group-chevron" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m9.5 6 6 6-6 6" />
              </svg>
            </span>
          </span>
        </div>
      </div>
      <div
        v-else
        class="session-group"
        :class="{
          'drag-over': dragOverIndex === item.groupIndex && dragIndex !== item.groupIndex,
          dragging: dragIndex === item.groupIndex,
        }"
        @dragover="onGroupDragOver($event, item.groupIndex)"
        @dragleave="onGroupDragLeave"
        @drop="onGroupDrop($event, item.groupIndex)"
        @dragend="onGroupDragEnd"
      >
        <div
          class="group-header group-item"
          :class="{
            'is-active-group': isActive(item.group.sessions),
            'is-context-target': contextMenuGroupKey === item.group.key,
          }"
          draggable="false"
          @dragstart="onGroupDragStart($event, item.groupIndex)"
          @click="onOpen(item.group.key)"
          @contextmenu.prevent="openGroupContextMenu($event, item.group.key)"
        >
          <TaskSidebarAvatar
            :mark="avatarMark(item.group.label)"
            :tone="avatarTone(item.group.key)"
            :kind="groupIconKind(item.group.key, item.group.sessions)"
            :image-url="groupAvatarUrl(item.group.key)"
            :unread-count="unreadCount(item.group.sessions)"
          />
          <span class="row-main">
            <span class="row-top">
              <input
                v-if="renamingGroupKey === item.group.key"
                v-model="renamingValue"
                class="session-title-input group-rename-input"
                :ref="(el) => setGroupRenameInput(item.group.key, el)"
                @keydown="onGroupRenameKeydown"
                @click.stop
                @blur="onGroupRenameBlur"
              />
              <span
                v-else
                class="row-title group-label"
                :title="groupAliasTooltip(item.group.key)"
              >{{ item.group.label }}</span>
              <span class="row-time">{{ groupTime(item.group.sessions) }}</span>
            </span>
            <span class="row-bottom">
              <span class="row-sub" :class="{ 'is-empty': !preview(item.group.sessions) }">{{ preview(item.group.sessions) || '暂无会话' }}</span>
              <span v-if="cue(item.group.sessions).label" class="status-pill" :class="cue(item.group.sessions).status">{{ cue(item.group.sessions).label }}</span>
              <svg v-else class="group-chevron" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m9.5 6 6 6-6 6" />
              </svg>
            </span>
          </span>
        </div>
      </div>
    </template>
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Loading } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import { useReadinessStore } from '../../stores/readiness'
import { useRelativeTime } from '../../composables/useRelativeTime'
import { groupIconKind } from '../../utils/cloud-project'
import type { FoldEntryView } from '../../utils/taskSidebarFold'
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
  /** 折叠区入口行：null 不渲染；index 为 0-based 插入下标（在可见组之间 / 末尾） */
  foldEntry?: FoldEntryView | null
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

const emit = defineEmits<{
  /** 点击折叠区入口行：进入折叠工作区列表页 */
  'open-fold': []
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

type GroupItem = { key: string; label: string; sessions: Session[] }
/** 可辨识联合：fold 为折叠区入口行占位，group 为分组行（groupIndex 是原数组下标，供拖拽使用）。 */
type RenderItem = { kind: 'fold'; count: number; pendingCount: number } | { kind: 'group'; group: GroupItem; groupIndex: number }

const renderItems = computed<RenderItem[]>(() => {
  const items: RenderItem[] = []
  const fold = props.foldEntry
  props.groupedSessions.forEach((group, index) => {
    if (fold && index === fold.index) items.push({ kind: 'fold', count: fold.count, pendingCount: fold.pendingCount })
    items.push({ kind: 'group', group, groupIndex: index })
  })
  if (fold && fold.index >= props.groupedSessions.length) items.push({ kind: 'fold', count: fold.count, pendingCount: fold.pendingCount })
  return items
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
