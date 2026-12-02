<template>
  <div class="side-task-panel">
    <div v-if="!tasks || tasks.length === 0" class="side-task-empty">
      暂无边路任务
    </div>
    <template v-else>
      <div
        ref="listEl"
        class="side-task-list"
        :class="{
          'is-expanded': expanded && sliceResult.canToggle,
          'has-more-above': hasMoreAbove,
          'has-more-below': hasMoreBelow,
        }"
        @scroll.passive="updateOverflowHint"
      >
        <div
          v-for="task in sliceResult.visible"
          :key="task.id"
          class="side-task-item"
          :class="{
            active: activeId != null && task.id === activeId,
            editing: editingId === task.id,
            'confirming-delete': confirmingDeleteId === task.id,
          }"
          :aria-current="activeId != null && task.id === activeId ? 'true' : undefined"
          :title="taskTooltip(task)"
          @click="handleClick(task)"
          @contextmenu.prevent="openContextMenu($event, task)"
          @touchstart.passive="onTouchStart($event, task)"
          @touchmove.passive="onTouchMove"
          @touchend="onTouchEnd"
          @touchcancel="onTouchEnd"
        >
          <div class="side-task-item-main">
            <span class="side-task-phase-dot" :class="phaseClass(task.phase)" aria-hidden="true"></span>
            <input
              v-if="editingId === task.id"
              v-model="editingTitle"
              class="side-task-title-input"
              @keydown.enter="confirmEdit(task)"
              @keydown.escape="cancelEdit"
              @click.stop
              @blur="onEditBlur(task)"
            />
            <span v-else class="side-task-title">{{ task.title || '任务' }}</span>

            <div
              v-if="confirmingDeleteId === task.id || editingId === task.id"
              class="side-task-item-actions"
            >
              <template v-if="confirmingDeleteId === task.id">
                <button
                  type="button"
                  class="action-btn action-confirm"
                  aria-label="确认删除"
                  title="确认删除"
                  @click.stop="confirmDelete(task)"
                >
                  <el-icon :size="13"><Check /></el-icon>
                </button>
                <button
                  type="button"
                  class="action-btn action-cancel"
                  aria-label="取消"
                  title="取消"
                  @click.stop="cancelDelete"
                >
                  <el-icon :size="13"><Close /></el-icon>
                </button>
              </template>
              <template v-else-if="editingId === task.id">
                <button
                  type="button"
                  class="action-btn action-confirm-edit"
                  aria-label="确认"
                  title="确认"
                  @click.stop="confirmEdit(task)"
                >
                  <el-icon :size="13"><Check /></el-icon>
                </button>
                <button
                  type="button"
                  class="action-btn action-cancel"
                  aria-label="取消"
                  title="取消"
                  @click.stop="cancelEdit"
                >
                  <el-icon :size="13"><Close /></el-icon>
                </button>
              </template>
            </div>
          </div>

          <div
            class="side-task-item-meta"
            :class="{ danger: confirmingDeleteId === task.id }"
          >
            <span class="side-task-elapsed">
              {{ confirmingDeleteId === task.id ? '确认删除这条边路任务？' : taskStatusLabel(task) }}
            </span>
          </div>
        </div>
      </div>

      <button
        v-if="sliceResult.canToggle"
        type="button"
        class="side-task-toggle-btn"
        :aria-expanded="expanded"
        @click="toggleExpand"
      >
        <span>{{ expanded ? '收起' : `其余 ${sliceResult.hiddenCount} 项` }}</span>
        <svg
          class="side-task-toggle-chevron"
          :class="{ expanded }"
          width="11"
          height="11"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3 4.5L6 7.5L9 4.5"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </template>

    <Teleport to="body">
      <div
        v-if="contextMenu.visible"
        class="side-task-context-menu"
        :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }"
        @click.stop
      >
        <div class="context-menu-item" @click="menuShare">分享…</div>
        <div class="context-menu-item" @click="menuExportJsonl">导出 JSONL</div>
        <div
          class="context-menu-item"
          :class="{ disabled: !selectedTask || !canPromote(selectedTask) }"
          @click="menuPromote"
        >升级为主会话</div>
        <div class="context-menu-item" @click="menuEditTitle">编辑标题</div>
        <div class="context-menu-item danger" @click="menuDelete">删除</div>
      </div>
    </Teleport>
    <ShareDialog v-model="shareVisible" :session-id="shareSessionId" />
  </div>
</template>

<script setup lang="ts">
import { ref, nextTick, computed, reactive, watch, onMounted, onUnmounted } from 'vue'
import { Check, Close } from '@element-plus/icons-vue'
import type { SideTaskItem, TaskPhase } from '../../stores/session'
import { sideTaskToFocusCandidate, sortByFocusPriority } from '../../utils/focusSort'
import { useRelativeTime, formatRelativeTime } from '../../composables/useRelativeTime'
import ShareDialog from './ShareDialog.vue'
import { downloadSessionJsonl } from '../../utils/sessionShare'
import { shouldDismissContextMenuForScroll } from '../../utils/contextMenuDismiss'
import {
  DEFAULT_SIDE_TASK_PREVIEW,
  isDifferentSideTaskDataset,
  sliceVisibleSideTasks,
} from '../../utils/sideTaskList'

const props = defineProps<{
  tasks?: SideTaskItem[]
  listMode?: 'standard' | 'focus'
  /** 当前中心区正在查看的边路任务会话 ID，用于列表激活高亮 */
  activeId?: number | null
}>()

useRelativeTime()

const listEl = ref<HTMLElement | null>(null)
const expanded = ref(false)
const hasMoreAbove = ref(false)
const hasMoreBelow = ref(false)

const emit = defineEmits<{
  'open-side-task': [payload: { sideSessionId: number; title: string }]
  'edit-title': [payload: { sideSessionId: number; title: string }]
  'delete-side-task': [sideSessionId: number]
  'promote-side-task': [sideSessionId: number]
}>()

/** 聚焦模式下按优先级排序（与服务端 tree* 信号无关，右侧使用边路自身字段）；标准模式保持原顺序。 */
const sortedTasks = computed<SideTaskItem[]>(() => {
  const list = props.tasks ?? []
  if (props.listMode !== 'focus') return list
  const byId = new Map(list.map((t) => [String(t.id), t]))
  return sortByFocusPriority(list.map(sideTaskToFocusCandidate)).map(
    (c) => byId.get(String(c.id))!,
  )
})

const sliceResult = computed(() =>
  sliceVisibleSideTasks(sortedTasks.value, expanded.value, DEFAULT_SIDE_TASK_PREVIEW),
)

const editingId = ref<number | null>(null)
const editingTitle = ref('')
const confirmingDeleteId = ref<number | null>(null)

const contextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  taskId: null as number | null,
})

const shareVisible = ref(false)
const shareSessionId = ref('')

const selectedTask = computed(() =>
  sortedTasks.value.find(task => task.id === contextMenu.taskId) ?? null,
)

function phaseClass(phase: TaskPhase) {
  switch (phase) {
    case 'RUNNING':
    case 'RESUMING':
      return 'running'
    case 'WAITING_APPROVAL':
    case 'CANCELLING':
      return 'waiting'
    case 'COMPLETED':
      return 'completed'
    case 'FAILED':
      return 'failed'
    default:
      return 'idle'
  }
}

function taskStatusLabel(task: SideTaskItem) {
  switch (task.phase) {
    case 'RUNNING': return `运行中 ${formatRelativeTime(task.startedAt || task.updatedAt || task.createdAt)}`
    case 'RESUMING': return '恢复中'
    case 'WAITING_APPROVAL': return '待审批'
    case 'CANCELLING': return '取消中'
    case 'COMPLETED': {
      const rel = formatRelativeTime(task.updatedAt || task.createdAt)
      return rel ? `${rel}前完成` : '已完成'
    }
    case 'FAILED': return '已失败'
    case 'CANCELLED': return '已取消'
    default: return formatRelativeTime(task.createdAt) || '空闲'
  }
}

function taskTooltip(task: SideTaskItem) {
  const title = task.title || '任务'
  const status = taskStatusLabel(task)
  return status ? `${title} · ${status}` : title
}

function toggleExpand() {
  expanded.value = !expanded.value
  void nextTick(() => {
    if (!expanded.value && listEl.value) {
      listEl.value.scrollTop = 0
    }
    updateOverflowHint()
  })
}

function updateOverflowHint() {
  const el = listEl.value
  const scrollable = !!el && expanded.value && sliceResult.value.canToggle
  hasMoreAbove.value = scrollable && el.scrollTop > 2
  hasMoreBelow.value = scrollable && el.scrollHeight - el.scrollTop - el.clientHeight > 2
}

function handleClick(task: SideTaskItem) {
  if (Date.now() < suppressClickUntil) return
  if (editingId.value === task.id || confirmingDeleteId.value === task.id) return
  closeContextMenu()
  confirmingDeleteId.value = null
  emit('open-side-task', { sideSessionId: task.id, title: task.title || '任务' })
}

function openContextMenu(e: { clientX: number; clientY: number }, task: SideTaskItem) {
  if (editingId.value === task.id || confirmingDeleteId.value === task.id) return
  // 5 项菜单实测约 156 × 168 px（--aw-text-caption 14px / item padding 7px 10px / 容器 6px），哨兵留余量
  const menuWidth = 160
  const menuHeight = 200
  const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8)
  const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8)
  contextMenu.taskId = task.id
  contextMenu.x = Math.max(4, x)
  contextMenu.y = Math.max(4, y)
  contextMenu.visible = true
}

/** 触屏长按唤出上下文菜单（500ms，移动超过 10px 或提前松手取消） */
let longPressTimer: number | null = null
let longPressStart = { clientX: 0, clientY: 0 }
let longPressTriggered = false
/** 长按触发后松手：锚定 touchend 时刻的短时间窗，抑制紧随其后的合成 click */
let suppressClickUntil = 0

function clearLongPress() {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
}

function onTouchStart(e: TouchEvent, task: SideTaskItem) {
  const touch = e.touches[0]
  if (!touch) return
  longPressStart = { clientX: touch.clientX, clientY: touch.clientY }
  longPressTriggered = false
  clearLongPress()
  longPressTimer = window.setTimeout(() => {
    longPressTimer = null
    longPressTriggered = true
    openContextMenu(longPressStart, task)
  }, 500)
}

function onTouchMove(e: TouchEvent) {
  const touch = e.touches[0]
  if (!touch) return
  if (longPressTriggered) return
  if (Math.hypot(touch.clientX - longPressStart.clientX, touch.clientY - longPressStart.clientY) > 10) {
    clearLongPress()
  }
}

function onTouchEnd() {
  clearLongPress()
  if (longPressTriggered) {
    longPressTriggered = false
    // 部分浏览器（如 Android Chrome）长按后不派发合成 click，用时间窗而非一次性标志，
    // 避免标志残留吞掉用户的下一次真实点击；锚定 touchend 保证长按浏览菜单后松手也不误触
    suppressClickUntil = Date.now() + 400
  }
}

function closeContextMenu() {
  contextMenu.visible = false
}

function menuPromote() {
  const task = selectedTask.value
  closeContextMenu()
  if (task) promote(task)
}

function menuEditTitle() {
  const task = selectedTask.value
  closeContextMenu()
  if (task) startEdit(task)
}

function menuDelete() {
  const task = selectedTask.value
  closeContextMenu()
  if (task) startDelete(task)
}

function menuShare() {
  const task = selectedTask.value
  closeContextMenu()
  if (!task) return
  shareSessionId.value = String(task.id)
  shareVisible.value = true
}

function menuExportJsonl() {
  const task = selectedTask.value
  closeContextMenu()
  if (task) void downloadSessionJsonl(String(task.id))
}

function startEdit(task: SideTaskItem) {
  confirmingDeleteId.value = null
  editingId.value = task.id
  editingTitle.value = task.title || ''
  nextTick(() => {
    // v-for 内 template ref 会变成数组，改用 querySelector（与 TaskIndexPanel 一致）
    const input = document.querySelector('.side-task-title-input') as HTMLInputElement | null
    if (input) {
      input.focus()
      input.select()
    }
  })
}

function confirmEdit(task: SideTaskItem) {
  if (editingId.value !== task.id) return
  const title = editingTitle.value.trim()
  editingId.value = null
  if (title && title !== task.title) {
    emit('edit-title', { sideSessionId: task.id, title })
  }
}

function cancelEdit() {
  editingId.value = null
  editingTitle.value = ''
}

/** blur 时若焦点移到确认/取消按钮，不立即提交，交给按钮处理 */
function onEditBlur(task: SideTaskItem) {
  nextTick(() => {
    if (editingId.value !== task.id) return
    const active = document.activeElement
    if (active?.closest('.side-task-item-actions')) return
    confirmEdit(task)
  })
}

function startDelete(task: SideTaskItem) {
  editingId.value = null
  confirmingDeleteId.value = task.id
}

function cancelDelete() {
  confirmingDeleteId.value = null
}

function confirmDelete(task: SideTaskItem) {
  confirmingDeleteId.value = null
  emit('delete-side-task', task.id)
}

function canPromote(task: SideTaskItem) {
  return !['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'].includes(task.phase)
}

function promote(task: SideTaskItem) {
  if (!canPromote(task)) return
  editingId.value = null
  confirmingDeleteId.value = null
  emit('promote-side-task', task.id)
}

/** 边路列表自身（或其父级）滚动、以及窗口尺寸变化时关闭。对话区贴底滚动不关。 */
function onViewportChange(e: Event) {
  if (e.type === 'scroll' && !shouldDismissContextMenuForScroll(e.target, listEl.value)) return
  closeContextMenu()
}

watch(
  () => (props.tasks ?? []).map(t => t.id),
  (nextIds, prevIds) => {
    if (prevIds && isDifferentSideTaskDataset(prevIds, nextIds)) {
      expanded.value = false
      editingId.value = null
      confirmingDeleteId.value = null
    }
    void nextTick(updateOverflowHint)
  },
)

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  window.addEventListener('click', closeContextMenu)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
  void nextTick(updateOverflowHint)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => updateOverflowHint())
    if (listEl.value) resizeObserver.observe(listEl.value)
  }
})

onUnmounted(() => {
  window.removeEventListener('click', closeContextMenu)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
  clearLongPress()
  resizeObserver?.disconnect()
  resizeObserver = null
})

defineExpose({ updateOverflowHint })
</script>

<style scoped>
.side-task-panel {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
}

.side-task-empty {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  padding: 6px 0;
}

.side-task-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-inline: -6px;
}

/* 展开全部后内部限高滚动，到顶/到底后自然衔接滚动父级侧栏 */
.side-task-list.is-expanded {
  max-height: 292px;
  overflow-y: auto;
  scrollbar-width: none;
}

.side-task-list.is-expanded::-webkit-scrollbar {
  display: none;
}

.side-task-list.has-more-above {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 16px);
  mask-image: linear-gradient(to bottom, transparent, #000 16px);
}

.side-task-list.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
}

.side-task-list.has-more-above.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 16px, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to bottom, transparent, #000 16px, #000 calc(100% - 16px), transparent);
}

.side-task-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  transition: background-color 0.15s;
}

.side-task-item:hover {
  background: var(--aw-surface-hover);
}

.side-task-item.active {
  background: var(--aw-primary-soft);
}

.side-task-item.active .side-task-title {
  color: var(--aw-accent);
  font-weight: 500;
}

.side-task-item.editing,
.side-task-item.confirming-delete {
  background: var(--aw-surface-pearl);
}

.side-task-item-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  width: 100%;
}

.side-task-phase-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--aw-ink-muted-48);
}

.side-task-phase-dot.running {
  background: var(--aw-accent);
  animation: pulse-running 1.5s ease-in-out infinite;
}

.side-task-phase-dot.waiting { background: var(--aw-status-waiting); }
.side-task-phase-dot.completed { background: var(--aw-status-success); }
.side-task-phase-dot.failed { background: var(--aw-status-danger); }
.side-task-phase-dot.idle { background: var(--aw-ink-muted-48); }

@keyframes pulse-running {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

@media (prefers-reduced-motion: reduce) {
  .side-task-phase-dot.running {
    animation: none;
  }
}

.side-task-title {
  flex: 1;
  min-width: 0;
  font-size: var(--aw-text-caption);
  line-height: 1.35;
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  letter-spacing: var(--aw-tracking);
}

.side-task-title-input {
  flex: 1;
  min-width: 0;
  font-size: var(--aw-text-caption);
  line-height: 1.35;
  color: var(--aw-ink);
  letter-spacing: var(--aw-tracking);
  background: var(--aw-surface);
  border: 1px solid var(--aw-accent);
  border-radius: var(--aw-radius-xs);
  padding: 1px 6px;
  outline: none;
}

/* 状态与时间退居轻量次行，与子代理列表保持一致的对齐与密度 */
.side-task-item-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding-left: 13px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.25;
  color: var(--aw-ink-muted-48);
}

.side-task-item-meta.danger {
  color: var(--aw-danger);
}

.side-task-elapsed {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.side-task-item-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  background: var(--aw-canvas-parchment);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
  color: var(--aw-ink-muted-48);
}

.action-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.action-confirm {
  background: rgba(255, 59, 48, 0.12);
  color: var(--aw-danger);
}

.action-confirm:hover {
  background: rgba(255, 59, 48, 0.2);
}

.action-confirm-edit {
  background: var(--aw-primary-soft);
  color: var(--aw-accent);
}

.action-confirm-edit:hover {
  background: var(--aw-primary-lighter);
}

.action-cancel:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.side-task-toggle-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 100%;
  margin-top: 4px;
  padding: 5px 8px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-family: inherit;
  font-size: var(--aw-text-fine);
  line-height: 1.3;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}

.side-task-toggle-btn:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.side-task-toggle-chevron {
  flex-shrink: 0;
  transition: transform 0.16s ease;
}

.side-task-toggle-chevron.expanded {
  transform: rotate(180deg);
}

/* 移动端（右栏 140px）或拖窄侧栏：与 SubagentList 同口径收紧间距 */
@container (max-width: 170px) {
  .side-task-list {
    margin-inline: -4px;
  }

  .side-task-item {
    padding: 5px 6px;
  }

  .side-task-item-main {
    gap: 6px;
  }

  .side-task-title,
  .side-task-title-input {
    font-size: 13px;
  }

  .side-task-item-meta {
    padding-left: 12px;
    font-size: 10.5px;
  }
}

[data-theme="dark"] .side-task-item.editing,
[data-theme="dark"] .side-task-item.confirming-delete {
  background: rgba(255, 255, 255, 0.06);
}

[data-theme="dark"] .side-task-title-input {
  background: rgba(255, 255, 255, 0.06);
  border-color: var(--aw-accent);
}
</style>

<style>
.side-task-context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 142px;
  padding: 6px;
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: var(--aw-radius-sm);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  user-select: none;
}

.side-task-context-menu .context-menu-item {
  padding: 7px 10px;
  border-radius: var(--aw-radius-xs);
  color: var(--aw-ink, #1a1a1a);
  font-size: var(--aw-text-caption);
  line-height: 1.2;
  cursor: pointer;
}

.side-task-context-menu .context-menu-item:hover {
  background: var(--aw-canvas-parchment, #f5f5f5);
  color: var(--aw-primary, #0066cc);
}

.side-task-context-menu .context-menu-item.danger {
  color: var(--aw-danger, #d92d20);
}

.side-task-context-menu .context-menu-item.danger:hover {
  background: #fee2e2;
}

.side-task-context-menu .context-menu-item.disabled {
  color: var(--aw-ink-muted-48, #8a8a8a);
  cursor: not-allowed;
  opacity: 0.55;
}

.side-task-context-menu .context-menu-item.disabled:hover {
  background: transparent;
  color: var(--aw-ink-muted-48, #8a8a8a);
}

[data-theme="dark"] .side-task-context-menu {
  background: #2a2a2a;
  border-color: var(--aw-hairline, #3a3a3a);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item {
  color: var(--aw-ink, #e0e0e0);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--aw-primary);
}

[data-theme="dark"] .side-task-context-menu .context-menu-item.danger:hover {
  background: #3b1520;
  color: #f85149;
}
</style>
